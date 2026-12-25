// =============================================================================
// Typed Zero-Boilerplate Host Effect Adapters Tests (p6-6 Part B)
// =============================================================================
// Verifies generateTsBridge() host adapter generation for modules with:
// - Typed external `module.imports` (`imp.types[name]` of kind `fn_type`)
// - Referenced host-only builtins (e.g. `print`, `readFile`)
// - Full bidirectional marshalling (WASM -> TS params & TS -> WASM returns)
//   across Int, Int64, Float, Bool, String, Record, Enum, Array<Record>,
//   Option<T>, Result<T, E>, and Tuple
// - Standalone and `embedWasm` zero-boilerplate `loadBridge` / `loadBridgeSync`
// - Pure zero-import backwards compatibility (zero HostImports bloat)
// - Strict `tsc --noEmit` + oxlint-clean hygiene (zero `!`, zero unused vars)

import { describe, it, expect } from "vitest";
import * as esbuild from "esbuild";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { generateTsBridge } from "../../src/codegen/ts-bridge.js";
import { check } from "../../src/check.js";
import { validate } from "../../src/validator/validate.js";
import { typeCheck } from "../../src/checker/check.js";
import { compile } from "../../src/codegen/codegen.js";
import type { EdictModule } from "../../src/ast/nodes.js";

// =============================================================================
// Test Helpers
// =============================================================================

function loadTranspiledModule(tsCode: string): Record<string, unknown> {
    const { code } = esbuild.transformSync(tsCode, {
        loader: "ts",
        format: "cjs",
        target: "es2022",
    });
    const mod = { exports: {} as Record<string, unknown> };
    const fn = new Function("exports", "module", code);
    fn(mod.exports, mod);
    return mod.exports;
}

function assertStrictTypeChecks(tsCode: string): void {
    const dir = mkdtempSync(join(tmpdir(), "edict-host-adapters-"));
    const filePath = join(dir, "bridge.ts");
    const tscBin = resolve(process.cwd(), "node_modules", ".bin", "tsc");
    try {
        writeFileSync(filePath, tsCode, "utf-8");
        execFileSync(
            tscBin,
            [
                "--noEmit",
                "--strict",
                "--noUnusedLocals",
                "--noUnusedParameters",
                "--noUncheckedIndexedAccess",
                "--target", "ES2022",
                "--module", "ESNext",
                "--lib", "ES2022,DOM",
                filePath,
            ],
            { cwd: dir, encoding: "utf-8", stdio: "pipe" },
        );
    } catch (err) {
        const e = err as { stdout?: string; stderr?: string; message?: string };
        throw new Error(
            `Generated TS bridge failed strict typecheck:\n${e.stdout ?? ""}${e.stderr ?? ""}${e.message ?? ""}\n\n--- CODE ---\n${tsCode}`,
        );
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

function assertOxlintAndZeroDepClean(tsCode: string): void {
    expect(tsCode).not.toMatch(/^\s*import\s+/m);
    expect(tsCode).not.toContain("node:");
    expect(tsCode).not.toContain("edict-lang");
    expect(tsCode).not.toContain("\u2014");
    const codeWithoutComments = tsCode.replace(/\/\/[^\n]*/g, "");
    expect(codeWithoutComments).not.toMatch(/[A-Za-z0-9_\]\)]!(?!=)/);
}

async function checkAndCompile(rawAst: unknown): Promise<{ module: EdictModule; wasm: Uint8Array }> {
    const checked = await check(rawAst);
    expect(checked.errors).toEqual([]);
    expect(checked.ok).toBe(true);
    const mod = checked.module!;

    const compiled = compile(mod, { backend: "typescript", typeInfo: checked.typeInfo });
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) {
        throw new Error(`compile failed: ${JSON.stringify(compiled.errors)}`);
    }
    return { module: mod, wasm: compiled.wasm };
}

function validateTypeCheckAndCompile(rawAst: unknown): { module: EdictModule; wasm: Uint8Array } {
    const validated = validate(rawAst);
    expect(validated.ok).toBe(true);
    const mod = rawAst as EdictModule;
    const tc = typeCheck(mod);
    expect(tc.errors).toEqual([]);
    const compiled = compile(mod, { backend: "typescript", typeInfo: tc.typeInfo });
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) {
        throw new Error(`compile failed: ${JSON.stringify(compiled.errors)}`);
    }
    return { module: mod, wasm: compiled.wasm };
}

// =============================================================================
// 1. Rich Typed External Imports (all Edict types in both directions)
// =============================================================================

describe("generateTsBridge — typed host effect adapters", () => {
    it("marshals String, Int, Int64, Float, Bool, Record, Enum, Array<Record>, Option, Result, and Tuple across typed module.imports", async () => {
        const ast = {
            kind: "module",
            name: "service_host_io",
            imports: [
                {
                    kind: "import",
                    module: "db",
                    names: ["queryRows", "findStatus", "computeMetrics"],
                    types: {
                        queryRows: {
                            kind: "fn_type",
                            params: [
                                { kind: "basic", name: "String" },
                                { kind: "array", element: { kind: "named", name: "Row" } },
                            ],
                            effects: ["reads"],
                            returnType: {
                                kind: "result",
                                ok: { kind: "array", element: { kind: "named", name: "Row" } },
                                err: { kind: "basic", name: "String" },
                            },
                        },
                        findStatus: {
                            kind: "fn_type",
                            params: [
                                { kind: "option", inner: { kind: "basic", name: "String" } },
                                { kind: "named", name: "Status" },
                            ],
                            effects: ["reads"],
                            returnType: {
                                kind: "option",
                                inner: { kind: "named", name: "Status" },
                            },
                        },
                        computeMetrics: {
                            kind: "fn_type",
                            params: [
                                { kind: "basic", name: "Int" },
                                { kind: "basic", name: "Int64" },
                                { kind: "basic", name: "Float" },
                                { kind: "basic", name: "Bool" },
                                {
                                    kind: "result",
                                    ok: { kind: "basic", name: "Int" },
                                    err: { kind: "basic", name: "String" },
                                },
                            ],
                            effects: ["reads"],
                            returnType: {
                                kind: "tuple",
                                elements: [
                                    { kind: "basic", name: "Int64" },
                                    { kind: "basic", name: "Float" },
                                    { kind: "basic", name: "Bool" },
                                ],
                            },
                        },
                    },
                },
            ],
            definitions: [
                {
                    kind: "record",
                    name: "Row",
                    fields: [
                        { kind: "field", name: "key", type: { kind: "basic", name: "String" } },
                        { kind: "field", name: "count", type: { kind: "basic", name: "Int" } },
                        { kind: "field", name: "weight", type: { kind: "basic", name: "Float" } },
                        { kind: "field", name: "active", type: { kind: "basic", name: "Bool" } },
                    ],
                },
                {
                    kind: "enum",
                    name: "Status",
                    variants: [
                        { kind: "variant", name: "Idle", fields: [] },
                        {
                            kind: "variant",
                            name: "Ready",
                            fields: [
                                { kind: "field", name: "code", type: { kind: "basic", name: "Int" } },
                                { kind: "field", name: "note", type: { kind: "basic", name: "String" } },
                            ],
                        },
                    ],
                },
                {
                    kind: "fn",
                    name: "runQuery",
                    export: true,
                    params: [
                        { kind: "param", name: "sql", type: { kind: "basic", name: "String" } },
                        { kind: "param", name: "seed", type: { kind: "array", element: { kind: "named", name: "Row" } } },
                    ],
                    effects: ["reads"],
                    returnType: {
                        kind: "result",
                        ok: { kind: "array", element: { kind: "named", name: "Row" } },
                        err: { kind: "basic", name: "String" },
                    },
                    contracts: [],
                    body: [
                        {
                            kind: "call",
                            fn: { kind: "ident", name: "queryRows" },
                            args: [
                                { kind: "ident", name: "sql" },
                                { kind: "ident", name: "seed" },
                            ],
                        },
                    ],
                },
                {
                    kind: "fn",
                    name: "checkStatus",
                    export: true,
                    params: [
                        { kind: "param", name: "tag", type: { kind: "option", inner: { kind: "basic", name: "String" } } },
                        { kind: "param", name: "cur", type: { kind: "named", name: "Status" } },
                    ],
                    effects: ["reads"],
                    returnType: { kind: "option", inner: { kind: "named", name: "Status" } },
                    contracts: [],
                    body: [
                        {
                            kind: "call",
                            fn: { kind: "ident", name: "findStatus" },
                            args: [
                                { kind: "ident", name: "tag" },
                                { kind: "ident", name: "cur" },
                            ],
                        },
                    ],
                },
                {
                    kind: "fn",
                    name: "runMetrics",
                    export: true,
                    params: [
                        { kind: "param", name: "n", type: { kind: "basic", name: "Int" } },
                        { kind: "param", name: "big", type: { kind: "basic", name: "Int64" } },
                        { kind: "param", name: "ratio", type: { kind: "basic", name: "Float" } },
                        { kind: "param", name: "flag", type: { kind: "basic", name: "Bool" } },
                        {
                            kind: "param",
                            name: "res",
                            type: {
                                kind: "result",
                                ok: { kind: "basic", name: "Int" },
                                err: { kind: "basic", name: "String" },
                            },
                        },
                    ],
                    effects: ["reads"],
                    returnType: {
                        kind: "tuple",
                        elements: [
                            { kind: "basic", name: "Int64" },
                            { kind: "basic", name: "Float" },
                            { kind: "basic", name: "Bool" },
                        ],
                    },
                    contracts: [],
                    body: [
                        {
                            kind: "call",
                            fn: { kind: "ident", name: "computeMetrics" },
                            args: [
                                { kind: "ident", name: "n" },
                                { kind: "ident", name: "big" },
                                { kind: "ident", name: "ratio" },
                                { kind: "ident", name: "flag" },
                                { kind: "ident", name: "res" },
                            ],
                        },
                    ],
                },
                {
                    kind: "fn",
                    name: "main",
                    params: [],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [{ kind: "literal", value: 0 }],
                },
            ],
        };

        const { module, wasm } = validateTypeCheckAndCompile({
            ...ast,
            id: "mod-service-host-io",
            imports: ast.imports.map((imp, idx) => ({ ...imp, id: `imp-${idx}` })),
            definitions: ast.definitions.map((def, idx) => {
                if (def.kind === "record") {
                    return {
                        ...def,
                        id: `rec-${idx}`,
                        fields: def.fields.map((f, fi) => ({ ...f, id: `rf-${idx}-${fi}` })),
                    };
                }
                if (def.kind === "enum") {
                    return {
                        ...def,
                        id: `en-${idx}`,
                        variants: def.variants.map((v, vi) => ({
                            ...v,
                            id: `ev-${idx}-${vi}`,
                            fields: v.fields.map((f, fi) => ({ ...f, id: `evf-${idx}-${vi}-${fi}` })),
                        })),
                    };
                }
                return {
                    ...def,
                    id: `fn-${idx}`,
                    params: def.params.map((p, pi) => ({ ...p, id: `p-${idx}-${pi}` })),
                    body: def.body.map((e, ei) => {
                        if (e.kind === "call") {
                            return {
                                ...e,
                                id: `c-${idx}-${ei}`,
                                fn: { ...e.fn, id: `cf-${idx}-${ei}` },
                                args: e.args.map((a, ai) => ({ ...a, id: `ca-${idx}-${ei}-${ai}` })),
                            };
                        }
                        return { ...e, id: `e-${idx}-${ei}` };
                    }),
                };
            }),
        });

        // --- Standalone bridge ---
        const tsCode = generateTsBridge(module);
        assertOxlintAndZeroDepClean(tsCode);
        expect(tsCode).toContain("export interface HostImports {");
        expect(tsCode).toContain("export function createHostImports(");
        expect(tsCode).toContain("handlers: HostImports,");

        // Verify strict tsc including strongly-typed caller usage
        assertStrictTypeChecks([
            tsCode,
            `export async function __checkStandalone(bytes: Uint8Array, h: HostImports): Promise<number> {`,
            `    const b1 = await loadBridge(bytes, h);`,
            `    const b2 = loadBridgeSync(bytes, h, { autoResetHeap: true });`,
            `    return b1.main() + b2.main();`,
            `}`,
        ].join("\n"));

        // --- Embedded WASM bridge ---
        const embeddedTsCode = generateTsBridge(module, { embedWasm: wasm });
        assertOxlintAndZeroDepClean(embeddedTsCode);
        assertStrictTypeChecks([
            embeddedTsCode,
            `export async function __checkEmbedded(h: HostImports): Promise<number> {`,
            `    const b1 = await loadBridge(h);`,
            `    const b2 = loadBridgeSync(h);`,
            `    const b3 = loadBridgeSync(h, { autoResetHeap: false }, getEmbeddedWasmBytes());`,
            `    return b1.main() + b2.main() + b3.main();`,
            `}`,
        ].join("\n"));

        type Row = { key: string; count: number; weight: number; active: boolean };
        type Status = { tag: "Idle" } | { tag: "Ready"; code: number; note: string };
        type Res<T, E> = { ok: true; value: T } | { ok: false; error: E };

        const observedCalls: unknown[] = [];
        const handlers = {
            db: {
                queryRows(sql: string, seed: Row[]): Res<Row[], string> {
                    observedCalls.push({ fn: "queryRows", sql, seed });
                    if (sql === "FAIL") {
                        return { ok: false, error: "syntax_error: FAIL" };
                    }
                    return {
                        ok: true,
                        value: [
                            ...seed,
                            { key: `from:${sql}`, count: seed.length + 10, weight: 3.25, active: true },
                        ],
                    };
                },
                findStatus(tag: string | null, cur: Status): Status | null {
                    observedCalls.push({ fn: "findStatus", tag, cur });
                    if (tag === null) return null;
                    if (cur.tag === "Idle") {
                        return { tag: "Ready", code: 200, note: `woke:${tag}` };
                    }
                    return { tag: "Ready", code: cur.code + 1, note: `${cur.note}+${tag}` };
                },
                computeMetrics(
                    n: number,
                    big: bigint,
                    ratio: number,
                    flag: boolean,
                    res: Res<number, string>,
                ): [bigint, number, boolean] {
                    observedCalls.push({ fn: "computeMetrics", n, big, ratio, flag, res });
                    const bonus = res.ok ? BigInt(res.value) : -1n;
                    return [big + BigInt(n) + bonus, ratio * 2.5, !flag && res.ok];
                },
            },
        };

        // Run BOTH standalone (async + sync) AND embedded (async + sync)
        const standaloneMod = loadTranspiledModule(tsCode) as {
            loadBridge: (b: Uint8Array, h: typeof handlers) => Promise<Record<string, (...a: unknown[]) => unknown>>;
            loadBridgeSync: (b: Uint8Array, h: typeof handlers) => Record<string, (...a: unknown[]) => unknown>;
        };
        const embeddedMod = loadTranspiledModule(embeddedTsCode) as {
            loadBridge: (h: typeof handlers) => Promise<Record<string, (...a: unknown[]) => unknown>>;
            loadBridgeSync: (h: typeof handlers) => Record<string, (...a: unknown[]) => unknown>;
        };

        const bridges = [
            await standaloneMod.loadBridge(wasm, handlers),
            standaloneMod.loadBridgeSync(wasm, handlers),
            await embeddedMod.loadBridge(handlers),
            embeddedMod.loadBridgeSync(handlers),
        ];

        for (const bridge of bridges) {
            // Array<Record> -> Result<Array<Record>, String> (Ok & Err)
            const okRows = bridge.runQuery!("SELECT 1", [
                { key: "alpha", count: 1, weight: 1.5, active: false },
                { key: "beta-🚀", count: 2, weight: 2.5, active: true },
            ]);
            expect(okRows).toEqual({
                ok: true,
                value: [
                    { key: "alpha", count: 1, weight: 1.5, active: false },
                    { key: "beta-🚀", count: 2, weight: 2.5, active: true },
                    { key: "from:SELECT 1", count: 12, weight: 3.25, active: true },
                ],
            });

            const errRows = bridge.runQuery!("FAIL", []);
            expect(errRows).toEqual({ ok: false, error: "syntax_error: FAIL" });

            // Option<String> + Enum -> Option<Enum> (Some & None)
            expect(bridge.checkStatus!(null, { tag: "Idle" })).toBeNull();
            expect(bridge.checkStatus!("go", { tag: "Idle" })).toEqual({
                tag: "Ready",
                code: 200,
                note: "woke:go",
            });
            expect(bridge.checkStatus!("v2", { tag: "Ready", code: 41, note: "ok" })).toEqual({
                tag: "Ready",
                code: 42,
                note: "ok+v2",
            });

            // Int, Int64 (bigint > 2^32), Float, Bool, Result<Int, String> -> Tuple<[Int64, Float, Bool]>
            expect(
                bridge.runMetrics!(7, 5_000_000_000n, 4.0, false, { ok: true, value: 3 }),
            ).toEqual([5_000_000_010n, 10.0, true]);
            expect(
                bridge.runMetrics!(7, 5_000_000_000n, 2.0, false, { ok: false, error: "missing" }),
            ).toEqual([5_000_000_006n, 5.0, false]);
        }

        expect(observedCalls.length).toBeGreaterThanOrEqual(bridges.length * 7);
    });

    it("passes full check() + compile() pipeline for typed module.imports with String, Array<String>, Option<String>, Result<String, String>, and Tuple", async () => {
        const ast = {
            kind: "module",
            name: "full_check_host_imports",
            imports: [
                {
                    kind: "import",
                    module: "db",
                    names: ["query"],
                    types: {
                        query: {
                            kind: "fn_type",
                            params: [
                                { kind: "basic", name: "String" },
                                { kind: "array", element: { kind: "basic", name: "String" } },
                            ],
                            effects: ["reads"],
                            returnType: {
                                kind: "result",
                                ok: { kind: "basic", name: "String" },
                                err: { kind: "basic", name: "String" },
                            },
                        },
                    },
                },
                {
                    kind: "import",
                    module: "http",
                    names: ["getHeader"],
                    types: {
                        getHeader: {
                            kind: "fn_type",
                            params: [
                                { kind: "basic", name: "String" },
                                { kind: "option", inner: { kind: "basic", name: "String" } },
                            ],
                            effects: ["io"],
                            returnType: { kind: "option", inner: { kind: "basic", name: "String" } },
                        },
                    },
                },
            ],
            definitions: [
                {
                    kind: "fn",
                    name: "runDb",
                    export: true,
                    params: [
                        { kind: "param", name: "sql", type: { kind: "basic", name: "String" } },
                        { kind: "param", name: "params", type: { kind: "array", element: { kind: "basic", name: "String" } } },
                    ],
                    effects: ["reads"],
                    returnType: {
                        kind: "result",
                        ok: { kind: "basic", name: "String" },
                        err: { kind: "basic", name: "String" },
                    },
                    contracts: [],
                    body: [
                        {
                            kind: "call",
                            fn: { kind: "ident", name: "query" },
                            args: [{ kind: "ident", name: "sql" }, { kind: "ident", name: "params" }],
                        },
                    ],
                },
                {
                    kind: "fn",
                    name: "fetchHeader",
                    export: true,
                    params: [
                        { kind: "param", name: "url", type: { kind: "basic", name: "String" } },
                        { kind: "param", name: "fallback", type: { kind: "option", inner: { kind: "basic", name: "String" } } },
                    ],
                    effects: ["io"],
                    returnType: { kind: "option", inner: { kind: "basic", name: "String" } },
                    contracts: [],
                    body: [
                        {
                            kind: "call",
                            fn: { kind: "ident", name: "getHeader" },
                            args: [{ kind: "ident", name: "url" }, { kind: "ident", name: "fallback" }],
                        },
                    ],
                },
                {
                    kind: "fn",
                    name: "main",
                    params: [],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [{ kind: "literal", value: 0 }],
                },
            ],
        };

        const { module, wasm } = await checkAndCompile(ast);
        const tsCode = generateTsBridge(module, { embedWasm: wasm });
        assertOxlintAndZeroDepClean(tsCode);
        assertStrictTypeChecks(tsCode);

        // Namespaces are sorted deterministically: db before http
        expect(tsCode.indexOf("    db: {")).toBeLessThan(tsCode.indexOf("    http: {"));

        const mod = loadTranspiledModule(tsCode) as {
            loadBridgeSync: (handlers: {
                db: { query: (sql: string, params: string[]) => { ok: true; value: string } | { ok: false; error: string } };
                http: { getHeader: (url: string, fallback: string | null) => string | null };
            }) => {
                runDb: (sql: string, params: string[]) => { ok: true; value: string } | { ok: false; error: string };
                fetchHeader: (url: string, fallback: string | null) => string | null;
            };
        };

        const app = mod.loadBridgeSync({
            db: {
                query: (sql, params) =>
                    params.length > 0
                        ? { ok: true, value: `${sql}|${params.join(",")}` }
                        : { ok: false, error: "no_params" },
            },
            http: {
                getHeader: (url, fallback) =>
                    url.startsWith("https://") ? `etag:${url}` : fallback,
            },
        });

        expect(app.runDb("SELECT *", ["a", "b"])).toEqual({ ok: true, value: "SELECT *|a,b" });
        expect(app.runDb("SELECT *", [])).toEqual({ ok: false, error: "no_params" });
        expect(app.fetchHeader("https://example.com", null)).toBe("etag:https://example.com");
        expect(app.fetchHeader("http://insecure", "default-hdr")).toBe("default-hdr");
        expect(app.fetchHeader("http://insecure", null)).toBeNull();
    });

    it("auto-detects referenced host-only builtins (print and readFile) and executes end-to-end", async () => {
        const ast = {
            kind: "module",
            name: "host_builtins_demo",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    name: "loadAndLog",
                    export: true,
                    params: [
                        { kind: "param", name: "path", type: { kind: "basic", name: "String" } },
                    ],
                    effects: ["io"],
                    returnType: { kind: "basic", name: "String" },
                    contracts: [],
                    body: [
                        {
                            kind: "let",
                            name: "res",
                            value: {
                                kind: "call",
                                fn: { kind: "ident", name: "readFile" },
                                args: [{ kind: "ident", name: "path" }],
                            },
                        },
                        {
                            kind: "match",
                            target: { kind: "ident", name: "res" },
                            arms: [
                                {
                                    kind: "arm",
                                    pattern: { kind: "constructor", name: "Ok", fields: [{ kind: "binding", name: "content" }] },
                                    body: [
                                        {
                                            kind: "call",
                                            fn: { kind: "ident", name: "print" },
                                            args: [{ kind: "ident", name: "content" }],
                                        },
                                    ],
                                },
                                {
                                    kind: "arm",
                                    pattern: { kind: "constructor", name: "Err", fields: [{ kind: "binding", name: "msg" }] },
                                    body: [
                                        {
                                            kind: "string_interp",
                                            parts: [
                                                { kind: "literal", value: "ERR:" },
                                                { kind: "ident", name: "msg" },
                                            ],
                                        },
                                    ],
                                },
                            ],
                        },
                    ],
                },
                {
                    kind: "fn",
                    name: "main",
                    params: [],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [{ kind: "literal", value: 0 }],
                },
            ],
        };

        const { module, wasm } = await checkAndCompile(ast);
        const tsCode = generateTsBridge(module, { embedWasm: wasm });
        assertOxlintAndZeroDepClean(tsCode);
        assertStrictTypeChecks(tsCode);

        expect(tsCode).toContain("export interface HostImports {");
        expect(tsCode).toContain("host: {");
        expect(tsCode).toContain("print(arg0: string): string;");
        expect(tsCode).toContain("readFile(arg0: string): EdictResult<string, string>;");

        const printed: string[] = [];
        const files: Record<string, string> = {
            "/etc/config.txt": "mode=fast",
        };

        const mod = loadTranspiledModule(tsCode) as {
            loadBridgeSync: (handlers: {
                host: {
                    print: (s: string) => string;
                    readFile: (path: string) => { ok: true; value: string } | { ok: false; error: string };
                };
            }) => {
                loadAndLog: (path: string) => string;
                main: () => number;
            };
        };

        const app = mod.loadBridgeSync({
            host: {
                print(s) {
                    printed.push(s);
                    return s;
                },
                readFile(path) {
                    const data = files[path];
                    return data !== undefined
                        ? { ok: true, value: data }
                        : { ok: false, error: `ENOENT:${path}` };
                },
            },
        });

        expect(app.loadAndLog("/etc/config.txt")).toBe("mode=fast");
        expect(printed).toEqual(["mode=fast"]);
        expect(app.loadAndLog("/missing.txt")).toBe("ERR:ENOENT:/missing.txt");
        expect(app.main()).toBe(0);
    });

    it("handles pure scalar host imports (no unused getInstance) and custom interface names", async () => {
        const ast = {
            kind: "module",
            name: "scalar_host",
            imports: [
                {
                    kind: "import",
                    module: "my-rng",
                    names: ["nextInt", "nextTs"],
                    types: {
                        nextInt: {
                            kind: "fn_type",
                            params: [{ kind: "basic", name: "Int" }],
                            effects: ["reads"],
                            returnType: { kind: "basic", name: "Int" },
                        },
                        nextTs: {
                            kind: "fn_type",
                            params: [],
                            effects: ["reads"],
                            returnType: { kind: "basic", name: "Int64" },
                        },
                    },
                },
            ],
            definitions: [
                {
                    kind: "fn",
                    name: "roll",
                    export: true,
                    params: [{ kind: "param", name: "max", type: { kind: "basic", name: "Int" } }],
                    effects: ["reads"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        {
                            kind: "call",
                            fn: { kind: "ident", name: "nextInt" },
                            args: [{ kind: "ident", name: "max" }],
                        },
                    ],
                },
                {
                    kind: "fn",
                    name: "stamp",
                    export: true,
                    params: [],
                    effects: ["reads"],
                    returnType: { kind: "basic", name: "Int64" },
                    contracts: [],
                    body: [
                        {
                            kind: "call",
                            fn: { kind: "ident", name: "nextTs" },
                            args: [],
                        },
                    ],
                },
                {
                    kind: "fn",
                    name: "main",
                    params: [],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [{ kind: "literal", value: 0 }],
                },
            ],
        };

        const { module, wasm } = await checkAndCompile(ast);

        // Default derived name when bridgeInterfaceName is customized
        const derivedCode = generateTsBridge(module, { bridgeInterfaceName: "RngBridge" });
        assertOxlintAndZeroDepClean(derivedCode);
        assertStrictTypeChecks(derivedCode);
        expect(derivedCode).toContain("export interface RngBridgeHostImports {");
        expect(derivedCode).toContain(`"my-rng": {`);
        expect(derivedCode).toContain("void getInstance;");

        // Explicit hostImportsInterfaceName override
        const customCode = generateTsBridge(module, {
            bridgeInterfaceName: "RngBridge",
            hostImportsInterfaceName: "CustomRngEnv",
            embedWasm: wasm,
        });
        assertOxlintAndZeroDepClean(customCode);
        assertStrictTypeChecks(customCode);
        expect(customCode).toContain("export interface CustomRngEnv {");

        const mod = loadTranspiledModule(customCode) as {
            loadBridgeSync: (handlers: {
                "my-rng": { nextInt: (max: number) => number; nextTs: () => bigint };
            }) => {
                roll: (max: number) => number;
                stamp: () => bigint;
            };
        };

        const bridge = mod.loadBridgeSync({
            "my-rng": {
                nextInt: (max) => max - 1,
                nextTs: () => 9_000_000_001n,
            },
        });
        expect(bridge.roll(100)).toBe(99);
        expect(bridge.stamp()).toBe(9_000_000_001n);
    });

    it("resets WASM heap after scalar-signature exports that invoke heap-allocating host imports", async () => {
        const ast = {
            kind: "module",
            name: "host_alloc_cleanup",
            imports: [
                {
                    kind: "import",
                    module: "store",
                    names: ["fetchPayload"],
                    types: {
                        fetchPayload: {
                            kind: "fn_type",
                            params: [{ kind: "basic", name: "Int" }],
                            effects: ["reads"],
                            returnType: { kind: "basic", name: "String" },
                        },
                    },
                },
            ],
            definitions: [
                {
                    kind: "fn",
                    name: "payloadLen",
                    export: true,
                    params: [{ kind: "param", name: "id", type: { kind: "basic", name: "Int" } }],
                    effects: ["reads"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        {
                            kind: "call",
                            fn: { kind: "ident", name: "string_length" },
                            args: [
                                {
                                    kind: "call",
                                    fn: { kind: "ident", name: "fetchPayload" },
                                    args: [{ kind: "ident", name: "id" }],
                                },
                            ],
                        },
                    ],
                },
                {
                    kind: "fn",
                    name: "main",
                    params: [],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [{ kind: "literal", value: 0 }],
                },
            ],
        };

        const { module, wasm } = await checkAndCompile(ast);
        const tsCode = generateTsBridge(module);
        assertOxlintAndZeroDepClean(tsCode);
        assertStrictTypeChecks(tsCode);

        const mod = loadTranspiledModule(tsCode) as {
            createHostImports: (
                handlers: { store: { fetchPayload: (id: number) => string } },
                getInstance: () => WebAssembly.Instance,
            ) => WebAssembly.Imports;
            createBridge: (
                instance: WebAssembly.Instance,
                options?: { autoResetHeap?: boolean },
            ) => { payloadLen: (id: number) => number; resetHeap: () => void };
        };

        let inst: WebAssembly.Instance | null = null;
        const imports = mod.createHostImports(
            { store: { fetchPayload: (id) => `payload-${id}-${"x".repeat(256)}` } },
            () => {
                if (!inst) throw new Error("not ready");
                return inst;
            },
        );
        const wasmMod = new WebAssembly.Module(wasm as unknown as BufferSource);
        inst = new WebAssembly.Instance(wasmMod, imports);
        const getHeapPtr = inst.exports.__get_heap_ptr as () => number;
        const initialHeap = getHeapPtr();

        const bridge = mod.createBridge(inst, { autoResetHeap: true });
        for (let i = 0; i < 40; i++) {
            expect(bridge.payloadLen(i)).toBe(`payload-${i}-${"x".repeat(256)}`.length);
            expect(getHeapPtr()).toBe(initialHeap);
        }
    });

    it("keeps pure zero-import modules 100% free of HostImports and createHostImports overhead", async () => {
        const ast = {
            kind: "module",
            name: "pure_zero_imports",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    name: "add",
                    export: true,
                    params: [
                        { kind: "param", name: "a", type: { kind: "basic", name: "Int" } },
                        { kind: "param", name: "b", type: { kind: "basic", name: "Int" } },
                    ],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        {
                            kind: "binop",
                            op: "+",
                            left: { kind: "ident", name: "a" },
                            right: { kind: "ident", name: "b" },
                        },
                    ],
                },
                {
                    kind: "fn",
                    name: "main",
                    params: [],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [{ kind: "literal", value: 1 }],
                },
            ],
        };

        const { module, wasm } = await checkAndCompile(ast);

        const standalone = generateTsBridge(module);
        assertOxlintAndZeroDepClean(standalone);
        assertStrictTypeChecks(standalone);
        expect(standalone).not.toContain("HostImports");
        expect(standalone).not.toContain("createHostImports");
        expect(standalone).toContain("imports?: WebAssembly.Imports");

        const embedded = generateTsBridge(module, { embedWasm: wasm });
        assertOxlintAndZeroDepClean(embedded);
        assertStrictTypeChecks(embedded);
        expect(embedded).not.toContain("HostImports");
        expect(embedded).not.toContain("createHostImports");
        expect(embedded).toContain("wasmBytes?: Uint8Array");
        expect(embedded).toContain("imports?: WebAssembly.Imports");
    });
});

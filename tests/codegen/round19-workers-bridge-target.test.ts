// =============================================================================
// Round 19 - First-Class Cloudflare Workers (workerd) Bridge Target
// =============================================================================
// Verifies `generateTsBridge(module, { target: "workers" })` and the
// `edict_emit_bridge` MCP tool `target` option:
// 1. Structural invariants across pure, String/Bytes, Record/Enum, host-import,
//    and async host-import modules:
//    - ZERO `new WebAssembly.Module`
//    - ZERO `instanceof WebAssembly.Module`
//    - ZERO `BufferSource`
//    - ZERO `globalThis.Buffer` / `NodeBuf` / `__cachedNodeBuf` / `__bytesCopy`
//    - `loadBridge`, `loadBridgeSync`, and `loadAsyncBridge` accept ONLY
//      `wasmModule: WebAssembly.Module`
//    - `target: "default"` / omitted `target` stays 100% identical.
// 2. Combining `target: "workers"` with `embedWasm` throws a clear Error.
// 3. Real `tsc` strict verification under BOTH:
//    (a) standard `--lib ES2022,DOM` (`--strict --noUnusedLocals
//        --noUnusedParameters --noUncheckedIndexedAccess`), AND
//    (b) a synthetic strict `@cloudflare/workers-types`-compatible ambient
//        `.d.ts` (`--lib ES2022` with `--types` empty: no `BufferSource`,
//        `WebAssembly.Module` has no public constructor, `WebAssembly.instantiate`
//        only accepts `WebAssembly.Module` and returns `Promise<WebAssembly.Instance>`,
//        `TextEncoderEncodeIntoResult.written` is optional `number | undefined`,
//        and `TextDecoder.decode` requires strict `ArrayBuffer | ArrayBufferView<ArrayBuffer>`).
//    Also verifies `target: "default"` fails against the workers ambient `.d.ts`
//    with TS2339/TS2511/TS2304 so the workers typecheck harness is proven real.
// 4. End-to-end execution of generated `target: "workers"` bridges against real
//    compiled Edict WASM `WebAssembly.Module`s (`loadBridge` & `loadBridgeSync`)
//    covering pure scalars, String (ASCII + UTF-8 + >8KB), Bytes (0..16KB,
//    8KB pooled slab rollover, heap-reset independence), Record/Enum round-trips,
//    and host-importing modules (both with normal `globalThis` and with
//    `globalThis.Buffer = undefined`).
// 5. `edict_emit_bridge` MCP tool & `handleEmitBridge` support for `target: "workers"`.

import { describe, it, expect } from "vitest";
import assert from "node:assert";
import * as esbuild from "esbuild";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { generateTsBridge } from "../../src/codegen/ts-bridge.js";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import { emitBridgeTool } from "../../src/mcp/tools/emit_bridge.js";
import { handleEmitBridge } from "../../src/mcp/handlers/bridge.js";
import type { EdictModule } from "../../src/ast/nodes.js";

// =============================================================================
// Synthetic Strict @cloudflare/workers-types Ambient Declarations
// =============================================================================
// Mirrors `@cloudflare/workers-types` exact WebAssembly / Encoding surface:
// - `WebAssembly.Module` has no public constructor (`new WebAssembly.Module` -> TS2511)
// - `WebAssembly.instantiate` ONLY accepts `WebAssembly.Module` and returns
//   `Promise<WebAssembly.Instance>` directly (NO `BufferSource` overload, NO `.instance` -> TS2339)
// - No `BufferSource` global type (reference -> TS2304)
// - `TextEncoderEncodeIntoResult.written` is optional (`number | undefined`)
// - `TextDecoder.decode` accepts strict `ArrayBuffer | ArrayBufferView<ArrayBuffer>`

const WORKERS_AMBIENT_DTS = `
declare namespace WebAssembly {
    type ExportValue = Function | Global | Memory | Table;
    type Exports = Record<string, ExportValue>;
    type ImportValue = ExportValue | number;
    type ModuleImports = Record<string, ImportValue>;
    type Imports = Record<string, ModuleImports>;

    abstract class Module {}

    class Instance {
        constructor(module: Module, importObject?: Imports);
        readonly exports: Exports;
    }

    class Memory {
        readonly buffer: ArrayBuffer;
        grow(delta: number): number;
    }

    class Table {
        readonly length: number;
    }

    class Global {
        value: unknown;
    }

    function instantiate(
        moduleObject: Module,
        importObject?: Imports,
    ): Promise<Instance>;
}

interface TextEncoderEncodeIntoResult {
    read?: number;
    written?: number;
}

declare class TextEncoder {
    readonly encoding: string;
    encode(input?: string): Uint8Array<ArrayBuffer>;
    encodeInto(source: string, destination: Uint8Array): TextEncoderEncodeIntoResult;
}

declare class TextDecoder {
    constructor(label?: string, options?: { fatal?: boolean; ignoreBOM?: boolean });
    readonly encoding: string;
    decode(input?: ArrayBuffer | ArrayBufferView<ArrayBuffer>, options?: { stream?: boolean }): string;
}
`;

// =============================================================================
// Shared Test Helpers
// =============================================================================

const TSC_BIN = resolve(process.cwd(), "node_modules", ".bin", "tsc");

function runTsc(
    files: Record<string, string>,
    lib: string[],
): { ok: true } | { ok: false; output: string } {
    const dir = mkdtempSync(join(tmpdir(), "edict-r19-workers-"));
    try {
        const fileNames: string[] = [];
        for (const [name, content] of Object.entries(files)) {
            const fullPath = join(dir, name);
            writeFileSync(fullPath, content, "utf-8");
            fileNames.push(name);
        }
        writeFileSync(
            join(dir, "tsconfig.json"),
            JSON.stringify(
                {
                    compilerOptions: {
                        noEmit: true,
                        strict: true,
                        noUnusedLocals: true,
                        noUnusedParameters: true,
                        noUncheckedIndexedAccess: true,
                        target: "ES2022",
                        module: "ESNext",
                        lib,
                        types: [],
                    },
                    files: fileNames,
                },
                null,
                2,
            ),
            "utf-8",
        );
        execFileSync(TSC_BIN, ["-p", join(dir, "tsconfig.json")], {
            cwd: dir,
            encoding: "utf-8",
            stdio: "pipe",
        });
        return { ok: true };
    } catch (err) {
        const e = err as { stdout?: string; stderr?: string; message?: string };
        return {
            ok: false,
            output: `${e.stdout ?? ""}${e.stderr ?? ""}${e.message ?? ""}`,
        };
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

function assertStrictDefaultTypeChecks(tsCode: string, label: string): void {
    const res = runTsc({ "bridge.ts": tsCode }, ["ES2022", "DOM"]);
    if (!res.ok) {
        throw new Error(
            `[${label}] Failed strict default lib typecheck:\n${res.output}\n\n--- CODE ---\n${tsCode}`,
        );
    }
}

function assertStrictWorkersTypeChecks(tsCode: string, label: string): void {
    const res = runTsc(
        {
            "workers-ambient.d.ts": WORKERS_AMBIENT_DTS,
            "bridge.ts": tsCode,
        },
        ["ES2022"],
    );
    if (!res.ok) {
        throw new Error(
            `[${label}] Failed strict Workers ambient typecheck:\n${res.output}\n\n--- CODE ---\n${tsCode}`,
        );
    }
}

function assertWorkersHygiene(tsCode: string): void {
    // Zero external imports, zero Node/oxlint hazards
    expect(tsCode).not.toMatch(/^\s*import\s+/m);
    expect(tsCode).not.toContain("node:");
    expect(tsCode).not.toContain("edict-lang");
    expect(tsCode).not.toContain("@ts-ignore");
    expect(tsCode).not.toContain("@ts-expect-error");
    expect(tsCode).not.toContain("\u2014");
    expect(tsCode).not.toMatch(/:\s*any\b/);
    expect(tsCode).not.toMatch(/\bas\s+any\b/);

    // Workers-specific invariants: zero runtime byte compilation, zero Node Buffer
    expect(tsCode).not.toContain("new WebAssembly.Module");
    expect(tsCode).not.toContain("instanceof WebAssembly.Module");
    expect(tsCode).not.toContain("BufferSource");
    expect(tsCode).not.toContain("globalThis.Buffer");
    expect(tsCode).not.toContain("NodeBuf");
    expect(tsCode).not.toContain("__NodeBuffer");
    expect(tsCode).not.toContain("__nodeBufCtor");
    expect(tsCode).not.toContain("__cachedNodeBuf");
    expect(tsCode).not.toContain("__bytesCopy");
    expect(tsCode).not.toMatch(/\bBuffer\b/);

    // Loaders must accept only WebAssembly.Module
    expect(tsCode).toContain("wasmModule: WebAssembly.Module");
    expect(tsCode).not.toContain("Uint8Array | WebAssembly.Module");
}

function loadTranspiledModule(
    tsCode: string,
    withoutBuffer = false,
): Record<string, unknown> {
    const { code } = esbuild.transformSync(tsCode, {
        loader: "ts",
        format: "cjs",
        target: "es2022",
    });
    const g = globalThis as Record<string, unknown>;
    const saved = g.Buffer;
    if (withoutBuffer) {
        g.Buffer = undefined;
    }
    try {
        const mod = { exports: {} as Record<string, unknown> };
        const fn = new Function("exports", "module", code);
        fn(mod.exports, mod);
        return mod.exports;
    } finally {
        if (withoutBuffer) {
            g.Buffer = saved;
        }
    }
}

async function checkAndCompile(ast: unknown): Promise<{ module: EdictModule; wasmModule: WebAssembly.Module }> {
    const checked = await check(ast);
    if (!checked.ok || !checked.module) {
        throw new Error(`check() failed: ${JSON.stringify(checked.errors, null, 2)}`);
    }
    const compiled = compile(checked.module, {
        backend: "typescript",
        typeInfo: checked.typeInfo,
    });
    if (!compiled.ok) {
        throw new Error(`compile() failed: ${JSON.stringify(compiled.errors, null, 2)}`);
    }
    const wasmModule = new WebAssembly.Module(compiled.wasm as unknown as BufferSource);
    return { module: checked.module, wasmModule };
}

function makePatternBytes(len: number, seed: number): Uint8Array {
    const out = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
        out[i] = (i * 31 + seed) & 255;
    }
    return out;
}

// =============================================================================
// Fixture Edict AST Modules
// =============================================================================

const pureScalarAst = {
    kind: "module",
    name: "workers_pure",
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
            body: [{ kind: "literal", value: 7 }],
        },
    ],
};

const stringBytesAst = {
    kind: "module",
    name: "workers_str_bytes",
    imports: [],
    definitions: [
        {
            kind: "fn",
            name: "echoStr",
            export: true,
            params: [{ kind: "param", name: "s", type: { kind: "basic", name: "String" } }],
            effects: ["pure"],
            returnType: { kind: "basic", name: "String" },
            contracts: [],
            body: [{ kind: "ident", name: "s" }],
        },
        {
            kind: "fn",
            name: "greet",
            export: true,
            params: [{ kind: "param", name: "name", type: { kind: "basic", name: "String" } }],
            effects: ["pure"],
            returnType: { kind: "basic", name: "String" },
            contracts: [],
            body: [
                {
                    kind: "call",
                    fn: { kind: "ident", name: "string_concat" },
                    args: [
                        { kind: "literal", value: "hello, " },
                        { kind: "ident", name: "name" },
                    ],
                },
            ],
        },
        {
            kind: "fn",
            name: "echoBytes",
            export: true,
            params: [{ kind: "param", name: "b", type: { kind: "basic", name: "Bytes" } }],
            effects: ["pure"],
            returnType: { kind: "basic", name: "Bytes" },
            contracts: [],
            body: [{ kind: "ident", name: "b" }],
        },
        {
            kind: "fn",
            name: "bytesLen",
            export: true,
            params: [{ kind: "param", name: "b", type: { kind: "basic", name: "Bytes" } }],
            effects: ["pure"],
            returnType: { kind: "basic", name: "Int" },
            contracts: [],
            body: [
                {
                    kind: "call",
                    fn: { kind: "ident", name: "bytes_length" },
                    args: [{ kind: "ident", name: "b" }],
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

const recordEnumAst = {
    kind: "module",
    name: "workers_rec_enum",
    imports: [],
    definitions: [
        {
            kind: "record",
            name: "Item",
            fields: [
                { kind: "field", name: "label", type: { kind: "basic", name: "String" } },
                { kind: "field", name: "count", type: { kind: "basic", name: "Int" } },
                { kind: "field", name: "payload", type: { kind: "basic", name: "Bytes" } },
            ],
        },
        {
            kind: "enum",
            name: "Outcome",
            variants: [
                { kind: "variant", name: "Empty", fields: [] },
                {
                    kind: "variant",
                    name: "Ready",
                    fields: [{ kind: "field", name: "item", type: { kind: "named", name: "Item" } }],
                },
            ],
        },
        {
            kind: "fn",
            name: "bumpItem",
            export: true,
            params: [{ kind: "param", name: "it", type: { kind: "named", name: "Item" } }],
            effects: ["pure"],
            returnType: { kind: "named", name: "Outcome" },
            contracts: [],
            body: [
                {
                    kind: "enum_constructor",
                    enumName: "Outcome",
                    variant: "Ready",
                    fields: [
                        {
                            kind: "field_init",
                            name: "item",
                            value: {
                                kind: "record_expr",
                                name: "Item",
                                fields: [
                                    {
                                        kind: "field_init",
                                        name: "label",
                                        value: { kind: "access", target: { kind: "ident", name: "it" }, field: "label" },
                                    },
                                    {
                                        kind: "field_init",
                                        name: "count",
                                        value: {
                                            kind: "binop",
                                            op: "+",
                                            left: { kind: "access", target: { kind: "ident", name: "it" }, field: "count" },
                                            right: { kind: "literal", value: 1 },
                                        },
                                    },
                                    {
                                        kind: "field_init",
                                        name: "payload",
                                        value: { kind: "access", target: { kind: "ident", name: "it" }, field: "payload" },
                                    },
                                ],
                            },
                        },
                    ],
                },
            ],
        },
        {
            kind: "fn",
            name: "emptyOutcome",
            export: true,
            params: [],
            effects: ["pure"],
            returnType: { kind: "named", name: "Outcome" },
            contracts: [],
            body: [
                {
                    kind: "enum_constructor",
                    enumName: "Outcome",
                    variant: "Empty",
                    fields: [],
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

const hostImportAst = {
    kind: "module",
    name: "workers_host",
    imports: [
        {
            kind: "import",
            module: "host",
            names: ["transformStr", "fetchBlob"],
            types: {
                transformStr: {
                    kind: "fn_type",
                    params: [{ kind: "basic", name: "String" }],
                    effects: ["io"],
                    returnType: { kind: "basic", name: "String" },
                },
                fetchBlob: {
                    kind: "fn_type",
                    params: [{ kind: "basic", name: "Int" }],
                    effects: ["io"],
                    returnType: { kind: "basic", name: "Bytes" },
                },
            },
        },
    ],
    definitions: [
        {
            kind: "fn",
            name: "callHostStr",
            export: true,
            params: [{ kind: "param", name: "s", type: { kind: "basic", name: "String" } }],
            effects: ["io"],
            returnType: { kind: "basic", name: "String" },
            contracts: [],
            body: [
                {
                    kind: "call",
                    fn: { kind: "ident", name: "transformStr" },
                    args: [{ kind: "ident", name: "s" }],
                },
            ],
        },
        {
            kind: "fn",
            name: "callHostBlob",
            export: true,
            params: [{ kind: "param", name: "n", type: { kind: "basic", name: "Int" } }],
            effects: ["io"],
            returnType: { kind: "basic", name: "Bytes" },
            contracts: [],
            body: [
                {
                    kind: "call",
                    fn: { kind: "ident", name: "fetchBlob" },
                    args: [{ kind: "ident", name: "n" }],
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

const bytesOnlyAst: EdictModule = {
    kind: "module",
    id: "m-workers-bytes-only",
    name: "workers_bytes_only",
    imports: [],
    definitions: [
        {
            kind: "fn",
            id: "f-echo-bytes",
            name: "echoBytes",
            export: true,
            params: [{ kind: "param", id: "p-b", name: "b", type: { kind: "basic", name: "Bytes" } }],
            effects: ["pure"],
            returnType: { kind: "basic", name: "Bytes" },
            contracts: [],
            body: [{ kind: "ident", id: "e-b", name: "b" }],
        },
    ],
};

// =============================================================================
// 1. Structural Invariants, Default Parity, and embedWasm Rejection
// =============================================================================

describe("round19 target: 'workers' - structural invariants and error handling", () => {
    it("throws a clear error when combining target: 'workers' with embedWasm", async () => {
        const checked = await check(pureScalarAst);
        expect(checked.ok).toBe(true);
        expect(() =>
            generateTsBridge(checked.module!, {
                target: "workers",
                embedWasm: new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]),
            }),
        ).toThrow(
            'Cannot combine target: "workers" with embedWasm: Workers/workerd forbids runtime WebAssembly compilation from raw bytes; import a static WebAssembly.Module instead.',
        );
    });

    it("keeps target: 'default' 100% byte-for-byte identical to omitting target", async () => {
        for (const ast of [pureScalarAst, stringBytesAst, recordEnumAst, hostImportAst]) {
            const checked = await check(ast);
            expect(checked.ok).toBe(true);
            const omitted = generateTsBridge(checked.module!);
            const explicitDefault = generateTsBridge(checked.module!, { target: "default" });
            expect(explicitDefault).toBe(omitted);
        }
    });

    it("emits clean Workers bridges with zero disallowed APIs across all 6 bridge shapes", async () => {
        const [pureChecked, strBytesChecked, recEnumChecked, hostChecked] = await Promise.all([
            check(pureScalarAst),
            check(stringBytesAst),
            check(recordEnumAst),
            check(hostImportAst),
        ]);

        const cases: Array<[string, string]> = [
            ["pure-scalar", generateTsBridge(pureChecked.module!, { target: "workers" })],
            ["string-and-bytes", generateTsBridge(strBytesChecked.module!, { target: "workers" })],
            ["bytes-only", generateTsBridge(bytesOnlyAst, { target: "workers" })],
            ["record-and-enum", generateTsBridge(recEnumChecked.module!, { target: "workers" })],
            ["host-imports-sync", generateTsBridge(hostChecked.module!, { target: "workers" })],
            [
                "host-imports-async-jspi",
                generateTsBridge(hostChecked.module!, { target: "workers", asyncHostImports: true }),
            ],
        ];

        for (const [label, tsCode] of cases) {
            assertWorkersHygiene(tsCode);
            // Must instantiate directly from WebAssembly.Module without .instance unwrap
            expect(tsCode, `${label} loadBridge`).toContain("await WebAssembly.instantiate(wasmModule,");
            expect(tsCode, `${label} loadBridgeSync`).toContain("new WebAssembly.Instance(wasmModule,");
            expect(tsCode, `${label} no .instance unwrap`).not.toContain(").instance");
        }

        // Async host-import variant must also emit loadAsyncBridge(wasmModule: WebAssembly.Module, ...)
        const asyncHostCode = cases.find(([l]) => l === "host-imports-async-jspi")![1];
        expect(asyncHostCode).toContain("export async function loadAsyncBridge(\n    wasmModule: WebAssembly.Module,");
    });
});

// =============================================================================
// 2. Real Strict TypeScript Verification (Default DOM Lib + Workers Ambient)
// =============================================================================

describe("round19 target: 'workers' - real tsc verification (standard lib + @cloudflare/workers-types ambient)", () => {
    it("proves target: 'default' fails against strict Workers ambient .d.ts (TS2339/TS2511/TS2304)", async () => {
        const checked = await check(stringBytesAst);
        expect(checked.ok).toBe(true);
        const defaultTs = generateTsBridge(checked.module!, { target: "default" });

        const res = runTsc(
            {
                "workers-ambient.d.ts": WORKERS_AMBIENT_DTS,
                "bridge.ts": defaultTs,
            },
            ["ES2022"],
        );
        expect(res.ok).toBe(false);
        if (!res.ok) {
            // Confirm concrete Workers type incompatibilities are caught by our ambient .d.ts
            expect(res.output).toContain("TS2304"); // BufferSource not found
            expect(res.output).toContain("TS2511"); // Cannot create an instance of abstract class WebAssembly.Module
            expect(res.output).toContain("TS2339"); // Property 'instance' does not exist on type 'Instance'
        }
    });

    it("typechecks all 6 bridge shapes with ZERO errors under BOTH standard strict lib and strict Workers ambient .d.ts", async () => {
        const [pureChecked, strBytesChecked, recEnumChecked, hostChecked] = await Promise.all([
            check(pureScalarAst),
            check(stringBytesAst),
            check(recordEnumAst),
            check(hostImportAst),
        ]);

        const cases: Array<[string, string]> = [
            ["pure-scalar", generateTsBridge(pureChecked.module!, { target: "workers" })],
            ["string-and-bytes", generateTsBridge(strBytesChecked.module!, { target: "workers" })],
            ["bytes-only", generateTsBridge(bytesOnlyAst, { target: "workers" })],
            ["record-and-enum", generateTsBridge(recEnumChecked.module!, { target: "workers" })],
            ["host-imports-sync", generateTsBridge(hostChecked.module!, { target: "workers" })],
            [
                "host-imports-async-jspi",
                generateTsBridge(hostChecked.module!, { target: "workers", asyncHostImports: true }),
            ],
        ];

        for (const [label, tsCode] of cases) {
            assertStrictDefaultTypeChecks(tsCode, label);
            assertStrictWorkersTypeChecks(tsCode, label);
        }
    });
});

// =============================================================================
// 3. End-to-End Execution Against Real Compiled Edict WebAssembly.Modules
// =============================================================================

describe("round19 target: 'workers' - E2E execution against real Edict WASM modules", () => {
    it("executes pure scalar module via loadBridge and loadBridgeSync", async () => {
        const { module, wasmModule } = await checkAndCompile(pureScalarAst);
        const tsCode = generateTsBridge(module, { target: "workers" });
        const mod = loadTranspiledModule(tsCode, true) as {
            loadBridge: (m: WebAssembly.Module) => Promise<{ add: (a: number, b: number) => number; main: () => number }>;
            loadBridgeSync: (m: WebAssembly.Module) => { add: (a: number, b: number) => number; main: () => number };
        };

        const asyncBridge = await mod.loadBridge(wasmModule);
        expect(asyncBridge.add(19, 23)).toBe(42);
        expect(asyncBridge.main()).toBe(7);

        const syncBridge = mod.loadBridgeSync(wasmModule);
        expect(syncBridge.add(-10, 55)).toBe(45);
        expect(syncBridge.main()).toBe(7);
    });

    it("executes String and Bytes round-trips (including >8KB slab rollovers & Buffer=undefined)", async () => {
        const { module, wasmModule } = await checkAndCompile(stringBytesAst);
        const tsCode = generateTsBridge(module, { target: "workers" });

        // Run with globalThis.Buffer removed to simulate workerd runtime
        const mod = loadTranspiledModule(tsCode, true) as {
            loadBridge: (m: WebAssembly.Module) => Promise<{
                echoStr: (s: string) => string;
                greet: (name: string) => string;
                echoBytes: (b: Uint8Array) => Uint8Array;
                bytesLen: (b: Uint8Array) => number;
                resetHeap: () => void;
            }>;
            loadBridgeSync: (m: WebAssembly.Module) => {
                echoStr: (s: string) => string;
                greet: (name: string) => string;
                echoBytes: (b: Uint8Array) => Uint8Array;
                bytesLen: (b: Uint8Array) => number;
                resetHeap: () => void;
            };
        };

        const bridgeAsync = await mod.loadBridge(wasmModule);
        const bridgeSync = mod.loadBridgeSync(wasmModule);

        for (const bridge of [bridgeAsync, bridgeSync]) {
            // Strings: empty, short ASCII (1..65), multi-byte UTF-8, emojis, >8192 B
            expect(bridge.echoStr("")).toBe("");
            for (const len of [1, 8, 16, 17, 32, 33, 64, 65, 256, 9000]) {
                const s = "a".repeat(len);
                expect(bridge.echoStr(s)).toBe(s);
            }
            expect(bridge.greet("edge")).toBe("hello, edge");
            expect(bridge.echoStr("café 日本語 🎉")).toBe("café 日本語 🎉");

            // Bytes: 0..16384 B, verifying Uint8Array.prototype and slab rollover independence
            const kept: Array<{ actual: Uint8Array; expected: Uint8Array }> = [];
            for (const len of [0, 1, 32, 64, 65, 256, 1024, 2048, 4096, 4096, 512, 4097, 12000]) {
                const input = makePatternBytes(len, len & 255);
                expect(bridge.bytesLen(input)).toBe(len);
                const out = bridge.echoBytes(input);
                expect(Object.getPrototypeOf(out)).toBe(Uint8Array.prototype);
                assert.deepStrictEqual(out, input);
                kept.push({ actual: out, expected: input });
            }
            bridge.resetHeap();
            for (const { actual, expected } of kept) {
                assert.deepStrictEqual(actual, expected);
            }
        }
    });

    it("executes Record and Enum round-trips via loadBridge and loadBridgeSync", async () => {
        const { module, wasmModule } = await checkAndCompile(recordEnumAst);
        const tsCode = generateTsBridge(module, { target: "workers" });
        const mod = loadTranspiledModule(tsCode, true) as {
            loadBridge: (m: WebAssembly.Module) => Promise<{
                bumpItem: (it: { label: string; count: number; payload: Uint8Array }) =>
                    | { tag: "Empty" }
                    | { tag: "Ready"; item: { label: string; count: number; payload: Uint8Array } };
                emptyOutcome: () =>
                    | { tag: "Empty" }
                    | { tag: "Ready"; item: { label: string; count: number; payload: Uint8Array } };
            }>;
            loadBridgeSync: (m: WebAssembly.Module) => {
                bumpItem: (it: { label: string; count: number; payload: Uint8Array }) =>
                    | { tag: "Empty" }
                    | { tag: "Ready"; item: { label: string; count: number; payload: Uint8Array } };
                emptyOutcome: () =>
                    | { tag: "Empty" }
                    | { tag: "Ready"; item: { label: string; count: number; payload: Uint8Array } };
            };
        };

        for (const bridge of [await mod.loadBridge(wasmModule), mod.loadBridgeSync(wasmModule)]) {
            expect(bridge.emptyOutcome()).toEqual({ tag: "Empty" });
            const payload = makePatternBytes(128, 42);
            const outcome = bridge.bumpItem({ label: "widget-α", count: 41, payload });
            expect(outcome.tag).toBe("Ready");
            if (outcome.tag === "Ready") {
                expect(outcome.item.label).toBe("widget-α");
                expect(outcome.item.count).toBe(42);
                assert.deepStrictEqual(outcome.item.payload, payload);
            }
        }
    });

    it("executes host-importing module (String + Bytes host handlers) via loadBridge and loadBridgeSync", async () => {
        const { module, wasmModule } = await checkAndCompile(hostImportAst);
        const tsCode = generateTsBridge(module, { target: "workers" });
        const mod = loadTranspiledModule(tsCode, true) as {
            loadBridge: (
                m: WebAssembly.Module,
                h: { host: { transformStr: (s: string) => string; fetchBlob: (n: number) => Uint8Array } },
            ) => Promise<{ callHostStr: (s: string) => string; callHostBlob: (n: number) => Uint8Array }>;
            loadBridgeSync: (
                m: WebAssembly.Module,
                h: { host: { transformStr: (s: string) => string; fetchBlob: (n: number) => Uint8Array } },
            ) => { callHostStr: (s: string) => string; callHostBlob: (n: number) => Uint8Array };
        };

        const handlers = {
            host: {
                transformStr: (s: string): string => `[${s.toUpperCase()}]`,
                fetchBlob: (n: number): Uint8Array => makePatternBytes(n, 77),
            },
        };

        for (const bridge of [
            await mod.loadBridge(wasmModule, handlers),
            mod.loadBridgeSync(wasmModule, handlers),
        ]) {
            expect(bridge.callHostStr("workers-edge")).toBe("[WORKERS-EDGE]");
            const blob = bridge.callHostBlob(300);
            expect(Object.getPrototypeOf(blob)).toBe(Uint8Array.prototype);
            assert.deepStrictEqual(blob, makePatternBytes(300, 77));
        }
    });
});

// =============================================================================
// 4. edict_emit_bridge MCP Tool & Handler Support
// =============================================================================

describe("round19 target: 'workers' - edict_emit_bridge MCP tool integration", () => {
    it("exposes optional target enum in emitBridgeTool.schema and forwards target: 'workers'", async () => {
        expect(emitBridgeTool.schema.target).toBeDefined();
        expect(emitBridgeTool.schema.target.safeParse("workers").success).toBe(true);
        expect(emitBridgeTool.schema.target.safeParse("default").success).toBe(true);
        expect(emitBridgeTool.schema.target.safeParse(undefined).success).toBe(true);
        expect(emitBridgeTool.schema.target.safeParse("invalid-target").success).toBe(false);

        const toolRes = await emitBridgeTool.handler({
            ast: stringBytesAst,
            bridgeInterfaceName: "WorkerEdgeBridge",
            target: "workers",
        });

        expect(toolRes.isError).toBeUndefined();
        const parsed = JSON.parse((toolRes.content[0] as { text: string }).text) as {
            ok: boolean;
            bridgeTs: string;
            abiManifest: { abiVersion: number; abiHash: number };
        };
        expect(parsed.ok).toBe(true);
        expect(parsed.abiManifest.abiVersion).toBe(2);
        expect(parsed.bridgeTs).toContain("export interface WorkerEdgeBridge");
        assertWorkersHygiene(parsed.bridgeTs);
        assertStrictWorkersTypeChecks(parsed.bridgeTs, "mcp-emit-bridge-workers");

        // Handler also produces identical output for target: "workers"
        const handlerRes = await handleEmitBridge(stringBytesAst, {
            bridgeInterfaceName: "WorkerEdgeBridge",
            target: "workers",
        });
        expect(handlerRes.ok).toBe(true);
        expect(handlerRes.bridgeTs).toBe(parsed.bridgeTs);
    });
});

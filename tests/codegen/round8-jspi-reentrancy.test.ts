// =============================================================================
// Round 8 - Concurrent JSPI Re-Entrancy Safety (p8-3)
// =============================================================================
// Verifies that createAsyncBridge() tracks concurrent in-flight async calls
// via __inFlight and only invokes __heapReset() when __inFlight === 0, so
// overlapping Promise.all calls on a single AsyncBridge instance never clobber
// each other's live linear-memory strings, records, arrays, or bytes while
// suspended across WebAssembly.Suspending host imports.

import { describe, it, expect } from "vitest";
import * as esbuild from "esbuild";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { generateTsBridge } from "../../src/codegen/ts-bridge.js";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import type { EdictModule } from "../../src/ast/nodes.js";

const HAS_JSPI =
    typeof (WebAssembly as unknown as { Suspending?: unknown }).Suspending === "function"
    && typeof (WebAssembly as unknown as { promising?: unknown }).promising === "function";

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
    const dir = mkdtempSync(join(tmpdir(), "edict-r8-jspi-"));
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

function createDeferred<T>(): {
    promise: Promise<T>;
    resolve: (value: T) => void;
    reject: (err: unknown) => void;
} {
    let resolve!: (value: T) => void;
    let reject!: (err: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

describe("p8-3: Concurrent JSPI re-entrancy safety (__inFlight tracking)", () => {
    const concurrentFetchAst = {
        kind: "module",
        name: "concurrent_jspi",
        imports: [
            {
                kind: "import",
                module: "svc",
                names: ["fetchPayload", "pingHost"],
                types: {
                    fetchPayload: {
                        kind: "fn_type",
                        params: [{ kind: "basic", name: "String" }],
                        paramNames: ["source"],
                        effects: ["io"],
                        returnType: { kind: "basic", name: "String" },
                    },
                    pingHost: {
                        kind: "fn_type",
                        params: [{ kind: "basic", name: "Int" }],
                        paramNames: ["code"],
                        effects: ["io"],
                        returnType: { kind: "basic", name: "Int" },
                    },
                },
            },
        ],
        definitions: [
            {
                kind: "record",
                name: "FetchResult",
                fields: [
                    { kind: "field", name: "source", type: { kind: "basic", name: "String" } },
                    { kind: "field", name: "payload", type: { kind: "basic", name: "String" } },
                ],
            },
            {
                kind: "fn",
                name: "loadSummary",
                export: true,
                params: [
                    { kind: "param", name: "source", type: { kind: "basic", name: "String" } },
                ],
                effects: ["io"],
                returnType: { kind: "basic", name: "String" },
                contracts: [],
                body: [
                    {
                        kind: "let",
                        name: "payload",
                        value: {
                            kind: "call",
                            fn: { kind: "ident", name: "fetchPayload" },
                            args: [{ kind: "ident", name: "source" }],
                        },
                    },
                    {
                        kind: "string_interp",
                        parts: [
                            { kind: "ident", name: "source" },
                            { kind: "literal", value: "::" },
                            { kind: "ident", name: "payload" },
                        ],
                    },
                ],
            },
            {
                kind: "fn",
                name: "loadRecord",
                export: true,
                params: [
                    { kind: "param", name: "source", type: { kind: "basic", name: "String" } },
                ],
                effects: ["io"],
                returnType: { kind: "named", name: "FetchResult" },
                contracts: [],
                body: [
                    {
                        kind: "let",
                        name: "payload",
                        value: {
                            kind: "call",
                            fn: { kind: "ident", name: "fetchPayload" },
                            args: [{ kind: "ident", name: "source" }],
                        },
                    },
                    {
                        kind: "record_expr",
                        name: "FetchResult",
                        fields: [
                            { kind: "field_init", name: "source", value: { kind: "ident", name: "source" } },
                            { kind: "field_init", name: "payload", value: { kind: "ident", name: "payload" } },
                        ],
                    },
                ],
            },
            {
                kind: "fn",
                name: "pingScalar",
                export: true,
                params: [
                    { kind: "param", name: "code", type: { kind: "basic", name: "Int" } },
                ],
                effects: ["io"],
                returnType: { kind: "basic", name: "Int" },
                contracts: [],
                body: [
                    {
                        kind: "call",
                        fn: { kind: "ident", name: "pingHost" },
                        args: [{ kind: "ident", name: "code" }],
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

    it("emits strict-clean __inFlight ref-counting in createAsyncBridge across all exported methods (including scalar exports)", async () => {
        const { module, wasm } = await checkAndCompile(concurrentFetchAst);
        const tsCode = generateTsBridge(module, { embedWasm: wasm, asyncHostImports: true });

        assertOxlintAndZeroDepClean(tsCode);
        assertStrictTypeChecks(tsCode);

        expect(tsCode).toContain("let __inFlight = 0;");
        expect(tsCode).toContain("__inFlight++;");
        expect(tsCode).toContain("__inFlight--;");
        expect(tsCode).toContain("if (__inFlight === 0 && __autoResetHeap && __heapReset)");

        // All 4 exported methods (loadSummary, loadRecord, pingScalar, main) must guard __inFlight
        const incMatches = tsCode.match(/__inFlight\+\+;/g) ?? [];
        const decMatches = tsCode.match(/__inFlight--;?/g) ?? [];
        expect(incMatches.length).toBe(4);
        expect(decMatches.length).toBe(4);
    });

    it("omits __inFlight cleanly when a host-importing module has zero exported functions (strict --noUnusedLocals clean)", () => {
        const zeroExportMod = {
            kind: "module",
            id: "mod-zero-exp",
            name: "zero_exports_host",
            imports: [
                {
                    kind: "import",
                    id: "imp-1",
                    module: "svc",
                    names: ["notify"],
                    types: {
                        notify: {
                            kind: "fn_type",
                            params: [{ kind: "basic", name: "String" }],
                            effects: ["io"],
                            returnType: { kind: "basic", name: "Void" },
                        },
                    },
                },
            ],
            definitions: [],
        } as unknown as EdictModule;

        const tsCode = generateTsBridge(zeroExportMod, { asyncHostImports: true });
        assertOxlintAndZeroDepClean(tsCode);
        assertStrictTypeChecks(tsCode);
        expect(tsCode).not.toContain("let __inFlight");
    });

    it("preserves live linear-memory strings and records across overlapping Promise.all calls and resets heap only once all in-flight calls settle", async () => {
        const { module, wasm } = await checkAndCompile(concurrentFetchAst);
        const tsCode = generateTsBridge(module, { embedWasm: wasm, asyncHostImports: true });

        if (!HAS_JSPI) {
            return;
        }

        const mod = loadTranspiledModule(tsCode) as {
            createAsyncHostImports: (
                h: {
                    svc: {
                        fetchPayload: (source: string) => string | Promise<string>;
                        pingHost: (code: number) => number | Promise<number>;
                    };
                },
                getInst: () => WebAssembly.Instance,
            ) => WebAssembly.Imports;
            createAsyncBridge: (
                inst: WebAssembly.Instance,
                opts?: { autoResetHeap?: boolean },
            ) => {
                loadSummary: (source: string) => Promise<string>;
                loadRecord: (source: string) => Promise<{ source: string; payload: string }>;
                pingScalar: (code: number) => Promise<number>;
                main: () => Promise<number>;
                resetHeap: () => void;
            };
            getEmbeddedWasmModule: () => WebAssembly.Module;
        };

        // --- Scenario 1: Deterministic gate interleaving (callB finishes + callC rejects BEFORE callA resumes) ---
        const gateA = createDeferred<string>();
        const gateB = createDeferred<string>();
        const gateC = createDeferred<string>();
        const gatePing = createDeferred<number>();
        const started = new Set<string>();
        const allStarted = createDeferred<void>();

        let rawInst: WebAssembly.Instance | null = null;
        const jspiImports = mod.createAsyncHostImports(
            {
                svc: {
                    fetchPayload: async (source) => {
                        started.add(source);
                        if (started.size === 3) {
                            allStarted.resolve();
                        }
                        if (source === "first_long_source_name_alpha") {
                            return gateA.promise;
                        }
                        if (source === "second_long_source_name_beta") {
                            return gateB.promise;
                        }
                        if (source === "third_failing_source_name_gamma") {
                            return gateC.promise;
                        }
                        return `unexpected:${source}`;
                    },
                    pingHost: async (code) => {
                        const delta = await gatePing.promise;
                        return code + delta;
                    },
                },
            },
            () => {
                if (!rawInst) throw new Error("not ready");
                return rawInst;
            },
        );
        rawInst = await WebAssembly.instantiate(mod.getEmbeddedWasmModule(), jspiImports);
        const getHeapPtr = rawInst.exports.__get_heap_ptr as () => number;
        const initialHeap = getHeapPtr();

        const bridge = mod.createAsyncBridge(rawInst, { autoResetHeap: true });

        // Launch 3 overlapping string/record calls + 1 overlapping scalar call on ONE shared AsyncBridge
        const pA = bridge.loadRecord("first_long_source_name_alpha");
        const pB = bridge.loadSummary("second_long_source_name_beta");
        const pC = bridge.loadSummary("third_failing_source_name_gamma");
        const pPing = bridge.pingScalar(40);

        await allStarted.promise;
        // All 4 calls are suspended; heap has advanced past initialHeap
        expect(getHeapPtr()).toBeGreaterThan(initialHeap);

        // 1) Resolve callB FIRST while callA is still suspended
        gateB.resolve("payload_beta");
        const resB = await pB;
        expect(resB).toBe("second_long_source_name_beta::payload_beta");
        // Heap MUST NOT have been reset while callA, callC, pPing are still in flight
        expect(getHeapPtr()).toBeGreaterThan(initialHeap);

        // 2) Resolve scalar call while callA is still suspended
        gatePing.resolve(2);
        expect(await pPing).toBe(42);
        expect(getHeapPtr()).toBeGreaterThan(initialHeap);

        // 3) Reject callC mid-flight while callA is still suspended
        gateC.reject(new Error("host_boom_gamma"));
        await expect(pC).rejects.toThrow("host_boom_gamma");
        expect(getHeapPtr()).toBeGreaterThan(initialHeap);

        // 4) Now resolve callA with "" (empty string; if heap had been reset, writing "" at
        //    initialHeap would overwrite callA's live source pointer length to 0 -> source === ""!)
        gateA.resolve("");
        const resA = await pA;
        expect(resA).toEqual({
            source: "first_long_source_name_alpha",
            payload: "",
        });

        // Once ALL in-flight calls have settled (__inFlight === 0), heap MUST be reset to initialHeap
        expect(getHeapPtr()).toBe(initialHeap);

        // --- Scenario 2: Overlapping Promise.all / Promise.allSettled with real timers (25ms vs 5ms + mid-flight rejection) ---
        let timedInst: WebAssembly.Instance | null = null;
        const timedImports = mod.createAsyncHostImports(
            {
                svc: {
                    fetchPayload: async (source) => {
                        if (source === "first_long_source_name_alpha") {
                            await new Promise((r) => setTimeout(r, 25));
                            return "slow_alpha_payload_value";
                        }
                        if (source === "second_long_source_name_beta") {
                            await new Promise((r) => setTimeout(r, 5));
                            return "fast_beta_payload_value";
                        }
                        await new Promise((r) => setTimeout(r, 10));
                        throw new Error(`midflight_failure:${source}`);
                    },
                    pingHost: async (code) => code,
                },
            },
            () => {
                if (!timedInst) throw new Error("not ready");
                return timedInst;
            },
        );
        timedInst = await WebAssembly.instantiate(mod.getEmbeddedWasmModule(), timedImports);
        const timedGetHeap = timedInst.exports.__get_heap_ptr as () => number;
        const timedInitialHeap = timedGetHeap();
        const timedBridge = mod.createAsyncBridge(timedInst, { autoResetHeap: true });

        const [settledA, settledB, settledC] = await Promise.allSettled([
            timedBridge.loadRecord("first_long_source_name_alpha"),
            timedBridge.loadRecord("second_long_source_name_beta"),
            timedBridge.loadSummary("third_rejecting_source_name_gamma"),
        ]);

        expect(settledA).toEqual({
            status: "fulfilled",
            value: {
                source: "first_long_source_name_alpha",
                payload: "slow_alpha_payload_value",
            },
        });
        expect(settledB).toEqual({
            status: "fulfilled",
            value: {
                source: "second_long_source_name_beta",
                payload: "fast_beta_payload_value",
            },
        });
        expect(settledC.status).toBe("rejected");
        if (settledC.status === "rejected") {
            expect(String(settledC.reason)).toContain("midflight_failure:third_rejecting_source_name_gamma");
        }
        expect(timedGetHeap()).toBe(timedInitialHeap);

        // --- Scenario 3: Nested re-entrancy (host handler calls back into another async export on the same AsyncBridge) ---
        let nestedInst: WebAssembly.Instance | null = null;
        let nestedBridge!: ReturnType<typeof mod.createAsyncBridge>;
        const nestedImports = mod.createAsyncHostImports(
            {
                svc: {
                    fetchPayload: async (source) => {
                        if (source === "outer_reentrant_long_source_name") {
                            // Re-enter the same AsyncBridge while outer call is suspended
                            const inner = await nestedBridge.loadSummary("inner_reentrant_long_source_name");
                            return `from_inner(${inner})`;
                        }
                        return "inner_leaf_value";
                    },
                    pingHost: async (code) => code,
                },
            },
            () => {
                if (!nestedInst) throw new Error("not ready");
                return nestedInst;
            },
        );
        nestedInst = await WebAssembly.instantiate(mod.getEmbeddedWasmModule(), nestedImports);
        const nestedGetHeap = nestedInst.exports.__get_heap_ptr as () => number;
        const nestedInitialHeap = nestedGetHeap();
        nestedBridge = mod.createAsyncBridge(nestedInst, { autoResetHeap: true });

        const nestedRes = await nestedBridge.loadRecord("outer_reentrant_long_source_name");
        expect(nestedRes).toEqual({
            source: "outer_reentrant_long_source_name",
            payload: "from_inner(inner_reentrant_long_source_name::inner_leaf_value)",
        });
        expect(nestedGetHeap()).toBe(nestedInitialHeap);
    });
});

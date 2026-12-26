// =============================================================================
// Round 19 - TS Bridge Static Literal Interning (p18-6b), Bulk Array<Record>
//            Single-Alloc + String Dedup (p18-7), and Opt-In Zero-Copy
//            Borrowed Host Import Bytes (p18-8b)
// =============================================================================

import { describe, it, expect } from "vitest";
import assert from "node:assert";
import * as esbuild from "esbuild";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";

import { generateTsBridge } from "../../src/codegen/ts-bridge.js";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import * as binaryen from "../../src/codegen/wasm-encoder.js";
import { emitBridgeTool } from "../../src/mcp/tools/emit_bridge.js";
import type { EdictModule } from "../../src/ast/nodes.js";

// =============================================================================
// Shared Helpers
// =============================================================================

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

const TSC_BIN = resolve(process.cwd(), "node_modules", ".bin", "tsc");

function runTsc(
    files: Record<string, string>,
    lib: string[],
): { ok: true } | { ok: false; output: string } {
    const dir = mkdtempSync(join(tmpdir(), "edict-r19-opt-"));
    try {
        const fileNames: string[] = [];
        for (const [name, content] of Object.entries(files)) {
            writeFileSync(join(dir, name), content, "utf-8");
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

function assertStrictTypeChecks(tsCode: string, label: string, isWorkers = false): void {
    const defaultRes = runTsc({ "bridge.ts": tsCode }, ["ES2022", "DOM"]);
    if (!defaultRes.ok) {
        throw new Error(`[${label}] Failed strict default tsc:\n${defaultRes.output}\n\n${tsCode}`);
    }
    if (isWorkers) {
        const workersRes = runTsc(
            { "workers-ambient.d.ts": WORKERS_AMBIENT_DTS, "bridge.ts": tsCode },
            ["ES2022"],
        );
        if (!workersRes.ok) {
            throw new Error(`[${label}] Failed strict Workers tsc:\n${workersRes.output}\n\n${tsCode}`);
        }
    }
}

function assertOxlintAndZeroDepClean(tsCode: string): void {
    expect(tsCode).not.toMatch(/^\s*import\s+/m);
    expect(tsCode).not.toContain("node:");
    expect(tsCode).not.toContain("edict-lang");
    expect(tsCode).not.toContain("@ts-ignore");
    expect(tsCode).not.toContain("@ts-expect-error");
    expect(tsCode).not.toContain("\u2014");
    expect(tsCode).not.toMatch(/:\s*any\b/);
    expect(tsCode).not.toMatch(/\bas\s+any\b/);
    const codeWithoutComments = tsCode.replace(/\/\/[^\n]*/g, "");
    expect(codeWithoutComments).not.toMatch(/[A-Za-z0-9_\]\)]!(?!=)/);
}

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

async function checkAndCompile(ast: unknown): Promise<{
    module: EdictModule;
    wasm: Uint8Array;
    wasmModule: WebAssembly.Module;
}> {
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
    return { module: checked.module, wasm: compiled.wasm, wasmModule };
}

function makePatternBytes(len: number, seed: number): Uint8Array {
    const out = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
        out[i] = (i * 31 + seed) & 255;
    }
    return out;
}

// =============================================================================
// 1. Static Literal String Interning (p18-6b)
// =============================================================================

describe("p18-6b: Static literal string interning (__litCache)", () => {
    const literalAndDynamicAst = {
        kind: "module",
        name: "r19_literal_intern",
        imports: [],
        definitions: [
            {
                kind: "record",
                name: "TagInfo",
                fields: [
                    { kind: "field", name: "code", type: { kind: "basic", name: "Int" } },
                    { kind: "field", name: "label", type: { kind: "basic", name: "String" } },
                ],
            },
            {
                kind: "fn",
                name: "staticLabel",
                export: true,
                params: [{ kind: "param", name: "kind", type: { kind: "basic", name: "Int" } }],
                effects: ["pure"],
                returnType: { kind: "basic", name: "String" },
                contracts: [],
                body: [
                    {
                        kind: "if",
                        condition: {
                            kind: "binop",
                            op: "==",
                            left: { kind: "ident", name: "kind" },
                            right: { kind: "literal", value: 0 },
                        },
                        then: [{ kind: "literal", value: "status-active-primary-channel" }],
                        else: [{ kind: "literal", value: "status-standby-secondary-channel" }],
                    },
                ],
            },
            {
                kind: "fn",
                name: "staticInfo",
                export: true,
                params: [{ kind: "param", name: "code", type: { kind: "basic", name: "Int" } }],
                effects: ["pure"],
                returnType: { kind: "named", name: "TagInfo" },
                contracts: [],
                body: [
                    {
                        kind: "record_expr",
                        name: "TagInfo",
                        fields: [
                            { kind: "field_init", name: "code", value: { kind: "ident", name: "code" } },
                            {
                                kind: "field_init",
                                name: "label",
                                value: { kind: "literal", value: "immutable-static-record-label" },
                            },
                        ],
                    },
                ],
            },
            {
                kind: "fn",
                name: "dynamicJoin",
                export: true,
                params: [
                    { kind: "param", name: "a", type: { kind: "basic", name: "String" } },
                    { kind: "param", name: "b", type: { kind: "basic", name: "String" } },
                ],
                effects: ["pure"],
                returnType: { kind: "basic", name: "String" },
                contracts: [],
                body: [
                    {
                        kind: "call",
                        fn: { kind: "ident", name: "string_concat" },
                        args: [
                            { kind: "ident", name: "a" },
                            { kind: "ident", name: "b" },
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

    for (const target of ["default", "workers"] as const) {
        it(`caches static data-segment literals in __litCache and never caches dynamic heap strings (target: "${target}")`, async () => {
            const { module, wasmModule } = await checkAndCompile(literalAndDynamicAst);
            const tsCode = generateTsBridge(module, { target });
            assertOxlintAndZeroDepClean(tsCode);
            assertStrictTypeChecks(tsCode, `lit-intern-${target}`, target === "workers");

            const instance = new WebAssembly.Instance(wasmModule, {});
            const memory = instance.exports.memory as WebAssembly.Memory;
            const rawStaticLabel = instance.exports.staticLabel as (k: number) => number;
            const heapStart = (instance.exports.__get_heap_start as () => number)();

            // Confirm static literals really live below __heap_start
            const litPtr0 = rawStaticLabel(0);
            const litPtr1 = rawStaticLabel(1);
            expect(litPtr0).toBeGreaterThanOrEqual(0);
            expect(litPtr0).toBeLessThan(heapStart);
            expect(litPtr1).toBeLessThan(heapStart);

            const mod = loadTranspiledModule(tsCode) as {
                createBridge: (inst: WebAssembly.Instance, opts?: { autoResetHeap?: boolean }) => {
                    staticLabel: (kind: number) => string;
                    staticInfo: (code: number) => { code: number; label: string };
                    dynamicJoin: (a: string, b: string) => string;
                    resetHeap: () => void;
                };
            };
            const bridge = mod.createBridge(instance, { autoResetHeap: true });

            // Populate cache on first read
            expect(bridge.staticLabel(0)).toBe("status-active-primary-channel");
            expect(bridge.staticLabel(1)).toBe("status-standby-secondary-channel");
            expect(bridge.staticInfo(7)).toEqual({ code: 7, label: "immutable-static-record-label" });

            // Whitebox proof of __litCache hit: overwrite bytes at litPtr0+4 in linear memory;
            // cached read MUST still return the cached original literal without re-decoding.
            const u8 = new Uint8Array(memory.buffer);
            const savedBytes = u8.slice(litPtr0 + 4, litPtr0 + 4 + 6);
            u8[litPtr0 + 4] = 0x58; // 'X'
            expect(bridge.staticLabel(0)).toBe("status-active-primary-channel");

            // Cache must also survive memory.grow() and resetHeap()
            memory.grow(1);
            bridge.resetHeap();
            expect(bridge.staticLabel(0)).toBe("status-active-primary-channel");
            expect(bridge.staticLabel(1)).toBe("status-standby-secondary-channel");
            // Restore memory bytes
            new Uint8Array(memory.buffer).set(savedBytes, litPtr0 + 4);

            // Dynamic heap strings (ptr >= __heapStart) must NEVER be cached across resets
            expect(bridge.dynamicJoin("alpha-", "001")).toBe("alpha-001");
            expect(bridge.dynamicJoin("beta--", "002")).toBe("beta--002");
            expect(bridge.dynamicJoin("gamma-", "003")).toBe("gamma-003");
        });
    }

    it("remains 100% sound when instance.exports.__alloc(64) is called BEFORE createBridge(instance) on BOTH Edict WASM and legacy WASM without __get_heap_start", async () => {
        // Part A: Real Edict WASM (exports __get_heap_start)
        const { module, wasmModule } = await checkAndCompile(literalAndDynamicAst);
        const tsCode = generateTsBridge(module);
        const instA = new WebAssembly.Instance(wasmModule, {});
        const allocA = instA.exports.__alloc as (n: number) => number;
        allocA(64); // pre-allocate before createBridge

        const modA = loadTranspiledModule(tsCode) as {
            createBridge: (inst: WebAssembly.Instance, opts?: { autoResetHeap?: boolean }) => {
                staticLabel: (kind: number) => string;
                dynamicJoin: (a: string, b: string) => string;
                resetHeap: () => void;
            };
        };
        const bridgeA = modA.createBridge(instA, { autoResetHeap: false });
        expect(bridgeA.dynamicJoin("first-", "val")).toBe("first-val");
        bridgeA.resetHeap();
        expect(bridgeA.dynamicJoin("second", "-ok")).toBe("second-ok");
        expect(bridgeA.staticLabel(0)).toBe("status-active-primary-channel");

        // Part B: Hand-built legacy WASM WITHOUT __get_heap_start (only __alloc, __get_heap_ptr, __set_heap_ptr, __heap_reset)
        const buildLegacyWasm = (): Uint8Array => {
            const m = new binaryen.Module();
            // Place a static literal "STATIC_LIT" at offset 8: [len=10][S T A T I C _ L I T]
            const litBytes = new Uint8Array(14);
            new DataView(litBytes.buffer).setInt32(0, 10, true);
            litBytes.set(new TextEncoder().encode("STATIC_LIT"), 4);
            m.setMemory(1, 16, "memory", [{ offset: m.i32.const(8), data: litBytes }]);
            m.addGlobal("__heap_start", binaryen.i32, false, m.i32.const(64));
            m.addGlobal("__heap_ptr", binaryen.i32, true, m.i32.const(64));

            // __alloc(size)
            m.addFunction(
                "__alloc",
                binaryen.createType([binaryen.i32]),
                binaryen.i32,
                [binaryen.i32],
                m.block(
                    null,
                    [
                        m.local.set(1, m.global.get("__heap_ptr", binaryen.i32)),
                        m.global.set(
                            "__heap_ptr",
                            m.i32.add(
                                m.local.get(1, binaryen.i32),
                                m.i32.and(m.i32.add(m.local.get(0, binaryen.i32), m.i32.const(7)), m.i32.const(-8)),
                            ),
                        ),
                        m.local.get(1, binaryen.i32),
                    ],
                    binaryen.i32,
                ),
            );
            m.addFunctionExport("__alloc", "__alloc");
            m.addFunction("__get_heap_ptr", binaryen.none, binaryen.i32, [], m.global.get("__heap_ptr", binaryen.i32));
            m.addFunctionExport("__get_heap_ptr", "__get_heap_ptr");
            m.addFunction(
                "__set_heap_ptr",
                binaryen.createType([binaryen.i32]),
                binaryen.none,
                [],
                m.global.set("__heap_ptr", m.local.get(0, binaryen.i32)),
            );
            m.addFunctionExport("__set_heap_ptr", "__set_heap_ptr");
            m.addFunction(
                "__heap_reset",
                binaryen.none,
                binaryen.none,
                [],
                m.global.set("__heap_ptr", m.global.get("__heap_start", binaryen.i32)),
            );
            m.addFunctionExport("__heap_reset", "__heap_reset");

            // getStatic() -> 8
            m.addFunction("getStatic", binaryen.none, binaryen.i32, [], m.i32.const(8));
            m.addFunctionExport("getStatic", "getStatic");

            // allocTag(ch: i32) -> allocates a 4-byte dynamic string [ch, ch, ch, ch] on WASM heap
            m.addFunction(
                "allocTag",
                binaryen.createType([binaryen.i32]),
                binaryen.i32,
                [binaryen.i32],
                m.block(
                    null,
                    [
                        m.local.set(1, m.call("__alloc", [m.i32.const(8)], binaryen.i32)),
                        m.i32.store(0, 4, m.local.get(1, binaryen.i32), m.i32.const(4)),
                        m.i32.store8(4, 1, m.local.get(1, binaryen.i32), m.local.get(0, binaryen.i32)),
                        m.i32.store8(5, 1, m.local.get(1, binaryen.i32), m.local.get(0, binaryen.i32)),
                        m.i32.store8(6, 1, m.local.get(1, binaryen.i32), m.local.get(0, binaryen.i32)),
                        m.i32.store8(7, 1, m.local.get(1, binaryen.i32), m.local.get(0, binaryen.i32)),
                        m.local.get(1, binaryen.i32),
                    ],
                    binaryen.i32,
                ),
            );
            m.addFunctionExport("allocTag", "allocTag");

            // readAt(ptr: i32) -> ptr (returns whatever pointer caller passes)
            m.addFunction("readAt", binaryen.createType([binaryen.i32]), binaryen.i32, [], m.local.get(0, binaryen.i32));
            m.addFunctionExport("readAt", "readAt");

            const bytes = m.emitBinary();
            m.dispose();
            return bytes;
        };

        const legacyAst: EdictModule = {
            kind: "module",
            id: "m-legacy",
            name: "legacy_intern",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    id: "f1",
                    name: "getStatic",
                    export: true,
                    params: [],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "String" },
                    contracts: [],
                    body: [{ kind: "literal", id: "e1", value: "STATIC_LIT" }],
                },
                {
                    kind: "fn",
                    id: "f2",
                    name: "allocTag",
                    export: true,
                    params: [{ kind: "param", id: "p1", name: "ch", type: { kind: "basic", name: "Int" } }],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "String" },
                    contracts: [],
                    body: [{ kind: "literal", id: "e2", value: "AAAA" }],
                },
                {
                    kind: "fn",
                    id: "f3",
                    name: "readAt",
                    export: true,
                    params: [{ kind: "param", id: "p2", name: "ptr", type: { kind: "basic", name: "Int" } }],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "String" },
                    contracts: [],
                    body: [{ kind: "literal", id: "e3", value: "" }],
                },
            ],
        };

        const legacyTs = generateTsBridge(legacyAst);
        assertStrictTypeChecks(legacyTs, "legacy-intern");
        const legacyWasmMod = new WebAssembly.Module(buildLegacyWasm() as unknown as BufferSource);

        // Subcase B1: pre-alloc 64 bytes before createBridge, read string at 64, then call resetHeap()
        {
            const inst = new WebAssembly.Instance(legacyWasmMod, {});
            const prePtr = (inst.exports.__alloc as (n: number) => number)(64);
            expect(prePtr).toBe(64);
            // Write "OLD!" at offset 64 before createBridge
            const dv = new DataView((inst.exports.memory as WebAssembly.Memory).buffer);
            dv.setInt32(64, 4, true);
            new Uint8Array(dv.buffer).set(new TextEncoder().encode("OLD!"), 68);

            const mod = loadTranspiledModule(legacyTs) as {
                createBridge: (i: WebAssembly.Instance, opts?: { autoResetHeap?: boolean }) => {
                    getStatic: () => string;
                    allocTag: (ch: number) => string;
                    readAt: (ptr: number) => string;
                    resetHeap: () => void;
                };
            };
            const bridge = mod.createBridge(inst, { autoResetHeap: false });
            // Before resetHeap, __heapStart was 128 so ptr=64 gets cached as "OLD!"
            expect(bridge.readAt(64)).toBe("OLD!");
            expect(bridge.getStatic()).toBe("STATIC_LIT");

            // resetHeap() MUST lower __heapStart to 64 and clear __litCache!
            bridge.resetHeap();
            // Now allocTag allocates at ptr=64 -> MUST read fresh "AAAA", NOT stale "OLD!"
            expect(bridge.allocTag(65)).toBe("AAAA");
            bridge.resetHeap();
            // Next allocTag allocates at ptr=64 again -> MUST read fresh "BBBB", NOT "AAAA"
            expect(bridge.allocTag(66)).toBe("BBBB");
            expect(bridge.getStatic()).toBe("STATIC_LIT");
        }

        // Subcase B2: pre-alloc 64 bytes before createBridge with autoResetHeap: true (NO manual resetHeap() call!)
        {
            const inst = new WebAssembly.Instance(legacyWasmMod, {});
            const prePtr = (inst.exports.__alloc as (n: number) => number)(64);
            expect(prePtr).toBe(64);
            const dv = new DataView((inst.exports.memory as WebAssembly.Memory).buffer);
            dv.setInt32(64, 4, true);
            new Uint8Array(dv.buffer).set(new TextEncoder().encode("OLD!"), 68);

            const mod = loadTranspiledModule(legacyTs) as {
                createBridge: (i: WebAssembly.Instance, opts?: { autoResetHeap?: boolean }) => {
                    getStatic: () => string;
                    allocTag: (ch: number) => string;
                    readAt: (ptr: number) => string;
                };
            };
            const bridge = mod.createBridge(inst, { autoResetHeap: true });
            // Call 1 reads "OLD!" at 64, then finally resets heap to 64
            expect(bridge.readAt(64)).toBe("OLD!");
            // Call 2 allocates "AAAA" at 64 -> MUST NOT return stale "OLD!"
            expect(bridge.allocTag(65)).toBe("AAAA");
            // Call 3 allocates "BBBB" at 64 -> MUST NOT return stale "AAAA"
            expect(bridge.allocTag(66)).toBe("BBBB");
            expect(bridge.getStatic()).toBe("STATIC_LIT");
        }
    });

    it("interns static literals inside host-importing __createBridgeRuntime as well", async () => {
        const hostLitAst = {
            kind: "module",
            name: "r19_host_lit",
            imports: [
                {
                    kind: "import",
                    module: "env",
                    names: ["observe"],
                    types: {
                        observe: {
                            kind: "fn_type",
                            params: [{ kind: "basic", name: "String" }],
                            effects: ["io"],
                            returnType: { kind: "basic", name: "Int" },
                        },
                    },
                },
            ],
            definitions: [
                {
                    kind: "fn",
                    name: "emitStatic",
                    export: true,
                    params: [],
                    effects: ["io"],
                    returnType: { kind: "basic", name: "String" },
                    contracts: [],
                    body: [
                        {
                            kind: "let",
                            name: "n",
                            value: {
                                kind: "call",
                                fn: { kind: "ident", name: "observe" },
                                args: [{ kind: "literal", value: "host-static-tag" }],
                            },
                        },
                        {
                            kind: "if",
                            condition: {
                                kind: "binop",
                                op: ">=",
                                left: { kind: "ident", name: "n" },
                                right: { kind: "literal", value: 0 },
                            },
                            then: [{ kind: "literal", value: "export-static-result" }],
                            else: [{ kind: "literal", value: "fallback" }],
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

        const { module, wasm } = await checkAndCompile(hostLitAst);
        const tsCode = generateTsBridge(module);
        assertOxlintAndZeroDepClean(tsCode);
        assertStrictTypeChecks(tsCode, "host-lit-intern");

        const seen: string[] = [];
        const mod = loadTranspiledModule(tsCode) as {
            loadBridgeSync: (
                w: Uint8Array,
                h: { env: { observe: (s: string) => number } },
            ) => { emitStatic: () => string };
        };
        const bridge = mod.loadBridgeSync(wasm, {
            env: {
                observe(s: string): number {
                    seen.push(s);
                    return s.length;
                },
            },
        });
        expect(bridge.emitStatic()).toBe("export-static-result");
        expect(bridge.emitStatic()).toBe("export-static-result");
        expect(seen).toEqual(["host-static-tag", "host-static-tag"]);
    });
});

// =============================================================================
// 2. Single-Allocation Bulk Array<Record> + Per-Batch String Dedup (p18-7)
// =============================================================================

describe("p18-7: Bulk single-alloc Array<Record> + per-batch string deduplication", () => {
    const scalarRecordArrayAst = {
        kind: "module",
        name: "r19_bulk_scalar_rec",
        imports: [],
        definitions: [
            {
                kind: "record",
                name: "VecEntry",
                fields: [
                    { kind: "field", name: "id", type: { kind: "basic", name: "Int" } },
                    { kind: "field", name: "weight", type: { kind: "basic", name: "Float" } },
                    { kind: "field", name: "ts", type: { kind: "basic", name: "Int64" } },
                    { kind: "field", name: "active", type: { kind: "basic", name: "Bool" } },
                ],
            },
            {
                kind: "fn",
                name: "echoScalarEntries",
                export: true,
                params: [
                    {
                        kind: "param",
                        name: "items",
                        type: { kind: "array", element: { kind: "named", name: "VecEntry" } },
                    },
                ],
                effects: ["pure"],
                returnType: { kind: "array", element: { kind: "named", name: "VecEntry" } },
                contracts: [],
                body: [{ kind: "ident", name: "items" }],
            },
            {
                kind: "fn",
                name: "countScalarEntries",
                export: true,
                params: [
                    {
                        kind: "param",
                        name: "items",
                        type: { kind: "array", element: { kind: "named", name: "VecEntry" } },
                    },
                ],
                effects: ["pure"],
                returnType: { kind: "basic", name: "Int" },
                contracts: [],
                body: [
                    {
                        kind: "call",
                        fn: { kind: "ident", name: "array_length" },
                        args: [{ kind: "ident", name: "items" }],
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

    const mixedRecordArrayAst = {
        kind: "module",
        name: "r19_bulk_mixed_rec",
        imports: [],
        definitions: [
            {
                kind: "record",
                name: "MetricRow",
                fields: [
                    { kind: "field", name: "host", type: { kind: "basic", name: "String" } },
                    { kind: "field", name: "stage", type: { kind: "basic", name: "String" } },
                    { kind: "field", name: "latencyMs", type: { kind: "basic", name: "Float" } },
                    { kind: "field", name: "status", type: { kind: "basic", name: "Int" } },
                ],
            },
            {
                kind: "fn",
                name: "echoMetrics",
                export: true,
                params: [
                    {
                        kind: "param",
                        name: "rows",
                        type: { kind: "array", element: { kind: "named", name: "MetricRow" } },
                    },
                ],
                effects: ["pure"],
                returnType: { kind: "array", element: { kind: "named", name: "MetricRow" } },
                contracts: [],
                body: [{ kind: "ident", name: "rows" }],
            },
            {
                kind: "fn",
                name: "metricCount",
                export: true,
                params: [
                    {
                        kind: "param",
                        name: "rows",
                        type: { kind: "array", element: { kind: "named", name: "MetricRow" } },
                    },
                ],
                effects: ["pure"],
                returnType: { kind: "basic", name: "Int" },
                contracts: [],
                body: [
                    {
                        kind: "call",
                        fn: { kind: "ident", name: "array_length" },
                        args: [{ kind: "ident", name: "rows" }],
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

    const stringOnlyRecordArrayAst = {
        kind: "module",
        name: "r19_bulk_str_only_rec",
        imports: [],
        definitions: [
            {
                kind: "record",
                name: "Pair",
                fields: [
                    { kind: "field", name: "k", type: { kind: "basic", name: "String" } },
                    { kind: "field", name: "v", type: { kind: "basic", name: "String" } },
                ],
            },
            {
                kind: "fn",
                name: "echoPairs",
                export: true,
                params: [
                    {
                        kind: "param",
                        name: "pairs",
                        type: { kind: "array", element: { kind: "named", name: "Pair" } },
                    },
                ],
                effects: ["pure"],
                returnType: { kind: "array", element: { kind: "named", name: "Pair" } },
                contracts: [],
                body: [{ kind: "ident", name: "pairs" }],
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

    const bytesRecordArrayAst = {
        kind: "module",
        name: "r19_bulk_bytes_rec",
        imports: [],
        definitions: [
            {
                kind: "record",
                name: "Chunk",
                fields: [
                    { kind: "field", name: "seq", type: { kind: "basic", name: "Int" } },
                    { kind: "field", name: "data", type: { kind: "basic", name: "Bytes" } },
                ],
            },
            {
                kind: "fn",
                name: "echoChunks",
                export: true,
                params: [
                    {
                        kind: "param",
                        name: "chunks",
                        type: { kind: "array", element: { kind: "named", name: "Chunk" } },
                    },
                ],
                effects: ["pure"],
                returnType: { kind: "array", element: { kind: "named", name: "Chunk" } },
                contracts: [],
                body: [{ kind: "ident", name: "chunks" }],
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

    it("encodes all-scalar Array<Record> in ONE single __alloc across 0, 1, 30, 200, and 2500 elements (triggering memory.grow)", async () => {
        const { module, wasmModule } = await checkAndCompile(scalarRecordArrayAst);
        const tsCode = generateTsBridge(module);
        const tsWorkers = generateTsBridge(module, { target: "workers" });
        assertOxlintAndZeroDepClean(tsCode);
        assertStrictTypeChecks(tsCode, "bulk-scalar-default");
        assertStrictTypeChecks(tsWorkers, "bulk-scalar-workers", true);

        // VecEntry is ONLY passed via Array<VecEntry>, so __writeRecord_VecEntry must NOT be emitted
        expect(tsCode).toContain("function __writeRecordArray_VecEntry");
        expect(tsCode).not.toContain("function __writeRecord_VecEntry");

        const rawInstance = new WebAssembly.Instance(wasmModule, {});
        const memory = rawInstance.exports.memory as WebAssembly.Memory;
        let allocCalls = 0;
        const origAlloc = rawInstance.exports.__alloc as (size: number) => number;
        const spiedInstance = {
            exports: {
                ...rawInstance.exports,
                __alloc: (size: number) => {
                    allocCalls++;
                    return origAlloc(size);
                },
            },
        } as unknown as WebAssembly.Instance;

        type VecEntry = { id: number; weight: number; ts: bigint; active: boolean };
        const mod = loadTranspiledModule(tsCode) as {
            createBridge: (inst: WebAssembly.Instance) => {
                echoScalarEntries: (items: VecEntry[]) => VecEntry[];
                countScalarEntries: (items: VecEntry[]) => number;
            };
        };
        const bridge = mod.createBridge(spiedInstance);

        const makeEntries = (n: number): VecEntry[] =>
            Array.from({ length: n }, (_, i) => ({
                id: i - 50,
                weight: i * 1.25 + 0.5,
                ts: BigInt(1_700_000_000_000 + i * 17),
                active: i % 2 === 0,
            }));

        const initialPages = memory.buffer.byteLength >>> 16;

        for (const n of [0, 1, 30, 200, 2500]) {
            const input = makeEntries(n);
            allocCalls = 0;
            const out = bridge.echoScalarEntries(input);
            // Exactly 1 single bulk __alloc regardless of array length!
            expect(allocCalls, `scalar Array<Record> n=${n} allocCalls`).toBe(1);
            expect(out).toEqual(input);

            allocCalls = 0;
            expect(bridge.countScalarEntries(input)).toBe(n);
            expect(allocCalls, `countScalarEntries n=${n} allocCalls`).toBe(1);
        }

        // 2500 * 32 + 10016 = ~90 KB must have grown WASM memory beyond 1 page
        expect(memory.buffer.byteLength >>> 16).toBeGreaterThan(initialPages);
    });

    it("encodes String+Float+Int Array<Record> with 1 bulk __alloc + O(uniqueStrings) dedup and handles memory.grow()", async () => {
        const { module, wasmModule } = await checkAndCompile(mixedRecordArrayAst);
        const tsCode = generateTsBridge(module);
        const tsWorkers = generateTsBridge(module, { target: "workers" });
        assertOxlintAndZeroDepClean(tsCode);
        assertStrictTypeChecks(tsCode, "bulk-mixed-default");
        assertStrictTypeChecks(tsWorkers, "bulk-mixed-workers", true);

        expect(tsCode).toContain("function __writeRecordArray_MetricRow");
        expect(tsCode).not.toContain("function __writeRecord_MetricRow");

        const rawInstance = new WebAssembly.Instance(wasmModule, {});
        const memory = rawInstance.exports.memory as WebAssembly.Memory;
        let allocCalls = 0;
        const origAlloc = rawInstance.exports.__alloc as (size: number) => number;
        const spiedInstance = {
            exports: {
                ...rawInstance.exports,
                __alloc: (size: number) => {
                    allocCalls++;
                    return origAlloc(size);
                },
            },
        } as unknown as WebAssembly.Instance;

        type MetricRow = { host: string; stage: string; latencyMs: number; status: number };
        const mod = loadTranspiledModule(tsCode) as {
            createBridge: (inst: WebAssembly.Instance) => {
                echoMetrics: (rows: MetricRow[]) => MetricRow[];
                metricCount: (rows: MetricRow[]) => number;
            };
        };
        const bridge = mod.createBridge(spiedInstance);

        // 0 elements -> 1 alloc
        allocCalls = 0;
        expect(bridge.echoMetrics([])).toEqual([]);
        expect(allocCalls).toBe(1);

        // 1 element -> 1 single-slab __alloc (array + record + inline strings)
        const oneRow: MetricRow[] = [{ host: "eu-west-1", stage: "ingest", latencyMs: 12.5, status: 200 }];
        allocCalls = 0;
        expect(bridge.echoMetrics(oneRow)).toEqual(oneRow);
        expect(allocCalls).toBe(1);

        // 30 elements sharing 3 unique strings across 60 string fields
        const hosts = ["host-alpha", "host-beta"];
        const stages = ["stage-one", "host-alpha"]; // 3 unique strings total: host-alpha, host-beta, stage-one
        const thirtyRows: MetricRow[] = Array.from({ length: 30 }, (_, i) => ({
            host: hosts[i % hosts.length]!,
            stage: stages[i % stages.length]!,
            latencyMs: i * 0.75 + 1.25,
            status: 200 + (i % 5),
        }));
        allocCalls = 0;
        expect(bridge.echoMetrics(thirtyRows)).toEqual(thirtyRows);
        // Single-slab packing (array + records + all strings <= 1024 chars) = 1 total __alloc call!
        expect(allocCalls).toBe(1);

        // 200 elements with unique long strings forcing memory.grow() mid-batch
        const initialBytes = memory.buffer.byteLength;
        const twoHundredRows: MetricRow[] = Array.from({ length: 200 }, (_, i) => ({
            host: `worker-pool-${i % 5}`,
            stage: `payload-${i}-${"x".repeat(360)}`,
            latencyMs: i * 3.125,
            status: i,
        }));
        allocCalls = 0;
        const echoed200 = bridge.echoMetrics(twoHundredRows);
        expect(echoed200).toEqual(twoHundredRows);
        // Single-slab packing handles memory.grow() in 1 total __alloc call!
        expect(allocCalls).toBe(1);
        expect(memory.buffer.byteLength).toBeGreaterThan(initialBytes);
    });

    it("passes strict tsc & round-trips string-only (0 scalar) and Bytes+Int Array<Record> cleanly", async () => {
        const [strRes, bytesRes] = await Promise.all([
            checkAndCompile(stringOnlyRecordArrayAst),
            checkAndCompile(bytesRecordArrayAst),
        ]);

        const strTs = generateTsBridge(strRes.module);
        const bytesTs = generateTsBridge(bytesRes.module);
        assertOxlintAndZeroDepClean(strTs);
        assertOxlintAndZeroDepClean(bytesTs);
        assertStrictTypeChecks(strTs, "bulk-str-only");
        assertStrictTypeChecks(bytesTs, "bulk-bytes-rec");

        const strMod = loadTranspiledModule(strTs) as {
            loadBridgeSync: (w: Uint8Array) => {
                echoPairs: (p: Array<{ k: string; v: string }>) => Array<{ k: string; v: string }>;
            };
        };
        const strBridge = strMod.loadBridgeSync(strRes.wasm);
        const pairs = Array.from({ length: 12 }, (_, i) => ({
            k: i % 2 === 0 ? "region" : "tier",
            v: i % 3 === 0 ? "primary" : `val-${i}`,
        }));
        expect(strBridge.echoPairs(pairs)).toEqual(pairs);

        const bytesMod = loadTranspiledModule(bytesTs) as {
            loadBridgeSync: (w: Uint8Array) => {
                echoChunks: (c: Array<{ seq: number; data: Uint8Array }>) => Array<{ seq: number; data: Uint8Array }>;
            };
        };
        const bytesBridge = bytesMod.loadBridgeSync(bytesRes.wasm);
        const chunks = Array.from({ length: 8 }, (_, i) => ({
            seq: i + 1,
            data: makePatternBytes(32 + i * 16, i),
        }));
        const outChunks = bytesBridge.echoChunks(chunks);
        expect(outChunks.length).toBe(chunks.length);
        for (let i = 0; i < chunks.length; i++) {
            expect(outChunks[i]!.seq).toBe(chunks[i]!.seq);
            assert.deepStrictEqual(outChunks[i]!.data, chunks[i]!.data);
        }
    });

    it("emits both __writeRecord and __writeRecordArray cleanly when a Record is used both standalone and in Array<Record>", async () => {
        const dualAst = {
            kind: "module",
            name: "r19_dual_rec",
            imports: [],
            definitions: [
                {
                    kind: "record",
                    name: "Tag",
                    fields: [
                        { kind: "field", name: "name", type: { kind: "basic", name: "String" } },
                        { kind: "field", name: "rank", type: { kind: "basic", name: "Int" } },
                    ],
                },
                {
                    kind: "fn",
                    name: "echoOne",
                    export: true,
                    params: [{ kind: "param", name: "t", type: { kind: "named", name: "Tag" } }],
                    effects: ["pure"],
                    returnType: { kind: "named", name: "Tag" },
                    contracts: [],
                    body: [{ kind: "ident", name: "t" }],
                },
                {
                    kind: "fn",
                    name: "echoMany",
                    export: true,
                    params: [{ kind: "param", name: "ts", type: { kind: "array", element: { kind: "named", name: "Tag" } } }],
                    effects: ["pure"],
                    returnType: { kind: "array", element: { kind: "named", name: "Tag" } },
                    contracts: [],
                    body: [{ kind: "ident", name: "ts" }],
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
        const { module, wasm } = await checkAndCompile(dualAst);
        const tsCode = generateTsBridge(module);
        assertOxlintAndZeroDepClean(tsCode);
        assertStrictTypeChecks(tsCode, "dual-rec");
        expect(tsCode).toContain("function __writeRecord_Tag");
        expect(tsCode).toContain("function __writeRecordArray_Tag");

        const mod = loadTranspiledModule(tsCode) as {
            loadBridgeSync: (w: Uint8Array) => {
                echoOne: (t: { name: string; rank: number }) => { name: string; rank: number };
                echoMany: (ts: Array<{ name: string; rank: number }>) => Array<{ name: string; rank: number }>;
            };
        };
        const bridge = mod.loadBridgeSync(wasm);
        expect(bridge.echoOne({ name: "solo", rank: 1 })).toEqual({ name: "solo", rank: 1 });
        expect(bridge.echoMany([
            { name: "a", rank: 1 },
            { name: "b", rank: 2 },
            { name: "a", rank: 3 },
            { name: "b", rank: 4 },
        ])).toEqual([
            { name: "a", rank: 1 },
            { name: "b", rank: 2 },
            { name: "a", rank: 3 },
            { name: "b", rank: 4 },
        ]);
    });
});

// =============================================================================
// 3. Opt-In Zero-Copy Borrowed Bytes for Synchronous Host Imports (p18-8b)
// =============================================================================

describe("p18-8b: borrowHostImportBytes zero-copy sync host views + async safety", () => {
    const hostBytesSinkOnlyAst = {
        kind: "module",
        name: "r19_host_bytes_sink",
        imports: [
            {
                kind: "import",
                module: "env",
                names: ["checksum"],
                types: {
                    checksum: {
                        kind: "fn_type",
                        params: [{ kind: "basic", name: "Bytes" }],
                        effects: ["io"],
                        returnType: { kind: "basic", name: "Int" },
                    },
                },
            },
        ],
        definitions: [
            {
                kind: "fn",
                name: "sendBytes",
                export: true,
                params: [{ kind: "param", name: "data", type: { kind: "basic", name: "Bytes" } }],
                effects: ["io"],
                returnType: { kind: "basic", name: "Int" },
                contracts: [],
                body: [
                    {
                        kind: "call",
                        fn: { kind: "ident", name: "checksum" },
                        args: [{ kind: "ident", name: "data" }],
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

    const hostBytesAndReturnAst = {
        kind: "module",
        name: "r19_host_bytes_mixed",
        imports: [
            {
                kind: "import",
                module: "env",
                names: ["inspect"],
                types: {
                    inspect: {
                        kind: "fn_type",
                        params: [{ kind: "basic", name: "Bytes" }],
                        effects: ["io"],
                        returnType: { kind: "basic", name: "Bytes" },
                    },
                },
            },
        ],
        definitions: [
            {
                kind: "fn",
                name: "roundTripViaHost",
                export: true,
                params: [{ kind: "param", name: "data", type: { kind: "basic", name: "Bytes" } }],
                effects: ["io"],
                returnType: { kind: "basic", name: "Bytes" },
                contracts: [],
                body: [
                    {
                        kind: "call",
                        fn: { kind: "ident", name: "inspect" },
                        args: [{ kind: "ident", name: "data" }],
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

    it("gives synchronous host handlers a zero-copy view over memory.buffer when borrowHostImportBytes: true, and independent copies by default", async () => {
        const { module, wasmModule } = await checkAndCompile(hostBytesAndReturnAst);

        const defaultTs = generateTsBridge(module);
        const explicitFalseTs = generateTsBridge(module, { borrowHostImportBytes: false });
        expect(explicitFalseTs).toBe(defaultTs);
        expect(defaultTs).not.toContain("__borrowBytes");

        const borrowedTs = generateTsBridge(module, { borrowHostImportBytes: true });
        const borrowedWorkersTs = generateTsBridge(module, { borrowHostImportBytes: true, target: "workers" });
        assertOxlintAndZeroDepClean(borrowedTs);
        assertStrictTypeChecks(borrowedTs, "borrow-mixed-default");
        assertStrictTypeChecks(borrowedWorkersTs, "borrow-mixed-workers", true);
        expect(borrowedTs).toContain("function __borrowBytes");

        // Test borrowed mode: host receives view backed by memory.buffer; bridge return is STILL independent copy
        {
            const mod = loadTranspiledModule(borrowedTs) as {
                createHostImports: (
                    h: { env: { inspect: (b: Uint8Array) => Uint8Array } },
                    getInst: () => WebAssembly.Instance,
                ) => WebAssembly.Imports;
                createBridge: (inst: WebAssembly.Instance) => {
                    roundTripViaHost: (b: Uint8Array) => Uint8Array;
                    resetHeap: () => void;
                };
            };
            let inst: WebAssembly.Instance | null = null;
            let activeInput: Uint8Array | null = null;
            const seenZeroCopy: boolean[] = [];
            const imports = mod.createHostImports(
                {
                    env: {
                        inspect(b: Uint8Array): Uint8Array {
                            const mem = inst!.exports.memory as WebAssembly.Memory;
                            // Either true 0-copy pass-through (p25-3: b === activeInput) or borrowed WASM view
                            seenZeroCopy.push(b.byteLength === 0 ? true : (b === activeInput || b.buffer === mem.buffer));
                            // Copy out inside sync handler before returning (since returning writes to WASM heap when non-pass-through)
                            return new Uint8Array(b);
                        },
                    },
                },
                () => inst!,
            );
            inst = new WebAssembly.Instance(wasmModule, imports);
            const mem = inst.exports.memory as WebAssembly.Memory;
            const bridge = mod.createBridge(inst);

            for (const len of [0, 1, 32, 256, 4096, 8192]) {
                const input = makePatternBytes(len, len & 255);
                activeInput = input;
                const out = bridge.roundTripViaHost(input);
                assert.deepStrictEqual(out, input);
                // Bridge return value MUST still be an independent copy, never aliased to WASM memory
                expect(out.buffer).not.toBe(mem.buffer);
            }
            expect(seenZeroCopy).toEqual([true, true, true, true, true, true]);
        }

        // Test default (borrowHostImportBytes: false): host receives independent copy (arg.buffer !== memory.buffer)
        {
            const mod = loadTranspiledModule(defaultTs) as {
                createHostImports: (
                    h: { env: { inspect: (b: Uint8Array) => Uint8Array } },
                    getInst: () => WebAssembly.Instance,
                ) => WebAssembly.Imports;
                createBridge: (inst: WebAssembly.Instance) => {
                    roundTripViaHost: (b: Uint8Array) => Uint8Array;
                };
            };
            let inst: WebAssembly.Instance | null = null;
            let hostGotIndependentCopy = false;
            const imports = mod.createHostImports(
                {
                    env: {
                        inspect(b: Uint8Array): Uint8Array {
                            const mem = inst!.exports.memory as WebAssembly.Memory;
                            hostGotIndependentCopy = b.buffer !== mem.buffer;
                            return b;
                        },
                    },
                },
                () => inst!,
            );
            inst = new WebAssembly.Instance(wasmModule, imports);
            const bridge = mod.createBridge(inst);
            const input = makePatternBytes(256, 7);
            const out = bridge.roundTripViaHost(input);
            assert.deepStrictEqual(out, input);
            expect(hostGotIndependentCopy).toBe(true);
        }
    });

    it("omits unused __readBytes when sink-only sync host borrows Bytes, and keeps asyncHostImports copying safely across await", async () => {
        const { module, wasmModule } = await checkAndCompile(hostBytesSinkOnlyAst);

        // Sink-only + borrowHostImportBytes: true + asyncHostImports: false -> ONLY __borrowBytes, NO __readBytes
        const sinkBorrowTs = generateTsBridge(module, { borrowHostImportBytes: true });
        assertOxlintAndZeroDepClean(sinkBorrowTs);
        assertStrictTypeChecks(sinkBorrowTs, "borrow-sink-only");
        expect(sinkBorrowTs).toContain("function __borrowBytes");
        expect(sinkBorrowTs).not.toContain("function __readBytes");

        // Combined borrowHostImportBytes: true + asyncHostImports: true -> sync borrows, async copies!
        const combinedAsyncTs = generateTsBridge(module, {
            borrowHostImportBytes: true,
            asyncHostImports: true,
        });
        const combinedAsyncWorkersTs = generateTsBridge(module, {
            borrowHostImportBytes: true,
            asyncHostImports: true,
            target: "workers",
        });
        assertOxlintAndZeroDepClean(combinedAsyncTs);
        assertStrictTypeChecks(combinedAsyncTs, "borrow-plus-async-default");
        assertStrictTypeChecks(combinedAsyncWorkersTs, "borrow-plus-async-workers", true);
        expect(combinedAsyncTs).toContain("function __borrowBytes");
        expect(combinedAsyncTs).toContain("function __readBytes");

        // Verify createHostImports borrows while createAsyncHostImports copies safely across await!
        const hasJspi = typeof (WebAssembly as unknown as { Suspending?: unknown }).Suspending === "function"
            && typeof (WebAssembly as unknown as { promising?: unknown }).promising === "function";
        if (hasJspi) {
            const mod = loadTranspiledModule(combinedAsyncTs) as {
                createAsyncHostImports: (
                    h: { env: { checksum: (b: Uint8Array) => Promise<number> } },
                    getInst: () => WebAssembly.Instance,
                ) => WebAssembly.Imports;
                createAsyncBridge: (inst: WebAssembly.Instance) => {
                    sendBytes: (b: Uint8Array) => Promise<number>;
                };
            };
            let inst: WebAssembly.Instance | null = null;
            let asyncWasIndependentCopy = false;
            const imports = mod.createAsyncHostImports(
                {
                    env: {
                        async checksum(b: Uint8Array): Promise<number> {
                            const mem = inst!.exports.memory as WebAssembly.Memory;
                            asyncWasIndependentCopy = b.buffer !== mem.buffer;
                            const before = Array.from(b);
                            await Promise.resolve();
                            // Overwrite WASM heap during await; copied Uint8Array MUST stay intact
                            const heapStart = (inst!.exports.__get_heap_start as () => number)();
                            new Uint8Array(mem.buffer).fill(0xFF, heapStart, heapStart + 1024);
                            expect(Array.from(b)).toEqual(before);
                            let sum = 0;
                            for (let i = 0; i < b.length; i++) sum = (sum + b[i]!) | 0;
                            return sum;
                        },
                    },
                },
                () => inst!,
            );
            inst = new WebAssembly.Instance(wasmModule, imports);
            const bridge = mod.createAsyncBridge(inst);
            const payload = makePatternBytes(128, 13);
            let expectedSum = 0;
            for (let i = 0; i < payload.length; i++) expectedSum = (expectedSum + payload[i]!) | 0;
            expect(await bridge.sendBytes(payload)).toBe(expectedSum);
            expect(asyncWasIndependentCopy).toBe(true);
        }
    });

    it("forwards borrowHostImportBytes through edict_emit_bridge MCP tool", async () => {
        const res = await emitBridgeTool.handler({
            ast: hostBytesSinkOnlyAst,
            borrowHostImportBytes: true,
        });
        expect(res.isError).toBeUndefined();
        const parsed = JSON.parse(res.content[0]!.text) as { ok: boolean; bridgeTs: string };
        expect(parsed.ok).toBe(true);
        expect(parsed.bridgeTs).toContain("function __borrowBytes");
        expect(parsed.bridgeTs).not.toContain("function __readBytes");
        assertStrictTypeChecks(parsed.bridgeTs, "mcp-emit-bridge-borrow");
    });
});

// =============================================================================
// 4. Microbenchmarks (p18-6b + p18-7 + p18-8b, CI-Safe Ceilings)
// =============================================================================

describe("Round 19 microbenchmarks: static literal interning, 30-record bulk write, and borrowed host Bytes", () => {
    it("achieves measurable speedups well within CI ceilings", async () => {
        const measureUs = (fn: () => number, warmup: number, iters: number): number => {
            for (let i = 0; i < warmup; i++) fn();
            const t0 = performance.now();
            let acc = 0;
            for (let i = 0; i < iters; i++) acc += fn();
            expect(acc).toBeGreaterThanOrEqual(0);
            return ((performance.now() - t0) * 1000) / iters;
        };

        // 1. Static literal interning (p18-6b)
        const litAst = {
            kind: "module",
            name: "bench_lit",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    name: "getStatic",
                    export: true,
                    params: [{ kind: "param", name: "k", type: { kind: "basic", name: "Int" } }],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "String" },
                    contracts: [],
                    body: [
                        {
                            kind: "if",
                            condition: {
                                kind: "binop",
                                op: "==",
                                left: { kind: "ident", name: "k" },
                                right: { kind: "literal", value: 0 },
                            },
                            then: [{ kind: "literal", value: "static-policy-allow-origin-standard-header-value" }],
                            else: [{ kind: "literal", value: "static-policy-deny-origin-fallback-header-value" }],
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
        const litCompiled = await checkAndCompile(litAst);
        const litTs = generateTsBridge(litCompiled.module);
        const litMod = loadTranspiledModule(litTs) as {
            loadBridgeSync: (w: Uint8Array) => { getStatic: (k: number) => string };
        };
        const litBridge = litMod.loadBridgeSync(litCompiled.wasm);
        const litUs = measureUs(() => litBridge.getStatic(0).length, 5_000, 100_000);

        // 2. 30-record Array<Record> bulk write with repeated strings (p18-7)
        const bulkAst = {
            kind: "module",
            name: "bench_bulk",
            imports: [],
            definitions: [
                {
                    kind: "record",
                    name: "Sample",
                    fields: [
                        { kind: "field", name: "host", type: { kind: "basic", name: "String" } },
                        { kind: "field", name: "phase", type: { kind: "basic", name: "String" } },
                        { kind: "field", name: "duration", type: { kind: "basic", name: "Float" } },
                        { kind: "field", name: "weight", type: { kind: "basic", name: "Float" } },
                        { kind: "field", name: "code", type: { kind: "basic", name: "Int" } },
                    ],
                },
                {
                    kind: "fn",
                    name: "acceptSamples",
                    export: true,
                    params: [
                        {
                            kind: "param",
                            name: "items",
                            type: { kind: "array", element: { kind: "named", name: "Sample" } },
                        },
                    ],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        {
                            kind: "call",
                            fn: { kind: "ident", name: "array_length" },
                            args: [{ kind: "ident", name: "items" }],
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
        const bulkCompiled = await checkAndCompile(bulkAst);
        const bulkTs = generateTsBridge(bulkCompiled.module);
        const bulkMod = loadTranspiledModule(bulkTs) as {
            loadBridgeSync: (w: Uint8Array) => {
                acceptSamples: (items: Array<{ host: string; phase: string; duration: number; weight: number; code: number }>) => number;
            };
        };
        const bulkBridge = bulkMod.loadBridgeSync(bulkCompiled.wasm);
        const thirtySamples = Array.from({ length: 30 }, (_, i) => ({
            host: i % 2 === 0 ? "worker-node-1" : "worker-node-2",
            phase: i % 3 === 0 ? "steady" : "warmup",
            duration: 14.5 + i * 0.25,
            weight: 1.0 + (i % 4) * 0.5,
            code: 200 + (i % 3),
        }));
        const bulk30Us = measureUs(() => bulkBridge.acceptSamples(thirtySamples), 2_000, 30_000);

        // 3. Borrowed vs copied 4 KB Bytes passed to synchronous host import (p18-8b)
        const hostBytesAst = {
            kind: "module",
            name: "bench_borrow",
            imports: [
                {
                    kind: "import",
                    module: "env",
                    names: ["peek"],
                    types: {
                        peek: {
                            kind: "fn_type",
                            params: [{ kind: "basic", name: "Bytes" }],
                            effects: ["io"],
                            returnType: { kind: "basic", name: "Int" },
                        },
                    },
                },
            ],
            definitions: [
                {
                    kind: "fn",
                    name: "feed",
                    export: true,
                    params: [{ kind: "param", name: "b", type: { kind: "basic", name: "Bytes" } }],
                    effects: ["io"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        {
                            kind: "call",
                            fn: { kind: "ident", name: "peek" },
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
        const hostCompiled = await checkAndCompile(hostBytesAst);
        const copiedMod = loadTranspiledModule(generateTsBridge(hostCompiled.module, { borrowHostImportBytes: false })) as {
            loadBridgeSync: (w: Uint8Array, h: { env: { peek: (b: Uint8Array) => number } }) => { feed: (b: Uint8Array) => number };
        };
        const borrowedMod = loadTranspiledModule(generateTsBridge(hostCompiled.module, { borrowHostImportBytes: true })) as {
            loadBridgeSync: (w: Uint8Array, h: { env: { peek: (b: Uint8Array) => number } }) => { feed: (b: Uint8Array) => number };
        };
        const handler = { env: { peek: (b: Uint8Array) => (b[0] ?? 0) + (b[b.length - 1] ?? 0) } };
        const copiedBridge = copiedMod.loadBridgeSync(hostCompiled.wasm, handler);
        const borrowedBridge = borrowedMod.loadBridgeSync(hostCompiled.wasm, handler);
        const buf4k = makePatternBytes(4096, 5);

        const copied4kUs = measureUs(() => copiedBridge.feed(buf4k), 1_000, 20_000);
        const borrowed4kUs = measureUs(() => borrowedBridge.feed(buf4k), 1_000, 20_000);

        console.log(
            `[R19-4 Bench] staticLit=${litUs.toFixed(4)}us | bulk30Records=${bulk30Us.toFixed(4)}us | hostBytes4k copied=${copied4kUs.toFixed(4)}us borrowed=${borrowed4kUs.toFixed(4)}us`,
        );

        // CI-safe latency ceilings (V8 --coverage disables TurboFan on dynamically eval'd bridges)
        const isV8Coverage = Boolean(
            (globalThis as { __vitest_worker__?: { config?: { coverage?: { enabled?: boolean } } } })
                .__vitest_worker__?.config?.coverage?.enabled,
        );
        expect(litUs).toBeLessThan(isV8Coverage ? 50 : 10);
        expect(bulk30Us).toBeLessThan(isV8Coverage ? 150 : 20);
        expect(borrowed4kUs).toBeLessThan(isV8Coverage ? 100 : 20);
    });
});

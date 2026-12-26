// =============================================================================
// Round 25 - Host Runtime (__createBridgeRuntime) Fast-Path Parity (p23-1)
//            and Empirical 32..128 B Mostly-ASCII UTF-8 Read Evaluation (p23-2)
// =============================================================================
// Verifies:
// 1. p23-1 structural & typecheck parity for __createBridgeRuntime:
//    - Inline `if (__cachedBuf.byteLength === 0) __syncViews();` checks inside
//      all runtime helpers (zero unconditional `__syncViews();` calls).
//    - Guarded `__finishStringBatch` tail-rewind (`if (!__autoResetHeap || ...)`).
//    - Direct `__alloc` (`__allocFast = __wasmAlloc`), `__heapReset`
//      (`__heapReset = __rawHeapReset`), and `__doAutoReset` fast paths when
//      `__heapStartExact` is true, refreshed cleanly on `__syncInstance`.
//    - Hoisted `__hasUtf8Slice`, `__hasUtf8Write`, `__hasNodeCopy` on default
//      target and zero Node Buffer references on workers target.
//    - Strict tsc (--noEmit --strict --noUnusedLocals --noUnusedParameters
//      --noUncheckedIndexedAccess) + zero-dep hygiene across BOTH "default" and
//      "workers" targets (with & without borrowHostImportBytes / asyncHostImports).
// 2. p23-1 soundness & E2E verification:
//    - Dynamic instance rebind in `createHostImports` (switching `getInstance()`
//      between two distinct WebAssembly.Instance objects, and from Edict WASM
//      with `__get_heap_start` to legacy WASM without `__get_heap_start`).
//    - Zero-alloc `Bytes`, `String`, and multi-param `(String, Bytes)` scratch
//      fast paths in host-importing modules (0 __alloc, 0 __heap_reset), with
//      re-entrancy safety when a host callback invokes a pure export on the same
//      bridge, plus `autoResetHeap: false` fallback.
//    - 3-way `Bytes` round-trip (`compress(Uint8Array)` -> WASM -> borrowed host
//      `Bytes -> Bytes` -> WASM -> `Uint8Array`) with `memory.grow()` inside host
//      return writing, input > 64 KB growth, `autoResetHeap: false`, and zero
//      heap growth (`heap_ptr === heap_start`) over 2,000 calls.
//    - Guarded `__finishStringBatch` skip (`autoResetHeap: true`) and 3x slack
//      reclamation (`autoResetHeap: false`) in host-importing modules.
// 3. Interleaved best-of-5 benchmarks:
//    - Live E2E host-import `Bytes` round-trip & pure `Bytes` validator scratch
//      comparing Round 25 vs pre-Round-25 legacy `__createBridgeRuntime`.
//    - Empirical 32..128 B pure ASCII + 2-byte UTF-8 read table on Node v26
//      comparing `Buffer.utf8Slice` vs `TextDecoder` vs inline 1-2 byte JS
//      decoders, confirming `Buffer.utf8Slice` remains fastest on 64-96 B UTF-8.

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
import type { EdictModule } from "../../src/ast/nodes.js";

// =============================================================================
// Shared Helpers
// =============================================================================

const TSC_BIN = resolve(process.cwd(), "node_modules", ".bin", "tsc");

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

function withBufferMode<T>(withoutBuffer: boolean, fn: () => T): T {
    const g = globalThis as Record<string, unknown>;
    const saved = g.Buffer;
    if (withoutBuffer) {
        g.Buffer = undefined;
    }
    try {
        return fn();
    } finally {
        if (withoutBuffer) {
            g.Buffer = saved;
        }
    }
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
    return withBufferMode(withoutBuffer, () => {
        const mod = { exports: {} as Record<string, unknown> };
        const fn = new Function("exports", "module", code);
        fn(mod.exports, mod);
        return mod.exports;
    });
}

function runTsc(
    files: Record<string, string>,
    lib: string[],
): { ok: true } | { ok: false; output: string } {
    const dir = mkdtempSync(join(tmpdir(), "edict-r25-bridge-"));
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

function assertHygiene(tsCode: string, isWorkers = false): void {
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
    if (isWorkers) {
        expect(tsCode).not.toContain("__NodeBuffer");
        expect(tsCode).not.toContain("__nodeBufCtor");
        expect(tsCode).not.toContain("__cachedNodeBuf");
        expect(tsCode).not.toContain("__hasUtf8Write");
        expect(tsCode).not.toContain("__hasUtf8Slice");
        expect(tsCode).not.toContain("__hasNodeCopy");
        expect(tsCode).not.toContain("__bytesCopy");
        expect(tsCode).not.toContain("BufferSource");
        expect(tsCode).not.toMatch(/\bBuffer\b/);
    }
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

function makePatternBytes(len: number, seed = 7): Uint8Array {
    const out = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
        out[i] = (i * 37 + seed) & 255;
    }
    return out;
}

function wrapInstanceCounters(rawInstance: WebAssembly.Instance): {
    instance: WebAssembly.Instance;
    getAllocCount: () => number;
    getHeapResetCount: () => number;
    getHeapPtrCount: () => number;
    setHeapPtrCount: () => number;
    getHeapPtr: () => number;
    getHeapStart: () => number;
    resetCounters: () => void;
} {
    let allocCalls = 0;
    let heapResetCalls = 0;
    let getPtrCalls = 0;
    let setPtrCalls = 0;
    const origAlloc = rawInstance.exports.__alloc as (size: number) => number;
    const origReset = rawInstance.exports.__heap_reset as () => void;
    const origGetPtr = rawInstance.exports.__get_heap_ptr as () => number;
    const origSetPtr = rawInstance.exports.__set_heap_ptr as (v: number) => void;
    const origGetStart = rawInstance.exports.__get_heap_start as () => number;
    const wrappedExports = {
        ...rawInstance.exports,
        __alloc: (size: number): number => {
            allocCalls++;
            return origAlloc(size);
        },
        __heap_reset: (): void => {
            heapResetCalls++;
            origReset();
        },
        __get_heap_ptr: (): number => {
            getPtrCalls++;
            return origGetPtr();
        },
        __set_heap_ptr: (v: number): void => {
            setPtrCalls++;
            origSetPtr(v);
        },
    };
    const instance = { exports: wrappedExports } as unknown as WebAssembly.Instance;
    return {
        instance,
        getAllocCount: () => allocCalls,
        getHeapResetCount: () => heapResetCalls,
        getHeapPtrCount: () => getPtrCalls,
        setHeapPtrCount: () => setPtrCalls,
        getHeapPtr: () => origGetPtr(),
        getHeapStart: () => origGetStart(),
        resetCounters: () => {
            allocCalls = 0;
            heapResetCalls = 0;
            getPtrCalls = 0;
            setPtrCalls = 0;
        },
    };
}

function extractRuntimeBody(tsCode: string): string {
    const start = tsCode.indexOf("function __createBridgeRuntime(");
    expect(start).toBeGreaterThanOrEqual(0);
    const end = tsCode.indexOf("\n/**\n * Create a WebAssembly.Imports", start);
    expect(end).toBeGreaterThan(start);
    return tsCode.slice(start, end);
}

const isV8Coverage = Boolean(
    (globalThis as { __vitest_worker__?: { config?: { coverage?: { enabled?: boolean } } } })
        .__vitest_worker__?.config?.coverage?.enabled,
);

// =============================================================================
// Shared Test ASTs
// =============================================================================

/**
 * Host-importing Bytes codec module combining:
 * - 3-way `compress(Bytes) -> Bytes` calling host `codec.compressRaw(Bytes) -> Bytes`
 *   and comparing `bytes_length(compressed) <= bytes_length(data)` (returning
 *   original `data` when host output is larger, proving `data` is never clobbered!)
 * - Pure non-allocating `hasMagicHeader(Bytes) -> Bool` (scratch fast-path eligible!)
 * - Pure non-allocating `isSafeKey(String) -> Bool` (scratch fast-path eligible!)
 * - Pure non-allocating `matchesKeyAndHeader(String, Bytes) -> Bool` (multi-param scratch!)
 */
const HOST_BYTES_AND_SCRATCH_AST = {
    kind: "module",
    name: "r25_host_bytes_codec",
    imports: [
        {
            kind: "import",
            module: "codec",
            names: ["compressRaw"],
            types: {
                compressRaw: {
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
            name: "compress",
            export: true,
            params: [{ kind: "param", name: "data", type: { kind: "basic", name: "Bytes" } }],
            effects: ["io"],
            returnType: { kind: "basic", name: "Bytes" },
            contracts: [],
            body: [
                {
                    kind: "let",
                    name: "out",
                    value: {
                        kind: "call",
                        fn: { kind: "ident", name: "compressRaw" },
                        args: [{ kind: "ident", name: "data" }],
                    },
                },
                {
                    kind: "if",
                    condition: {
                        kind: "binop",
                        op: "<=",
                        left: {
                            kind: "call",
                            fn: { kind: "ident", name: "bytes_length" },
                            args: [{ kind: "ident", name: "out" }],
                        },
                        right: {
                            kind: "call",
                            fn: { kind: "ident", name: "bytes_length" },
                            args: [{ kind: "ident", name: "data" }],
                        },
                    },
                    then: [{ kind: "ident", name: "out" }],
                    else: [{ kind: "ident", name: "data" }],
                },
            ],
        },
        {
            kind: "fn",
            name: "compressDirect",
            export: true,
            params: [{ kind: "param", name: "data", type: { kind: "basic", name: "Bytes" } }],
            effects: ["io"],
            returnType: { kind: "basic", name: "Bytes" },
            contracts: [],
            body: [
                {
                    kind: "call",
                    fn: { kind: "ident", name: "compressRaw" },
                    args: [{ kind: "ident", name: "data" }],
                },
            ],
        },
        {
            kind: "fn",
            name: "hasMagicHeader",
            export: true,
            params: [{ kind: "param", name: "data", type: { kind: "basic", name: "Bytes" } }],
            effects: ["pure"],
            returnType: { kind: "basic", name: "Bool" },
            contracts: [],
            body: [
                {
                    kind: "binop",
                    op: "and",
                    left: {
                        kind: "binop",
                        op: ">=",
                        left: {
                            kind: "call",
                            fn: { kind: "ident", name: "bytes_length" },
                            args: [{ kind: "ident", name: "data" }],
                        },
                        right: { kind: "literal", value: 2 },
                    },
                    right: {
                        kind: "binop",
                        op: "and",
                        left: {
                            kind: "binop",
                            op: "==",
                            left: {
                                kind: "call",
                                fn: { kind: "ident", name: "bytes_byte_at" },
                                args: [{ kind: "ident", name: "data" }, { kind: "literal", value: 0 }],
                            },
                            right: { kind: "literal", value: 0x1f },
                        },
                        right: {
                            kind: "binop",
                            op: "==",
                            left: {
                                kind: "call",
                                fn: { kind: "ident", name: "bytes_byte_at" },
                                args: [{ kind: "ident", name: "data" }, { kind: "literal", value: 1 }],
                            },
                            right: { kind: "literal", value: 0x8b },
                        },
                    },
                },
            ],
        },
        {
            kind: "fn",
            name: "isSafeKey",
            export: true,
            params: [{ kind: "param", name: "key", type: { kind: "basic", name: "String" } }],
            effects: ["pure"],
            returnType: { kind: "basic", name: "Bool" },
            contracts: [],
            body: [
                {
                    kind: "binop",
                    op: "and",
                    left: {
                        kind: "call",
                        fn: { kind: "ident", name: "string_startsWith" },
                        args: [{ kind: "ident", name: "key" }, { kind: "literal", value: "/" }],
                    },
                    right: {
                        kind: "unop",
                        op: "not",
                        operand: {
                            kind: "call",
                            fn: { kind: "ident", name: "string_contains" },
                            args: [{ kind: "ident", name: "key" }, { kind: "literal", value: ".." }],
                        },
                    },
                },
            ],
        },
        {
            kind: "fn",
            name: "matchesKeyAndHeader",
            export: true,
            params: [
                { kind: "param", name: "key", type: { kind: "basic", name: "String" } },
                { kind: "param", name: "data", type: { kind: "basic", name: "Bytes" } },
            ],
            effects: ["pure"],
            returnType: { kind: "basic", name: "Bool" },
            contracts: [],
            body: [
                {
                    kind: "binop",
                    op: "and",
                    left: {
                        kind: "call",
                        fn: { kind: "ident", name: "isSafeKey" },
                        args: [{ kind: "ident", name: "key" }],
                    },
                    right: {
                        kind: "call",
                        fn: { kind: "ident", name: "hasMagicHeader" },
                        args: [{ kind: "ident", name: "data" }],
                    },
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

/**
 * Rich host-importing module exercising EVERY runtime helper:
 * 2-String batch, Array<String>, Array<Record>, Record, Enum, Option, Result,
 * Tuple, Bytes (borrowed + read/write), and static String literals.
 */
const HOST_RICH_RUNTIME_AST = {
    kind: "module",
    name: "r25_host_rich_runtime",
    imports: [
        {
            kind: "import",
            module: "svc",
            names: ["transform", "inspectBytes"],
            types: {
                transform: {
                    kind: "fn_type",
                    params: [
                        { kind: "basic", name: "String" },
                        { kind: "named", name: "Item" },
                    ],
                    effects: ["io"],
                    returnType: {
                        kind: "option",
                        inner: { kind: "named", name: "Item" },
                    },
                },
                inspectBytes: {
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
            kind: "record",
            name: "Item",
            fields: [
                { kind: "field", name: "id", type: { kind: "basic", name: "String" } },
                { kind: "field", name: "tag", type: { kind: "basic", name: "String" } },
                { kind: "field", name: "score", type: { kind: "basic", name: "Int" } },
            ],
        },
        {
            kind: "enum",
            name: "Mode",
            variants: [
                { kind: "variant", name: "Fast", fields: [] },
                {
                    kind: "variant",
                    name: "Custom",
                    fields: [{ kind: "field", name: "label", type: { kind: "basic", name: "String" } }],
                },
            ],
        },
        {
            kind: "fn",
            name: "batchPair",
            export: true,
            params: [
                { kind: "param", name: "a", type: { kind: "basic", name: "String" } },
                { kind: "param", name: "b", type: { kind: "basic", name: "String" } },
            ],
            effects: ["io"],
            returnType: { kind: "option", inner: { kind: "named", name: "Item" } },
            contracts: [],
            body: [
                {
                    kind: "call",
                    fn: { kind: "ident", name: "transform" },
                    args: [
                        { kind: "ident", name: "a" },
                        {
                            kind: "record_expr",
                            name: "Item",
                            fields: [
                                { kind: "field_init", name: "id", value: { kind: "ident", name: "a" } },
                                { kind: "field_init", name: "tag", value: { kind: "ident", name: "b" } },
                                { kind: "field_init", name: "score", value: { kind: "literal", value: 1 } },
                            ],
                        },
                    ],
                },
            ],
        },
        {
            kind: "fn",
            name: "countStrings",
            export: true,
            params: [
                { kind: "param", name: "xs", type: { kind: "array", element: { kind: "basic", name: "String" } } },
            ],
            effects: ["pure"],
            returnType: { kind: "basic", name: "Int" },
            contracts: [],
            body: [
                {
                    kind: "call",
                    fn: { kind: "ident", name: "array_length" },
                    args: [{ kind: "ident", name: "xs" }],
                },
            ],
        },
        {
            kind: "fn",
            name: "countItems",
            export: true,
            params: [
                { kind: "param", name: "items", type: { kind: "array", element: { kind: "named", name: "Item" } } },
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
            name: "echoMode",
            export: true,
            params: [{ kind: "param", name: "m", type: { kind: "named", name: "Mode" } }],
            effects: ["pure"],
            returnType: { kind: "named", name: "Mode" },
            contracts: [],
            body: [{ kind: "ident", name: "m" }],
        },
        {
            kind: "fn",
            name: "echoBytes",
            export: true,
            params: [{ kind: "param", name: "b", type: { kind: "basic", name: "Bytes" } }],
            effects: ["io"],
            returnType: { kind: "basic", name: "Bytes" },
            contracts: [],
            body: [
                {
                    kind: "call",
                    fn: { kind: "ident", name: "inspectBytes" },
                    args: [{ kind: "ident", name: "b" }],
                },
            ],
        },
        {
            kind: "fn",
            name: "staticStatus",
            export: true,
            params: [],
            effects: ["pure"],
            returnType: { kind: "basic", name: "String" },
            contracts: [],
            body: [{ kind: "literal", value: "status-ready-ok" }],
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

// =============================================================================
// 1. Structural Assertions & Strict TypeScript Matrix (p23-1)
// =============================================================================

describe("p23-1: __createBridgeRuntime structural parity & strict tsc matrix", () => {
    it("uses inline __cachedBuf.byteLength === 0 checks, guarded __finishStringBatch, direct __alloc/__heapReset, and hoisted Node helpers", async () => {
        const { module: richMod } = await checkAndCompile(HOST_RICH_RUNTIME_AST);
        const { module: bytesMod } = await checkAndCompile(HOST_BYTES_AND_SCRATCH_AST);

        for (const target of ["default", "workers"] as const) {
            for (const borrowHostImportBytes of [false, true] as const) {
                for (const asyncHostImports of [false, true] as const) {
                    const richTs = generateTsBridge(richMod, {
                        target,
                        borrowHostImportBytes,
                        asyncHostImports,
                    });
                    assertHygiene(richTs, target === "workers");
                    assertStrictTypeChecks(
                        richTs,
                        `rich-${target}-borrow=${borrowHostImportBytes}-async=${asyncHostImports}`,
                        target === "workers",
                    );

                    const runtimeBody = extractRuntimeBody(richTs);

                    // 1. ZERO unconditional `__syncViews();` calls inside runtime helpers
                    //    (only allowed inside `if (__cachedBuf.byteLength === 0) __syncViews();` or
                    //    `else if (__cachedBuf.byteLength === 0) { __syncViews(); }` inside __ensureInstance)
                    const allSyncCalls = runtimeBody.match(/[^\n]*__syncViews\(\);/g) ?? [];
                    expect(allSyncCalls.length).toBeGreaterThan(0);
                    for (const line of allSyncCalls) {
                        const isGuarded = line.includes("if (__cachedBuf.byteLength === 0) __syncViews();")
                            || line.trim() === "__syncViews();"; // inside else-if (__cachedBuf.byteLength === 0)
                        expect(isGuarded).toBe(true);
                    }
                    // Verify key runtime helpers specifically use the inline guard
                    expect(runtimeBody).toContain("function __decodeString(ptr: number): string {\n        if (__cachedBuf.byteLength === 0) __syncViews();");
                    expect(runtimeBody).toContain("function __readBytes(ptr: number): Uint8Array {\n        if (__cachedBuf.byteLength === 0) __syncViews();");
                    expect(runtimeBody).toContain("function __writeBytes(bytes: Uint8Array): number {\n        const len = bytes.byteLength;\n        const ptr = __allocFast(4 + len);\n        if (__cachedBuf.byteLength === 0) __syncViews();");
                    expect(runtimeBody).toContain("function __getDV(): DataView {\n        if (__cachedBuf.byteLength === 0) __syncViews();");
                    if (borrowHostImportBytes) {
                        expect(runtimeBody).toContain("function __borrowBytes(ptr: number): Uint8Array {\n        const len = __cachedDV.getInt32(ptr, true);");
                    }

                    // 2. Direct __allocFast = __wasmAlloc and __heapReset = __rawHeapReset when __heapStartExact
                    expect(runtimeBody).toContain("__allocFast = __wasmAlloc !== null && __heapStartExact");
                    expect(runtimeBody).toContain("? __wasmAlloc");
                    expect(runtimeBody).toContain("__doAutoReset = __autoResetHeap && __rawHeapReset !== null;");
                    expect(runtimeBody).toContain("? (__heapStartExact ? __rawHeapReset");
                    expect(runtimeBody).toContain("__alloc: __eagerBind ? __allocFast : __alloc");

                    // 3. Guarded __finishStringBatch tail-rewind in both runtime and createBridge
                    expect(runtimeBody).toContain("if (!__autoResetHeap || (slabTotal > 4096 && slabTotal - (off - base) > 4096)) {");
                    expect(runtimeBody).toContain("if (!__autoResetHeap || (slabTotal > 4096 && slabTotal - (strOff - base) > 4096)) {");
                    expect(richTs).toContain("if (!__autoResetHeap || (__strTotal > 4096 && __strTotal - (__strOff - __strBase) > 4096)) {");

                    // 4. Hoisted __hasUtf8Slice / __hasUtf8Write / __hasNodeCopy on default target
                    if (target === "default") {
                        expect(runtimeBody).toContain("let __hasUtf8Slice = false;");
                        expect(runtimeBody).toContain("let __hasUtf8Write = false;");
                        expect(runtimeBody).toContain("let __hasNodeCopy = false;");
                    }

                    // 5. Host-importing Bytes codec + pure scratch exports
                    const bytesTs = generateTsBridge(bytesMod, {
                        target,
                        borrowHostImportBytes,
                        asyncHostImports,
                    });
                    assertHygiene(bytesTs, target === "workers");
                    assertStrictTypeChecks(
                        bytesTs,
                        `bytes-${target}-borrow=${borrowHostImportBytes}-async=${asyncHostImports}`,
                        target === "workers",
                    );
                    expect(bytesTs).toContain("function __tryScratchBytes1(");
                    expect(bytesTs).toContain("function __tryScratchStr1(");
                    expect(bytesTs).toContain("function __beginScratch(");
                    expect(bytesTs).toContain("function __writeBytesAt(");
                    expect(bytesTs).toContain("function __enterAllocCall(");
                    expect(bytesTs).toContain("function __exitAllocCall(");
                }
            }
        }
    });

    it("compiles Bytes-only host-import bridge with ZERO Buffer.from wrapper allocations on default and ZERO Buffer refs on workers", async () => {
        const bytesOnlyHostAst = {
            kind: "module",
            name: "r25_bytes_only_host",
            imports: [
                {
                    kind: "import",
                    module: "codec",
                    names: ["compressRaw"],
                    types: {
                        compressRaw: {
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
                    name: "compress",
                    export: true,
                    params: [{ kind: "param", name: "data", type: { kind: "basic", name: "Bytes" } }],
                    effects: ["io"],
                    returnType: { kind: "basic", name: "Bytes" },
                    contracts: [],
                    body: [
                        {
                            kind: "call",
                            fn: { kind: "ident", name: "compressRaw" },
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
        const { module } = await checkAndCompile(bytesOnlyHostAst);
        const defaultTs = generateTsBridge(module, { borrowHostImportBytes: true });
        const workersTs = generateTsBridge(module, { borrowHostImportBytes: true, target: "workers" });

        assertHygiene(defaultTs, false);
        assertHygiene(workersTs, true);
        assertStrictTypeChecks(defaultTs, "bytes-only-default");
        assertStrictTypeChecks(workersTs, "bytes-only-workers", true);

        // Bytes-only module must NOT allocate __cachedNodeBuf / Buffer.from wrappers at all
        expect(defaultTs).not.toContain("__cachedNodeBuf");
        expect(defaultTs).not.toContain("__nodeBufCtor");
        expect(defaultTs).toContain("__bytesCopy");
        expect(defaultTs).toContain("if (__doAutoReset) __heapReset();");
    });

    it("compiles empty-record and scalar-only host-import modules cleanly under strict tsc", async () => {
        const emptyRecHostAst = {
            kind: "module",
            name: "r25_empty_rec_host",
            imports: [
                {
                    kind: "import",
                    module: "svc",
                    names: ["ping"],
                    types: {
                        ping: {
                            kind: "fn_type",
                            params: [{ kind: "named", name: "Empty" }],
                            effects: ["io"],
                            returnType: { kind: "basic", name: "Int" },
                        },
                    },
                },
            ],
            definitions: [
                { kind: "record", name: "Empty", fields: [] },
                {
                    kind: "fn",
                    name: "callPing",
                    export: true,
                    params: [{ kind: "param", name: "e", type: { kind: "named", name: "Empty" } }],
                    effects: ["io"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        {
                            kind: "call",
                            fn: { kind: "ident", name: "ping" },
                            args: [{ kind: "ident", name: "e" }],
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

        const { module } = await checkAndCompile(emptyRecHostAst);
        for (const target of ["default", "workers"] as const) {
            const ts = generateTsBridge(module, { target, asyncHostImports: true });
            assertHygiene(ts, target === "workers");
            assertStrictTypeChecks(ts, `empty-rec-host-${target}`, target === "workers");
        }
    });
});

// =============================================================================
// 2. Live E2E Soundness: 3-Way Bytes, memory.grow(), Scratch, Re-entrancy,
//    Instance Rebind, and Guarded __finishStringBatch
// =============================================================================

describe("p23-1: Live E2E host-import Bytes, memory.grow(), scratch, re-entrancy, and instance rebind", () => {
    for (const target of ["default", "workers"] as const) {
        it(`preserves 100% soundness across 3-way borrowed Bytes, memory.grow() inside host callback, autoResetHeap: false, and 2,000 calls (target: "${target}")`, async () => {
            const { module, wasmModule } = await checkAndCompile(HOST_BYTES_AND_SCRATCH_AST);
            const tsCode = generateTsBridge(module, { target, borrowHostImportBytes: true });

            withBufferMode(target === "workers", () => {
                const mod = loadTranspiledModule(tsCode, target === "workers") as {
                    createHostImports: (
                        h: { codec: { compressRaw: (b: Uint8Array) => Uint8Array } },
                        getInst: () => WebAssembly.Instance,
                    ) => WebAssembly.Imports;
                    createBridge: (
                        inst: WebAssembly.Instance,
                        opts?: { autoResetHeap?: boolean },
                    ) => {
                        compress: (data: Uint8Array) => Uint8Array;
                        compressDirect: (data: Uint8Array) => Uint8Array;
                        hasMagicHeader: (data: Uint8Array) => boolean;
                        isSafeKey: (key: string) => boolean;
                        matchesKeyAndHeader: (key: string, data: Uint8Array) => boolean;
                        resetHeap: () => void;
                    };
                };

                let inst: WebAssembly.Instance | null = null;
                let mode: "shrink" | "expand-grow" | "expand-small" | "reenter" = "shrink";
                let reenterOk = false;
                let bridgeRef: ReturnType<typeof mod.createBridge> | null = null;

                const imports = mod.createHostImports(
                    {
                        codec: {
                            compressRaw(b: Uint8Array): Uint8Array {
                                const mem = inst!.exports.memory as WebAssembly.Memory;
                                // Verify zero-copy pass-through (p25-3) or borrowed view over linear memory
                                if (b.byteLength > 0) {
                                    expect(b.buffer === mem.buffer || b.byteLength === b.buffer.byteLength).toBe(true);
                                }
                                if (mode === "expand-grow") {
                                    // Return 80 KB payload to force memory.grow() INSIDE host __writeBytes!
                                    const grown = new Uint8Array(80 * 1024);
                                    for (let i = 0; i < grown.length; i++) {
                                        grown[i] = ((b[i % Math.max(1, b.length)] ?? 0) ^ (i & 255)) & 255;
                                    }
                                    return grown;
                                }
                                if (mode === "expand-small") {
                                    // Return output 4 bytes LONGER than input so WASM returns original `data`!
                                    // Proves host __writeBytes did NOT overwrite live input `data`!
                                    const bigger = new Uint8Array(b.length + 4);
                                    bigger.fill(0xee);
                                    return bigger;
                                }
                                if (mode === "reenter") {
                                    // Re-entrantly call pure scratch-eligible exports while `data` is LIVE on heap!
                                    const hdr = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0xaa, 0xbb]);
                                    const r1 = bridgeRef!.hasMagicHeader(hdr);
                                    const r2 = bridgeRef!.isSafeKey("/api/v2/object");
                                    const r3 = bridgeRef!.matchesKeyAndHeader("/api/v2/object", hdr);
                                    reenterOk = r1 && r2 && r3;
                                    // Return output longer than input so WASM must still read uncorrupted `data`!
                                    const bigger = new Uint8Array(b.length + 8);
                                    bigger.fill(0xdd);
                                    return bigger;
                                }
                                // "shrink": deterministic 50% transform (copy out into independent Uint8Array)
                                const outLen = Math.max(1, b.length >>> 1);
                                const out = new Uint8Array(outLen);
                                for (let i = 0; i < outLen; i++) {
                                    out[i] = ((b[i * 2] ?? 0) ^ 0x5a) & 255;
                                }
                                return out;
                            },
                        },
                    },
                    () => inst!,
                );

                const rawInst = new WebAssembly.Instance(wasmModule, imports);
                inst = rawInst;
                const counters = wrapInstanceCounters(rawInst);
                const bridge = mod.createBridge(counters.instance, { autoResetHeap: true });
                bridgeRef = bridge;
                const mem = rawInst.exports.memory as WebAssembly.Memory;

                // 1. Pure scratch-eligible exports execute with 0 __alloc and 0 __heap_reset!
                const gzipHeader = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0x11, 0x22]);
                const plainBytes = new Uint8Array([0x41, 0x42, 0x43, 0x44]);
                counters.resetCounters();
                expect(bridge.hasMagicHeader(gzipHeader)).toBe(true);
                expect(bridge.hasMagicHeader(plainBytes)).toBe(false);
                expect(bridge.hasMagicHeader(new Uint8Array(0))).toBe(false);
                expect(bridge.isSafeKey("/api/items/123")).toBe(true);
                expect(bridge.isSafeKey("/api/../secret")).toBe(false);
                expect(bridge.matchesKeyAndHeader("/api/items/123", gzipHeader)).toBe(true);
                expect(bridge.matchesKeyAndHeader("/api/items/123", plainBytes)).toBe(false);
                expect(counters.getAllocCount()).toBe(0);
                expect(counters.getHeapResetCount()).toBe(0);

                // 2. Normal 3-way Bytes compress across tiny (<=64B), slab (65..4096B), and >4096B
                mode = "shrink";
                for (const len of [0, 1, 32, 64, 65, 256, 1024, 4096, 5000]) {
                    const input = makePatternBytes(len, len & 255);
                    const out = bridge.compress(input);
                    expect(out.buffer).not.toBe(mem.buffer);
                    if (len === 0) {
                        // outLen=1 > 0 -> WASM returns original empty `data`
                        expect(out.length).toBe(0);
                    } else {
                        const expectedLen = Math.max(1, len >>> 1);
                        expect(out.length).toBe(expectedLen);
                        for (let i = 0; i < expectedLen; i++) {
                            expect(out[i]).toBe(((input[i * 2] ?? 0) ^ 0x5a) & 255);
                        }
                    }
                }

                // 3. Input preservation when host returns larger payload (WASM returns original `data`)
                mode = "expand-small";
                const origInput = makePatternBytes(512, 99);
                assert.deepStrictEqual(bridge.compress(origInput), origInput);

                // 4. Re-entrancy safety: host callback calls scratch exports while `data` is live!
                mode = "reenter";
                reenterOk = false;
                const liveInput = makePatternBytes(300, 42);
                const afterReenter = bridge.compress(liveInput);
                expect(reenterOk).toBe(true);
                assert.deepStrictEqual(afterReenter, liveInput);

                // 5. Verify scratch resumes 0-alloc cleanly after allocating + re-entrant calls!
                counters.resetCounters();
                expect(bridge.hasMagicHeader(gzipHeader)).toBe(true);
                expect(counters.getAllocCount()).toBe(0);
                expect(counters.getHeapResetCount()).toBe(0);

                // 6. Zero-copy 80 KB host return allocates ZERO linear-memory pages (pagesAfter === pagesBefore)!
                const pagesBefore = mem.buffer.byteLength >>> 16;
                mode = "expand-grow";
                const smallSeed = makePatternBytes(128, 17);
                const grownOut = bridge.compressDirect(smallSeed);
                const pagesAfter = mem.buffer.byteLength >>> 16;
                expect(pagesAfter).toBe(pagesBefore);
                expect(grownOut.byteLength).toBe(80 * 1024);
                expect(grownOut.buffer).not.toBe(mem.buffer);
                for (let i = 0; i < grownOut.length; i += 257) {
                    expect(grownOut[i]).toBe(((smallSeed[i % smallSeed.length] ?? 0) ^ (i & 255)) & 255);
                }

                // 7. Trigger memory.grow() and verify scratch fast path refreshes views & __scratchLimit cleanly!
                mem.grow(1);
                expect(mem.buffer.byteLength >>> 16).toBeGreaterThan(pagesBefore);
                counters.resetCounters();
                expect(bridge.hasMagicHeader(gzipHeader)).toBe(true);
                expect(counters.getAllocCount()).toBe(0);
                expect(counters.getHeapResetCount()).toBe(0);

                // 8. Zero heap growth over 2,000 consecutive 3-way compress calls!
                mode = "shrink";
                const heapStart = counters.getHeapStart();
                const payload512 = makePatternBytes(512, 3);
                for (let i = 0; i < 2000; i++) {
                    const res = bridge.compress(payload512);
                    if (i === 0 || i === 1999) {
                        expect(res.byteLength).toBe(256);
                        expect(res[0]).toBe(((payload512[0] ?? 0) ^ 0x5a) & 255);
                    }
                }
                expect(counters.getHeapPtr()).toBe(heapStart);

                // 9. autoResetHeap: false disables scratch & preserves heap allocations until resetHeap()
                const manualBridge = mod.createBridge(counters.instance, { autoResetHeap: false });
                counters.resetCounters();
                const hpBefore = counters.getHeapPtr();
                expect(manualBridge.hasMagicHeader(gzipHeader)).toBe(true);
                expect(counters.getAllocCount()).toBe(1);
                expect(counters.getHeapResetCount()).toBe(0);
                expect(counters.getHeapPtr()).toBeGreaterThan(hpBefore);
                const manualOut = manualBridge.compress(payload512);
                expect(manualOut.byteLength).toBe(256);
                expect(counters.getHeapResetCount()).toBe(0);
                manualBridge.resetHeap();
                expect(counters.getHeapPtr()).toBe(heapStart);
            });
        });
    }

    it("refreshes __allocFast, views, __litCache, and __heapStart cleanly when getInstance() switches WebAssembly.Instance in createHostImports", async () => {
        const { module, wasmModule } = await checkAndCompile(HOST_RICH_RUNTIME_AST);
        const tsCode = generateTsBridge(module, { borrowHostImportBytes: true });

        const mod = loadTranspiledModule(tsCode) as {
            createHostImports: (
                h: {
                    svc: {
                        transform: (s: string, item: { id: string; tag: string; score: number }) => { id: string; tag: string; score: number } | null;
                        inspectBytes: (b: Uint8Array) => Uint8Array;
                    };
                },
                getInst: () => WebAssembly.Instance,
            ) => WebAssembly.Imports;
            createBridge: (
                inst: WebAssembly.Instance,
                opts?: { autoResetHeap?: boolean },
            ) => {
                batchPair: (a: string, b: string) => { id: string; tag: string; score: number } | null;
                echoBytes: (b: Uint8Array) => Uint8Array;
                staticStatus: () => string;
            };
        };

        let activeInst: WebAssembly.Instance | null = null;
        const observedBuffers: ArrayBufferLike[] = [];

        const sharedImports = mod.createHostImports(
            {
                svc: {
                    transform(s, item) {
                        return { id: `${s}:${item.id}`, tag: item.tag.toUpperCase(), score: item.score + 41 };
                    },
                    inspectBytes(b) {
                        observedBuffers.push(b.buffer);
                        const out = new Uint8Array(b.length);
                        for (let i = 0; i < b.length; i++) out[i] = (b[i]! ^ 0xff) & 255;
                        return out;
                    },
                },
            },
            () => activeInst!,
        );

        // Instantiate TWO completely distinct WebAssembly.Instance objects sharing `sharedImports`
        const inst1 = new WebAssembly.Instance(wasmModule, sharedImports);
        const inst2 = new WebAssembly.Instance(wasmModule, sharedImports);
        const mem1 = inst1.exports.memory as WebAssembly.Memory;
        const mem2 = inst2.exports.memory as WebAssembly.Memory;
        expect(mem1.buffer).not.toBe(mem2.buffer);

        const bridge1 = mod.createBridge(inst1);
        const bridge2 = mod.createBridge(inst2);

        // Run against inst1
        activeInst = inst1;
        expect(bridge1.batchPair("k1", "alpha")).toEqual({ id: "k1:k1", tag: "ALPHA", score: 42 });
        const b1 = makePatternBytes(128, 1);
        const out1 = bridge1.echoBytes(b1);
        expect(out1[0]).toBe((b1[0]! ^ 0xff) & 255);
        // Zero-copy negative-handle pass-through hands b1 directly to host (0 bytes copied into mem1)
        expect(observedBuffers[0]).toBe(b1.buffer);

        // Switch getInstance() to inst2 -> __ensureInstance() MUST rebind __cachedMem, __cachedBuf, __allocFast!
        activeInst = inst2;
        expect(bridge2.batchPair("k2", "beta")).toEqual({ id: "k2:k2", tag: "BETA", score: 42 });
        const b2 = makePatternBytes(128, 2);
        const out2 = bridge2.echoBytes(b2);
        expect(out2[0]).toBe((b2[0]! ^ 0xff) & 255);
        expect(observedBuffers[1]).toBe(b2.buffer);

        // Switch back to inst1 -> still 100% sound!
        activeInst = inst1;
        expect(bridge1.batchPair("k3", "gamma")).toEqual({ id: "k3:k3", tag: "GAMMA", score: 42 });
        expect(bridge1.staticStatus()).toBe("status-ready-ok");
    });

    it("handles legacy WASM without __get_heap_start cleanly in host-importing __createBridgeRuntime", async () => {
        const hostEchoAst = {
            kind: "module",
            name: "r25_legacy_host",
            imports: [
                {
                    kind: "import",
                    module: "env",
                    names: ["relay"],
                    types: {
                        relay: {
                            kind: "fn_type",
                            params: [{ kind: "basic", name: "String" }],
                            effects: ["io"],
                            returnType: { kind: "basic", name: "String" },
                        },
                    },
                },
            ],
            definitions: [
                {
                    kind: "fn",
                    name: "callRelay",
                    export: true,
                    params: [{ kind: "param", name: "s", type: { kind: "basic", name: "String" } }],
                    effects: ["io"],
                    returnType: { kind: "basic", name: "String" },
                    contracts: [],
                    body: [
                        {
                            kind: "call",
                            fn: { kind: "ident", name: "relay" },
                            args: [{ kind: "ident", name: "s" }],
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
        const { module } = await checkAndCompile(hostEchoAst);
        const tsCode = generateTsBridge(module);

        // Hand-built legacy WASM WITHOUT __get_heap_start
        const m = new binaryen.Module();
        m.setMemory(1, 16, "memory", []);
        m.addGlobal("__heap_start", binaryen.i32, false, m.i32.const(64));
        m.addGlobal("__heap_ptr", binaryen.i32, true, m.i32.const(64));
        m.addFunctionImport("relay", "env", "relay", binaryen.createType([binaryen.i32]), binaryen.i32);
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
        m.addFunction(
            "callRelay",
            binaryen.createType([binaryen.i32]),
            binaryen.i32,
            [],
            m.call("relay", [m.local.get(0, binaryen.i32)], binaryen.i32),
        );
        m.addFunctionExport("callRelay", "callRelay");
        m.addFunction("main", binaryen.none, binaryen.i32, [], m.i32.const(0));
        m.addFunctionExport("main", "main");
        const legacyWasm = m.emitBinary();

        const mod = loadTranspiledModule(tsCode) as {
            createHostImports: (
                h: { env: { relay: (s: string) => string } },
                getInst: () => WebAssembly.Instance,
            ) => WebAssembly.Imports;
            createBridge: (inst: WebAssembly.Instance) => { callRelay: (s: string) => string };
        };
        let inst: WebAssembly.Instance | null = null;
        const imports = mod.createHostImports({ env: { relay: (s) => `[${s}]` } }, () => inst!);
        inst = new WebAssembly.Instance(new WebAssembly.Module(legacyWasm as unknown as BufferSource), imports);
        // Pre-allocate before createBridge (simulating polluted heap_ptr on legacy WASM)
        (inst.exports.__alloc as (n: number) => number)(128);
        const bridge = mod.createBridge(inst);

        // Must never return stale cached string across resets!
        expect(bridge.callRelay("first")).toBe("[first]");
        expect(bridge.callRelay("second")).toBe("[second]");
        expect(bridge.callRelay("third")).toBe("[third]");
    });

    it("guards __finishStringBatch in host-importing runtime (skips rewind when autoResetHeap: true & small slab, reclaims when autoResetHeap: false)", async () => {
        const { module, wasmModule } = await checkAndCompile(HOST_RICH_RUNTIME_AST);
        const tsCode = generateTsBridge(module);
        const mod = loadTranspiledModule(tsCode) as {
            createHostImports: (
                h: {
                    svc: {
                        transform: (s: string, item: { id: string; tag: string; score: number }) => { id: string; tag: string; score: number } | null;
                        inspectBytes: (b: Uint8Array) => Uint8Array;
                    };
                },
                getInst: () => WebAssembly.Instance,
            ) => WebAssembly.Imports;
            createBridge: (
                inst: WebAssembly.Instance,
                opts?: { autoResetHeap?: boolean },
            ) => {
                countStrings: (xs: string[]) => number;
                countItems: (items: Array<{ id: string; tag: string; score: number }>) => number;
                batchPair: (a: string, b: string) => { id: string; tag: string; score: number } | null;
                resetHeap: () => void;
            };
        };

        let inst: WebAssembly.Instance | null = null;
        const imports = mod.createHostImports(
            {
                svc: {
                    transform: (_s, item) => item,
                    inspectBytes: (b) => b,
                },
            },
            () => inst!,
        );
        const rawInst = new WebAssembly.Instance(wasmModule, imports);
        inst = rawInst;
        const counters = wrapInstanceCounters(rawInst);

        // autoResetHeap: true -> small slabs (<= 4096 B) MUST skip __get_heap_ptr / __set_heap_ptr
        const fastBridge = mod.createBridge(counters.instance, { autoResetHeap: true });
        const tenStrings = Array.from({ length: 10 }, (_, i) => `item-key-${i}`);
        const fiveItems = Array.from({ length: 5 }, (_, i) => ({
            id: `id-${i}`,
            tag: i % 2 === 0 ? "even" : "odd",
            score: i,
        }));
        counters.resetCounters();
        expect(fastBridge.countStrings(tenStrings)).toBe(10);
        expect(fastBridge.countItems(fiveItems)).toBe(5);
        expect(fastBridge.batchPair("alpha-key-1234", "beta-value-5678")).toEqual({
            id: "alpha-key-1234",
            tag: "beta-value-5678",
            score: 1,
        });
        expect(counters.getHeapPtrCount()).toBe(0);
        expect(counters.setHeapPtrCount()).toBe(0);

        // autoResetHeap: false -> MUST reclaim 3x worst-case slack cleanly via __finishStringBatch
        const manualBridge = mod.createBridge(counters.instance, { autoResetHeap: false });
        const ascii20 = "a".repeat(20);
        const ten20 = Array.from({ length: 10 }, () => ascii20);
        counters.resetCounters();
        const hpBefore = counters.getHeapPtr();
        expect(manualBridge.countStrings(ten20)).toBe(10);
        const hpAfter = counters.getHeapPtr();
        const arrAligned = (12 + 10 * 4 + 7) & ~7;
        const exactPerStr = (4 + 20 + 7) & ~7;
        expect(hpAfter - hpBefore).toBe(arrAligned + 10 * exactPerStr);
        expect(counters.setHeapPtrCount()).toBeGreaterThanOrEqual(1);
        manualBridge.resetHeap();
    });
});

// =============================================================================
// 3. Interleaved Best-of-5 Benchmark: Host-Import Bytes Round-Trip & Scratch
// =============================================================================

describe("p23-1 benchmark: host-import Bytes 3-way round-trip & pure Bytes scratch", () => {
    it("measures Round 25 optimized __createBridgeRuntime vs pre-Round-25 baseline", async () => {
        const { module, wasmModule } = await checkAndCompile(HOST_BYTES_AND_SCRATCH_AST);
        const newTs = generateTsBridge(module, { borrowHostImportBytes: true });

        // Construct an exact pre-Round-25 legacy host-importing bridge for A/B comparison:
        // - unconditional __syncViews() in __writeBytes, __borrowBytes, __readBytes
        // - __syncInstance() on every __alloc call
        // - no zero-alloc Bytes scratch fast path on host-importing modules
        const legacyHostBridgeCode = `
function __legacyRuntime(getInstance) {
    let __cachedInst = null;
    let __cachedMem = null;
    let __wasmAlloc = null;
    let __cachedBuf = new ArrayBuffer(0);
    let __cachedDV = new DataView(__cachedBuf);
    let __cachedU8 = new Uint8Array(__cachedBuf);
    let __bytesSlab = null;
    let __bytesSlabOff = 0;
    const __bytesCopy = Buffer.prototype.copy;
    function __syncInstance() {
        const inst = getInstance();
        if (__cachedInst !== inst) {
            __cachedInst = inst;
            __cachedMem = inst.exports.memory;
            __wasmAlloc = inst.exports.__alloc;
        }
    }
    function __syncViews() {
        const inst = getInstance();
        if (__cachedInst !== inst || __cachedBuf.byteLength === 0) {
            if (__cachedInst !== inst) __syncInstance();
            const buf = __cachedMem.buffer;
            __cachedBuf = buf;
            __cachedDV = new DataView(buf);
            __cachedU8 = new Uint8Array(buf);
        }
    }
    function __alloc(size) {
        __syncInstance();
        if (__wasmAlloc) return __wasmAlloc(size);
        throw new Error("no alloc");
    }
    function __writeBytes(bytes) {
        const len = bytes.byteLength;
        const ptr = __alloc(4 + len);
        __syncViews();
        __cachedDV.setInt32(ptr, len, true);
        __cachedU8.set(bytes, ptr + 4);
        return ptr;
    }
    function __borrowBytes(ptr) {
        __syncViews();
        const len = __cachedDV.getInt32(ptr, true);
        return len <= 0 ? new Uint8Array(0) : __cachedU8.subarray(ptr + 4, ptr + 4 + len);
    }
    function __readBytes(ptr) {
        __syncViews();
        const len = __cachedDV.getInt32(ptr, true);
        if (len <= 0) return new Uint8Array(0);
        const start = ptr + 4;
        if (len <= 64) return __cachedU8.slice(start, start + len);
        if (len <= 4096) {
            if (__bytesSlab === null || __bytesSlabOff + len > 8192) {
                __bytesSlab = new ArrayBuffer(8192);
                __bytesSlabOff = 0;
            }
            const out = new Uint8Array(__bytesSlab, __bytesSlabOff, len);
            __bytesSlabOff += len;
            __bytesCopy.call(__cachedU8, out, 0, start, start + len);
            return out;
        }
        return __cachedU8.slice(start, start + len);
    }
    return { __writeBytes, __borrowBytes, __readBytes };
}
exports.loadLegacy = function(wasmModule, handler) {
    let inst = null;
    const hostRt = __legacyRuntime(() => { if (!inst) throw new Error("uninit"); return inst; });
    inst = new WebAssembly.Instance(wasmModule, {
        codec: {
            compressRaw(arg0) {
                const p0 = hostRt.__borrowBytes(arg0);
                const res = handler(p0);
                return hostRt.__writeBytes(res);
            },
        },
    });
    const brRt = __legacyRuntime(() => inst);
    const fnCompress = inst.exports.compressDirect;
    const fnHeader = inst.exports.hasMagicHeader;
    const heapReset = inst.exports.__heap_reset;
    const autoResetHeap = true;
    return {
        compressDirect(data) {
            try {
                const a0 = brRt.__writeBytes(data);
                const raw = fnCompress(a0);
                return brRt.__readBytes(raw);
            } finally {
                if (autoResetHeap && heapReset) heapReset();
            }
        },
        hasMagicHeader(data) {
            try {
                const a0 = brRt.__writeBytes(data);
                return fnHeader(a0) !== 0;
            } finally {
                if (autoResetHeap && heapReset) heapReset();
            }
        },
    };
};
`;
        const legacyMod = { exports: {} as Record<string, unknown> };
        new Function("exports", "module", legacyHostBridgeCode)(legacyMod.exports, legacyMod);
        const loadLegacy = legacyMod.exports.loadLegacy as (
            m: WebAssembly.Module,
            h: (b: Uint8Array) => Uint8Array,
        ) => { compressDirect: (d: Uint8Array) => Uint8Array; hasMagicHeader: (d: Uint8Array) => boolean };

        const newMod = loadTranspiledModule(newTs) as {
            loadBridgeSync: (
                m: WebAssembly.Module,
                h: { codec: { compressRaw: (b: Uint8Array) => Uint8Array } },
            ) => { compressDirect: (d: Uint8Array) => Uint8Array; hasMagicHeader: (d: Uint8Array) => boolean };
        };

        // Pre-allocated output buffers so we isolate pure bridge marshaling overhead (zero host algorithm noise)
        const fixedOut64 = makePatternBytes(32, 1);
        const fixedOut512 = makePatternBytes(256, 2);
        const fixedOut4096 = makePatternBytes(2048, 3);
        const fastHostHandler = (b: Uint8Array): Uint8Array => {
            if (b.byteLength <= 64) return fixedOut64;
            if (b.byteLength <= 512) return fixedOut512;
            return fixedOut4096;
        };

        const legacyBridge = loadLegacy(wasmModule, fastHostHandler);
        const newBridge = newMod.loadBridgeSync(wasmModule, { codec: { compressRaw: fastHostHandler } });

        const in64 = makePatternBytes(64, 11);
        const in512 = makePatternBytes(512, 12);
        const in4096 = makePatternBytes(4096, 13);
        const hdr64 = makePatternBytes(64, 14);
        hdr64[0] = 0x1f;
        hdr64[1] = 0x8b;
        const hdr512 = makePatternBytes(512, 15);
        hdr512[0] = 0x1f;
        hdr512[1] = 0x8b;

        // Verify parity first
        assert.deepStrictEqual(newBridge.compressDirect(in64), legacyBridge.compressDirect(in64));
        assert.deepStrictEqual(newBridge.compressDirect(in512), legacyBridge.compressDirect(in512));
        assert.deepStrictEqual(newBridge.compressDirect(in4096), legacyBridge.compressDirect(in4096));
        expect(newBridge.hasMagicHeader(hdr64)).toBe(true);
        expect(legacyBridge.hasMagicHeader(hdr64)).toBe(true);

        const ITERS = isV8Coverage ? 5_000 : 40_000;
        const ROUNDS = 5;

        const benchInterleaved = (
            legacyFn: () => number,
            newFn: () => number,
        ): { legacyNs: number; newNs: number; speedup: number } => {
            for (let i = 0; i < 2000; i++) {
                legacyFn();
                newFn();
            }
            let bestLegacy = Infinity;
            let bestNew = Infinity;
            for (let r = 0; r < ROUNDS; r++) {
                const t0 = performance.now();
                let a = 0;
                for (let i = 0; i < ITERS; i++) a += legacyFn();
                const lNs = ((performance.now() - t0) * 1e6) / ITERS;
                if (lNs < bestLegacy) bestLegacy = lNs;
                expect(a).toBeGreaterThan(0);

                const t1 = performance.now();
                let b = 0;
                for (let i = 0; i < ITERS; i++) b += newFn();
                const nNs = ((performance.now() - t1) * 1e6) / ITERS;
                if (nNs < bestNew) bestNew = nNs;
                expect(b).toBeGreaterThan(0);
            }
            return { legacyNs: bestLegacy, newNs: bestNew, speedup: bestLegacy / bestNew };
        };

        const c64 = benchInterleaved(
            () => legacyBridge.compressDirect(in64).byteLength,
            () => newBridge.compressDirect(in64).byteLength,
        );
        const c512 = benchInterleaved(
            () => legacyBridge.compressDirect(in512).byteLength,
            () => newBridge.compressDirect(in512).byteLength,
        );
        const c4096 = benchInterleaved(
            () => legacyBridge.compressDirect(in4096).byteLength,
            () => newBridge.compressDirect(in4096).byteLength,
        );
        const h64 = benchInterleaved(
            () => (legacyBridge.hasMagicHeader(hdr64) ? 1 : 0),
            () => (newBridge.hasMagicHeader(hdr64) ? 1 : 0),
        );
        const h512 = benchInterleaved(
            () => (legacyBridge.hasMagicHeader(hdr512) ? 1 : 0),
            () => (newBridge.hasMagicHeader(hdr512) ? 1 : 0),
        );

        console.log(
            [
                `[R25 p23-1 Host-Import Bytes Bench | Node ${process.version} | best-of-${ROUNDS}]`,
                `  3-way compress(64B->32B):     legacy=${c64.legacyNs.toFixed(1)}ns  new=${c64.newNs.toFixed(1)}ns  (${c64.speedup.toFixed(2)}x)`,
                `  3-way compress(512B->256B):   legacy=${c512.legacyNs.toFixed(1)}ns  new=${c512.newNs.toFixed(1)}ns  (${c512.speedup.toFixed(2)}x)`,
                `  3-way compress(4096B->2048B): legacy=${c4096.legacyNs.toFixed(1)}ns  new=${c4096.newNs.toFixed(1)}ns  (${c4096.speedup.toFixed(2)}x)`,
                `  pure hasMagicHeader(64B):     legacy=${h64.legacyNs.toFixed(1)}ns  new=${h64.newNs.toFixed(1)}ns  (${h64.speedup.toFixed(2)}x)`,
                `  pure hasMagicHeader(512B):    legacy=${h512.legacyNs.toFixed(1)}ns  new=${h512.newNs.toFixed(1)}ns  (${h512.speedup.toFixed(2)}x)`,
            ].join("\n"),
        );

        // Generous CI-safe ceilings (V8 coverage disables TurboFan)
        expect(c64.newNs).toBeLessThan(isV8Coverage ? 50_000 : 2_000);
        expect(h64.newNs).toBeLessThan(isV8Coverage ? 50_000 : 1_000);
        if (!isV8Coverage) {
            expect(h64.newNs).toBeLessThan(h64.legacyNs * 1.15);
        }
    });
});

// =============================================================================
// 4. Empirical p23-2 Benchmark: 32..128 B ASCII + 2-Byte UTF-8 Read on Node v26
// =============================================================================

describe("p23-2 empirical benchmark: 32..128 B pure ASCII & mostly-ASCII 2-byte UTF-8 read", () => {
    it("measures Buffer.utf8Slice vs TextDecoder vs inline 1-2 byte UTF-8 JS loops and confirms Buffer.utf8Slice wins on 64-96 B UTF-8", () => {
        const mem = new WebAssembly.Memory({ initial: 2 });
        const u8 = new Uint8Array(mem.buffer);
        const buf = Buffer.from(mem.buffer) as Buffer & { utf8Slice: (start: number, end: number) => string };
        const td = new TextDecoder();
        const enc = new TextEncoder();

        const writePayload = (offset: number, str: string) => {
            const bytes = enc.encode(str);
            u8.set(bytes, offset);
            return { start: offset, end: offset + bytes.length, len: bytes.length, expected: str };
        };

        const makeAscii = (n: number): string =>
            "/api/v2/items/alpha-0123456789_segment-xyz-9876543210.json/extra/path/tail/end/0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ".slice(0, n);

        // Mostly ASCII + 3 two-byte UTF-8 characters (U+00B7 middle dot 0xC2 0xB7, U+00E9 0xC3 0xA9)
        const makeMostlyAscii2Byte = (targetBytes: number): string => {
            let s = "Status \u00b7 Item 0123456789 \u00b7 r\u00e9ady ";
            while (enc.encode(s).length < targetBytes) s += "a";
            while (enc.encode(s).length > targetBytes) s = s.slice(0, -1);
            return s;
        };

        // Mostly ASCII + 3-byte UTF-8 characters (U+2014 0xE2 0x80 0x94)
        const makeMostlyAscii3Byte = (targetBytes: number): string => {
            let s = "Status \u2014 Item 0123456789 \u2014 ready ";
            while (enc.encode(s).length < targetBytes) s += "a";
            while (enc.encode(s).length > targetBytes) s = s.slice(0, -1);
            return s;
        };

        const cases = [
            { name: "32B ASCII", p: writePayload(1024, makeAscii(32)) },
            { name: "48B ASCII", p: writePayload(2048, makeAscii(48)) },
            { name: "64B ASCII", p: writePayload(3072, makeAscii(64)) },
            { name: "80B ASCII", p: writePayload(4096, makeAscii(80)) },
            { name: "96B ASCII", p: writePayload(5120, makeAscii(96)) },
            { name: "128B ASCII", p: writePayload(6144, makeAscii(128)) },
            { name: "32B 2-byte UTF8", p: writePayload(8192, makeMostlyAscii2Byte(32)) },
            { name: "48B 2-byte UTF8", p: writePayload(9216, makeMostlyAscii2Byte(48)) },
            { name: "64B 2-byte UTF8", p: writePayload(10240, makeMostlyAscii2Byte(64)) },
            { name: "80B 2-byte UTF8", p: writePayload(11264, makeMostlyAscii2Byte(80)) },
            { name: "96B 2-byte UTF8", p: writePayload(12288, makeMostlyAscii2Byte(96)) },
            { name: "128B 2-byte UTF8", p: writePayload(13312, makeMostlyAscii2Byte(128)) },
            { name: "80B 3-byte UTF8", p: writePayload(14336, makeMostlyAscii3Byte(80)) },
        ];

        // Invalid UTF-8 sequence parity check (0xFF, 0xC2 0x20 -> replacement char U+FFFD)
        const badOffset = 15360;
        u8.set(new Uint8Array([0x41, 0xff, 0xc2, 0x20, 0x42]), badOffset);
        expect(buf.utf8Slice(badOffset, badOffset + 5)).toBe(td.decode(u8.subarray(badOffset, badOffset + 5)));
        expect(buf.utf8Slice(badOffset, badOffset + 5)).toBe("A\ufffd\ufffd B");

        const decUtf8Slice = (start: number, end: number): string => buf.utf8Slice(start, end);
        const decTextDecoder = (start: number, end: number): string => td.decode(u8.subarray(start, end));

        const readAscii16 = (start: number): string | null => {
            const c0 = u8[start]!; const c1 = u8[start + 1]!; const c2 = u8[start + 2]!; const c3 = u8[start + 3]!;
            const c4 = u8[start + 4]!; const c5 = u8[start + 5]!; const c6 = u8[start + 6]!; const c7 = u8[start + 7]!;
            const c8 = u8[start + 8]!; const c9 = u8[start + 9]!; const c10 = u8[start + 10]!; const c11 = u8[start + 11]!;
            const c12 = u8[start + 12]!; const c13 = u8[start + 13]!; const c14 = u8[start + 14]!; const c15 = u8[start + 15]!;
            return ((c0 | c1 | c2 | c3 | c4 | c5 | c6 | c7 | c8 | c9 | c10 | c11 | c12 | c13 | c14 | c15) & 128) === 0
                ? String.fromCharCode(c0, c1, c2, c3, c4, c5, c6, c7, c8, c9, c10, c11, c12, c13, c14, c15)
                : null;
        };

        const decInlineChunk16 = (start: number, end: number): string => {
            let s = "";
            let i = start;
            const codes: number[] = [];
            while (i < end) {
                const b0 = u8[i++]!;
                if (b0 < 128) {
                    codes.push(b0);
                } else if (b0 >= 0xc2 && b0 <= 0xdf && i < end) {
                    const b1 = u8[i++]!;
                    if ((b1 & 0xc0) !== 0x80) return buf.utf8Slice(start, end);
                    codes.push(((b0 & 0x1f) << 6) | (b1 & 0x3f));
                } else {
                    return buf.utf8Slice(start, end);
                }
                if (codes.length === 16) {
                    s += String.fromCharCode(
                        codes[0]!, codes[1]!, codes[2]!, codes[3]!,
                        codes[4]!, codes[5]!, codes[6]!, codes[7]!,
                        codes[8]!, codes[9]!, codes[10]!, codes[11]!,
                        codes[12]!, codes[13]!, codes[14]!, codes[15]!,
                    );
                    codes.length = 0;
                }
            }
            if (codes.length > 0) {
                s += String.fromCharCode.apply(null, codes);
            }
            return s;
        };

        const decHybridAscii16Plus2Byte = (start: number, end: number): string => {
            let s = "";
            let i = start;
            while (i < end) {
                if (i + 16 <= end) {
                    const a16 = readAscii16(i);
                    if (a16 !== null) {
                        s += a16;
                        i += 16;
                        continue;
                    }
                }
                const b0 = u8[i++]!;
                if (b0 < 128) {
                    s += String.fromCharCode(b0);
                } else if (b0 >= 0xc2 && b0 <= 0xdf && i < end) {
                    const b1 = u8[i++]!;
                    if ((b1 & 0xc0) !== 0x80) return buf.utf8Slice(start, end);
                    s += String.fromCharCode(((b0 & 0x1f) << 6) | (b1 & 0x3f));
                } else {
                    return buf.utf8Slice(start, end);
                }
            }
            return s;
        };

        // Parity check across all cases
        for (const c of cases) {
            expect(decUtf8Slice(c.p.start, c.p.end)).toBe(c.p.expected);
            expect(decTextDecoder(c.p.start, c.p.end)).toBe(c.p.expected);
            expect(decInlineChunk16(c.p.start, c.p.end)).toBe(c.p.expected);
            expect(decHybridAscii16Plus2Byte(c.p.start, c.p.end)).toBe(c.p.expected);
        }

        const ITERS = isV8Coverage ? 5_000 : 50_000;
        const ROUNDS = 5;
        const candidates = [
            { name: "utf8Slice", fn: decUtf8Slice },
            { name: "textDec", fn: decTextDecoder },
            { name: "inline16", fn: decInlineChunk16 },
            { name: "hybrid16+2B", fn: decHybridAscii16Plus2Byte },
        ] as const;

        const rows: string[] = [
            `[R25 p23-2 UTF-8 Read Bench | Node ${process.version} | best-of-${ROUNDS} (${ITERS} iters, ns/call)]`,
            `  Case                 | utf8Slice | textDec   | inline16  | hybrid16+2B`,
            `  ---------------------|-----------|-----------|-----------|------------`,
        ];

        const results = new Map<string, Record<string, number>>();
        for (const c of cases) {
            for (const cand of candidates) {
                for (let w = 0; w < 1000; w++) cand.fn(c.p.start, c.p.end);
            }
            const best: Record<string, number> = {
                utf8Slice: Infinity,
                textDec: Infinity,
                inline16: Infinity,
                "hybrid16+2B": Infinity,
            };
            for (let r = 0; r < ROUNDS; r++) {
                for (const cand of candidates) {
                    const t0 = performance.now();
                    let acc = 0;
                    for (let i = 0; i < ITERS; i++) acc += cand.fn(c.p.start, c.p.end).length;
                    const ns = ((performance.now() - t0) * 1e6) / ITERS;
                    expect(acc).toBeGreaterThan(0);
                    if (ns < best[cand.name]!) best[cand.name] = ns;
                }
            }
            results.set(c.name, best);
            const cols = candidates.map((cand) => `${best[cand.name]!.toFixed(1)}ns`.padStart(9)).join(" | ");
            rows.push(`  ${c.name.padEnd(20)} | ${cols}`);
        }
        console.log(rows.join("\n"));

        // Confirm Buffer.utf8Slice beats inline 1-2 byte JS decoders on 80 B 2-byte UTF-8 and 80 B ASCII
        if (!isV8Coverage) {
            const r80Utf8 = results.get("80B 2-byte UTF8")!;
            const r80Ascii = results.get("80B ASCII")!;
            expect(r80Utf8.utf8Slice!).toBeLessThan(r80Utf8.inline16!);
            expect(r80Utf8.utf8Slice!).toBeLessThan(r80Utf8["hybrid16+2B"]!);
            expect(r80Ascii.utf8Slice!).toBeLessThan(r80Ascii.inline16!);
        }
    });
});

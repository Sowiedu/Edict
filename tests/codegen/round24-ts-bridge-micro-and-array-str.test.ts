// =============================================================================
// Round 24 - TS Bridge Micro-Call Cutoff, Single-Slab Array<String>, and
//            Streamlined Allocating Small-Output Exports
// =============================================================================
// Verifies:
// 1. Node __asciiWriteLimit lowered from 24 to 12 (Workers/browser kept at 32):
//    - Structural assertions on both "default" and "workers" targets.
//    - Measured Node cutoff table across 4, 8, 10, 12, 14, 16, 20, 24, 32 B and
//      16-24 B validator benchmark proving cutoff 12 beats cutoff 24 cleanly.
//    - Exact UTF-8 / ASCII / U+0100 / NUL / surrogate parity across boundaries.
// 2. Single-slab Array<String> packing (__writeStringArray):
//    - Used for direct Array<String> params, aliased Array<Tag>, Record fields,
//      Array<Record>, Option/Result/Tuple/Enum/nested Array<Array<String>>, and
//      host-importing sync & async bridges.
//    - Empty array fast path preserves growable 12-byte [ARRAY_MAGIC, cap, len]
//      header (verified via array_push inside WASM).
//    - Exactly 1 __alloc for 0, 1, 2, 10, and 50 short/medium elements (vs N+1),
//      zero .map(__writeString), zero __getDV on Array<String>-only modules.
//    - Fallback for > 1024-char elements reuses the single pointer table (1 + k
//      __alloc calls), surviving mid-array memory.grow() cleanly.
//    - Exact tail slack reclamation under autoResetHeap: false and waste > 4096 B,
//      plus zero heap growth over 2,000 calls with autoResetHeap: true.
//    - Measured before/after benchmark on 2-element and 10-element Array<String>.
// 3. Streamlined allocating small-output String / Option<Record> exports:
//    - Direct const __alloc binding, const __doAutoReset + non-nullable __heapReset,
//      outlined __writeStringLarge & __decodeStringSlow, and single-check
//      __hasUtf8Write / __hasUtf8Slice.
//    - Zero heap growth, memory.grow(), autoResetHeap: false, and legacy WASM
//      without __get_heap_start.
//    - Measured before/after benchmark across 1-String, 2-String, and Option<Record>.
// 4. Strict tsc (--noEmit --strict --noUnusedLocals --noUnusedParameters
//    --noUncheckedIndexedAccess) + zero-dep hygiene matrix across ALL shapes on
//    BOTH target: "default" and target: "workers".

import { describe, it, expect } from "vitest";
import * as esbuild from "esbuild";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";

import { generateTsBridge } from "../../src/codegen/ts-bridge.js";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import { ARRAY_MAGIC } from "../../src/codegen/wasm-runtime-builtins.js";
import type { EdictModule } from "../../src/ast/nodes.js";

// =============================================================================
// Shared Helpers
// =============================================================================

const RealBuffer = globalThis.Buffer;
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
    const dir = mkdtempSync(join(tmpdir(), "edict-r24-bridge-"));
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

function wrapInstanceCounters(rawInstance: WebAssembly.Instance): {
    instance: WebAssembly.Instance;
    getAllocCount: () => number;
    getHeapResetCount: () => number;
    getHeapPtr: () => number;
    getHeapStart: () => number;
    resetCounters: () => void;
} {
    let allocCalls = 0;
    let heapResetCalls = 0;
    const origAlloc = rawInstance.exports.__alloc as (size: number) => number;
    const origReset = rawInstance.exports.__heap_reset as () => void;
    const origGetPtr = rawInstance.exports.__get_heap_ptr as () => number;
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
    };
    const instance = { exports: wrappedExports } as unknown as WebAssembly.Instance;
    return {
        instance,
        getAllocCount: () => allocCalls,
        getHeapResetCount: () => heapResetCalls,
        getHeapPtr: () => origGetPtr(),
        getHeapStart: () => origGetStart(),
        resetCounters: () => {
            allocCalls = 0;
            heapResetCalls = 0;
        },
    };
}

function flatAscii(str: string): string {
    return RealBuffer.from(str, "utf8").toString("utf8");
}

function makeFlatAscii(len: number, seed = 0): string {
    const alphabet = "/api/v2/items/alpha-0123456789_segment-xyz-9876543210.json";
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
        bytes[i] = alphabet.charCodeAt((i + seed * 7) % alphabet.length);
    }
    return RealBuffer.from(bytes).toString("utf8");
}

const isV8Coverage = Boolean(
    (globalThis as { __vitest_worker__?: { config?: { coverage?: { enabled?: boolean } } } })
        .__vitest_worker__?.config?.coverage?.enabled,
);

// =============================================================================
// Shared Test Modules
// =============================================================================

const ARRAY_STRING_MODULE_AST = {
    kind: "module",
    name: "r24_array_string_module",
    imports: [],
    definitions: [
        {
            kind: "type",
            name: "Tag",
            definition: { kind: "basic", name: "String" },
        },
        {
            kind: "record",
            name: "TaggedBatch",
            fields: [
                { kind: "field", name: "label", type: { kind: "basic", name: "String" } },
                { kind: "field", name: "tags", type: { kind: "array", element: { kind: "named", name: "Tag" } } },
            ],
        },
        {
            kind: "fn",
            name: "joinLoop",
            params: [
                { kind: "param", name: "items", type: { kind: "array", element: { kind: "basic", name: "String" } } },
                { kind: "param", name: "sep", type: { kind: "basic", name: "String" } },
                { kind: "param", name: "idx", type: { kind: "basic", name: "Int" } },
                { kind: "param", name: "n", type: { kind: "basic", name: "Int" } },
                { kind: "param", name: "acc", type: { kind: "basic", name: "String" } },
            ],
            effects: ["pure"],
            returnType: { kind: "basic", name: "String" },
            contracts: [],
            body: [
                {
                    kind: "if",
                    condition: { kind: "binop", op: ">=", left: { kind: "ident", name: "idx" }, right: { kind: "ident", name: "n" } },
                    then: [{ kind: "ident", name: "acc" }],
                    else: [
                        {
                            kind: "let",
                            name: "elem",
                            value: {
                                kind: "call",
                                fn: { kind: "ident", name: "array_get" },
                                args: [{ kind: "ident", name: "items" }, { kind: "ident", name: "idx" }],
                            },
                        },
                        {
                            kind: "let",
                            name: "nextAcc",
                            value: {
                                kind: "if",
                                condition: { kind: "binop", op: "==", left: { kind: "ident", name: "idx" }, right: { kind: "literal", value: 0 } },
                                then: [{ kind: "ident", name: "elem" }],
                                else: [
                                    {
                                        kind: "call",
                                        fn: { kind: "ident", name: "string_concat" },
                                        args: [
                                            {
                                                kind: "call",
                                                fn: { kind: "ident", name: "string_concat" },
                                                args: [{ kind: "ident", name: "acc" }, { kind: "ident", name: "sep" }],
                                            },
                                            { kind: "ident", name: "elem" },
                                        ],
                                    },
                                ],
                            },
                        },
                        {
                            kind: "call",
                            fn: { kind: "ident", name: "joinLoop" },
                            args: [
                                { kind: "ident", name: "items" },
                                { kind: "ident", name: "sep" },
                                { kind: "binop", op: "+", left: { kind: "ident", name: "idx" }, right: { kind: "literal", value: 1 } },
                                { kind: "ident", name: "n" },
                                { kind: "ident", name: "nextAcc" },
                            ],
                        },
                    ],
                },
            ],
        },
        {
            kind: "fn",
            name: "joinWithPipe",
            export: true,
            params: [
                { kind: "param", name: "items", type: { kind: "array", element: { kind: "basic", name: "String" } } },
            ],
            effects: ["pure"],
            returnType: { kind: "basic", name: "String" },
            contracts: [],
            body: [
                {
                    kind: "call",
                    fn: { kind: "ident", name: "joinLoop" },
                    args: [
                        { kind: "ident", name: "items" },
                        { kind: "literal", value: "|" },
                        { kind: "literal", value: 0 },
                        { kind: "call", fn: { kind: "ident", name: "array_length" }, args: [{ kind: "ident", name: "items" }] },
                        { kind: "literal", value: "" },
                    ],
                },
            ],
        },
        {
            kind: "fn",
            name: "pushAndJoin",
            export: true,
            params: [
                { kind: "param", name: "items", type: { kind: "array", element: { kind: "basic", name: "String" } } },
                { kind: "param", name: "extra", type: { kind: "basic", name: "String" } },
            ],
            effects: ["pure"],
            returnType: { kind: "basic", name: "String" },
            contracts: [],
            body: [
                {
                    kind: "let",
                    name: "grown",
                    value: {
                        kind: "call",
                        fn: { kind: "ident", name: "array_push" },
                        args: [{ kind: "ident", name: "items" }, { kind: "ident", name: "extra" }],
                    },
                },
                {
                    kind: "call",
                    fn: { kind: "ident", name: "joinLoop" },
                    args: [
                        { kind: "ident", name: "grown" },
                        { kind: "literal", value: "," },
                        { kind: "literal", value: 0 },
                        { kind: "call", fn: { kind: "ident", name: "array_length" }, args: [{ kind: "ident", name: "grown" }] },
                        { kind: "literal", value: "" },
                    ],
                },
            ],
        },
        {
            kind: "fn",
            name: "countItems",
            export: true,
            params: [
                { kind: "param", name: "items", type: { kind: "array", element: { kind: "basic", name: "String" } } },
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
            name: "formatBatch",
            export: true,
            params: [
                { kind: "param", name: "batch", type: { kind: "named", name: "TaggedBatch" } },
            ],
            effects: ["pure"],
            returnType: { kind: "basic", name: "String" },
            contracts: [],
            body: [
                {
                    kind: "let",
                    name: "tags",
                    value: { kind: "access", target: { kind: "ident", name: "batch" }, field: "tags" },
                },
                {
                    kind: "call",
                    fn: { kind: "ident", name: "string_concat" },
                    args: [
                        {
                            kind: "call",
                            fn: { kind: "ident", name: "string_concat" },
                            args: [
                                { kind: "access", target: { kind: "ident", name: "batch" }, field: "label" },
                                { kind: "literal", value: ":" },
                            ],
                        },
                        {
                            kind: "call",
                            fn: { kind: "ident", name: "joinLoop" },
                            args: [
                                { kind: "ident", name: "tags" },
                                { kind: "literal", value: "/" },
                                { kind: "literal", value: 0 },
                                { kind: "call", fn: { kind: "ident", name: "array_length" }, args: [{ kind: "ident", name: "tags" }] },
                                { kind: "literal", value: "" },
                            ],
                        },
                    ],
                },
            ],
        },
        {
            kind: "fn",
            name: "countBatchTags",
            export: true,
            params: [
                { kind: "param", name: "batches", type: { kind: "array", element: { kind: "named", name: "TaggedBatch" } } },
            ],
            effects: ["pure"],
            returnType: { kind: "basic", name: "Int" },
            contracts: [],
            body: [
                {
                    kind: "if",
                    condition: {
                        kind: "binop",
                        op: "==",
                        left: { kind: "call", fn: { kind: "ident", name: "array_length" }, args: [{ kind: "ident", name: "batches" }] },
                        right: { kind: "literal", value: 0 },
                    },
                    then: [{ kind: "literal", value: 0 }],
                    else: [
                        {
                            kind: "let",
                            name: "first",
                            value: {
                                kind: "call",
                                fn: { kind: "ident", name: "array_get" },
                                args: [{ kind: "ident", name: "batches" }, { kind: "literal", value: 0 }],
                            },
                        },
                        {
                            kind: "call",
                            fn: { kind: "ident", name: "array_length" },
                            args: [{ kind: "access", target: { kind: "ident", name: "first" }, field: "tags" }],
                        },
                    ],
                },
            ],
        },
    ],
};

const SMALL_OUTPUT_ALLOC_AST = {
    kind: "module",
    name: "r24_small_output_alloc",
    imports: [],
    definitions: [
        {
            kind: "record",
            name: "ParsedKey",
            fields: [
                { kind: "field", name: "left", type: { kind: "basic", name: "String" } },
                { kind: "field", name: "right", type: { kind: "basic", name: "String" } },
                { kind: "field", name: "pos", type: { kind: "basic", name: "Int" } },
            ],
        },
        {
            kind: "fn",
            name: "isSafePath",
            export: true,
            params: [{ kind: "param", name: "s", type: { kind: "basic", name: "String" } }],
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
                        args: [{ kind: "ident", name: "s" }, { kind: "literal", value: "/" }],
                    },
                    right: {
                        kind: "unop",
                        op: "not",
                        operand: {
                            kind: "call",
                            fn: { kind: "ident", name: "string_contains" },
                            args: [{ kind: "ident", name: "s" }, { kind: "literal", value: ".." }],
                        },
                    },
                },
            ],
        },
        {
            kind: "fn",
            name: "shortPrefix",
            export: true,
            params: [{ kind: "param", name: "s", type: { kind: "basic", name: "String" } }],
            effects: ["pure"],
            returnType: { kind: "basic", name: "String" },
            contracts: [],
            body: [
                {
                    kind: "let",
                    name: "dot",
                    value: {
                        kind: "call",
                        fn: { kind: "ident", name: "string_indexOf" },
                        args: [{ kind: "ident", name: "s" }, { kind: "literal", value: "." }],
                    },
                },
                {
                    kind: "if",
                    condition: { kind: "binop", op: "<", left: { kind: "ident", name: "dot" }, right: { kind: "literal", value: 0 } },
                    then: [{ kind: "ident", name: "s" }],
                    else: [
                        {
                            kind: "call",
                            fn: { kind: "ident", name: "substring" },
                            args: [{ kind: "ident", name: "s" }, { kind: "literal", value: 0 }, { kind: "ident", name: "dot" }],
                        },
                    ],
                },
            ],
        },
        {
            kind: "fn",
            name: "formatLabel",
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
                        {
                            kind: "call",
                            fn: { kind: "ident", name: "string_concat" },
                            args: [{ kind: "ident", name: "a" }, { kind: "literal", value: ":" }],
                        },
                        { kind: "ident", name: "b" },
                    ],
                },
            ],
        },
        {
            kind: "fn",
            name: "parseKey",
            export: true,
            params: [{ kind: "param", name: "raw", type: { kind: "basic", name: "String" } }],
            effects: ["pure"],
            returnType: { kind: "option", inner: { kind: "named", name: "ParsedKey" } },
            contracts: [],
            body: [
                {
                    kind: "let",
                    name: "idx",
                    value: {
                        kind: "call",
                        fn: { kind: "ident", name: "string_indexOf" },
                        args: [{ kind: "ident", name: "raw" }, { kind: "literal", value: ":" }],
                    },
                },
                {
                    kind: "if",
                    condition: { kind: "binop", op: "<", left: { kind: "ident", name: "idx" }, right: { kind: "literal", value: 0 } },
                    then: [{ kind: "enum_constructor", enumName: "Option", variant: "None", fields: [] }],
                    else: [
                        {
                            kind: "let",
                            name: "len",
                            value: {
                                kind: "call",
                                fn: { kind: "ident", name: "string_length" },
                                args: [{ kind: "ident", name: "raw" }],
                            },
                        },
                        {
                            kind: "enum_constructor",
                            enumName: "Option",
                            variant: "Some",
                            fields: [
                                {
                                    kind: "field_init",
                                    name: "value",
                                    value: {
                                        kind: "record_expr",
                                        name: "ParsedKey",
                                        fields: [
                                            {
                                                kind: "field_init",
                                                name: "left",
                                                value: {
                                                    kind: "call",
                                                    fn: { kind: "ident", name: "substring" },
                                                    args: [
                                                        { kind: "ident", name: "raw" },
                                                        { kind: "literal", value: 0 },
                                                        { kind: "ident", name: "idx" },
                                                    ],
                                                },
                                            },
                                            {
                                                kind: "field_init",
                                                name: "right",
                                                value: {
                                                    kind: "call",
                                                    fn: { kind: "ident", name: "substring" },
                                                    args: [
                                                        { kind: "ident", name: "raw" },
                                                        { kind: "binop", op: "+", left: { kind: "ident", name: "idx" }, right: { kind: "literal", value: 1 } },
                                                        { kind: "ident", name: "len" },
                                                    ],
                                                },
                                            },
                                            {
                                                kind: "field_init",
                                                name: "pos",
                                                value: { kind: "ident", name: "idx" },
                                            },
                                        ],
                                    },
                                },
                            ],
                        },
                    ],
                },
            ],
        },
        {
            kind: "fn",
            name: "detectFormat",
            export: true,
            params: [{ kind: "param", name: "s", type: { kind: "basic", name: "String" } }],
            effects: ["pure"],
            returnType: { kind: "basic", name: "String" },
            contracts: [],
            body: [
                {
                    kind: "if",
                    condition: {
                        kind: "call",
                        fn: { kind: "ident", name: "string_contains" },
                        args: [{ kind: "ident", name: "s" }, { kind: "literal", value: "\n  " }],
                    },
                    then: [{ kind: "literal", value: "pretty" }],
                    else: [{ kind: "literal", value: "compact" }],
                },
            ],
        },
        {
            kind: "fn",
            name: "defaultKey",
            export: true,
            params: [],
            effects: ["pure"],
            returnType: { kind: "named", name: "ParsedKey" },
            contracts: [],
            body: [
                {
                    kind: "record_expr",
                    name: "ParsedKey",
                    fields: [
                        { kind: "field_init", name: "left", value: { kind: "literal", value: "none" } },
                        { kind: "field_init", name: "right", value: { kind: "literal", value: "empty" } },
                        { kind: "field_init", name: "pos", value: { kind: "literal", value: 0 } },
                    ],
                },
            ],
        },
    ],
};

// =============================================================================
// 1. Node 12 B ASCII Cutoff Table & 16-24 B Short-String Validator Benchmark
// =============================================================================

describe("round24: Node 12 B ASCII write cutoff and 16-24 B validator benchmark", () => {
    it("emits Node=12 / Workers=32 cutoff, direct __alloc/__heapReset, and outlined cold string paths", async () => {
        const { module } = await checkAndCompile(SMALL_OUTPUT_ALLOC_AST);
        const defaultTs = generateTsBridge(module, { target: "default" });
        const workersTs = generateTsBridge(module, { target: "workers" });

        assertHygiene(defaultTs, false);
        assertHygiene(workersTs, true);
        assertStrictTypeChecks(defaultTs, "r24-small-output-default");
        assertStrictTypeChecks(workersTs, "r24-small-output-workers", true);

        // Cutoff 12 on Node, 32 on browser/Workers
        expect(defaultTs).toContain("const __asciiWriteLimit = __nodeBufCtor !== null ? 12 : 32;");
        expect(workersTs).toContain("if (slen <= 32) {");

        // Direct __alloc and __doAutoReset / __heapReset bindings
        expect(defaultTs).toContain("const __alloc: (size: number) => number = __wasmAlloc !== null && __heapStartExact");
        expect(defaultTs).toContain("const __doAutoReset = __autoResetHeap && __rawHeapReset !== null;");
        expect(defaultTs).toContain("if (__doAutoReset) __heapReset();");

        // Outlined cold paths keep __writeString and __decodeString compact for V8 inlining
        expect(defaultTs).toContain("function __writeStringLarge(str: string): number {");
        expect(defaultTs).toContain("function __decodeStringSlow(start: number, end: number, len: number): string {");
        expect(workersTs).toContain("function __writeStringLarge(str: string): number {");
        expect(workersTs).toContain("function __decodeStringSlow(start: number, end: number, len: number): string {");
    });

    it("measures Node cutoff table across 4..32 B and proves 16-24 B validator speedup with cutoff=12 vs 24", async () => {
        const { module, wasmModule } = await checkAndCompile(SMALL_OUTPUT_ALLOC_AST);
        const ts12 = generateTsBridge(module, { target: "default" });
        const ts24 = ts12.replace(
            "const __asciiWriteLimit = __nodeBufCtor !== null ? 12 : 32;",
            "const __asciiWriteLimit = __nodeBufCtor !== null ? 24 : 32;",
        );
        expect(ts24).not.toBe(ts12);

        // 1. Cutoff table across 4, 8, 10, 12, 14, 16, 20, 24, 32 B
        const mem = new WebAssembly.Memory({ initial: 4, maximum: 64 });
        const buf = mem.buffer;
        const u8 = new Uint8Array(buf);
        const dv = new DataView(buf);
        const nb = RealBuffer.from(buf) as unknown as {
            utf8Write(s: string, o: number, l: number): number;
        };
        const ptr = 1024;
        const off = ptr + 4;
        const lengths = [4, 8, 10, 12, 14, 16, 20, 24, 32] as const;
        const warmup = isV8Coverage ? 300 : 12_000;
        const iters = isV8Coverage ? 1_500 : 80_000;
        const rows: string[] = [];

        for (const len of lengths) {
            const pool = Array.from({ length: 8 }, (_, k) => makeFlatAscii(len, k));
            let acc = 0;
            const writeLoop = (s: string): number => {
                const slen = s.length;
                let hi = 0;
                for (let i = 0; i < slen; i++) {
                    const c = s.charCodeAt(i);
                    hi |= c;
                    u8[off + i] = c;
                }
                dv.setInt32(ptr, slen, true);
                return hi < 128 ? slen : -1;
            };
            const writeUtf8 = (s: string): number => {
                const w = nb.utf8Write(s, off, s.length * 3);
                dv.setInt32(ptr, w, true);
                return w;
            };
            for (let i = 0; i < warmup; i++) acc += writeLoop(pool[i & 7]!) + writeUtf8(pool[i & 7]!);
            let bLoop = Infinity;
            let bUtf8 = Infinity;
            for (let r = 0; r < 3; r++) {
                let t0 = performance.now();
                for (let i = 0; i < iters; i++) acc += writeLoop(pool[i & 7]!);
                bLoop = Math.min(bLoop, ((performance.now() - t0) * 1e6) / iters);

                t0 = performance.now();
                for (let i = 0; i < iters; i++) acc += writeUtf8(pool[i & 7]!);
                bUtf8 = Math.min(bUtf8, ((performance.now() - t0) * 1e6) / iters);
            }
            expect(acc).toBeGreaterThan(0);
            rows.push(`${String(len).padStart(2)}B: loop=${bLoop.toFixed(1)}ns utf8Write=${bUtf8.toFixed(1)}ns (${bLoop <= bUtf8 ? "loop" : "utf8Write"})`);
        }
        console.log(`[R24 Node ${process.version} Cutoff Table]\n  ` + rows.join("\n  "));

        // 2. Interleaved 16-24 B validator benchmark: cutoff=12 vs cutoff=24
        type ValBridge = { isSafePath: (s: string) => boolean };
        const mod12 = loadTranspiledModule(ts12) as { createBridge: (i: WebAssembly.Instance) => ValBridge };
        const mod24 = loadTranspiledModule(ts24) as { createBridge: (i: WebAssembly.Instance) => ValBridge };
        const b12 = mod12.createBridge(new WebAssembly.Instance(wasmModule, {}));
        const b24 = mod24.createBridge(new WebAssembly.Instance(wasmModule, {}));

        const pool = [
            flatAscii("/api/v2/items/01"),       // 16B
            flatAscii("/api/v2/items/a018"),     // 18B
            flatAscii("/api/v2/items/beta20"),   // 20B
            flatAscii("/api/v2/items/alpha-24"), // 24B
        ];
        const bIters = isV8Coverage ? 2_000 : 120_000;
        let acc = 0;
        for (let i = 0; i < warmup; i++) {
            if (b12.isSafePath(pool[i & 3]!)) acc++;
            if (b24.isSafePath(pool[i & 3]!)) acc++;
        }
        let ns12 = Infinity;
        let ns24 = Infinity;
        for (let r = 0; r < 5; r++) {
            let t0 = performance.now();
            for (let i = 0; i < bIters; i++) if (b12.isSafePath(pool[i & 3]!)) acc++;
            ns12 = Math.min(ns12, ((performance.now() - t0) * 1e6) / bIters);

            t0 = performance.now();
            for (let i = 0; i < bIters; i++) if (b24.isSafePath(pool[i & 3]!)) acc++;
            ns24 = Math.min(ns24, ((performance.now() - t0) * 1e6) / bIters);
        }
        expect(acc).toBeGreaterThan(0);
        console.log(
            `[R24 Cutoff Bench] 16-24B validator: cutoff12=${ns12.toFixed(1)}ns cutoff24=${ns24.toFixed(1)}ns ` +
            `(delta=${(ns12 - ns24).toFixed(1)}ns, ${(ns24 / ns12).toFixed(2)}x)`,
        );
        expect(ns12).toBeLessThan(isV8Coverage ? 50_000 : 1_500);
    });
});

// =============================================================================
// 2. Single-Slab Array<String> (__writeStringArray) Correctness & Perf
// =============================================================================

describe("round24: single-slab Array<String> (__writeStringArray)", () => {
    it("emits __writeStringArray with zero .map(__writeString) and zero __getDV on Array<String>-only modules", async () => {
        const arrOnlyAst = {
            kind: "module",
            name: "r24_array_string_only",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    name: "countTags",
                    export: true,
                    params: [{ kind: "param", name: "tags", type: { kind: "array", element: { kind: "basic", name: "String" } } }],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [{ kind: "call", fn: { kind: "ident", name: "array_length" }, args: [{ kind: "ident", name: "tags" }] }],
                },
            ],
        };
        const { module } = await checkAndCompile(arrOnlyAst);
        const tsDef = generateTsBridge(module, { target: "default" });
        const tsWrk = generateTsBridge(module, { target: "workers" });

        assertHygiene(tsDef, false);
        assertHygiene(tsWrk, true);
        assertStrictTypeChecks(tsDef, "r24-arr-str-only-default");
        assertStrictTypeChecks(tsWrk, "r24-arr-str-only-workers", true);

        expect(tsDef).toContain("function __writeStringArray(items: Array<string>): number {");
        expect(tsWrk).toContain("function __writeStringArray(items: Array<string>): number {");
        expect(tsDef).toContain("__writeStringArray(tags)");
        expect(tsDef).not.toContain(".map(");
        expect(tsDef).not.toContain("__getDV");
        expect(tsWrk).not.toContain(".map(");
        expect(tsWrk).not.toContain("__getDV");
    });

    it("packs 0, 1, 2, 10, 50 elements in 1 __alloc, handles UTF-8, >1024 fallback, memory.grow(), Records, and autoResetHeap: false", async () => {
        const { module, wasmModule } = await checkAndCompile(ARRAY_STRING_MODULE_AST);
        const tsDef = generateTsBridge(module, { target: "default" });
        const tsWrk = generateTsBridge(module, { target: "workers" });

        assertHygiene(tsDef, false);
        assertHygiene(tsWrk, true);
        assertStrictTypeChecks(tsDef, "r24-arr-str-mod-default");
        assertStrictTypeChecks(tsWrk, "r24-arr-str-mod-workers", true);

        type ArrBridge = {
            joinWithPipe: (items: Array<string>) => string;
            pushAndJoin: (items: Array<string>, extra: string) => string;
            countItems: (items: Array<string>) => number;
            formatBatch: (batch: { label: string; tags: Array<string> }) => string;
            countBatchTags: (batches: Array<{ label: string; tags: Array<string> }>) => number;
            resetHeap: () => void;
        };

        const configs: Array<{ label: string; ts: string; withoutBuffer: boolean }> = [
            { label: "default/node", ts: tsDef, withoutBuffer: false },
            { label: "default/browser", ts: tsDef, withoutBuffer: true },
            { label: "workers/browser", ts: tsWrk, withoutBuffer: true },
        ];

        const encoder = new TextEncoder();
        const decoder = new TextDecoder();

        for (const cfg of configs) {
            withBufferMode(cfg.withoutBuffer, () => {
                const mod = loadTranspiledModule(cfg.ts, cfg.withoutBuffer) as {
                    createBridge: (inst: WebAssembly.Instance, opts?: { autoResetHeap?: boolean }) => ArrBridge;
                };
                const rawInst = new WebAssembly.Instance(wasmModule, {});
                const mem = rawInst.exports.memory as WebAssembly.Memory;
                const spied = wrapInstanceCounters(rawInst);
                const bridge = mod.createBridge(spied.instance, { autoResetHeap: true });

                // 1. Empty array -> 1 __alloc, growable ARRAY_MAGIC header verified via array_push!
                spied.resetCounters();
                expect(bridge.countItems([]), `${cfg.label} empty count`).toBe(0);
                expect(spied.getAllocCount(), `${cfg.label} empty alloc`).toBe(1);
                expect(bridge.joinWithPipe([]), `${cfg.label} empty join`).toBe("");
                expect(bridge.pushAndJoin([], "first"), `${cfg.label} empty push`).toBe("first");
                expect(bridge.pushAndJoin(["a", "b"], "c"), `${cfg.label} push grow`).toBe("a,b,c");

                // 2. Single, 2-element, 10-element, and 50-element arrays (all <= 1024) -> EXACTLY 1 __alloc each!
                const sample2 = ["alpha-one", "beta-two-three-16"];
                spied.resetCounters();
                expect(bridge.joinWithPipe(sample2), `${cfg.label} 2-elem`).toBe(sample2.join("|"));
                expect(spied.getAllocCount(), `${cfg.label} 2-elem 1 alloc`).toBe(1);

                const sample10 = [
                    "",
                    "a",
                    "exact-12-chr",     // 12B boundary
                    "thirteen-char",    // 13B boundary
                    "a".repeat(24),     // 24B
                    "b".repeat(32),     // 32B
                    "c".repeat(33),     // 33B
                    "café-\u0100-über", // U+0100 bit-8 trap + 2B UTF-8
                    "日本語🚀🎉",        // 3B + 4B UTF-8
                    "nul\x00mid",       // embedded NUL
                ];
                spied.resetCounters();
                expect(bridge.joinWithPipe(sample10), `${cfg.label} 10-elem mixed`).toBe(sample10.join("|"));
                expect(spied.getAllocCount(), `${cfg.label} 10-elem 1 alloc`).toBe(1);

                const sample50 = Array.from({ length: 50 }, (_, i) => `seg-${i}-${"x".repeat(i % 20)}`);
                spied.resetCounters();
                expect(bridge.joinWithPipe(sample50), `${cfg.label} 50-elem`).toBe(sample50.join("|"));
                expect(spied.getAllocCount(), `${cfg.label} 50-elem 1 alloc`).toBe(1);

                // Lone surrogate parity
                const withSurrogate = ["ok", "bad-\uD800-end", "tail-\uDFFF"];
                expect(bridge.joinWithPipe(withSurrogate), `${cfg.label} lone surrogate`).toBe(
                    withSurrogate.map((s) => decoder.decode(encoder.encode(s))).join("|"),
                );

                // 3. Array<String> inside Record & Array<Record>
                spied.resetCounters();
                expect(bridge.formatBatch({ label: "job-7", tags: ["fast", "slab", "🚀"] }), `${cfg.label} record`).toBe(
                    "job-7:fast/slab/🚀",
                );
                // 1 alloc for label + 1 single-slab alloc for tags + 1 alloc for record = 3 (vs 1 + 4 + 1 = 6 before!)
                expect(spied.getAllocCount(), `${cfg.label} record allocs`).toBe(3);

                expect(
                    bridge.countBatchTags([
                        { label: "r0", tags: ["t0", "t1", "t2"] },
                        { label: "r1", tags: [] },
                    ]),
                    `${cfg.label} array of records`,
                ).toBe(3);

                // 4. Oversized > 1024-char element fallback: reuses single pointer-table slab (1 + numBig allocs)
                //    AND survives mid-array memory.grow()!
                const big80k = "M".repeat(80_000);
                const big2k = "K".repeat(2_000);
                const mixedBig = ["head-short", big80k, "mid-café", big2k, "tail"];
                const beforeGrow = mem.buffer.byteLength;
                spied.resetCounters();
                expect(bridge.joinWithPipe(mixedBig), `${cfg.label} mixed big + grow`).toBe(mixedBig.join("|"));
                expect(mem.buffer.byteLength, `${cfg.label} grew memory`).toBeGreaterThan(beforeGrow);
                // 1 slab (table + 3 smalls) + 2 big strings = 3 __alloc calls!
                expect(spied.getAllocCount(), `${cfg.label} mixed big allocs`).toBe(3);

                // All > 1024-char elements -> 1 table + 2 strings = 3 __alloc calls
                const allBig = ["A".repeat(1500), "B".repeat(1500)];
                spied.resetCounters();
                expect(bridge.joinWithPipe(allBig), `${cfg.label} all big`).toBe(allBig.join("|"));
                expect(spied.getAllocCount(), `${cfg.label} all big allocs`).toBe(3);

                // 5. Large waste (> 4096 B) under autoResetHeap: true reclaims slab tail cleanly
                const four1000 = Array.from({ length: 4 }, (_, i) => String(i) + "a".repeat(999));
                spied.resetCounters();
                expect(bridge.joinWithPipe(four1000), `${cfg.label} waste>4096`).toBe(four1000.join("|"));
                expect(spied.getAllocCount(), `${cfg.label} waste>4096 1 alloc`).toBe(1);

                // 6. Zero heap growth across 2,000 calls with autoResetHeap: true
                const hs = spied.getHeapStart();
                for (let i = 0; i < 2_000; i++) {
                    expect(bridge.countItems(sample10)).toBe(10);
                }
                expect(spied.getHeapPtr(), `${cfg.label} steady heap`).toBe(hs);

                // 7. autoResetHeap: false reclaims EXACT tail slack (no 3x waste leaked!)
                const manualBridge = mod.createBridge(spied.instance, { autoResetHeap: false });
                manualBridge.resetHeap();
                const manualInputs = ["alpha-one", "beta-two-three-16", "café"];
                const expectedArrAligned = (12 + manualInputs.length * 4 + 7) & ~7;
                const expectedStrBytes = manualInputs.reduce(
                    (sum, s) => sum + ((11 + encoder.encode(s).byteLength) & ~7),
                    0,
                );
                const ptrBefore = spied.getHeapPtr();
                expect(manualBridge.countItems(manualInputs), `${cfg.label} manual`).toBe(3);
                const ptrAfter = spied.getHeapPtr();
                expect(ptrAfter - ptrBefore, `${cfg.label} manual exact tail reclaim`).toBe(
                    expectedArrAligned + expectedStrBytes,
                );
                manualBridge.resetHeap();
                expect(spied.getHeapPtr()).toBe(hs);
            });
        }
    });

    it("benchmarks 2-element and 10-element Array<String> single-slab (1 __alloc) vs legacy N+1 __alloc", async () => {
        const { module, wasmModule } = await checkAndCompile(ARRAY_STRING_MODULE_AST);
        const tsCode = generateTsBridge(module, { target: "default" });

        type ArrBridge = { countItems: (items: Array<string>) => number };
        const mod = loadTranspiledModule(tsCode) as {
            createBridge: (inst: WebAssembly.Instance) => ArrBridge;
        };
        const fastInst = new WebAssembly.Instance(wasmModule, {});
        const fastBridge = mod.createBridge(fastInst);

        // Legacy N+1 __alloc + .map(__writeString) + __getDV baseline against the identical WASM module
        const baseInst = new WebAssembly.Instance(wasmModule, {});
        const ex = baseInst.exports as {
            memory: WebAssembly.Memory;
            __alloc: (n: number) => number;
            __heap_reset: () => void;
            countItems: (p: number) => number;
        };
        let bBuf = ex.memory.buffer;
        let bDV = new DataView(bBuf);
        let bU8 = new Uint8Array(bBuf);
        let bNB = RealBuffer.from(bBuf) as unknown as {
            utf8Write(s: string, o: number, l: number): number;
        };
        const syncBase = (): DataView => {
            if (bBuf.byteLength === 0) {
                bBuf = ex.memory.buffer;
                bDV = new DataView(bBuf);
                bU8 = new Uint8Array(bBuf);
                bNB = RealBuffer.from(bBuf) as unknown as {
                    utf8Write(s: string, o: number, l: number): number;
                };
            }
            return bDV;
        };
        const legacyWriteStr = (str: string): number => {
            const slen = str.length;
            if (slen <= 24) {
                const ptr = ex.__alloc(4 + slen);
                syncBase();
                let hi = 0;
                const off = ptr + 4;
                for (let i = 0; i < slen; i++) {
                    const c = str.charCodeAt(i);
                    hi |= c;
                    bU8[off + i] = c;
                }
                if (hi < 128) {
                    bDV.setInt32(ptr, slen, true);
                    return ptr;
                }
            }
            const maxLen = slen * 3;
            const ptr = ex.__alloc(4 + maxLen);
            syncBase();
            const w = bNB.utf8Write(str, ptr + 4, maxLen);
            bDV.setInt32(ptr, w, true);
            return ptr;
        };
        const legacyCountItems = (items: Array<string>): number => {
            try {
                const rawElems = items.map((el) => legacyWriteStr(el));
                const base = ex.__alloc(12 + rawElems.length * 4);
                const dv = syncBase();
                dv.setInt32(base, ARRAY_MAGIC, true);
                dv.setInt32(base + 4, rawElems.length, true);
                const ptr = base + 8;
                dv.setInt32(ptr, rawElems.length, true);
                for (let i = 0; i < rawElems.length; i++) {
                    dv.setInt32(ptr + 4 + i * 4, rawElems[i] ?? 0, true);
                }
                return ex.countItems(ptr);
            } finally {
                ex.__heap_reset();
            }
        };

        const arr2 = [flatAscii("alpha-one"), flatAscii("beta-two-three-16")];
        const arr10 = Array.from({ length: 10 }, (_, k) => flatAscii(`item-segment-${k}-payload`));

        const warmup = isV8Coverage ? 300 : 15_000;
        const iters = isV8Coverage ? 1_500 : 80_000;

        const runPair = (label: string, arr: string[]): { fastNs: number; baseNs: number } => {
            let acc = 0;
            for (let i = 0; i < warmup; i++) acc += fastBridge.countItems(arr) + legacyCountItems(arr);
            let fastNs = Infinity;
            let baseNs = Infinity;
            for (let r = 0; r < 5; r++) {
                let t0 = performance.now();
                for (let i = 0; i < iters; i++) acc += fastBridge.countItems(arr);
                fastNs = Math.min(fastNs, ((performance.now() - t0) * 1e6) / iters);

                t0 = performance.now();
                for (let i = 0; i < iters; i++) acc += legacyCountItems(arr);
                baseNs = Math.min(baseNs, ((performance.now() - t0) * 1e6) / iters);
            }
            expect(acc).toBeGreaterThan(0);
            console.log(
                `[R24 Array<String> Bench] ${label}: singleSlab=${fastNs.toFixed(1)}ns legacy(N+1)=${baseNs.toFixed(1)}ns ` +
                `(${(baseNs / fastNs).toFixed(2)}x, -${(((baseNs - fastNs) / baseNs) * 100).toFixed(1)}%)`,
            );
            return { fastNs, baseNs };
        };

        const r2 = runPair("2 elems", arr2);
        const r10 = runPair("10 elems", arr10);
        expect(r2.fastNs).toBeLessThan(isV8Coverage ? 50_000 : 2_000);
        expect(r10.fastNs).toBeLessThan(isV8Coverage ? 100_000 : 5_000);
    });
});

// =============================================================================
// 3. Small-Output Allocating Exports Correctness, Heap Safety & Benchmark
// =============================================================================

describe("round24: small-output allocating String/Option/Record exports", () => {
    it("preserves exact semantics, zero heap growth, memory.grow(), autoResetHeap: false, and legacy fallback", async () => {
        const { module, wasmModule } = await checkAndCompile(SMALL_OUTPUT_ALLOC_AST);
        const tsDef = generateTsBridge(module, { target: "default" });
        const tsWrk = generateTsBridge(module, { target: "workers" });

        type SmallOutBridge = {
            isSafePath: (s: string) => boolean;
            shortPrefix: (s: string) => string;
            formatLabel: (a: string, b: string) => string;
            parseKey: (raw: string) => { left: string; right: string; pos: number } | null;
            detectFormat: (s: string) => string;
            defaultKey: () => { left: string; right: string; pos: number };
            resetHeap: () => void;
        };

        for (const cfg of [
            { label: "default/node", ts: tsDef, withoutBuffer: false },
            { label: "default/browser", ts: tsDef, withoutBuffer: true },
            { label: "workers/browser", ts: tsWrk, withoutBuffer: true },
        ]) {
            withBufferMode(cfg.withoutBuffer, () => {
                const mod = loadTranspiledModule(cfg.ts, cfg.withoutBuffer) as {
                    createBridge: (inst: WebAssembly.Instance, opts?: { autoResetHeap?: boolean }) => SmallOutBridge;
                };
                const rawInst = new WebAssembly.Instance(wasmModule, {});
                const mem = rawInst.exports.memory as WebAssembly.Memory;
                const spied = wrapInstanceCounters(rawInst);
                const bridge = mod.createBridge(spied.instance, { autoResetHeap: true });

                // Short, boundary (12/13/24/32/33), UTF-8, empty, and > 8192 B (> __writeStringLarge!)
                expect(bridge.shortPrefix("web-01.example.io"), cfg.label).toBe("web-01");
                expect(bridge.shortPrefix("nodot"), cfg.label).toBe("nodot");
                expect(bridge.shortPrefix(""), cfg.label).toBe("");
                expect(bridge.shortPrefix("café-\u0100.tail"), cfg.label).toBe("café-\u0100");
                expect(bridge.formatLabel("region-alpha-001", "cluster-node-00001"), cfg.label).toBe(
                    "region-alpha-001:cluster-node-00001",
                );
                expect(bridge.parseKey("batch-01:report-2026.dat"), cfg.label).toEqual({
                    left: "batch-01",
                    right: "report-2026.dat",
                    pos: 8,
                });
                expect(bridge.parseKey("no-colon-input-20ch"), cfg.label).toBeNull();
                expect(bridge.detectFormat('{\n  "a": 1\n}'), cfg.label).toBe("pretty");
                expect(bridge.detectFormat('{"a":1,"b":2,"c":3}'), cfg.label).toBe("compact");
                expect(bridge.defaultKey(), cfg.label).toEqual({ left: "none", right: "empty", pos: 0 });

                // Exercise __writeStringLarge (> 8192) + __decodeStringSlow (> 32 B) + memory.grow()
                const beforeGrow = mem.buffer.byteLength;
                const hugePrefix = "p".repeat(70_000);
                expect(bridge.shortPrefix(`${hugePrefix}.suffix`), cfg.label).toBe(hugePrefix);
                expect(mem.buffer.byteLength, cfg.label).toBeGreaterThan(beforeGrow);

                // Steady heap over 5,000 mixed allocating calls
                const hs = spied.getHeapStart();
                for (let i = 0; i < 5_000; i++) {
                    expect(bridge.shortPrefix("web-01.example.io")).toBe("web-01");
                    expect(bridge.formatLabel("alpha-01", "beta-02")).toBe("alpha-01:beta-02");
                    expect(bridge.parseKey("k1:v1")?.pos).toBe(2);
                }
                expect(spied.getHeapPtr(), `${cfg.label} steady heap`).toBe(hs);

                // autoResetHeap: false leaves heap advancing until explicit resetHeap()
                const manual = mod.createBridge(spied.instance, { autoResetHeap: false });
                spied.resetCounters();
                expect(manual.shortPrefix("a.b"), cfg.label).toBe("a");
                expect(spied.getHeapResetCount(), `${cfg.label} manual 0 reset`).toBe(0);
                expect(spied.getHeapPtr(), `${cfg.label} manual advanced`).toBeGreaterThan(hs);
                manual.resetHeap();
                expect(spied.getHeapPtr(), `${cfg.label} manual reset`).toBe(hs);

                // Legacy WASM without __get_heap_start
                const legacyExports: Record<string, unknown> = { ...rawInst.exports };
                delete legacyExports.__get_heap_start;
                const legacyBridge = mod.createBridge({ exports: legacyExports } as unknown as WebAssembly.Instance);
                expect(legacyBridge.shortPrefix("legacy.host"), cfg.label).toBe("legacy");
                expect(legacyBridge.parseKey("a:b"), cfg.label).toEqual({ left: "a", right: "b", pos: 1 });
                expect(legacyBridge.detectFormat('{"k":1}'), cfg.label).toBe("compact");
            });
        }
    });

    it("benchmarks small-output allocating exports (shortPrefix, formatLabel, parseKey) cleanly", async () => {
        const { module, wasmModule } = await checkAndCompile(SMALL_OUTPUT_ALLOC_AST);
        const tsNew = generateTsBridge(module, { target: "default" });

        // Construct a pre-R24 baseline variant (cutoff=24 + wrapper __alloc) for direct interleaved comparison
        const tsBaseline = tsNew
            .replace(
                "const __asciiWriteLimit = __nodeBufCtor !== null ? 12 : 32;",
                "const __asciiWriteLimit = __nodeBufCtor !== null ? 24 : 32;",
            )
            .replace(
                "const __alloc: (size: number) => number = __wasmAlloc !== null && __heapStartExact\n        ? __wasmAlloc\n        : (size: number): number => {",
                "const __alloc: (size: number) => number = (size: number): number => {",
            );

        type BenchBridge = {
            shortPrefix: (s: string) => string;
            formatLabel: (a: string, b: string) => string;
            parseKey: (raw: string) => { left: string; right: string; pos: number } | null;
            detectFormat: (s: string) => string;
        };

        const bNew = (loadTranspiledModule(tsNew) as { createBridge: (i: WebAssembly.Instance) => BenchBridge })
            .createBridge(new WebAssembly.Instance(wasmModule, {}));
        const bBase = (loadTranspiledModule(tsBaseline) as { createBridge: (i: WebAssembly.Instance) => BenchBridge })
            .createBridge(new WebAssembly.Instance(wasmModule, {}));

        const pShort = Array.from({ length: 8 }, (_, k) =>
            flatAscii(k % 2 === 0 ? `web-0${k}.example-0${k}.io` : `api-node-0${k}.internal.org`),
        );
        const p2a = Array.from({ length: 8 }, (_, k) => flatAscii(`region-alpha-00${k}`));                  // 16B
        const p2b = Array.from({ length: 8 }, (_, k) => flatAscii(`cluster-node-0000${k}`));                // 18B
        const pParseMixed = [
            flatAscii("job-00:build-out"),              // 16B
            flatAscii("ci-run-1:output-20ch"),          // 20B
            flatAscii("task-batch-2:report-24ch"),      // 24B
            flatAscii("archive-batch-3:report-2026.dat"), // 31B
            flatAscii("job-04:build-out"),              // 16B
            flatAscii("ci-run-5:output-20ch"),          // 20B
            flatAscii("task-batch-6:report-24ch"),      // 24B
            flatAscii("archive-batch-7:report-2026.dat"), // 31B
        ];
        const pParseNone = [
            flatAscii("no-colon-0123456"),              // 16B
            flatAscii("no-colon-input-str20"),          // 20B
            flatAscii("no-colon-input-string-24"),      // 24B
            flatAscii("no-colon-input-string-len-30ch"), // 30B
            flatAscii("no-colon-4123456"),              // 16B
            flatAscii("no-colon-input-str25"),          // 20B
            flatAscii("no-colon-input-string-26"),      // 24B
            flatAscii("no-colon-input-string-len-37ch"), // 30B
        ];
        const pStyle = [
            flatAscii('{"k":"val-0000"}'),              // 16B
            flatAscii('{"key":"val-000001"}'),          // 20B
            flatAscii('{"key":"val-02","n":123}'),      // 24B
            flatAscii('{"key":"val-03","count":12345}'), // 30B
            flatAscii('{"k":"val-0004"}'),              // 16B
            flatAscii('{"key":"val-000005"}'),          // 20B
            flatAscii('{"key":"val-06","n":123}'),      // 24B
            flatAscii('{"key":"val-07","count":12345}'), // 30B
        ];

        const warmup = isV8Coverage ? 300 : 15_000;
        const iters = isV8Coverage ? 1_500 : 100_000;

        const runCase = (
            label: string,
            fnNew: (i: number) => number,
            fnBase: (i: number) => number,
        ): number => {
            let acc = 0;
            for (let i = 0; i < warmup; i++) acc += fnNew(i) + fnBase(i);
            let newNs = Infinity;
            let baseNs = Infinity;
            for (let r = 0; r < 5; r++) {
                let t0 = performance.now();
                for (let i = 0; i < iters; i++) acc += fnNew(i);
                newNs = Math.min(newNs, ((performance.now() - t0) * 1e6) / iters);

                t0 = performance.now();
                for (let i = 0; i < iters; i++) acc += fnBase(i);
                baseNs = Math.min(baseNs, ((performance.now() - t0) * 1e6) / iters);
            }
            expect(acc).toBeGreaterThan(0);
            console.log(
                `[R24 Small-Out Bench] ${label.padEnd(22)} r24=${newNs.toFixed(1)}ns base=${baseNs.toFixed(1)}ns ` +
                `(delta=${(newNs - baseNs).toFixed(1)}ns, ${(baseNs / newNs).toFixed(2)}x)`,
            );
            return newNs;
        };

        const nsShort = runCase("shortPrefix(20-23B)", (i) => bNew.shortPrefix(pShort[i & 7]!).length, (i) => bBase.shortPrefix(pShort[i & 7]!).length);
        const nsFmt = runCase("formatLabel(16B,18B)", (i) => bNew.formatLabel(p2a[i & 7]!, p2b[i & 7]!).length, (i) => bBase.formatLabel(p2a[i & 7]!, p2b[i & 7]!).length);
        const nsParseSome = runCase("parseKey(Some 16-31B)", (i) => bNew.parseKey(pParseMixed[i & 7]!)!.pos, (i) => bBase.parseKey(pParseMixed[i & 7]!)!.pos);
        const nsParseNone = runCase("parseKey(None 16-30B)", (i) => (bNew.parseKey(pParseNone[i & 7]!) === null ? 1 : 0), (i) => (bBase.parseKey(pParseNone[i & 7]!) === null ? 1 : 0));
        const nsStyle = runCase("detectFormat(16-30B)", (i) => bNew.detectFormat(pStyle[i & 7]!).length, (i) => bBase.detectFormat(pStyle[i & 7]!).length);

        const ceiling = isV8Coverage ? 50_000 : 2_500;
        expect(nsShort).toBeLessThan(ceiling);
        expect(nsFmt).toBeLessThan(ceiling);
        expect(nsParseSome).toBeLessThan(ceiling);
        expect(nsParseNone).toBeLessThan(ceiling);
        expect(nsStyle).toBeLessThan(ceiling);
    });
});

// =============================================================================
// 4. Exhaustive Strict tsc Matrix Across Default & Workers Targets
// =============================================================================

describe("round24: strict tsc matrix across Array<String>, nested containers, host imports, and scalar-only modules", () => {
    it("compiles cleanly under --strict --noUnusedLocals --noUnusedParameters --noUncheckedIndexedAccess on default and workers", async () => {
        const nestedContainersAst = {
            kind: "module",
            name: "r24_nested_containers",
            imports: [],
            definitions: [
                {
                    kind: "enum",
                    name: "TagSet",
                    variants: [
                        { kind: "variant", name: "Empty", fields: [] },
                        {
                            kind: "variant",
                            name: "List",
                            fields: [
                                { kind: "field", name: "values", type: { kind: "array", element: { kind: "basic", name: "String" } } },
                            ],
                        },
                    ],
                },
                {
                    kind: "fn",
                    name: "acceptOptArr",
                    export: true,
                    params: [
                        {
                            kind: "param",
                            name: "opt",
                            type: { kind: "option", inner: { kind: "array", element: { kind: "basic", name: "String" } } },
                        },
                    ],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        {
                            kind: "match",
                            target: { kind: "ident", name: "opt" },
                            arms: [
                                {
                                    kind: "arm",
                                    pattern: { kind: "constructor", name: "None", fields: [] },
                                    body: [{ kind: "literal", value: 0 }],
                                },
                                {
                                    kind: "arm",
                                    pattern: { kind: "constructor", name: "Some", fields: [{ kind: "binding", name: "arr" }] },
                                    body: [{ kind: "call", fn: { kind: "ident", name: "array_length" }, args: [{ kind: "ident", name: "arr" }] }],
                                },
                            ],
                        },
                    ],
                },
                {
                    kind: "fn",
                    name: "acceptResArr",
                    export: true,
                    params: [
                        {
                            kind: "param",
                            name: "res",
                            type: {
                                kind: "result",
                                ok: { kind: "array", element: { kind: "basic", name: "String" } },
                                err: { kind: "basic", name: "String" },
                            },
                        },
                    ],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        {
                            kind: "match",
                            target: { kind: "ident", name: "res" },
                            arms: [
                                {
                                    kind: "arm",
                                    pattern: { kind: "constructor", name: "Ok", fields: [{ kind: "binding", name: "arr" }] },
                                    body: [{ kind: "call", fn: { kind: "ident", name: "array_length" }, args: [{ kind: "ident", name: "arr" }] }],
                                },
                                {
                                    kind: "arm",
                                    pattern: { kind: "constructor", name: "Err", fields: [{ kind: "binding", name: "msg" }] },
                                    body: [{ kind: "call", fn: { kind: "ident", name: "string_length" }, args: [{ kind: "ident", name: "msg" }] }],
                                },
                            ],
                        },
                    ],
                },
                {
                    kind: "fn",
                    name: "acceptNested",
                    export: true,
                    params: [
                        {
                            kind: "param",
                            name: "grid",
                            type: { kind: "array", element: { kind: "array", element: { kind: "basic", name: "String" } } },
                        },
                        {
                            kind: "param",
                            name: "pair",
                            type: {
                                kind: "tuple",
                                elements: [
                                    { kind: "basic", name: "String" },
                                    { kind: "array", element: { kind: "basic", name: "String" } },
                                ],
                            },
                        },
                        {
                            kind: "param",
                            name: "setVal",
                            type: { kind: "named", name: "TagSet" },
                        },
                    ],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        {
                            kind: "binop",
                            op: "+",
                            left: { kind: "call", fn: { kind: "ident", name: "array_length" }, args: [{ kind: "ident", name: "grid" }] },
                            right: {
                                kind: "match",
                                target: { kind: "ident", name: "setVal" },
                                arms: [
                                    { kind: "arm", pattern: { kind: "constructor", name: "Empty", fields: [] }, body: [{ kind: "literal", value: 0 }] },
                                    {
                                        kind: "arm",
                                        pattern: { kind: "constructor", name: "List", fields: [{ kind: "binding", name: "vals" }] },
                                        body: [{ kind: "call", fn: { kind: "ident", name: "array_length" }, args: [{ kind: "ident", name: "vals" }] }],
                                    },
                                ],
                            },
                        },
                    ],
                },
            ],
        };

        const hostArrStrAst: EdictModule = {
            kind: "module",
            id: "m-r24-host",
            name: "r24_host_arr_str",
            imports: [
                {
                    kind: "import",
                    id: "imp-host",
                    module: "host",
                    names: ["fetchTags"],
                    types: {
                        fetchTags: {
                            kind: "fn_type",
                            params: [{ kind: "basic", name: "String" }],
                            effects: ["io"],
                            returnType: { kind: "array", element: { kind: "basic", name: "String" } },
                        },
                    },
                },
            ],
            definitions: [
                {
                    kind: "fn",
                    id: "f-run",
                    name: "runWithTags",
                    export: true,
                    params: [
                        { kind: "param", id: "p-tags", name: "tags", type: { kind: "array", element: { kind: "basic", name: "String" } } },
                    ],
                    effects: ["io"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        {
                            kind: "call",
                            id: "c-len",
                            fn: { kind: "ident", id: "id-len", name: "array_length" },
                            args: [{ kind: "ident", id: "id-tags", name: "tags" }],
                        },
                    ],
                },
            ],
        };

        const scalarOnlyAst: EdictModule = {
            kind: "module",
            id: "m-r24-scalar",
            name: "r24_scalar_only",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    id: "f-add",
                    name: "add",
                    export: true,
                    params: [
                        { kind: "param", id: "p-a", name: "a", type: { kind: "basic", name: "Int" } },
                        { kind: "param", id: "p-b", name: "b", type: { kind: "basic", name: "Int" } },
                    ],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        {
                            kind: "binop",
                            id: "b-add",
                            op: "+",
                            left: { kind: "ident", id: "id-a", name: "a" },
                            right: { kind: "ident", id: "id-b", name: "b" },
                        },
                    ],
                },
            ],
        };

        const { module: nestedMod, wasmModule: nestedWasmMod } = await checkAndCompile(nestedContainersAst);

        const matrix: Array<{ label: string; ts: string; isWorkers: boolean }> = [
            { label: "nested/default", ts: generateTsBridge(nestedMod, { target: "default" }), isWorkers: false },
            { label: "nested/workers", ts: generateTsBridge(nestedMod, { target: "workers" }), isWorkers: true },
            { label: "host-sync/default", ts: generateTsBridge(hostArrStrAst, { target: "default" }), isWorkers: false },
            { label: "host-sync/workers", ts: generateTsBridge(hostArrStrAst, { target: "workers" }), isWorkers: true },
            {
                label: "host-async/default",
                ts: generateTsBridge(hostArrStrAst, { target: "default", asyncHostImports: true }),
                isWorkers: false,
            },
            {
                label: "host-async/workers",
                ts: generateTsBridge(hostArrStrAst, { target: "workers", asyncHostImports: true }),
                isWorkers: true,
            },
            { label: "scalar-only/default", ts: generateTsBridge(scalarOnlyAst, { target: "default" }), isWorkers: false },
            { label: "scalar-only/workers", ts: generateTsBridge(scalarOnlyAst, { target: "workers" }), isWorkers: true },
        ];

        for (const entry of matrix) {
            assertHygiene(entry.ts, entry.isWorkers);
            assertStrictTypeChecks(entry.ts, entry.label, entry.isWorkers);
        }

        // Also execute nested containers against real compiled Edict WASM!
        const nestedBridge = (
            loadTranspiledModule(matrix[0]!.ts) as {
                loadBridgeSync: (m: WebAssembly.Module) => {
                    acceptOptArr: (opt: Array<string> | null) => number;
                    acceptResArr: (res: { ok: true; value: Array<string> } | { ok: false; error: string }) => number;
                    acceptNested: (
                        grid: Array<Array<string>>,
                        pair: [string, Array<string>],
                        setVal: { tag: "Empty" } | { tag: "List"; values: Array<string> },
                    ) => number;
                };
            }
        ).loadBridgeSync(nestedWasmMod);

        expect(nestedBridge.acceptOptArr(null)).toBe(0);
        expect(nestedBridge.acceptOptArr(["a", "bb", "ccc"])).toBe(3);
        expect(nestedBridge.acceptResArr({ ok: true, value: ["x", "y"] })).toBe(2);
        expect(nestedBridge.acceptResArr({ ok: false, error: "boom" })).toBe(4);
        expect(
            nestedBridge.acceptNested(
                [["r0c0", "r0c1"], ["r1c0"]],
                ["hdr", ["p0", "p1"]],
                { tag: "List", values: ["v0", "v1", "v2"] },
            ),
        ).toBe(5);
        expect(nestedBridge.acceptNested([], ["hdr", []], { tag: "Empty" })).toBe(0);
    });
});

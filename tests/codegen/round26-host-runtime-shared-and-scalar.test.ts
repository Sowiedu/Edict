// =============================================================================
// Round 26 - Shared Host Runtime, Direct Pure Scalar Exports & Tighter Bytes
//            Marshaling in Host-Import Bridges
// =============================================================================
// Verifies:
// 1. Single shared __createBridgeRuntime instance across loadBridge,
//    loadBridgeSync, and loadAsyncBridge:
//    - Exactly ONE __createBridgeRuntime call per loadBridge* call (verified
//      both structurally and via live call-count instrumentation).
//    - __rt.__bindInstance(instance) runs ONCE right after instantiation.
//    - Host import callbacks on pre-bound shared runtimes make ZERO
//      getInstance() / __ensureInstance() calls (only __checkViews() for
//      borrowed Bytes params when memory.grow() detaches the buffer).
//    - Public createHostImports(handlers, getInstance), createAsyncHostImports,
//      createBridge(instance, options), and createAsyncBridge remain 100%
//      backwards-compatible (including dynamic getInstance() instance rebind).
// 2. Direct zero-wrapper pure scalar exports in host-import modules:
//    - Non-allocating exports with scalar params & return (Int, Int64, Float,
//      Bool, Void, plus scalar type aliases) emit direct pass-through calls
//      with ZERO __enterAllocCall, ZERO try/finally, ZERO __exitAllocCall,
//      and ZERO __heapReset.
//    - Allocating or host-calling scalar exports (mayAllocFns.has(fn.name))
//      KEEP full __enterAllocCall / try/finally / __exitAllocCall + __heapReset.
// 3. 3-way Bytes marshaling audit with borrowHostImportBytes: true:
//    - __readBytes in __createBridgeRuntime uses the pooled 8 KB __bytesSlab
//      (verified structurally and via shared backing ArrayBuffer across 170 B
//      outputs with zero aliasing and zero linear-memory aliasing).
//    - __writeBytes has zero redundant view syncs, zero subarray wrappers,
//      zero Buffer.from wrappers, and zero alignment math.
//    - Soundness across memory.grow() inside host callback, memory.grow() in
//      WASM before borrowed host callback, zero heap growth over 2,000 calls,
//      re-entrant host callbacks, autoResetHeap: false, and live JSPI
//      loadAsyncBridge.
// 4. Strict tsc (--strict --noUnusedLocals --noUnusedParameters
//    --noUncheckedIndexedAccess) matrix across BOTH "default" and "workers"
//    targets, plus interleaved best-of-5 benchmarks.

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

let __r26LoadSeq = 0;

function loadTranspiledModule(
    tsCode: string,
    withoutBuffer = false,
): Record<string, unknown> {
    const { code } = esbuild.transformSync(tsCode, {
        loader: "ts",
        format: "cjs",
        target: "es2022",
    });
    const isolatedCode = `/* r26-iso-${++__r26LoadSeq} */\n${code}`;
    return withBufferMode(withoutBuffer, () => {
        const mod = { exports: {} as Record<string, unknown> };
        const fn = new Function("exports", "module", isolatedCode);
        fn(mod.exports, mod);
        return mod.exports;
    });
}

function runTsc(
    files: Record<string, string>,
    lib: string[],
): { ok: true } | { ok: false; output: string } {
    const dir = mkdtempSync(join(tmpdir(), "edict-r26-bridge-"));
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

function makePatternBytes(len: number, seed = 13): Uint8Array {
    const out = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
        out[i] = (i * 31 + seed) & 255;
    }
    return out;
}

function extractFunctionBody(tsCode: string, signaturePrefix: string): string {
    const start = tsCode.indexOf(signaturePrefix);
    expect(start).toBeGreaterThanOrEqual(0);
    const braceStart = tsCode.indexOf("{", start);
    expect(braceStart).toBeGreaterThan(start);
    let depth = 0;
    for (let i = braceStart; i < tsCode.length; i++) {
        const ch = tsCode[i];
        if (ch === "{") depth++;
        else if (ch === "}") {
            depth--;
            if (depth === 0) {
                return tsCode.slice(start, i + 1);
            }
        }
    }
    throw new Error(`Unclosed function body for: ${signaturePrefix}`);
}

const isV8Coverage = Boolean(
    (globalThis as { __vitest_worker__?: { config?: { coverage?: { enabled?: boolean } } } })
        .__vitest_worker__?.config?.coverage?.enabled,
);

const hasNativeJspi =
    typeof (WebAssembly as unknown as { Suspending?: unknown }).Suspending === "function"
    && typeof (WebAssembly as unknown as { promising?: unknown }).promising === "function";

// =============================================================================
// Shared Test ASTs
// =============================================================================

/**
 * Full host-importing Bytes codec module combining:
 * - 3-way `compress(Bytes) -> Bytes` calling host `codec.compressRaw(Bytes) -> Bytes`
 *   and preserving original input when output is not smaller
 * - `growThenCompress(Bytes) -> Bytes` that forces heap growth inside WASM BEFORE
 *   calling borrowed host `codec.compressRaw`, proving pre-bound `__checkViews()`
 *   handles WASM-initiated `memory.grow()` cleanly
 * - Pure scalar exports (including scalar type aliases `ByteSize = Int`,
 *   `SizeOk = Bool`, plus `Int64`, `Float`, `Void`) -> MUST emit zero wrapper
 * - Allocating scalar exports (`allocScalarRecord`, `hostScalarSize`) -> MUST KEEP
 *   `__enterAllocCall` / `try/finally` / `__exitAllocCall` + `__heapReset`
 * - Pure non-allocating `Bytes` scratch export (`hasMagicHeader`)
 * - Pure `String` export (`echoTag`) so Node `Buffer` path is also active
 */
const CODEC_AND_SCALAR_HOST_AST = {
    kind: "module",
    name: "r26_codec_host",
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
            kind: "type",
            name: "ByteSize",
            definition: { kind: "basic", name: "Int" },
        },
        {
            kind: "type",
            name: "SizeOk",
            definition: { kind: "basic", name: "Bool" },
        },
        {
            kind: "record",
            name: "Pair",
            fields: [
                { kind: "field", name: "a", type: { kind: "basic", name: "Int" } },
                { kind: "field", name: "b", type: { kind: "basic", name: "Int" } },
            ],
        },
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
            name: "doubleBytes",
            params: [
                { kind: "param", name: "b", type: { kind: "basic", name: "Bytes" } },
                { kind: "param", name: "rounds", type: { kind: "basic", name: "Int" } },
            ],
            effects: ["pure"],
            returnType: { kind: "basic", name: "Bytes" },
            contracts: [],
            body: [
                {
                    kind: "if",
                    condition: {
                        kind: "binop",
                        op: "<=",
                        left: { kind: "ident", name: "rounds" },
                        right: { kind: "literal", value: 0 },
                    },
                    then: [{ kind: "ident", name: "b" }],
                    else: [
                        {
                            kind: "call",
                            fn: { kind: "ident", name: "doubleBytes" },
                            args: [
                                {
                                    kind: "call",
                                    fn: { kind: "ident", name: "bytes_append" },
                                    args: [{ kind: "ident", name: "b" }, { kind: "ident", name: "b" }],
                                },
                                {
                                    kind: "binop",
                                    op: "-",
                                    left: { kind: "ident", name: "rounds" },
                                    right: { kind: "literal", value: 1 },
                                },
                            ],
                        },
                    ],
                },
            ],
        },
        {
            kind: "fn",
            name: "growThenCompress",
            export: true,
            params: [
                { kind: "param", name: "data", type: { kind: "basic", name: "Bytes" } },
                { kind: "param", name: "rounds", type: { kind: "basic", name: "Int" } },
            ],
            effects: ["io"],
            returnType: { kind: "basic", name: "Bytes" },
            contracts: [],
            body: [
                // Repeatedly double `data` inside WASM (triggering memory.grow())
                // BEFORE invoking the borrowed host import `compressRaw(data)`!
                {
                    kind: "let",
                    name: "pad",
                    value: {
                        kind: "call",
                        fn: { kind: "ident", name: "doubleBytes" },
                        args: [{ kind: "ident", name: "data" }, { kind: "ident", name: "rounds" }],
                    },
                },
                {
                    kind: "if",
                    condition: {
                        kind: "binop",
                        op: ">=",
                        left: {
                            kind: "call",
                            fn: { kind: "ident", name: "bytes_length" },
                            args: [{ kind: "ident", name: "pad" }],
                        },
                        right: { kind: "literal", value: 0 },
                    },
                    then: [
                        {
                            kind: "call",
                            fn: { kind: "ident", name: "compressRaw" },
                            args: [{ kind: "ident", name: "data" }],
                        },
                    ],
                    else: [{ kind: "ident", name: "data" }],
                },
            ],
        },
        {
            kind: "fn",
            name: "should_compress_size",
            export: true,
            params: [
                { kind: "param", name: "len", type: { kind: "named", name: "ByteSize" } },
                { kind: "param", name: "minSize", type: { kind: "named", name: "ByteSize" } },
            ],
            effects: ["pure"],
            returnType: { kind: "named", name: "SizeOk" },
            contracts: [],
            body: [
                {
                    kind: "binop",
                    op: ">=",
                    left: { kind: "ident", name: "len" },
                    right: { kind: "ident", name: "minSize" },
                },
            ],
        },
        {
            kind: "fn",
            name: "scaleRatio",
            export: true,
            params: [
                { kind: "param", name: "a", type: { kind: "basic", name: "Float" } },
                { kind: "param", name: "b", type: { kind: "basic", name: "Float" } },
            ],
            effects: ["pure"],
            returnType: { kind: "basic", name: "Float" },
            contracts: [],
            body: [
                {
                    kind: "binop",
                    op: "/",
                    left: { kind: "ident", name: "a" },
                    right: { kind: "ident", name: "b" },
                },
            ],
        },
        {
            kind: "fn",
            name: "add64",
            export: true,
            params: [
                { kind: "param", name: "a", type: { kind: "basic", name: "Int64" } },
                { kind: "param", name: "b", type: { kind: "basic", name: "Int64" } },
            ],
            effects: ["pure"],
            returnType: { kind: "basic", name: "Int64" },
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
            name: "noopVoid",
            export: true,
            params: [],
            effects: ["pure"],
            contracts: [],
            body: [],
        },
        {
            kind: "fn",
            name: "allocScalarRecord",
            export: true,
            params: [{ kind: "param", name: "n", type: { kind: "basic", name: "Int" } }],
            effects: ["pure"],
            returnType: { kind: "basic", name: "Int" },
            contracts: [],
            body: [
                {
                    kind: "let",
                    name: "p",
                    value: {
                        kind: "record_expr",
                        name: "Pair",
                        fields: [
                            { kind: "field_init", name: "a", value: { kind: "ident", name: "n" } },
                            {
                                kind: "field_init",
                                name: "b",
                                value: {
                                    kind: "binop",
                                    op: "+",
                                    left: { kind: "ident", name: "n" },
                                    right: { kind: "literal", value: 1 },
                                },
                            },
                        ],
                    },
                },
                {
                    kind: "binop",
                    op: "+",
                    left: { kind: "access", target: { kind: "ident", name: "p" }, field: "a" },
                    right: { kind: "access", target: { kind: "ident", name: "p" }, field: "b" },
                },
            ],
        },
        {
            kind: "fn",
            name: "hostScalarSize",
            export: true,
            params: [{ kind: "param", name: "n", type: { kind: "basic", name: "Int" } }],
            effects: ["io"],
            returnType: { kind: "basic", name: "Int" },
            contracts: [],
            body: [
                {
                    kind: "let",
                    name: "buf",
                    value: {
                        kind: "call",
                        fn: { kind: "ident", name: "string_to_bytes" },
                        args: [{ kind: "literal", value: "sample-payload" }],
                    },
                },
                {
                    kind: "binop",
                    op: "+",
                    left: { kind: "ident", name: "n" },
                    right: {
                        kind: "call",
                        fn: { kind: "ident", name: "bytes_length" },
                        args: [
                            {
                                kind: "call",
                                fn: { kind: "ident", name: "compressRaw" },
                                args: [{ kind: "ident", name: "buf" }],
                            },
                        ],
                    },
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
            name: "echoTag",
            export: true,
            params: [{ kind: "param", name: "tag", type: { kind: "basic", name: "String" } }],
            effects: ["pure"],
            returnType: { kind: "basic", name: "String" },
            contracts: [],
            body: [{ kind: "ident", name: "tag" }],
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
// 1. Structural Assertions & Strict TypeScript Matrix
// =============================================================================

describe("round26: shared single runtime, direct scalar exports, and strict tsc matrix", () => {
    it("emits single shared __createBridgeRuntime in loadBridge / loadBridgeSync / loadAsyncBridge, zero wrapper on pure scalars, and keeps wrapper on allocating scalars", async () => {
        const { module, wasm } = await checkAndCompile(CODEC_AND_SCALAR_HOST_AST);

        for (const target of ["default", "workers"] as const) {
            for (const borrowHostImportBytes of [false, true] as const) {
                for (const asyncHostImports of [false, true] as const) {
                    const embedVariants = target === "default" ? [undefined, wasm] : [undefined];
                    for (const embedWasm of embedVariants) {
                        const ts = generateTsBridge(module, {
                            target,
                            borrowHostImportBytes,
                            asyncHostImports,
                            ...(embedWasm ? { embedWasm } : {}),
                        });
                        const label = `codec-${target}-borrow=${borrowHostImportBytes}-async=${asyncHostImports}-embed=${Boolean(embedWasm)}`;
                        assertHygiene(ts, target === "workers");
                        assertStrictTypeChecks(ts, label, target === "workers");

                        // 1. loadBridge, loadBridgeSync, and loadAsyncBridge each create EXACTLY ONE
                        //    __createBridgeRuntime(null, __autoResetHeap), bind ONCE via __rt.__bindInstance(instance),
                        //    and NEVER create a getInstance() closure or call createHostImports / createBridge!
                        for (const loaderSig of [
                            "export async function loadBridge(",
                            "export function loadBridgeSync(",
                            ...(asyncHostImports ? ["export async function loadAsyncBridge("] : []),
                        ]) {
                            const body = extractFunctionBody(ts, loaderSig);
                            const rtCalls = body.match(/__createBridgeRuntime\(/g) ?? [];
                            expect(rtCalls.length).toBe(1);
                            expect(body).toContain("__createBridgeRuntime(null, __autoResetHeap)");
                            expect(body).toContain("__rt.__bindInstance(instance);");
                            expect(body).not.toContain("createHostImports(");
                            expect(body).not.toContain("createAsyncHostImports(");
                            expect(body).not.toContain("createBridge(");
                            expect(body).not.toContain("createAsyncBridge(");
                            expect(body).not.toContain("WASM instance not yet initialized");
                        }

                        // 2. Host import wrapper skips __ensureInstance() when __preBound is true,
                        //    and uses __checkViews() (only byteLength === 0 check) when borrowHostImportBytes is true
                        const hostWrapper = extractFunctionBody(ts, "function __createHostImportsWithRuntime(");
                        if (borrowHostImportBytes) {
                            expect(hostWrapper).toContain("if (__preBound) {\n                    __checkViews();\n                } else {\n                    __ensureInstance();\n                }");
                        } else {
                            expect(hostWrapper).toContain("if (!__preBound) {\n                    __ensureInstance();\n                }");
                            expect(hostWrapper).not.toContain("__checkViews");
                        }

                        // 3. Pure non-allocating scalar exports emit ZERO __enterAllocCall / try / finally / __exitAllocCall / __heapReset!
                        const bridgeBody = extractFunctionBody(ts, "function __createBridgeWithRuntime(");
                        for (const pureScalarSig of [
                            "should_compress_size(",
                            "scaleRatio(",
                            "add64(",
                            "noopVoid(",
                            "main(",
                        ]) {
                            const fnBody = extractFunctionBody(bridgeBody, pureScalarSig);
                            expect(fnBody).not.toContain("__enterAllocCall");
                            expect(fnBody).not.toContain("__exitAllocCall");
                            expect(fnBody).not.toContain("try {");
                            expect(fnBody).not.toContain("finally {");
                            expect(fnBody).not.toContain("__heapReset");
                        }
                        expect(bridgeBody).toContain(
                            "should_compress_size(len: ByteSize, minSize: ByteSize): SizeOk {\n            return (__fn_should_compress_size((len | 0), (minSize | 0)) !== 0);\n        }",
                        );

                        // 4. Allocating & host-calling scalar exports KEEP full __enterAllocCall / try / finally / __exitAllocCall!
                        for (const allocScalarSig of ["allocScalarRecord(", "hostScalarSize("]) {
                            const fnBody = extractFunctionBody(bridgeBody, allocScalarSig);
                            expect(fnBody).toContain("__enterAllocCall();");
                            expect(fnBody).toContain("try {");
                            expect(fnBody).toContain("finally {");
                            expect(fnBody).toContain("__exitAllocCall();");
                        }

                        // 5. __readBytes uses pooled 8 KB __bytesSlab; __writeBytes is minimal
                        expect(ts).toContain("if (__bytesSlab === null || __bytesSlabOff + len > 8192)");
                        expect(ts).toContain("__bytesSlab = new ArrayBuffer(8192);");
                        expect(ts).toContain(
                            "function __writeBytes(bytes: Uint8Array): number {\n        const len = bytes.byteLength;\n        const ptr = __allocFast(4 + len);\n        if (__cachedBuf.byteLength === 0) __syncViews();\n        __cachedDV.setInt32(ptr, len, true);\n        if (len > 0) __cachedU8.set(bytes, ptr + 4);\n        return ptr;\n    }",
                        );
                    }
                }
            }
        }
    });

    it("compiles all edge-case host-import shapes cleanly under strict tsc on default and workers", async () => {
        // Shape A: scalar-only host imports + heap exports (syncHostUsesRuntime === false, hasRuntime === true)
        const scalarHostHeapExportAst = {
            kind: "module",
            name: "r26_scalar_host_heap_export",
            imports: [
                {
                    kind: "import",
                    module: "clock",
                    names: ["getTick"],
                    types: {
                        getTick: { kind: "fn_type", params: [], effects: ["io"], returnType: { kind: "basic", name: "Int" } },
                    },
                },
            ],
            definitions: [
                {
                    kind: "fn",
                    name: "stamp",
                    export: true,
                    params: [
                        { kind: "param", name: "a", type: { kind: "basic", name: "String" } },
                        { kind: "param", name: "b", type: { kind: "basic", name: "String" } },
                    ],
                    effects: ["io"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        {
                            kind: "binop",
                            op: "+",
                            left: { kind: "call", fn: { kind: "ident", name: "getTick" }, args: [] },
                            right: {
                                kind: "binop",
                                op: "+",
                                left: { kind: "call", fn: { kind: "ident", name: "string_length" }, args: [{ kind: "ident", name: "a" }] },
                                right: { kind: "call", fn: { kind: "ident", name: "string_length" }, args: [{ kind: "ident", name: "b" }] },
                            },
                        },
                    ],
                },
                {
                    kind: "fn",
                    name: "pureInc",
                    export: true,
                    params: [{ kind: "param", name: "x", type: { kind: "basic", name: "Int" } }],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [{ kind: "binop", op: "+", left: { kind: "ident", name: "x" }, right: { kind: "literal", value: 1 } }],
                },
                { kind: "fn", name: "main", params: [], effects: ["pure"], returnType: { kind: "basic", name: "Int" }, contracts: [], body: [{ kind: "literal", value: 0 }] },
            ],
        };

        // Shape B: heap host imports + ONLY pure scalar exports (hasHeapExports === false, hasRuntime === true)
        const heapHostPureScalarExportsAst = {
            kind: "module",
            name: "r26_heap_host_pure_exports",
            imports: [
                {
                    kind: "import",
                    module: "codec",
                    names: ["encode"],
                    types: {
                        encode: {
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
                    name: "checkSize",
                    export: true,
                    params: [{ kind: "param", name: "n", type: { kind: "basic", name: "Int" } }],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Bool" },
                    contracts: [],
                    body: [{ kind: "binop", op: ">", left: { kind: "ident", name: "n" }, right: { kind: "literal", value: 100 } }],
                },
                { kind: "fn", name: "main", params: [], effects: ["pure"], returnType: { kind: "basic", name: "Int" }, contracts: [], body: [{ kind: "literal", value: 0 }] },
            ],
        };

        // Shape C: heap host imports + allocating scalar-only export (bridgeDirectNames === [], hasHeapExports === true)
        const heapHostAllocScalarExportAst = {
            kind: "module",
            name: "r26_heap_host_alloc_scalar",
            imports: [
                {
                    kind: "import",
                    module: "logger",
                    names: ["write"],
                    types: {
                        write: {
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
                    name: "emitFixed",
                    export: true,
                    params: [{ kind: "param", name: "n", type: { kind: "basic", name: "Int" } }],
                    effects: ["io"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        {
                            kind: "binop",
                            op: "+",
                            left: { kind: "ident", name: "n" },
                            right: { kind: "call", fn: { kind: "ident", name: "write" }, args: [{ kind: "literal", value: "ok" }] },
                        },
                    ],
                },
                { kind: "fn", name: "main", params: [], effects: ["pure"], returnType: { kind: "basic", name: "Int" }, contracts: [], body: [{ kind: "literal", value: 0 }] },
            ],
        };

        // Shape D: pure scalar host imports + pure scalar exports (hasRuntime === false)
        const allScalarHostAst = {
            kind: "module",
            name: "r26_all_scalar_host",
            imports: [
                {
                    kind: "import",
                    module: "math",
                    names: ["extra"],
                    types: {
                        extra: {
                            kind: "fn_type",
                            params: [{ kind: "basic", name: "Int" }],
                            effects: ["io"],
                            returnType: { kind: "basic", name: "Int" },
                        },
                    },
                },
            ],
            definitions: [
                {
                    kind: "fn",
                    name: "callExtra",
                    export: true,
                    params: [{ kind: "param", name: "x", type: { kind: "basic", name: "Int" } }],
                    effects: ["io"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [{ kind: "call", fn: { kind: "ident", name: "extra" }, args: [{ kind: "ident", name: "x" }] }],
                },
                {
                    kind: "fn",
                    name: "pureDouble",
                    export: true,
                    params: [{ kind: "param", name: "x", type: { kind: "basic", name: "Int" } }],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [{ kind: "binop", op: "*", left: { kind: "ident", name: "x" }, right: { kind: "literal", value: 2 } }],
                },
                { kind: "fn", name: "main", params: [], effects: ["pure"], returnType: { kind: "basic", name: "Int" }, contracts: [], body: [{ kind: "literal", value: 0 }] },
            ],
        };

        // Shape E: batched 2-String export + Bytes host import (bridgeNeedsAutoResetParam === true)
        const batchedStrAndBytesHostAst = {
            kind: "module",
            name: "r26_batched_str_bytes_host",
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
                    name: "pairLen",
                    export: true,
                    params: [
                        { kind: "param", name: "a", type: { kind: "basic", name: "String" } },
                        { kind: "param", name: "b", type: { kind: "basic", name: "String" } },
                    ],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        {
                            kind: "binop",
                            op: "+",
                            left: { kind: "call", fn: { kind: "ident", name: "string_length" }, args: [{ kind: "ident", name: "a" }] },
                            right: { kind: "call", fn: { kind: "ident", name: "string_length" }, args: [{ kind: "ident", name: "b" }] },
                        },
                    ],
                },
                {
                    kind: "fn",
                    name: "compress",
                    export: true,
                    params: [{ kind: "param", name: "d", type: { kind: "basic", name: "Bytes" } }],
                    effects: ["io"],
                    returnType: { kind: "basic", name: "Bytes" },
                    contracts: [],
                    body: [{ kind: "call", fn: { kind: "ident", name: "compressRaw" }, args: [{ kind: "ident", name: "d" }] }],
                },
                { kind: "fn", name: "main", params: [], effects: ["pure"], returnType: { kind: "basic", name: "Int" }, contracts: [], body: [{ kind: "literal", value: 0 }] },
            ],
        };

        const shapes = [
            { name: "scalarHostHeapExport", ast: scalarHostHeapExportAst },
            { name: "heapHostPureScalarExports", ast: heapHostPureScalarExportsAst },
            { name: "heapHostAllocScalarExport", ast: heapHostAllocScalarExportAst },
            { name: "allScalarHost", ast: allScalarHostAst },
            { name: "batchedStrAndBytesHost", ast: batchedStrAndBytesHostAst },
        ];

        for (const shape of shapes) {
            const { module } = await checkAndCompile(shape.ast);
            for (const target of ["default", "workers"] as const) {
                for (const borrowHostImportBytes of [false, true] as const) {
                    const ts = generateTsBridge(module, {
                        target,
                        borrowHostImportBytes,
                        asyncHostImports: true,
                    });
                    assertHygiene(ts, target === "workers");
                    assertStrictTypeChecks(
                        ts,
                        `${shape.name}-${target}-borrow=${borrowHostImportBytes}`,
                        target === "workers",
                    );
                }
            }
        }
    });
});

// =============================================================================
// 2. Live E2E Soundness: Single Runtime, memory.grow(), 2,000 Calls,
//    Re-entrancy, 8 KB Slab Pooling, Scalar Heap Safety, Backwards Compat & JSPI
// =============================================================================

describe("round26: live E2E soundness across loadBridgeSync, loadBridge, loadAsyncBridge, and standalone APIs", () => {
    for (const target of ["default", "workers"] as const) {
        it(`verifies single runtime (0 getInstance calls), memory.grow() in host & WASM, 2,000-call zero heap growth, re-entrancy, slab pooling, and autoResetHeap: false (target: "${target}")`, async () => {
            const { module, wasmModule } = await checkAndCompile(CODEC_AND_SCALAR_HOST_AST);
            const tsCode = generateTsBridge(module, { target, borrowHostImportBytes: true });

            // Instrument __createBridgeRuntime and __ensureInstance in-memory to prove
            // loadBridgeSync creates EXACTLY 1 runtime and makes ZERO __ensureInstance calls!
            const instrumentedTs = tsCode
                .replace(
                    "function __createBridgeRuntime(",
                    "export let __r26RuntimeCreates = 0;\nexport let __r26EnsureCalls = 0;\nfunction __createBridgeRuntime(",
                )
                .replace(
                    "    let __cachedInst: WebAssembly.Instance | null = null;",
                    "    __r26RuntimeCreates++;\n    let __cachedInst: WebAssembly.Instance | null = null;",
                )
                .replace(
                    "    function __ensureInstance(): void {",
                    "    function __ensureInstance(): void {\n        __r26EnsureCalls++;",
                );

            await withBufferMode(target === "workers", async () => {
                const mod = loadTranspiledModule(instrumentedTs, target === "workers") as {
                    __r26RuntimeCreates: number;
                    __r26EnsureCalls: number;
                    loadBridgeSync: (
                        m: WebAssembly.Module,
                        h: { codec: { compressRaw: (b: Uint8Array) => Uint8Array } },
                        opts?: { autoResetHeap?: boolean },
                    ) => {
                        compress: (d: Uint8Array) => Uint8Array;
                        compressDirect: (d: Uint8Array) => Uint8Array;
                        growThenCompress: (d: Uint8Array, padLen: number) => Uint8Array;
                        should_compress_size: (len: number, minSize: number) => boolean;
                        scaleRatio: (a: number, b: number) => number;
                        add64: (a: bigint, b: bigint) => bigint;
                        noopVoid: () => void;
                        allocScalarRecord: (n: number) => number;
                        hostScalarSize: (n: number) => number;
                        hasMagicHeader: (d: Uint8Array) => boolean;
                        echoTag: (s: string) => string;
                        main: () => number;
                        resetHeap: () => void;
                    };
                    loadBridge: (
                        m: WebAssembly.Module,
                        h: { codec: { compressRaw: (b: Uint8Array) => Uint8Array } },
                        opts?: { autoResetHeap?: boolean },
                    ) => Promise<ReturnType<typeof mod.loadBridgeSync>>;
                };

                let mode: "fixed170" | "expand-grow" | "expand-small" | "reenter" = "fixed170";
                let reenterOk = false;
                let observedHostMemSize = 0;
                let bridgeRef: ReturnType<typeof mod.loadBridgeSync> | null = null;
                const fixed170 = makePatternBytes(170, 5);

                const handler = {
                    codec: {
                        compressRaw(b: Uint8Array): Uint8Array {
                            observedHostMemSize = b.buffer.byteLength;
                            if (mode === "expand-grow") {
                                const grown = new Uint8Array(96 * 1024);
                                for (let i = 0; i < grown.length; i++) {
                                    grown[i] = ((b[i % Math.max(1, b.length)] ?? 0) ^ (i & 255)) & 255;
                                }
                                return grown;
                            }
                            if (mode === "expand-small") {
                                const bigger = new Uint8Array(b.length + 12);
                                bigger.fill(0xcc);
                                return bigger;
                            }
                            if (mode === "reenter") {
                                const hdr = new Uint8Array([0x1f, 0x8b, 0x08, 0x00]);
                                const s1 = bridgeRef!.should_compress_size(3441, 1024);
                                const s2 = !bridgeRef!.should_compress_size(512, 1024);
                                const s3 = bridgeRef!.hasMagicHeader(hdr);
                                const s4 = bridgeRef!.allocScalarRecord(10) === 21;
                                reenterOk = s1 && s2 && s3 && s4;
                                const bigger = new Uint8Array(b.length + 4);
                                bigger.fill(0xbb);
                                return bigger;
                            }
                            return fixed170;
                        },
                    },
                };

                const bridge = mod.loadBridgeSync(wasmModule, handler);
                bridgeRef = bridge;

                // 1. Exactly ONE __createBridgeRuntime created by loadBridgeSync!
                expect(mod.__r26RuntimeCreates).toBe(1);
                expect(mod.__r26EnsureCalls).toBe(0);

                // 2. Pure scalar exports work cleanly with zero __ensureInstance calls
                expect(bridge.should_compress_size(3441, 1024)).toBe(true);
                expect(bridge.should_compress_size(1023, 1024)).toBe(false);
                expect(bridge.scaleRatio(170, 3441)).toBeCloseTo(170 / 3441, 10);
                expect(bridge.add64(1_000_000_000_000n, 42n)).toBe(1_000_000_000_042n);
                expect(bridge.noopVoid()).toBeUndefined();
                expect(bridge.main()).toBe(0);

                // 3. Allocating & host-calling scalar exports work cleanly
                expect(bridge.allocScalarRecord(20)).toBe(41);
                expect(bridge.hostScalarSize(5)).toBe(175);
                expect(bridge.echoTag("gzip")).toBe("gzip");

                // 4. 3-way compress(3,441 B -> 170 B) + pooled 8 KB slab verification
                const payload3441 = makePatternBytes(3441, 9);
                const out1 = bridge.compress(payload3441);
                const out2 = bridge.compress(payload3441);
                assert.deepStrictEqual(out1, fixed170);
                assert.deepStrictEqual(out2, fixed170);
                // Consecutive 170 B outputs share the SAME 8 KB slab ArrayBuffer (zero per-call ArrayBuffer churn!)
                expect(out1.buffer).toBe(out2.buffer);
                expect(out1.buffer.byteLength).toBe(8192);
                // Disjoint byte ranges inside the slab (mutating out1 does NOT mutate out2!)
                expect(out2.byteOffset).toBe(out1.byteOffset + 170);
                out1[0] = (out1[0]! ^ 0xff) & 255;
                expect(out2[0]).toBe(fixed170[0]);

                // 5. Re-entrancy safety: host callback calls pure scalar + scratch + allocating scalar exports
                mode = "reenter";
                reenterOk = false;
                const liveInput = makePatternBytes(400, 77);
                const afterReenter = bridge.compress(liveInput);
                expect(reenterOk).toBe(true);
                assert.deepStrictEqual(afterReenter, liveInput);

                // 6. memory.grow() triggered INSIDE host callback's __writeBytes (shared views refresh ONCE!)
                mode = "expand-grow";
                const seed = makePatternBytes(128, 21);
                const grownOut = bridge.compressDirect(seed);
                expect(grownOut.byteLength).toBe(96 * 1024);
                for (let i = 0; i < grownOut.length; i += 509) {
                    expect(grownOut[i]).toBe(((seed[i % seed.length] ?? 0) ^ (i & 255)) & 255);
                }

                // 7. memory.grow() triggered INSIDE WASM *before* borrowed host callback -> caught by __checkViews()!
                //    3,441 B doubled 7 times -> 440 KB (> current linear memory) forcing memory.grow() in WASM!
                mode = "fixed170";
                const memSizeBeforeWasmGrow = observedHostMemSize;
                const afterWasmGrow = bridge.growThenCompress(payload3441, 7);
                assert.deepStrictEqual(afterWasmGrow, fixed170);
                expect(observedHostMemSize).toBeGreaterThan(memSizeBeforeWasmGrow);

                // 8. 2,000 consecutive 3-way compress(3,441 B -> 170 B) calls -> ZERO __ensureInstance calls!
                for (let i = 0; i < 2000; i++) {
                    const r = bridge.compress(payload3441);
                    if (i === 0 || i === 1999) {
                        expect(r.byteLength).toBe(170);
                        expect(r[0]).toBe(fixed170[0]);
                    }
                }
                expect(mod.__r26EnsureCalls).toBe(0);
                expect(mod.__r26RuntimeCreates).toBe(1);

                // 9. Async loadBridge() ALSO creates exactly 1 shared runtime and 0 __ensureInstance calls!
                const asyncLoaded = await mod.loadBridge(wasmModule, handler);
                expect(mod.__r26RuntimeCreates).toBe(2); // +1 for loadBridge
                assert.deepStrictEqual(asyncLoaded.compress(payload3441), fixed170);
                expect(asyncLoaded.should_compress_size(3441, 1024)).toBe(true);
                expect(mod.__r26EnsureCalls).toBe(0);

                // 10. autoResetHeap: false preserves heap across calls until resetHeap()!
                const manualBridge = mod.loadBridgeSync(wasmModule, handler, { autoResetHeap: false });
                expect(mod.__r26RuntimeCreates).toBe(3); // +1 for manualBridge
                assert.deepStrictEqual(manualBridge.compress(payload3441), fixed170);
                expect(manualBridge.hasMagicHeader(new Uint8Array([0x1f, 0x8b, 0x08]))).toBe(true);
                manualBridge.resetHeap();
                assert.deepStrictEqual(manualBridge.compress(payload3441), fixed170);
                expect(mod.__r26EnsureCalls).toBe(0);
            });
        });
    }

    it("proves zero heap growth over 2,000 calls and zero __heap_reset calls on pure scalar exports (while allocating scalars DO reset heap)", async () => {
        const { module, wasmModule } = await checkAndCompile(CODEC_AND_SCALAR_HOST_AST);
        const tsCode = generateTsBridge(module, { borrowHostImportBytes: true });

        // Check heap pointer directly by spying on WebAssembly.Instance exports via createHostImports + createBridge
        // AND via loadBridgeSync (intercepting exports through a thin instance check)
        const mod = loadTranspiledModule(tsCode) as {
            createHostImports: (
                h: { codec: { compressRaw: (b: Uint8Array) => Uint8Array } },
                getInst: () => WebAssembly.Instance,
            ) => WebAssembly.Imports;
            createBridge: (
                inst: WebAssembly.Instance,
                opts?: { autoResetHeap?: boolean },
            ) => {
                compress: (d: Uint8Array) => Uint8Array;
                should_compress_size: (len: number, minSize: number) => boolean;
                allocScalarRecord: (n: number) => number;
                hostScalarSize: (n: number) => number;
                resetHeap: () => void;
            };
        };

        const fixed170 = makePatternBytes(170, 3);
        let rawInst: WebAssembly.Instance | null = null;
        const imports = mod.createHostImports(
            { codec: { compressRaw: () => fixed170 } },
            () => rawInst!,
        );
        rawInst = new WebAssembly.Instance(wasmModule, imports);

        let resetCount = 0;
        let allocCount = 0;
        const origReset = rawInst.exports.__heap_reset as () => void;
        const origAlloc = rawInst.exports.__alloc as (n: number) => number;
        const origGetPtr = rawInst.exports.__get_heap_ptr as () => number;
        const origGetStart = rawInst.exports.__get_heap_start as () => number;

        const spiedInst = {
            exports: {
                ...rawInst.exports,
                __heap_reset: () => {
                    resetCount++;
                    origReset();
                },
                __alloc: (n: number) => {
                    allocCount++;
                    return origAlloc(n);
                },
            },
        } as unknown as WebAssembly.Instance;

        const bridge = mod.createBridge(spiedInst, { autoResetHeap: true });
        const heapStart = origGetStart();

        // 1. Pure scalar export: 1,000 calls -> 0 __alloc, 0 __heap_reset, heap_ptr === heap_start!
        resetCount = 0;
        allocCount = 0;
        for (let i = 0; i < 1000; i++) {
            expect(bridge.should_compress_size(3441, 1024)).toBe(true);
            expect(bridge.should_compress_size(512, 1024)).toBe(false);
        }
        expect(allocCount).toBe(0);
        expect(resetCount).toBe(0);
        expect(origGetPtr()).toBe(heapStart);

        // 2. Allocating scalar export: MUST reset heap after each call (0 heap growth over 500 calls)!
        resetCount = 0;
        for (let i = 0; i < 500; i++) {
            expect(bridge.allocScalarRecord(i)).toBe(2 * i + 1);
        }
        expect(resetCount).toBe(500);
        expect(origGetPtr()).toBe(heapStart);

        // 3. Host-calling scalar export: MUST reset heap after each call (0 heap growth)!
        resetCount = 0;
        for (let i = 0; i < 100; i++) {
            expect(bridge.hostScalarSize(5)).toBe(175);
        }
        expect(resetCount).toBe(100);
        expect(origGetPtr()).toBe(heapStart);

        // 4. 2,000 consecutive 3-way compress(3,441 B -> 170 B) calls -> 0 heap growth!
        const payload3441 = makePatternBytes(3441, 17);
        for (let i = 0; i < 2000; i++) {
            const out = bridge.compress(payload3441);
            if (i === 0 || i === 1999) {
                expect(out.byteLength).toBe(170);
            }
        }
        expect(origGetPtr()).toBe(heapStart);
    });

    it("keeps public createHostImports + createBridge 100% backwards-compatible across dynamic getInstance() switching", async () => {
        const { module, wasmModule } = await checkAndCompile(CODEC_AND_SCALAR_HOST_AST);
        const tsCode = generateTsBridge(module, { borrowHostImportBytes: true });

        const mod = loadTranspiledModule(tsCode) as {
            createHostImports: (
                h: { codec: { compressRaw: (b: Uint8Array) => Uint8Array } },
                getInst: () => WebAssembly.Instance,
            ) => WebAssembly.Imports;
            createBridge: (
                inst: WebAssembly.Instance,
                opts?: { autoResetHeap?: boolean },
            ) => {
                compress: (d: Uint8Array) => Uint8Array;
            };
        };

        let activeInst: WebAssembly.Instance | null = null;
        const seenBuffers: ArrayBufferLike[] = [];
        const imports = mod.createHostImports(
            {
                codec: {
                    compressRaw(b) {
                        seenBuffers.push(b.buffer);
                        return new Uint8Array([b[0] ?? 0, b.length & 255]);
                    },
                },
            },
            () => activeInst!,
        );

        const inst1 = new WebAssembly.Instance(wasmModule, imports);
        const inst2 = new WebAssembly.Instance(wasmModule, imports);
        const mem1 = inst1.exports.memory as WebAssembly.Memory;
        const mem2 = inst2.exports.memory as WebAssembly.Memory;
        expect(mem1.buffer).not.toBe(mem2.buffer);

        const b1 = mod.createBridge(inst1);
        const b2 = mod.createBridge(inst2);

        activeInst = inst1;
        assert.deepStrictEqual(b1.compress(new Uint8Array([11, 22, 33])), new Uint8Array([11, 3]));
        expect(seenBuffers[0]).toBe(mem1.buffer);

        activeInst = inst2;
        assert.deepStrictEqual(b2.compress(new Uint8Array([44, 55, 66, 77])), new Uint8Array([44, 4]));
        expect(seenBuffers[1]).toBe(mem2.buffer);
    });

    it.skipIf(!hasNativeJspi)(
        "shares a single runtime with zero __ensureInstance calls in live JSPI loadAsyncBridge",
        async () => {
            const { module, wasmModule } = await checkAndCompile(CODEC_AND_SCALAR_HOST_AST);
            const tsCode = generateTsBridge(module, {
                borrowHostImportBytes: true,
                asyncHostImports: true,
            });
            const instrumentedTs = tsCode
                .replace(
                    "function __createBridgeRuntime(",
                    "export let __r26RuntimeCreates = 0;\nexport let __r26EnsureCalls = 0;\nfunction __createBridgeRuntime(",
                )
                .replace(
                    "    let __cachedInst: WebAssembly.Instance | null = null;",
                    "    __r26RuntimeCreates++;\n    let __cachedInst: WebAssembly.Instance | null = null;",
                )
                .replace(
                    "    function __ensureInstance(): void {",
                    "    function __ensureInstance(): void {\n        __r26EnsureCalls++;",
                );

            const mod = loadTranspiledModule(instrumentedTs) as {
                __r26RuntimeCreates: number;
                __r26EnsureCalls: number;
                loadAsyncBridge: (
                    m: WebAssembly.Module,
                    h: { codec: { compressRaw: (b: Uint8Array) => Promise<Uint8Array> } },
                ) => Promise<{
                    compress: (d: Uint8Array) => Promise<Uint8Array>;
                    should_compress_size: (len: number, minSize: number) => Promise<boolean>;
                }>;
            };

            const fixed170 = makePatternBytes(170, 29);
            const asyncBridge = await mod.loadAsyncBridge(wasmModule, {
                codec: {
                    async compressRaw(b) {
                        await Promise.resolve();
                        expect(b.byteLength).toBe(3441);
                        return fixed170;
                    },
                },
            });

            expect(mod.__r26RuntimeCreates).toBe(1);
            const payload3441 = makePatternBytes(3441, 31);
            const out = await asyncBridge.compress(payload3441);
            assert.deepStrictEqual(out, fixed170);
            expect(await asyncBridge.should_compress_size(3441, 1024)).toBe(true);
            expect(mod.__r26EnsureCalls).toBe(0);
            expect(mod.__r26RuntimeCreates).toBe(1);
        },
    );
});

// =============================================================================
// 3. Interleaved Best-of-5 Benchmarks: 3-Way Compress (3,441 B -> 170 B) &
//    Pure Scalar Export (should_compress_size)
// =============================================================================

describe("round26 benchmark: shared 1-runtime loadBridgeSync & direct scalar exports vs pre-Round-26", () => {
    it("measures interleaved best-of-5 on 3-way compress(3,441 B -> 170 B) and pure scalar should_compress_size", async () => {
        const { module, wasmModule } = await checkAndCompile(CODEC_AND_SCALAR_HOST_AST);
        const newTs = generateTsBridge(module, { borrowHostImportBytes: true });

        // Pre-Round-26 baseline:
        // (1) 2-runtime instantiation via createHostImports + createBridge
        // (2) Wrapped pure scalar export with __enterAllocCall / try / finally / __exitAllocCall + __heapReset
        const oldWrappedScalarTs = newTs.replace(
            "should_compress_size(len: ByteSize, minSize: ByteSize): SizeOk {\n            return (__fn_should_compress_size((len | 0), (minSize | 0)) !== 0);\n        },",
            [
                "should_compress_size(len: ByteSize, minSize: ByteSize): SizeOk {",
                "            __enterAllocCall();",
                "            try {",
                "                const __arg0 = (len | 0);",
                "                const __arg1 = (minSize | 0);",
                "                return (__fn_should_compress_size(__arg0, __arg1) !== 0);",
                "            } finally {",
                "                __exitAllocCall();",
                "            }",
                "        },",
            ].join("\n"),
        );
        expect(oldWrappedScalarTs).not.toBe(newTs);

        const oldMod = loadTranspiledModule(oldWrappedScalarTs) as {
            createHostImports: (
                h: { codec: { compressRaw: (b: Uint8Array) => Uint8Array } },
                getInst: () => WebAssembly.Instance,
            ) => WebAssembly.Imports;
            createBridge: (inst: WebAssembly.Instance) => {
                compress: (d: Uint8Array) => Uint8Array;
                should_compress_size: (len: number, minSize: number) => boolean;
            };
        };
        const newMod = loadTranspiledModule(newTs) as {
            loadBridgeSync: (
                m: WebAssembly.Module,
                h: { codec: { compressRaw: (b: Uint8Array) => Uint8Array } },
            ) => {
                compress: (d: Uint8Array) => Uint8Array;
                should_compress_size: (len: number, minSize: number) => boolean;
            };
        };

        const input3441 = makePatternBytes(3441, 41);
        const out170 = makePatternBytes(170, 43);
        const fastHandler = { codec: { compressRaw: (_b: Uint8Array) => out170 } };

        // Old 2-runtime setup (matching pre-Round-26 loadBridgeSync)
        let oldInst: WebAssembly.Instance | null = null;
        const oldImports = oldMod.createHostImports(fastHandler, () => {
            if (!oldInst) throw new Error("WASM instance not yet initialized");
            return oldInst;
        });
        oldInst = new WebAssembly.Instance(wasmModule, oldImports);
        const oldBridge = oldMod.createBridge(oldInst);

        // New 1-runtime shared setup
        const newBridge = newMod.loadBridgeSync(wasmModule, fastHandler);

        // Verify exact output parity
        assert.deepStrictEqual(newBridge.compress(input3441), oldBridge.compress(input3441));
        expect(newBridge.should_compress_size(3441, 1024)).toBe(true);
        expect(oldBridge.should_compress_size(3441, 1024)).toBe(true);

        const ROUNDS = 5;
        const COMPRESS_ITERS = isV8Coverage ? 5_000 : 80_000;
        const SCALAR_ITERS = isV8Coverage ? 20_000 : 400_000;

        const benchInterleaved = (
            iters: number,
            oldFn: () => number,
            newFn: () => number,
        ): { oldNs: number; newNs: number; savedNs: number; speedup: number } => {
            for (let i = 0; i < 5_000; i++) {
                oldFn();
                newFn();
            }
            let bestOld = Infinity;
            let bestNew = Infinity;
            for (let r = 0; r < ROUNDS; r++) {
                const t0 = performance.now();
                let a = 0;
                for (let i = 0; i < iters; i++) a += oldFn();
                const oNs = ((performance.now() - t0) * 1e6) / iters;
                if (oNs < bestOld) bestOld = oNs;
                expect(a).toBeGreaterThan(0);

                const t1 = performance.now();
                let b = 0;
                for (let i = 0; i < iters; i++) b += newFn();
                const nNs = ((performance.now() - t1) * 1e6) / iters;
                if (nNs < bestNew) bestNew = nNs;
                expect(b).toBeGreaterThan(0);
            }
            return {
                oldNs: bestOld,
                newNs: bestNew,
                savedNs: bestOld - bestNew,
                speedup: bestOld / bestNew,
            };
        };

        const compressRes = benchInterleaved(
            COMPRESS_ITERS,
            () => oldBridge.compress(input3441).byteLength,
            () => newBridge.compress(input3441).byteLength,
        );

        const scalarRes = benchInterleaved(
            SCALAR_ITERS,
            () => (oldBridge.should_compress_size(3441, 1024) ? 1 : 0),
            () => (newBridge.should_compress_size(3441, 1024) ? 1 : 0),
        );

        console.log(
            [
                `[R26 p24-1 Host Runtime & Direct Scalar Bench | Node ${process.version} | best-of-${ROUNDS}]`,
                `  3-way compress(3,441B->170B):  2-rt=${compressRes.oldNs.toFixed(1)}ns  1-rt=${compressRes.newNs.toFixed(1)}ns  saved=${compressRes.savedNs.toFixed(1)}ns (${compressRes.speedup.toFixed(2)}x)`,
                `  pure should_compress_size:     old=${scalarRes.oldNs.toFixed(1)}ns   new=${scalarRes.newNs.toFixed(1)}ns   saved=${scalarRes.savedNs.toFixed(1)}ns (${scalarRes.speedup.toFixed(2)}x)`,
            ].join("\n"),
        );

        // Generous CI-safe ceilings (V8 coverage disables TurboFan)
        expect(compressRes.newNs).toBeLessThan(isV8Coverage ? 50_000 : 2_000);
        expect(scalarRes.newNs).toBeLessThan(isV8Coverage ? 5_000 : 100);
        if (!isV8Coverage) {
            expect(scalarRes.newNs).toBeLessThan(scalarRes.oldNs);
        }
    });
});

// =============================================================================
// Round 27 - Zero-Copy Negative-Handle Pass-Through Bytes in TS Bridge &
//            Pure-Edict Bridge Generator (p25-3)
// =============================================================================
// Verifies:
// 1. Sound static pass-through analysis (`analyzePassThroughBytes`):
//    - Mixed module (`frame_event` linear-memory + `compress_http_payload`
//      pass-through) marks `compress_http_payload` param 0 AND host
//      `zlib.brotli_compress` return as pass-through while keeping `frame_event`
//      linear-memory.
//    - Inspected `Bytes` (`bytes_byte_at`, `bytes_u16_le_at`, `bytes_u32_be_at`,
//      `bytes_slice`, `bytes_append`, `bytes_concat`, `bytes_to_string`,
//      `bytes_to_hex`, `bytes_encode_base64`, `bytes_is_valid_base64`,
//      `bytes_ct_eq`, `bytes_zero`, `sha256`, `hmac_bytes_raw`, binary `==`/`!=`,
//      lambda capture, indirect call, `tool_call`, container field access into
//      tainting op) are NEVER marked pass-through.
//    - Accessing a non-Bytes field (e.g. `res.encoding == "br"`) on a record
//      containing a pass-through `Bytes` field does NOT falsely taint `body`.
//    - Transitive call-graph propagation (`f -> g -> host` pass-through vs
//      `f -> h -> bytes_byte_at` tainted, `id_helper` return taint, host-return
//      helper taint, and recursive chains).
// 2. Live WASM E2E verification against hand-encoded `__get_ext_lens_ptr` WASM
//    (and legacy WASM without `__get_ext_lens_ptr`):
//    - Exact JS `Uint8Array` object identity (`===`) preserved across
//      JS -> WASM -> host import -> WASM `CompressResult` record -> JS with
//      0 bytes copied and 0 payload `__alloc` calls (0 total `__alloc` calls for
//      direct `Bytes -> Bytes`).
//    - Both shared `loadBridgeSync`/`loadBridge` AND split
//      `createHostImports` + `createBridge` (including spied instances) AND
//      standalone `createBridge` AND pure-Edict `emit_bridge`!
//    - Legacy WASM without `__get_ext_lens_ptr` seamlessly falls back to
//      `__writeBytes`.
//    - >64 simultaneous handles (70 handles in one call) seamlessly spill slot
//      65+ to `__writeBytes` without corrupting slots 0..63.
//    - Re-entrant host callback restores `__extTop` cleanly and leaks 0
//      references (`__extRefs` cleared to `null` even on throw, with both
//      `autoResetHeap: true` and `false`).
//    - Live JSPI `loadAsyncBridge` (including concurrent overlapping calls).
// 3. Strict `tsc --strict --noUnusedLocals --noUnusedParameters
//    --noUncheckedIndexedAccess` & zero-dep hygiene across `"default"` and
//    `"workers"` targets (sync, async JSPI, `borrowHostImportBytes: true/false`,
//    standalone, host-import, and zero-ext-overhead when no pass-through).
// 4. Interleaved best-of-5 benchmark on `3,441 B -> 170 B` stub-zlib
//    `compress_http_payload` comparing zero-copy negative handles vs 3-way
//    linear-memory copy baseline AND pure V8 JS reference.

import { describe, it, expect } from "vitest";
import assert from "node:assert";
import * as esbuild from "esbuild";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";

import {
    analyzePassThroughBytes,
    buildAbiManifest,
    generateTsBridge,
} from "../../src/codegen/ts-bridge.js";
import { check } from "../../src/check.js";
import * as binaryen from "../../src/codegen/wasm-encoder.js";
import {
    compileWithSelfHosted,
    isSelfHostedCompilerAvailable,
} from "../../src/codegen/self-hosted-compiler.js";
import type { EdictModule, Expression, FunctionDef, Param } from "../../src/ast/nodes.js";
import type { TypeExpr } from "../../src/ast/types.js";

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

let __r27LoadSeq = 0;

function loadTranspiledModule(
    tsCode: string,
    withoutBuffer = false,
): Record<string, unknown> {
    const { code } = esbuild.transformSync(tsCode, {
        loader: "ts",
        format: "cjs",
        target: "es2022",
    });
    const isolatedCode = `/* r27-iso-${++__r27LoadSeq} */\n${code}`;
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
    const dir = mkdtempSync(join(tmpdir(), "edict-r27-bridge-"));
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
        expect(tsCode).not.toContain("BufferSource");
        expect(tsCode).not.toMatch(/\bBuffer\b/);
    }
}

function makePatternBytes(len: number, seed = 19): Uint8Array {
    const out = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
        out[i] = (i * 37 + seed) & 255;
    }
    return out;
}

let astSeq = 0;
const nid = (p = "n"): string => `r27_${p}_${++astSeq}`;
const TInt: TypeExpr = { kind: "basic", name: "Int" };
const TBool: TypeExpr = { kind: "basic", name: "Bool" };
const TStr: TypeExpr = { kind: "basic", name: "String" };
const TBytes: TypeExpr = { kind: "basic", name: "Bytes" };

const lit = (value: number | string | boolean): Expression => ({ kind: "literal", id: nid("lit"), value });
const id = (name: string): Expression => ({ kind: "ident", id: nid("id"), name });
const call = (fnName: string, ...args: Expression[]): Expression => ({
    kind: "call",
    id: nid("call"),
    fn: id(fnName),
    args,
});
const param = (name: string, type: TypeExpr): Param => ({ kind: "param", id: nid("p"), name, type });

const isV8Coverage = Boolean(
    (globalThis as { __vitest_worker__?: { config?: { coverage?: { enabled?: boolean } } } })
        .__vitest_worker__?.config?.coverage?.enabled,
);

const hasNativeJspi =
    typeof (WebAssembly as unknown as { Suspending?: unknown }).Suspending === "function"
    && typeof (WebAssembly as unknown as { promising?: unknown }).promising === "function";

// =============================================================================
// Shared Test Modules
// =============================================================================

/**
 * Mixed module matching real-world HTTP payload compression + SSE framing:
 * - `compress_http_payload(body: Bytes) -> CompressResult` (pass-through!)
 * - `compress_direct(body: Bytes) -> Bytes` (pass-through!)
 * - `push_many_then_check(body: Bytes, count: Int) -> Bytes` (pass-through loop!)
 * - `byte_len(body: Bytes) -> Int` (pass-through!)
 * - `id_bytes(body: Bytes) -> Bytes` (pass-through!)
 * - `frame_event(event: String, data: String) -> Bytes` (linear-memory Bytes!)
 */
function buildMixedCompressModule(): EdictModule {
    const TCompressResult: TypeExpr = { kind: "named", name: "CompressResult" };
    return {
        kind: "module",
        id: nid("mod"),
        name: "r27_mixed_compress",
        imports: [
            {
                kind: "import",
                id: nid("imp"),
                module: "zlib",
                names: ["brotli_compress"],
                types: {
                    brotli_compress: {
                        kind: "fn_type",
                        params: [TBytes],
                        effects: ["io"],
                        returnType: TBytes,
                    },
                },
            },
        ],
        definitions: [
            {
                kind: "record",
                id: nid("rec"),
                name: "CompressResult",
                fields: [
                    { kind: "field", id: nid("f"), name: "body", type: TBytes },
                    { kind: "field", id: nid("f"), name: "encoding", type: TStr },
                ],
            },
            {
                kind: "fn",
                id: nid("fn"),
                name: "compress_http_payload",
                export: true,
                params: [param("body", TBytes)],
                effects: ["io"],
                returnType: TCompressResult,
                contracts: [],
                body: [
                    {
                        kind: "let",
                        id: nid("let"),
                        name: "compressed",
                        type: TBytes,
                        value: call("brotli_compress", id("body")),
                    },
                    {
                        kind: "if",
                        id: nid("if"),
                        condition: {
                            kind: "binop",
                            id: nid("bin"),
                            op: "<",
                            left: call("bytes_length", id("compressed")),
                            right: call("bytes_length", id("body")),
                        },
                        then: [
                            {
                                kind: "record_expr",
                                id: nid("re"),
                                name: "CompressResult",
                                fields: [
                                    { kind: "field_init", name: "body", value: id("compressed") },
                                    { kind: "field_init", name: "encoding", value: lit("br") },
                                ],
                            },
                        ],
                        else: [
                            {
                                kind: "record_expr",
                                id: nid("re"),
                                name: "CompressResult",
                                fields: [
                                    { kind: "field_init", name: "body", value: id("body") },
                                    { kind: "field_init", name: "encoding", value: lit("identity") },
                                ],
                            },
                        ],
                    },
                ],
            },
            {
                kind: "fn",
                id: nid("fn"),
                name: "compress_direct",
                export: true,
                params: [param("body", TBytes)],
                effects: ["io"],
                returnType: TBytes,
                contracts: [],
                body: [call("brotli_compress", id("body"))],
            },
            {
                kind: "fn",
                id: nid("fn"),
                name: "push_many_then_check",
                export: true,
                params: [param("body", TBytes), param("count", TInt)],
                effects: ["io"],
                returnType: TBytes,
                contracts: [],
                body: [
                    {
                        kind: "if",
                        id: nid("if"),
                        condition: {
                            kind: "binop",
                            id: nid("bin"),
                            op: "<=",
                            left: id("count"),
                            right: lit(0),
                        },
                        then: [id("body")],
                        else: [
                            {
                                kind: "let",
                                id: nid("let"),
                                name: "next",
                                type: TBytes,
                                value: call("brotli_compress", id("body")),
                            },
                            {
                                kind: "if",
                                id: nid("if"),
                                condition: {
                                    kind: "binop",
                                    id: nid("bin"),
                                    op: ">=",
                                    left: call("bytes_length", id("next")),
                                    right: lit(0),
                                },
                                then: [
                                    call("push_many_then_check", id("next"), {
                                        kind: "binop",
                                        id: nid("bin"),
                                        op: "-",
                                        left: id("count"),
                                        right: lit(1),
                                    }),
                                ],
                                else: [id("body")],
                            },
                        ],
                    },
                ],
            },
            {
                kind: "fn",
                id: nid("fn"),
                name: "byte_len",
                export: true,
                params: [param("body", TBytes)],
                effects: ["pure"],
                returnType: TInt,
                contracts: [],
                body: [call("bytes_length", id("body"))],
            },
            {
                kind: "fn",
                id: nid("fn"),
                name: "id_bytes",
                export: true,
                params: [param("body", TBytes)],
                effects: ["pure"],
                returnType: TBytes,
                contracts: [],
                body: [id("body")],
            },
            {
                kind: "fn",
                id: nid("fn"),
                name: "frame_event",
                export: true,
                params: [param("event", TStr), param("data", TStr)],
                effects: ["pure"],
                returnType: TBytes,
                contracts: [],
                body: [
                    call(
                        "bytes_append",
                        call("string_to_bytes", id("event")),
                        call("string_to_bytes", id("data")),
                    ),
                ],
            },
            {
                kind: "fn",
                id: nid("fn"),
                name: "main",
                params: [],
                effects: ["pure"],
                returnType: TInt,
                contracts: [],
                body: [lit(0)],
            },
        ],
    };
}

/**
 * Build a hand-encoded WASM binary matching `buildMixedCompressModule()`'s exact
 * ABI, optionally implementing `__get_ext_lens_ptr` (64-slot `i32` length table
 * at offset 64, strictly below `__heap_start = 512`) and negative-handle
 * `bytes_length` so live E2E & benchmarks work standalone before P25-1 merges!
 */
function buildHandEncodedMixedWasm(
    module: EdictModule,
    withExtLensPtr: boolean,
): Uint8Array {
    const abiHash = buildAbiManifest(module).abiHash;
    const m = new binaryen.Module();

    const brStr = new Uint8Array([2, 0, 0, 0, 0x62, 0x72]); // "br" at offset 16
    const idText = new TextEncoder().encode("identity");
    const idStr = new Uint8Array(4 + idText.length); // "identity" at offset 32
    new DataView(idStr.buffer).setInt32(0, idText.length, true);
    idStr.set(idText, 4);

    // 256-byte zeroed __ext_lens table at offset 64..319 (< __heap_start = 512)
    m.setMemory(4, 256, "memory", [
        { offset: m.i32.const(16), data: brStr },
        { offset: m.i32.const(32), data: idStr },
    ]);

    const EXT_LENS_PTR = 64;
    const HEAP_START = 512;

    m.addGlobal("__heap_start", binaryen.i32, false, m.i32.const(HEAP_START));
    m.addGlobal("__heap_ptr", binaryen.i32, true, m.i32.const(HEAP_START));

    m.addFunctionImport(
        "brotli_compress",
        "zlib",
        "brotli_compress",
        binaryen.createType([binaryen.i32]),
        binaryen.i32,
    );

    // __abi_hash() -> i32
    m.addFunction("__abi_hash", binaryen.none, binaryen.i32, [], m.i32.const(abiHash));
    m.addFunctionExport("__abi_hash", "__abi_hash");

    // __get_heap_start / __get_heap_ptr / __set_heap_ptr / __heap_reset
    m.addFunction("__get_heap_start", binaryen.none, binaryen.i32, [], m.global.get("__heap_start", binaryen.i32));
    m.addFunctionExport("__get_heap_start", "__get_heap_start");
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

    if (withExtLensPtr) {
        m.addFunction("__get_ext_lens_ptr", binaryen.none, binaryen.i32, [], m.i32.const(EXT_LENS_PTR));
        m.addFunctionExport("__get_ext_lens_ptr", "__get_ext_lens_ptr");
    }

    // __alloc(size: i32) -> i32 with memory.grow support
    m.addFunction(
        "__alloc",
        binaryen.createType([binaryen.i32]),
        binaryen.i32,
        [binaryen.i32, binaryen.i32, binaryen.i32],
        m.block(
            null,
            [
                // local 1 = ptr = __heap_ptr
                m.local.set(1, m.global.get("__heap_ptr", binaryen.i32)),
                // local 2 = newPtr = ptr + ((size + 7) & ~7)
                m.local.set(
                    2,
                    m.i32.add(
                        m.local.get(1, binaryen.i32),
                        m.i32.and(m.i32.add(m.local.get(0, binaryen.i32), m.i32.const(7)), m.i32.const(-8)),
                    ),
                ),
                // local 3 = memBytes = memory.size << 16
                m.local.set(3, m.i32.shl(m.mem.size(), m.i32.const(16))),
                m.if(
                    m.i32.gt_u(m.local.get(2, binaryen.i32), m.local.get(3, binaryen.i32)),
                    m.drop(
                        m.mem.grow(
                            m.i32.shr_u(
                                m.i32.add(
                                    m.i32.sub(m.local.get(2, binaryen.i32), m.local.get(3, binaryen.i32)),
                                    m.i32.const(65535),
                                ),
                                m.i32.const(16),
                            ),
                        ),
                    ),
                ),
                m.global.set("__heap_ptr", m.local.get(2, binaryen.i32)),
                m.local.get(1, binaryen.i32),
            ],
            binaryen.i32,
        ),
    );
    m.addFunctionExport("__alloc", "__alloc");

    // Helper: bytes_length(h: i32) -> i32 supporting negative handles when withExtLensPtr
    const bytesLenBody = withExtLensPtr
        ? m.if(
            m.i32.lt_s(m.local.get(0, binaryen.i32), m.i32.const(0)),
            m.i32.load(
                0,
                4,
                m.i32.add(
                    m.i32.const(EXT_LENS_PTR),
                    m.i32.shl(
                        m.i32.sub(m.i32.sub(m.i32.const(0), m.local.get(0, binaryen.i32)), m.i32.const(1)),
                        m.i32.const(2),
                    ),
                ),
            ),
            m.i32.load(0, 4, m.local.get(0, binaryen.i32)),
        )
        : m.i32.load(0, 4, m.local.get(0, binaryen.i32));
    m.addFunction("bytes_length", binaryen.createType([binaryen.i32]), binaryen.i32, [], bytesLenBody);

    // compress_http_payload(body: i32) -> CompressResult ptr (16B: [body: i32 at 0, encoding: i32 at 8])
    m.addFunction(
        "compress_http_payload",
        binaryen.createType([binaryen.i32]),
        binaryen.i32,
        [binaryen.i32, binaryen.i32],
        m.block(
            null,
            [
                // local 1 = compressed = brotli_compress(body)
                m.local.set(1, m.call("brotli_compress", [m.local.get(0, binaryen.i32)], binaryen.i32)),
                // local 2 = rec = __alloc(16)
                m.local.set(2, m.call("__alloc", [m.i32.const(16)], binaryen.i32)),
                m.if(
                    m.i32.lt_s(
                        m.call("bytes_length", [m.local.get(1, binaryen.i32)], binaryen.i32),
                        m.call("bytes_length", [m.local.get(0, binaryen.i32)], binaryen.i32),
                    ),
                    m.block(null, [
                        m.i32.store(0, 4, m.local.get(2, binaryen.i32), m.local.get(1, binaryen.i32)),
                        m.i32.store(8, 4, m.local.get(2, binaryen.i32), m.i32.const(16)), // "br"
                    ]),
                    m.block(null, [
                        m.i32.store(0, 4, m.local.get(2, binaryen.i32), m.local.get(0, binaryen.i32)),
                        m.i32.store(8, 4, m.local.get(2, binaryen.i32), m.i32.const(32)), // "identity"
                    ]),
                ),
                m.local.get(2, binaryen.i32),
            ],
            binaryen.i32,
        ),
    );
    m.addFunctionExport("compress_http_payload", "compress_http_payload");

    // compress_direct(body: i32) -> i32 (0 __alloc calls!)
    m.addFunction(
        "compress_direct",
        binaryen.createType([binaryen.i32]),
        binaryen.i32,
        [],
        m.call("brotli_compress", [m.local.get(0, binaryen.i32)], binaryen.i32),
    );
    m.addFunctionExport("compress_direct", "compress_direct");

    // push_many_then_check(body: i32, count: i32) -> i32 (calls brotli_compress `count` times + bytes_length)
    m.addFunction(
        "push_many_then_check",
        binaryen.createType([binaryen.i32, binaryen.i32]),
        binaryen.i32,
        [binaryen.i32],
        m.if(
            m.i32.le_s(m.local.get(1, binaryen.i32), m.i32.const(0)),
            m.local.get(0, binaryen.i32),
            m.block(
                null,
                [
                    m.local.set(2, m.call("brotli_compress", [m.local.get(0, binaryen.i32)], binaryen.i32)),
                    m.if(
                        m.i32.ge_s(
                            m.call("bytes_length", [m.local.get(2, binaryen.i32)], binaryen.i32),
                            m.i32.const(0),
                        ),
                        m.call(
                            "push_many_then_check",
                            [
                                m.local.get(2, binaryen.i32),
                                m.i32.sub(m.local.get(1, binaryen.i32), m.i32.const(1)),
                            ],
                            binaryen.i32,
                        ),
                        m.local.get(0, binaryen.i32),
                    ),
                ],
                binaryen.i32,
            ),
        ),
    );
    m.addFunctionExport("push_many_then_check", "push_many_then_check");

    // byte_len(body: i32) -> i32
    m.addFunction(
        "byte_len",
        binaryen.createType([binaryen.i32]),
        binaryen.i32,
        [],
        m.call("bytes_length", [m.local.get(0, binaryen.i32)], binaryen.i32),
    );
    m.addFunctionExport("byte_len", "byte_len");

    // id_bytes(body: i32) -> i32
    m.addFunction(
        "id_bytes",
        binaryen.createType([binaryen.i32]),
        binaryen.i32,
        [],
        m.local.get(0, binaryen.i32),
    );
    m.addFunctionExport("id_bytes", "id_bytes");

    // frame_event(event: i32, data: i32) -> i32 (concatenates two linear-memory strings into Bytes)
    m.addFunction(
        "frame_event",
        binaryen.createType([binaryen.i32, binaryen.i32]),
        binaryen.i32,
        [binaryen.i32, binaryen.i32, binaryen.i32],
        m.block(
            null,
            [
                m.local.set(2, m.i32.load(0, 4, m.local.get(0, binaryen.i32))),
                m.local.set(3, m.i32.load(0, 4, m.local.get(1, binaryen.i32))),
                m.local.set(
                    4,
                    m.call(
                        "__alloc",
                        [m.i32.add(m.i32.const(4), m.i32.add(m.local.get(2, binaryen.i32), m.local.get(3, binaryen.i32)))],
                        binaryen.i32,
                    ),
                ),
                m.i32.store(
                    0,
                    4,
                    m.local.get(4, binaryen.i32),
                    m.i32.add(m.local.get(2, binaryen.i32), m.local.get(3, binaryen.i32)),
                ),
                m.mem.copy(
                    m.i32.add(m.local.get(4, binaryen.i32), m.i32.const(4)),
                    m.i32.add(m.local.get(0, binaryen.i32), m.i32.const(4)),
                    m.local.get(2, binaryen.i32),
                ),
                m.mem.copy(
                    m.i32.add(m.i32.add(m.local.get(4, binaryen.i32), m.i32.const(4)), m.local.get(2, binaryen.i32)),
                    m.i32.add(m.local.get(1, binaryen.i32), m.i32.const(4)),
                    m.local.get(3, binaryen.i32),
                ),
                m.local.get(4, binaryen.i32),
            ],
            binaryen.i32,
        ),
    );
    m.addFunctionExport("frame_event", "frame_event");

    // main() -> 0
    m.addFunction("main", binaryen.none, binaryen.i32, [], m.i32.const(0));
    m.addFunctionExport("main", "main");

    return m.emitBinary();
}

/**
 * Hand-encoded standalone (0 host imports) WASM module with `byte_len` and
 * `id_bytes` for testing standalone `createBridge` and pure-Edict `emit_bridge`.
 */
function buildStandalonePassThroughModule(): EdictModule {
    return {
        kind: "module",
        id: nid("mod"),
        name: "r27_standalone_pt",
        imports: [],
        definitions: [
            {
                kind: "fn",
                id: nid("fn"),
                name: "byte_len",
                export: true,
                params: [param("data", TBytes)],
                effects: ["pure"],
                returnType: TInt,
                contracts: [],
                body: [call("bytes_length", id("data"))],
            },
            {
                kind: "fn",
                id: nid("fn"),
                name: "id_bytes",
                export: true,
                params: [param("data", TBytes)],
                effects: ["pure"],
                returnType: TBytes,
                contracts: [],
                body: [id("data")],
            },
            {
                kind: "fn",
                id: nid("fn"),
                name: "main",
                params: [],
                effects: ["pure"],
                returnType: TInt,
                contracts: [],
                body: [lit(0)],
            },
        ],
    };
}

function buildHandEncodedStandaloneWasm(
    module: EdictModule,
    withExtLensPtr: boolean,
): Uint8Array {
    const abiHash = buildAbiManifest(module).abiHash;
    const m = new binaryen.Module();
    m.setMemory(2, 64, "memory", []);
    const EXT_LENS_PTR = 64;
    const HEAP_START = 512;
    m.addGlobal("__heap_start", binaryen.i32, false, m.i32.const(HEAP_START));
    m.addGlobal("__heap_ptr", binaryen.i32, true, m.i32.const(HEAP_START));
    m.addFunction("__abi_hash", binaryen.none, binaryen.i32, [], m.i32.const(abiHash));
    m.addFunctionExport("__abi_hash", "__abi_hash");
    m.addFunction("__get_heap_start", binaryen.none, binaryen.i32, [], m.global.get("__heap_start", binaryen.i32));
    m.addFunctionExport("__get_heap_start", "__get_heap_start");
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
    if (withExtLensPtr) {
        m.addFunction("__get_ext_lens_ptr", binaryen.none, binaryen.i32, [], m.i32.const(EXT_LENS_PTR));
        m.addFunctionExport("__get_ext_lens_ptr", "__get_ext_lens_ptr");
    }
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
    const lenBody = withExtLensPtr
        ? m.if(
            m.i32.lt_s(m.local.get(0, binaryen.i32), m.i32.const(0)),
            m.i32.load(
                0,
                4,
                m.i32.add(
                    m.i32.const(EXT_LENS_PTR),
                    m.i32.shl(
                        m.i32.sub(m.i32.sub(m.i32.const(0), m.local.get(0, binaryen.i32)), m.i32.const(1)),
                        m.i32.const(2),
                    ),
                ),
            ),
            m.i32.load(0, 4, m.local.get(0, binaryen.i32)),
        )
        : m.i32.load(0, 4, m.local.get(0, binaryen.i32));
    m.addFunction("byte_len", binaryen.createType([binaryen.i32]), binaryen.i32, [], lenBody);
    m.addFunctionExport("byte_len", "byte_len");
    m.addFunction("id_bytes", binaryen.createType([binaryen.i32]), binaryen.i32, [], m.local.get(0, binaryen.i32));
    m.addFunctionExport("id_bytes", "id_bytes");
    m.addFunction("main", binaryen.none, binaryen.i32, [], m.i32.const(0));
    m.addFunctionExport("main", "main");
    return m.emitBinary();
}

// =============================================================================
// 1. Sound Static Pass-Through Analysis Unit Tests
// =============================================================================

describe("round27: analyzePassThroughBytes static soundness", () => {
    it("marks compress_http_payload param and zlib.brotli_compress return pass-through in mixed module while keeping frame_event linear-memory", async () => {
        const mod = buildMixedCompressModule();
        const checked = await check(mod);
        expect(checked.ok, JSON.stringify(checked.errors)).toBe(true);

        const res = analyzePassThroughBytes(checked.module!);
        expect(res.passThroughExportParams.get("compress_http_payload")).toEqual(new Set([0]));
        expect(res.passThroughExportParams.get("compress_direct")).toEqual(new Set([0]));
        expect(res.passThroughExportParams.get("push_many_then_check")).toEqual(new Set([0]));
        expect(res.passThroughExportParams.get("byte_len")).toEqual(new Set([0]));
        expect(res.passThroughExportParams.get("id_bytes")).toEqual(new Set([0]));
        expect(res.passThroughExportParams.has("frame_event")).toBe(false);
        expect(res.passThroughHostReturns.has("zlib.brotli_compress")).toBe(true);
    });

    it("NEVER marks inspected Bytes pass-through across all byte-inspecting builtins, equality ops, lambdas, indirect calls, and tool_call", () => {
        const taintingBuiltinCalls: Array<{ name: string; expr: Expression }> = [
            { name: "use_byte_at", expr: call("bytes_byte_at", id("b"), lit(0)) },
            { name: "use_u16_le", expr: call("bytes_u16_le_at", id("b"), lit(0)) },
            { name: "use_u32_be", expr: call("bytes_u32_be_at", id("b"), lit(0)) },
            { name: "use_slice", expr: call("bytes_slice", id("b"), lit(0), lit(4)) },
            { name: "use_append", expr: call("bytes_append", id("b"), id("b")) },
            { name: "use_concat", expr: call("bytes_concat", id("b"), id("b")) },
            { name: "use_to_string", expr: call("bytes_to_string", id("b")) },
            { name: "use_to_hex", expr: call("bytes_to_hex", id("b")) },
            { name: "use_b64", expr: call("bytes_encode_base64", id("b")) },
            { name: "use_valid_b64", expr: call("bytes_is_valid_base64", id("b")) },
            { name: "use_ct_eq", expr: call("bytes_ct_eq", id("b"), id("b")) },
            { name: "use_zero", expr: call("bytes_zero", id("b")) },
            { name: "use_sha256", expr: call("sha256", id("b")) },
            { name: "use_hmac", expr: call("hmac_bytes_raw", id("b"), id("b")) },
            {
                name: "use_eq",
                expr: { kind: "binop", id: nid("bin"), op: "==", left: id("b"), right: id("b") },
            },
            {
                name: "use_neq",
                expr: { kind: "binop", id: nid("bin"), op: "!=", left: id("b"), right: id("b") },
            },
            {
                name: "use_lambda_capture",
                expr: {
                    kind: "lambda",
                    id: nid("lam"),
                    params: [param("x", TInt)],
                    body: [
                        {
                            kind: "binop",
                            id: nid("bin"),
                            op: "+",
                            left: call("bytes_length", id("b")),
                            right: id("x"),
                        },
                    ],
                },
            },
            {
                name: "use_tool_call",
                expr: {
                    kind: "tool_call",
                    id: nid("tc"),
                    tool: "ext_tool",
                    args: [{ kind: "field_init", name: "payload", value: id("b") }],
                },
            },
        ];

        const defs: FunctionDef[] = taintingBuiltinCalls.map((c) => ({
            kind: "fn",
            id: nid("fn"),
            name: c.name,
            export: true,
            params: [param("b", TBytes)],
            effects: ["pure"],
            returnType: TInt,
            contracts: [],
            body: [c.expr, lit(0)],
        }));

        // Indirect call passing Bytes to a function param
        defs.push({
            kind: "fn",
            id: nid("fn"),
            name: "use_indirect_call",
            export: true,
            params: [
                param("b", TBytes),
                param("cb", { kind: "fn_type", params: [TBytes], effects: ["pure"], returnType: TInt }),
            ],
            effects: ["pure"],
            returnType: TInt,
            contracts: [],
            body: [{ kind: "call", id: nid("call"), fn: id("cb"), args: [id("b")] }],
        });

        // Container field extracted and then inspected -> MUST taint!
        defs.push({
            kind: "fn",
            id: nid("fn"),
            name: "use_record_extract_taint",
            export: true,
            params: [param("b", TBytes)],
            effects: ["pure"],
            returnType: TInt,
            contracts: [],
            body: [
                {
                    kind: "let",
                    id: nid("let"),
                    name: "box",
                    type: { kind: "named", name: "Boxed" },
                    value: {
                        kind: "record_expr",
                        id: nid("re"),
                        name: "Boxed",
                        fields: [
                            { kind: "field_init", name: "body", value: id("b") },
                            { kind: "field_init", name: "tag", value: lit("raw") },
                        ],
                    },
                },
                call("bytes_byte_at", { kind: "access", id: nid("ac"), target: id("box"), field: "body" }, lit(0)),
            ],
        });

        // Container non-Bytes field compared (`box.tag == "raw"`) while `box.body` is NEVER inspected -> MUST stay pass-through!
        defs.push({
            kind: "fn",
            id: nid("fn"),
            name: "safe_record_non_bytes_access",
            export: true,
            params: [param("b", TBytes)],
            effects: ["pure"],
            returnType: { kind: "named", name: "Boxed" },
            contracts: [],
            body: [
                {
                    kind: "let",
                    id: nid("let"),
                    name: "box",
                    type: { kind: "named", name: "Boxed" },
                    value: {
                        kind: "record_expr",
                        id: nid("re"),
                        name: "Boxed",
                        fields: [
                            { kind: "field_init", name: "body", value: id("b") },
                            { kind: "field_init", name: "tag", value: lit("br") },
                        ],
                    },
                },
                {
                    kind: "if",
                    id: nid("if"),
                    condition: {
                        kind: "binop",
                        id: nid("bin"),
                        op: "==",
                        left: { kind: "access", id: nid("ac"), target: id("box"), field: "tag" },
                        right: lit("br"),
                    },
                    then: [id("box")],
                    else: [id("box")],
                },
            ],
        });

        const mod: EdictModule = {
            kind: "module",
            id: nid("mod"),
            name: "r27_taint_cases",
            imports: [],
            definitions: [
                {
                    kind: "record",
                    id: nid("rec"),
                    name: "Boxed",
                    fields: [
                        { kind: "field", id: nid("f"), name: "body", type: TBytes },
                        { kind: "field", id: nid("f"), name: "tag", type: TStr },
                    ],
                },
                ...defs,
            ],
        };

        const res = analyzePassThroughBytes(mod);
        for (const c of taintingBuiltinCalls) {
            expect(res.passThroughExportParams.has(c.name), `${c.name} must NOT be pass-through`).toBe(false);
        }
        expect(res.passThroughExportParams.has("use_indirect_call")).toBe(false);
        expect(res.passThroughExportParams.has("use_record_extract_taint")).toBe(false);
        expect(res.passThroughExportParams.get("safe_record_non_bytes_access")).toEqual(new Set([0]));
    });

    it("propagates soundness accurately across transitive helper chains, returned helpers, and host returns", () => {
        const mod: EdictModule = {
            kind: "module",
            id: nid("mod"),
            name: "r27_transitive_chains",
            imports: [
                {
                    kind: "import",
                    id: nid("imp"),
                    module: "codec",
                    names: ["safeHost", "inspectedHost"],
                    types: {
                        safeHost: { kind: "fn_type", params: [TBytes], effects: ["io"], returnType: TBytes },
                        inspectedHost: { kind: "fn_type", params: [TBytes], effects: ["io"], returnType: TBytes },
                    },
                },
            ],
            definitions: [
                // Safe chain: export_ok(b) -> helper_pt(b) -> safeHost(b)
                {
                    kind: "fn",
                    id: nid("fn"),
                    name: "helper_pt",
                    params: [param("x", TBytes)],
                    effects: ["io"],
                    returnType: TBytes,
                    contracts: [],
                    body: [call("safeHost", id("x"))],
                },
                {
                    kind: "fn",
                    id: nid("fn"),
                    name: "export_ok",
                    export: true,
                    params: [param("b", TBytes)],
                    effects: ["io"],
                    returnType: TBytes,
                    contracts: [],
                    body: [call("helper_pt", id("b"))],
                },
                // Bad chain: export_bad(b) -> helper_inspect(b) -> bytes_byte_at(b, 0)
                {
                    kind: "fn",
                    id: nid("fn"),
                    name: "helper_inspect",
                    params: [param("x", TBytes)],
                    effects: ["pure"],
                    returnType: TInt,
                    contracts: [],
                    body: [call("bytes_byte_at", id("x"), lit(0))],
                },
                {
                    kind: "fn",
                    id: nid("fn"),
                    name: "export_bad",
                    export: true,
                    params: [param("b", TBytes)],
                    effects: ["pure"],
                    returnType: TInt,
                    contracts: [],
                    body: [call("helper_inspect", id("b"))],
                },
                // Return-flow taint: export_bad_via_id(b) -> let y = id_helper(b); bytes_byte_at(y, 0)
                {
                    kind: "fn",
                    id: nid("fn"),
                    name: "id_helper",
                    params: [param("x", TBytes)],
                    effects: ["pure"],
                    returnType: TBytes,
                    contracts: [],
                    body: [id("x")],
                },
                {
                    kind: "fn",
                    id: nid("fn"),
                    name: "export_bad_via_id",
                    export: true,
                    params: [param("b", TBytes)],
                    effects: ["pure"],
                    returnType: TInt,
                    contracts: [],
                    body: [
                        { kind: "let", id: nid("let"), name: "y", type: TBytes, value: call("id_helper", id("b")) },
                        call("bytes_byte_at", id("y"), lit(0)),
                    ],
                },
                // Host return inspected transitively via helper -> inspectedHost MUST NOT be pass-through!
                {
                    kind: "fn",
                    id: nid("fn"),
                    name: "fetch_via_host",
                    params: [param("x", TBytes)],
                    effects: ["io"],
                    returnType: TBytes,
                    contracts: [],
                    body: [call("inspectedHost", id("x"))],
                },
                {
                    kind: "fn",
                    id: nid("fn"),
                    name: "export_inspect_host_ret",
                    export: true,
                    params: [param("b", TBytes)],
                    effects: ["io"],
                    returnType: TInt,
                    contracts: [],
                    body: [
                        { kind: "let", id: nid("let"), name: "r", type: TBytes, value: call("fetch_via_host", id("b")) },
                        call("bytes_byte_at", id("r"), lit(0)),
                    ],
                },
            ],
        };

        const res = analyzePassThroughBytes(mod);
        expect(res.passThroughExportParams.get("export_ok")).toEqual(new Set([0]));
        expect(res.passThroughExportParams.has("export_bad")).toBe(false);
        expect(res.passThroughExportParams.has("export_bad_via_id")).toBe(false);
        // `b` in `export_inspect_host_ret` is only passed to `inspectedHost(x)` (not inspected!),
        // while `inspectedHost`'s RETURN value IS inspected -> `b` is pass-through, `codec.inspectedHost` return is NOT!
        expect(res.passThroughExportParams.get("export_inspect_host_ret")).toEqual(new Set([0]));
        expect(res.passThroughHostReturns.has("codec.safeHost")).toBe(true);
        expect(res.passThroughHostReturns.has("codec.inspectedHost")).toBe(false);
    });
});

// =============================================================================
// 2. Strict tsc Matrix & Zero-Overhead Omission When Unused
// =============================================================================

describe("round27: strict tsc matrix (default & workers) and zero-overhead omission", () => {
    it("omits all __extRefs/__pushExtBytes/__extState machinery when a module has NO pass-through Bytes", () => {
        const noPtMod: EdictModule = {
            kind: "module",
            id: nid("mod"),
            name: "r27_no_pt_bytes",
            imports: [
                {
                    kind: "import",
                    id: nid("imp"),
                    module: "crypto",
                    names: ["digest"],
                    types: { digest: { kind: "fn_type", params: [TBytes], effects: ["io"], returnType: TBytes } },
                },
            ],
            definitions: [
                {
                    kind: "fn",
                    id: nid("fn"),
                    name: "firstByteOfDigest",
                    export: true,
                    params: [param("data", TBytes)],
                    effects: ["io"],
                    returnType: TInt,
                    contracts: [],
                    body: [
                        {
                            kind: "let",
                            id: nid("let"),
                            name: "b0",
                            type: TInt,
                            value: call("bytes_byte_at", id("data"), lit(0)),
                        },
                        {
                            kind: "binop",
                            id: nid("bin"),
                            op: "+",
                            left: id("b0"),
                            right: call("bytes_byte_at", call("digest", id("data")), lit(0)),
                        },
                    ],
                },
            ],
        };

        for (const target of ["default", "workers"] as const) {
            const ts = generateTsBridge(noPtMod, {
                target,
                borrowHostImportBytes: true,
                asyncHostImports: true,
            });
            expect(ts).not.toContain("__extRefs");
            expect(ts).not.toContain("__extStates");
            expect(ts).not.toContain("__pushExtBytes");
            expect(ts).not.toContain("__get_ext_lens_ptr");
            assertHygiene(ts, target === "workers");
            assertStrictTypeChecks(ts, `no-pt-${target}`, target === "workers");
        }
    });

    it("compiles mixed host-import AND standalone pass-through bridges cleanly under strict tsc across default, workers, sync, async JSPI, and borrowHostImportBytes", async () => {
        const mixedMod = buildMixedCompressModule();
        const standaloneMod = buildStandalonePassThroughModule();

        for (const target of ["default", "workers"] as const) {
            // Standalone pass-through module
            const standaloneTs = generateTsBridge(standaloneMod, { target });
            assertHygiene(standaloneTs, target === "workers");
            assertStrictTypeChecks(standaloneTs, `standalone-pt-${target}`, target === "workers");
            expect(standaloneTs).toContain("__get_ext_lens_ptr");
            expect(standaloneTs).toContain("__pushExtBytes");

            // Host-import mixed module across borrow & async matrix
            for (const borrowHostImportBytes of [false, true] as const) {
                for (const asyncHostImports of [false, true] as const) {
                    const ts = generateTsBridge(mixedMod, {
                        target,
                        borrowHostImportBytes,
                        asyncHostImports,
                    });
                    const label = `mixed-${target}-borrow=${borrowHostImportBytes}-async=${asyncHostImports}`;
                    assertHygiene(ts, target === "workers");
                    assertStrictTypeChecks(ts, label, target === "workers");
                    expect(ts).toContain("__get_ext_lens_ptr");
                    expect(ts).toContain("__pushExtBytes");
                    expect(ts).toContain("__extStates");
                }
            }
        }
    });
});

// =============================================================================
// 3. Live WASM E2E Tests: Zero-Copy Identity, Legacy Fallback, >64 Spill,
//    Re-entrancy, Leak Proof, Split APIs, Standalone, Pure-Edict Bridge, & JSPI
// =============================================================================

describe("round27: live WASM E2E zero-copy negative-handle Bytes", () => {
    for (const target of ["default", "workers"] as const) {
        it(`preserves exact Uint8Array identity (===) with 0 payload copies & 0 payload __allocs, handles legacy fallback, >64 spill, re-entrancy, exceptions, and autoResetHeap: false (target: "${target}")`, async () => {
            const modAst = buildMixedCompressModule();
            const extWasm = buildHandEncodedMixedWasm(modAst, true);
            const legacyWasm = buildHandEncodedMixedWasm(modAst, false);
            const extWasmMod = new WebAssembly.Module(extWasm as unknown as BufferSource);
            const legacyWasmMod = new WebAssembly.Module(legacyWasm as unknown as BufferSource);

            const tsCode = generateTsBridge(modAst, {
                target,
                borrowHostImportBytes: true,
            });

            // Instrument __extState exposure ONLY for inspecting ref-table cleanup (zero leaks!)
            const inspectableTs = tsCode.replace(
                "const __rt = {",
                "const __rt = { __debugExtState: () => __extState,",
            ).replace(
                "    return {\n        compress_http_payload(",
                "    return {\n        __debugExtState: __rt.__debugExtState,\n        compress_http_payload(",
            );

            interface MixedBridge {
                __debugExtState?: () => { refs: (Uint8Array | null)[]; top: number; lensPtr: number };
                compress_http_payload: (body: Uint8Array) => { body: Uint8Array; encoding: string };
                compress_direct: (body: Uint8Array) => Uint8Array;
                push_many_then_check: (body: Uint8Array, count: number) => Uint8Array;
                byte_len: (body: Uint8Array) => number;
                id_bytes: (body: Uint8Array) => Uint8Array;
                frame_event: (event: string, data: string) => Uint8Array;
                resetHeap: () => void;
            }

            withBufferMode(target === "workers", () => {
                const loaded = loadTranspiledModule(inspectableTs, target === "workers") as {
                    loadBridgeSync: (
                        m: WebAssembly.Module,
                        h: { zlib: { brotli_compress: (b: Uint8Array) => Uint8Array } },
                        opts?: { autoResetHeap?: boolean },
                    ) => MixedBridge;
                    createHostImports: (
                        h: { zlib: { brotli_compress: (b: Uint8Array) => Uint8Array } },
                        getInst: () => WebAssembly.Instance,
                    ) => WebAssembly.Imports;
                    createBridge: (
                        inst: WebAssembly.Instance,
                        opts?: { autoResetHeap?: boolean },
                    ) => MixedBridge;
                };

                const input3441 = makePatternBytes(3441, 7);
                const compressed170 = makePatternBytes(170, 11);
                const bigger4000 = makePatternBytes(4000, 13);

                let mode: "compress170" | "bigger" | "reenter" | "throw" | "step" = "compress170";
                let observedHostArg: Uint8Array | null = null;
                let stepCounter = 0;
                const stepOutputs: Uint8Array[] = [];
                let reenterInnerOk = false;
                let bridgeRef: MixedBridge | null = null;

                const handler = {
                    zlib: {
                        brotli_compress(b: Uint8Array): Uint8Array {
                            observedHostArg = b;
                            if (mode === "compress170") return compressed170;
                            if (mode === "bigger") return bigger4000;
                            if (mode === "throw") throw new Error("synthetic host failure");
                            if (mode === "reenter") {
                                const innerIn = makePatternBytes(512, 55);
                                const prevMode = mode;
                                mode = "compress170";
                                const innerRes = bridgeRef!.compress_http_payload(innerIn);
                                mode = prevMode;
                                // Inner call MUST preserve identity AND not clobber outer slot 0!
                                reenterInnerOk =
                                    innerRes.encoding === "br"
                                    && innerRes.body === compressed170
                                    && observedHostArg === innerIn;
                                // Return bigger so outer WASM returns original `b` (slot 0)!
                                return bigger4000;
                            }
                            // "step": produce a distinct Uint8Array each iteration for >64 spill test
                            const out = new Uint8Array([stepCounter & 255, (b[0] ?? 0) ^ 0x55, (stepCounter >>> 8) & 255]);
                            stepCounter++;
                            stepOutputs.push(out);
                            return out;
                        },
                    },
                };

                // --- 1. Zero-copy negative-handle identity via loadBridgeSync ---
                const bridge = loaded.loadBridgeSync(extWasmMod, handler);
                bridgeRef = bridge;

                mode = "compress170";
                const resBr = bridge.compress_http_payload(input3441);
                expect(observedHostArg).toBe(input3441); // EXACT JS Uint8Array identity into host!
                expect(resBr.encoding).toBe("br");
                expect(resBr.body).toBe(compressed170); // EXACT JS Uint8Array identity out of Record!

                // When compressed is larger, WASM returns original `body` handle -> exact identity!
                mode = "bigger";
                const resId = bridge.compress_http_payload(input3441);
                expect(resId.encoding).toBe("identity");
                expect(resId.body).toBe(input3441);

                // Direct Bytes -> Bytes & byte_len & id_bytes
                mode = "compress170";
                expect(bridge.compress_direct(input3441)).toBe(compressed170);
                expect(bridge.byte_len(input3441)).toBe(3441);
                expect(bridge.id_bytes(input3441)).toBe(input3441);

                // Mixed linear-memory function (`frame_event`) still works 100% identically!
                const framed = bridge.frame_event("event: ping\n", "data: ok\n\n");
                expect(new TextDecoder().decode(framed)).toBe("event: ping\ndata: ok\n\n");

                // Verify ZERO lingering references in __extRefs after calls!
                const extState = bridge.__debugExtState!();
                expect(extState.lensPtr).toBe(64);
                expect(extState.top).toBe(0);
                expect(extState.refs.every((r) => r === null || r === undefined)).toBe(true);

                // --- 2. Re-entrant host callback restores __extTop cleanly and preserves outer slot 0 ---
                mode = "reenter";
                reenterInnerOk = false;
                const outerIn = makePatternBytes(1024, 91);
                const outerRes = bridge.compress_http_payload(outerIn);
                expect(reenterInnerOk).toBe(true);
                expect(outerRes.encoding).toBe("identity");
                expect(outerRes.body).toBe(outerIn); // Outer slot 0 untouched by inner call!
                expect(extState.top).toBe(0);
                expect(extState.refs.every((r) => r === null || r === undefined)).toBe(true);

                // --- 3. Exception inside host callback still clears __extRefs via finally ---
                mode = "throw";
                expect(() => bridge.compress_http_payload(input3441)).toThrow("synthetic host failure");
                expect(extState.top).toBe(0);
                expect(extState.refs.every((r) => r === null || r === undefined)).toBe(true);

                // --- 4. >64 simultaneous handles (70 handles in a single call!) spill slot 65+ cleanly ---
                mode = "step";
                stepCounter = 0;
                stepOutputs.length = 0;
                const seedIn = new Uint8Array([0x2a, 0x10, 0x00]);
                const final70 = bridge.push_many_then_check(seedIn, 70);
                expect(stepCounter).toBe(70);
                assert.deepStrictEqual(final70, stepOutputs[69]!);
                // Slot 70 spilled to linear memory (so it's a fresh copy, NOT === stepOutputs[69], with exact bytes!)
                expect(final70).not.toBe(stepOutputs[69]!);
                // All 64 slots cleanly released back to 0!
                expect(extState.top).toBe(0);
                expect(extState.refs.every((r) => r === null || r === undefined)).toBe(true);

                // --- 5. autoResetHeap: false still releases __extRefs cleanly and preserves identity ---
                const manualBridge = loaded.loadBridgeSync(extWasmMod, handler, { autoResetHeap: false });
                mode = "compress170";
                const manualRes = manualBridge.compress_http_payload(input3441);
                expect(manualRes.body).toBe(compressed170);
                expect(manualBridge.__debugExtState!().top).toBe(0);
                expect(manualBridge.__debugExtState!().refs.every((r) => r === null || r === undefined)).toBe(true);
                manualBridge.resetHeap();

                // --- 6. Split createHostImports + createBridge (AND spied __alloc counter = 0 payload allocs!) ---
                let rawInst: WebAssembly.Instance | null = null;
                mode = "compress170";
                const splitImports = loaded.createHostImports(handler, () => rawInst!);
                rawInst = new WebAssembly.Instance(extWasmMod, splitImports);
                let allocSizes: number[] = [];
                const origAlloc = rawInst.exports.__alloc as (s: number) => number;
                const spiedInst = {
                    exports: {
                        ...rawInst.exports,
                        __alloc: (s: number): number => {
                            allocSizes.push(s);
                            return origAlloc(s);
                        },
                    },
                } as unknown as WebAssembly.Instance;
                const splitBridge = loaded.createBridge(spiedInst);

                // compress_direct: 0 __alloc calls total!
                allocSizes = [];
                expect(splitBridge.compress_direct(input3441)).toBe(compressed170);
                expect(allocSizes).toEqual([]);

                // compress_http_payload: 0 JS-side __alloc calls for 3441B/170B payloads,
                // and ONLY the 16-byte CompressResult record is allocated inside WASM!
                const manualSplitBridge = loaded.createBridge(spiedInst, { autoResetHeap: false });
                const getHeapPtr = rawInst.exports.__get_heap_ptr as () => number;
                const getHeapStart = rawInst.exports.__get_heap_start as () => number;
                manualSplitBridge.resetHeap();
                allocSizes = [];
                const heapBefore = getHeapPtr();
                expect(heapBefore).toBe(getHeapStart());
                const splitRes = manualSplitBridge.compress_http_payload(input3441);
                expect(splitRes.body).toBe(compressed170);
                expect(splitRes.encoding).toBe("br");
                expect(allocSizes).toEqual([]);
                expect(getHeapPtr() - heapBefore).toBe(16);
                manualSplitBridge.resetHeap();
                expect(getHeapPtr()).toBe(heapBefore);

                // byte_len & id_bytes: 0 JS-side __alloc calls AND 0 WASM heap bytes!
                allocSizes = [];
                expect(splitBridge.byte_len(input3441)).toBe(3441);
                expect(splitBridge.id_bytes(input3441)).toBe(input3441);
                expect(allocSizes).toEqual([]);
                expect(getHeapPtr()).toBe(heapBefore);

                // --- 7. Legacy WASM WITHOUT __get_ext_lens_ptr seamlessly falls back to __writeBytes ---
                const legacyBridge = loaded.loadBridgeSync(legacyWasmMod, handler);
                mode = "compress170";
                const legRes = legacyBridge.compress_http_payload(input3441);
                expect(legRes.encoding).toBe("br");
                assert.deepStrictEqual(legRes.body, compressed170);
                expect(legRes.body).not.toBe(compressed170); // copied through linear memory
                expect(legacyBridge.__debugExtState!().lensPtr).toBe(-1);
                expect(legacyBridge.__debugExtState!().top).toBe(0);
                expect(legacyBridge.byte_len(input3441)).toBe(3441);
            });
        });
    }

    it("works end-to-end in standalone createBridge AND pure-Edict emit_bridge (both __get_ext_lens_ptr and legacy fallback)", () => {
        const standaloneAst = buildStandalonePassThroughModule();
        const extWasm = buildHandEncodedStandaloneWasm(standaloneAst, true);
        const legacyWasm = buildHandEncodedStandaloneWasm(standaloneAst, false);
        const extMod = new WebAssembly.Module(extWasm as unknown as BufferSource);
        const legacyMod = new WebAssembly.Module(legacyWasm as unknown as BufferSource);

        // 1. TypeScript generateTsBridge standalone
        for (const target of ["default", "workers"] as const) {
            const ts = generateTsBridge(standaloneAst, { target });
            const loaded = loadTranspiledModule(ts, target === "workers") as {
                createBridge: (inst: WebAssembly.Instance) => {
                    byte_len: (d: Uint8Array) => number;
                    id_bytes: (d: Uint8Array) => Uint8Array;
                };
            };

            const rawInst = new WebAssembly.Instance(extMod, {});
            let allocs = 0;
            const origAlloc = rawInst.exports.__alloc as (s: number) => number;
            const spied = {
                exports: {
                    ...rawInst.exports,
                    __alloc: (s: number) => {
                        allocs++;
                        return origAlloc(s);
                    },
                },
            } as unknown as WebAssembly.Instance;
            const b = loaded.createBridge(spied);
            const payload = makePatternBytes(4096, 3);
            expect(b.byte_len(payload)).toBe(4096);
            expect(b.id_bytes(payload)).toBe(payload); // Exact JS identity!
            expect(allocs).toBe(0); // Zero __alloc calls!

            // Legacy fallback without __get_ext_lens_ptr
            const legBridge = loaded.createBridge(new WebAssembly.Instance(legacyMod, {}));
            expect(legBridge.byte_len(payload)).toBe(4096);
            assert.deepStrictEqual(legBridge.id_bytes(payload), payload);
        }

        // 2. Pure-Edict WASM emit_bridge (bootstrap/edict-bridge-gen.edict.json)
        if (isSelfHostedCompilerAvailable()) {
            const genAst = JSON.parse(
                readFileSync(resolve(process.cwd(), "bootstrap/edict-bridge-gen.edict.json"), "utf8"),
            ) as EdictModule;
            const compiledGen = compileWithSelfHosted(genAst);
            expect(compiledGen?.ok).toBe(true);
            const genInst = new WebAssembly.Instance(
                new WebAssembly.Module(compiledGen!.wasm as unknown as BufferSource),
                {},
            );
            const alloc = genInst.exports.__alloc as (s: number) => number;
            const writeStr = (s: string): number => {
                const bytes = new TextEncoder().encode(s);
                const ptr = alloc(4 + bytes.length);
                const mem = genInst.exports.memory as WebAssembly.Memory;
                new DataView(mem.buffer).setInt32(ptr, bytes.length, true);
                new Uint8Array(mem.buffer, ptr + 4, bytes.length).set(bytes);
                return ptr;
            };
            const emitBridge = genInst.exports.emit_bridge as (m: number, t: number) => number;
            const outPtr = emitBridge(writeStr(JSON.stringify(standaloneAst)), writeStr("default"));
            const mem = genInst.exports.memory as WebAssembly.Memory;
            const outLen = new DataView(mem.buffer).getInt32(outPtr, true);
            const pureTs = new TextDecoder().decode(new Uint8Array(mem.buffer, outPtr + 4, outLen));

            assertStrictTypeChecks(pureTs, "pure-edict-standalone-pt", false);
            expect(pureTs).toContain("__get_ext_lens_ptr");
            expect(pureTs).toContain("__pushExtBytes");

            const pureLoaded = loadTranspiledModule(pureTs) as {
                createBridge: (inst: WebAssembly.Instance) => {
                    byte_len: (d: Uint8Array) => number;
                    id_bytes: (d: Uint8Array) => Uint8Array;
                };
            };
            const pureBridge = pureLoaded.createBridge(new WebAssembly.Instance(extMod, {}));
            const payload = makePatternBytes(2048, 5);
            expect(pureBridge.byte_len(payload)).toBe(2048);
            expect(pureBridge.id_bytes(payload)).toBe(payload); // Exact JS identity via pure-Edict bridge!
        }
    });

    it.skipIf(!hasNativeJspi)(
        "supports zero-copy negative-handle Bytes in live JSPI loadAsyncBridge including concurrent overlapping calls",
        async () => {
            const modAst = buildMixedCompressModule();
            const extWasm = buildHandEncodedMixedWasm(modAst, true);
            const extMod = new WebAssembly.Module(extWasm as unknown as BufferSource);
            const tsCode = generateTsBridge(modAst, {
                borrowHostImportBytes: true,
                asyncHostImports: true,
            });
            const inspectableTs = tsCode
                .replace(
                    "const __rt = {",
                    "const __rt = { __debugExtState: () => __extState,",
                )
                .replace(
                    "        async compress_http_payload(",
                    "        __debugExtState: __rt.__debugExtState,\n        async compress_http_payload(",
                );

            const loaded = loadTranspiledModule(inspectableTs) as {
                loadAsyncBridge: (
                    m: WebAssembly.Module,
                    h: { zlib: { brotli_compress: (b: Uint8Array) => Promise<Uint8Array> } },
                ) => Promise<{
                    __debugExtState: () => { refs: (Uint8Array | null)[]; top: number; lensPtr: number };
                    compress_http_payload: (b: Uint8Array) => Promise<{ body: Uint8Array; encoding: string }>;
                }>;
            };

            const in1 = makePatternBytes(3441, 1);
            const in2 = makePatternBytes(3441, 2);
            const out1 = makePatternBytes(170, 10);
            const out2 = makePatternBytes(170, 20);
            const seenArgs: Uint8Array[] = [];
            let resolveFirst!: () => void;
            let resolveSecond!: () => void;
            const gate1 = new Promise<void>((r) => { resolveFirst = r; });
            const gate2 = new Promise<void>((r) => { resolveSecond = r; });

            const asyncBridge = await loaded.loadAsyncBridge(extMod, {
                zlib: {
                    async brotli_compress(b) {
                        seenArgs.push(b);
                        if (b === in1) {
                            await gate1;
                            return out1;
                        }
                        await gate2;
                        return out2;
                    },
                },
            });

            // Start BOTH calls concurrently and finish call 1 BEFORE call 2 (out-of-order!)
            const p1 = asyncBridge.compress_http_payload(in1);
            const p2 = asyncBridge.compress_http_payload(in2);
            resolveFirst();
            const r1 = await p1;
            expect(r1.encoding).toBe("br");
            expect(r1.body).toBe(out1);
            // Call 2 is still in flight -> its slot MUST still be alive!
            resolveSecond();
            const r2 = await p2;
            expect(r2.encoding).toBe("br");
            expect(r2.body).toBe(out2);

            expect(seenArgs).toEqual([in1, in2]);
            // Once all in-flight calls settle, __extState.top === 0 and all slots are null!
            const extState = asyncBridge.__debugExtState();
            expect(extState.top).toBe(0);
            expect(extState.refs.every((r) => r === null || r === undefined)).toBe(true);
        },
    );
});

// =============================================================================
// 4. Interleaved Best-of-5 Benchmark: 3,441 B -> 170 B stub-zlib
//    Zero-Copy Negative Handles vs 3-Way Linear-Memory Copy Baseline vs V8 JS
// =============================================================================

describe("round27 benchmark: zero-copy negative handles vs 3-way copy baseline vs V8 JS", () => {
    it("measures interleaved best-of-5 on 3,441 B -> 170 B stub-zlib compress_http_payload", () => {
        const modAst = buildMixedCompressModule();
        const extWasm = buildHandEncodedMixedWasm(modAst, true);
        const legacyWasm = buildHandEncodedMixedWasm(modAst, false);
        const extWasmMod = new WebAssembly.Module(extWasm as unknown as BufferSource);
        const legacyWasmMod = new WebAssembly.Module(legacyWasm as unknown as BufferSource);

        const tsCode = generateTsBridge(modAst, { borrowHostImportBytes: true });
        const loaded = loadTranspiledModule(tsCode) as {
            loadBridgeSync: (
                m: WebAssembly.Module,
                h: { zlib: { brotli_compress: (b: Uint8Array) => Uint8Array } },
            ) => {
                compress_http_payload: (body: Uint8Array) => { body: Uint8Array; encoding: string };
            };
        };

        const input3441 = makePatternBytes(3441, 41);
        const out170 = makePatternBytes(170, 43);
        const stubZlib = { zlib: { brotli_compress: (_b: Uint8Array) => out170 } };

        const zeroCopyBridge = loaded.loadBridgeSync(extWasmMod, stubZlib);
        const copyBaselineBridge = loaded.loadBridgeSync(legacyWasmMod, stubZlib);

        // Pure V8 JS reference implementation
        const compressHttpPayloadJs = (body: Uint8Array): { body: Uint8Array; encoding: string } => {
            const compressed = stubZlib.zlib.brotli_compress(body);
            if (compressed.byteLength < body.byteLength) {
                return { body: compressed, encoding: "br" };
            }
            return { body, encoding: "identity" };
        };

        // Verify exact output parity across all 3 implementations
        const rZero = zeroCopyBridge.compress_http_payload(input3441);
        const rCopy = copyBaselineBridge.compress_http_payload(input3441);
        const rJs = compressHttpPayloadJs(input3441);
        expect(rZero.encoding).toBe("br");
        expect(rZero.body).toBe(out170);
        expect(rCopy.encoding).toBe("br");
        assert.deepStrictEqual(rCopy.body, out170);
        expect(rJs.encoding).toBe("br");
        expect(rJs.body).toBe(out170);

        const ROUNDS = 5;
        const ITERS = isV8Coverage ? 5_000 : 100_000;

        // Warmup all 3
        for (let i = 0; i < 5_000; i++) {
            zeroCopyBridge.compress_http_payload(input3441);
            copyBaselineBridge.compress_http_payload(input3441);
            compressHttpPayloadJs(input3441);
        }

        let bestCopyNs = Infinity;
        let bestZeroNs = Infinity;
        let bestJsNs = Infinity;

        for (let r = 0; r < ROUNDS; r++) {
            const t0 = performance.now();
            let a = 0;
            for (let i = 0; i < ITERS; i++) {
                a += copyBaselineBridge.compress_http_payload(input3441).body.byteLength;
            }
            const copyNs = ((performance.now() - t0) * 1e6) / ITERS;
            if (copyNs < bestCopyNs) bestCopyNs = copyNs;
            expect(a).toBe(ITERS * 170);

            const t1 = performance.now();
            let b = 0;
            for (let i = 0; i < ITERS; i++) {
                b += zeroCopyBridge.compress_http_payload(input3441).body.byteLength;
            }
            const zeroNs = ((performance.now() - t1) * 1e6) / ITERS;
            if (zeroNs < bestZeroNs) bestZeroNs = zeroNs;
            expect(b).toBe(ITERS * 170);

            const t2 = performance.now();
            let c = 0;
            for (let i = 0; i < ITERS; i++) {
                c += compressHttpPayloadJs(input3441).body.byteLength;
            }
            const jsNs = ((performance.now() - t2) * 1e6) / ITERS;
            if (jsNs < bestJsNs) bestJsNs = jsNs;
            expect(c).toBe(ITERS * 170);
        }

        const speedupVsCopy = bestCopyNs / bestZeroNs;
        const savedNs = bestCopyNs - bestZeroNs;
        const ratioVsJs = bestZeroNs / bestJsNs;

        console.log(
            [
                `[R27 p25-3 Zero-Copy Negative-Handle Bytes Bench | Node ${process.version} | best-of-${ROUNDS} (${ITERS} iters)]`,
                `  compress_http_payload(3,441B->170B):`,
                `    3-way linear-memory copy baseline: ${bestCopyNs.toFixed(1)} ns/call`,
                `    zero-copy negative handles:        ${bestZeroNs.toFixed(1)} ns/call  (saved ${savedNs.toFixed(1)} ns, ${speedupVsCopy.toFixed(2)}x faster)`,
                `    pure V8 JS reference:              ${bestJsNs.toFixed(1)} ns/call  (WASM/JS ratio: ${ratioVsJs.toFixed(2)}x)`,
            ].join("\n"),
        );

        expect(bestZeroNs).toBeLessThan(isV8Coverage ? 50_000 : 1_000);
        if (!isV8Coverage) {
            expect(bestZeroNs).toBeLessThan(bestCopyNs);
        }
    });

    it("p26-1: skips __markExt/__releaseExt on non-ext exports and skips __enterAllocCall/__exitAllocCall on zero-alloc pass-through Bytes exports", async () => {
        const mod = buildMixedCompressModule();
        // Add a zero-alloc pass-through Bytes export (like should_compress_payload)
        mod.definitions.push({
            kind: "fn",
            id: nid("fn"),
            name: "should_compress_payload",
            export: true,
            params: [param("body", TBytes), param("minBytes", TInt)],
            effects: ["pure"],
            returnType: TBool,
            contracts: [],
            body: [
                {
                    kind: "binop",
                    id: nid("bin"),
                    op: ">=",
                    left: call("bytes_length", id("body")),
                    right: id("minBytes"),
                },
            ],
        });

        const pt = analyzePassThroughBytes(mod);
        expect(pt.mayCallPassThroughHostReturn.has("compress_http_payload")).toBe(true);
        expect(pt.mayCallPassThroughHostReturn.has("frame_event")).toBe(false);
        expect(pt.mayCallPassThroughHostReturn.has("should_compress_payload")).toBe(false);
        expect(pt.passThroughExportParams.get("should_compress_payload")).toEqual(new Set([0]));

        const code = generateTsBridge(mod, { borrowHostImportBytes: true });

        // Extract method bodies from __createBridgeWithRuntime
        const bridgeBody = code.slice(code.indexOf("function __createBridgeWithRuntime"));
        const frameIdx = bridgeBody.indexOf("        frame_event(");
        const frameNext = bridgeBody.indexOf("        },", frameIdx);
        const frameBody = bridgeBody.slice(frameIdx, frameNext);
        expect(frameBody).not.toContain("__markExt()");
        expect(frameBody).not.toContain("__releaseExt(");

        const shouldIdx = bridgeBody.indexOf("        should_compress_payload(");
        const shouldNext = bridgeBody.indexOf("        },", shouldIdx);
        const shouldBody = bridgeBody.slice(shouldIdx, shouldNext);
        expect(shouldBody).toContain("__pushExtBytes(");
        expect(shouldBody).toContain("let __wroteHeap = false;");
        expect(shouldBody).not.toContain("            __enterAllocCall();");
        expect(shouldBody).toContain("if (__wroteHeap");
        expect(shouldBody).not.toContain("                if (__doAutoReset) __heapReset();");

        // Compile via Stage 2 and verify both zero-copy (<0) and legacy (>=0) behavior
        const ck = await check(mod);
        expect(ck.ok).toBe(true);
        const compiled = compileWithSelfHosted(ck.module!);
        expect(compiled?.ok).toBe(true);
        if (!compiled?.ok) return;

        const loaded = loadTranspiledModule(code) as {
            loadBridgeSync(mod: WebAssembly.Module, imports: unknown): {
                should_compress_payload(body: Uint8Array, minBytes: number): boolean;
                frame_event(ev: string, data: string): Uint8Array;
                compress_http_payload(body: Uint8Array): { body: Uint8Array; encoding: string };
            };
        };
        const stubZlib = { zlib: { brotli_compress: (b: Uint8Array) => b } };
        const bridge = loaded.loadBridgeSync(new WebAssembly.Module(compiled.wasm), stubZlib);

        const small = makePatternBytes(64, 1);
        const big = makePatternBytes(3441, 2);
        expect(bridge.should_compress_payload(small, 1024)).toBe(false);
        expect(bridge.should_compress_payload(big, 1024)).toBe(true);
        expect(new TextDecoder().decode(bridge.frame_event("state", "ok"))).toBe("stateok");
        expect(bridge.compress_http_payload(big).body).toBe(big);
    });
});

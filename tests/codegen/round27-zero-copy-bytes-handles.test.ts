// =============================================================================
// Round 27 (p25-3): Zero-Copy Negative-Handle Bytes ABI (Stage 0 + Stage 2)
// =============================================================================
// Verifies:
//   1. Non-Bytes modules (e.g. examples/fibonacci.edict.json, legacy Int-rope
//      bytes_new/bytes_len modules) emit NO __get_ext_lens_ptr export and add
//      zero overhead.
//   2. Bytes modules reserve a 256-byte (64 * i32), 4-byte aligned, zero-init
//      static sidecar table strictly before __heap_start (`extLensPtr + 256 <=
//      __get_heap_start()`), export `__get_ext_lens_ptr() -> i32`, and preserve
//      sidecar entries across `__alloc` and `__heap_reset()`.
//   3. `bytes_length(h)` resolves:
//      - negative handle h in [-1..-64] -> i32.load(extLensPtr + ((-h - 1) << 2))
//      - OOB negative handles (-65, -999, INT32_MIN) -> 0 (no OOB memory trap)
//      - non-negative linear-memory Bytes pointer -> i32.load(h)
//   4. End-to-end `compress_payload(body: Bytes) -> Bytes` calling host import
//      `host.compress(Bytes) -> Bytes` with negative handle -1 (len 3441) ->
//      -2 (len 170) alongside linear-memory Bytes in the same module.
//   5. Exact single evaluation of `bytes_length(side_effect_returning_bytes())`
//      for both negative handles and positive linear-memory pointers.
//   6. Detection coverage across params, returnType, record fields, enum fields,
//      type aliases, import signatures, and `bytes_length` / `bytes_empty` calls.
//   7. Exact parity across Native V8 WebAssembly, Pure-JS wasm-interpreter.ts,
//      Stage 0 (`backend: "typescript"`), and Stage 2 (`backend: "self-hosted"`).

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { EdictModule, Definition, Expression, Import } from "../../src/ast/nodes.js";
import type { TypeExpr } from "../../src/ast/types.js";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import { wasmInstantiate } from "../../src/codegen/wasm-interpreter.js";

const TInt: TypeExpr = { kind: "basic", name: "Int" };
const TBytes: TypeExpr = { kind: "basic", name: "Bytes" };

const encoder = new TextEncoder();

type Backend = "typescript" | "self-hosted";
type RuntimeKind = "native" | "interpreter";

const BACKENDS: readonly Backend[] = ["typescript", "self-hosted"];

async function compileModule(mod: EdictModule, backend: Backend): Promise<Uint8Array> {
    const ck = await check(mod);
    if (!ck.ok || !ck.module) {
        throw new Error(`check() failed: ${JSON.stringify(ck.errors)}`);
    }
    const res = compile(ck.module, { typeInfo: ck.typeInfo, backend });
    if (!res.ok) {
        throw new Error(`compile(${backend}) failed: ${JSON.stringify(res.errors)}`);
    }
    return res.wasm;
}

async function instantiateBoth(
    wasm: Uint8Array,
    imports: Record<string, Record<string, unknown>> = {},
): Promise<{ runtime: RuntimeKind; exports: Record<string, unknown> }[]> {
    const wasmMod = new WebAssembly.Module(wasm as BufferSource);
    const nativeInst = new WebAssembly.Instance(wasmMod, imports as WebAssembly.Imports);
    const interpInst = await wasmInstantiate(wasm, imports);
    return [
        { runtime: "native", exports: nativeInst.exports as Record<string, unknown> },
        { runtime: "interpreter", exports: interpInst.instance.exports as Record<string, unknown> },
    ];
}

function makeModule(
    name: string,
    definitions: Definition[],
    imports: Import[] = [],
): EdictModule {
    return {
        kind: "module",
        id: `mod-${name}`,
        name,
        imports,
        definitions,
    };
}

function makeCompressAndLengthModule(): EdictModule {
    const hostImports: Import[] = [
        {
            kind: "import",
            id: "imp-host",
            module: "host",
            names: ["compress", "side_effect_bytes"],
            types: {
                compress: {
                    kind: "fn_type",
                    params: [TBytes],
                    effects: ["io"],
                    returnType: TBytes,
                },
                side_effect_bytes: {
                    kind: "fn_type",
                    params: [TInt],
                    effects: ["io"],
                    returnType: TBytes,
                },
            },
        },
    ];

    const callExpr = (id: string, name: string, args: Expression[]): Expression => ({
        kind: "call",
        id,
        fn: { kind: "ident", id: `${id}-fn`, name },
        args,
    });

    const defs: Definition[] = [
        // compress_payload(body: Bytes) -> Bytes: passes body straight to host.compress
        {
            kind: "fn",
            id: "fn-compress-payload",
            name: "compress_payload",
            export: true,
            params: [{ kind: "param", id: "p-body", name: "body", type: TBytes }],
            effects: ["io"],
            returnType: TBytes,
            contracts: [],
            body: [
                callExpr("c-compress", "compress", [{ kind: "ident", id: "i-body", name: "body" }]),
            ],
        },
        // measure_compress(body: Bytes) -> Int: returns bytes_length(body) * 10000 + bytes_length(compress(body))
        {
            kind: "fn",
            id: "fn-measure-compress",
            name: "measure_compress",
            export: true,
            params: [{ kind: "param", id: "p-mbody", name: "body", type: TBytes }],
            effects: ["io"],
            returnType: TInt,
            contracts: [],
            body: [
                {
                    kind: "let",
                    id: "let-in-len",
                    name: "inLen",
                    type: TInt,
                    value: callExpr("c-in-len", "bytes_length", [{ kind: "ident", id: "i-mbody", name: "body" }]),
                },
                {
                    kind: "let",
                    id: "let-comp",
                    name: "compressed",
                    type: TBytes,
                    value: callExpr("c-mcomp", "compress", [{ kind: "ident", id: "i-mbody2", name: "body" }]),
                },
                {
                    kind: "let",
                    id: "let-out-len",
                    name: "outLen",
                    type: TInt,
                    value: callExpr("c-out-len", "bytes_length", [{ kind: "ident", id: "i-comp", name: "compressed" }]),
                },
                {
                    kind: "binop",
                    id: "b-pack",
                    op: "+",
                    left: {
                        kind: "binop",
                        id: "b-mul",
                        op: "*",
                        left: { kind: "ident", id: "i-inlen", name: "inLen" },
                        right: { kind: "literal", id: "l-10000", value: 10000 },
                    },
                    right: { kind: "ident", id: "i-outlen", name: "outLen" },
                },
            ],
        },
        // len_of(b: Bytes) -> Int: direct wrapper around bytes_length(b)
        {
            kind: "fn",
            id: "fn-len-of",
            name: "len_of",
            export: true,
            params: [{ kind: "param", id: "p-b", name: "b", type: TBytes }],
            effects: ["pure"],
            returnType: TInt,
            contracts: [],
            body: [
                callExpr("c-lenof", "bytes_length", [{ kind: "ident", id: "i-b", name: "b" }]),
            ],
        },
        // linear_bytes_len() -> Int: allocates linear-memory Bytes in the SAME module and calls bytes_length
        {
            kind: "fn",
            id: "fn-linear-len",
            name: "linear_bytes_len",
            export: true,
            params: [],
            effects: ["pure"],
            returnType: TInt,
            contracts: [],
            body: [
                callExpr("c-lin-len", "bytes_length", [
                    callExpr("c-s2b", "string_to_bytes", [
                        { kind: "literal", id: "l-hello", value: "hello zero-copy!" },
                    ]),
                ]),
            ],
        },
        // single_eval_len(mode: Int) -> Int: calls bytes_length(side_effect_bytes(mode))
        {
            kind: "fn",
            id: "fn-single-eval",
            name: "single_eval_len",
            export: true,
            params: [{ kind: "param", id: "p-mode", name: "mode", type: TInt }],
            effects: ["io"],
            returnType: TInt,
            contracts: [],
            body: [
                callExpr("c-se-len", "bytes_length", [
                    callExpr("c-se-call", "side_effect_bytes", [{ kind: "ident", id: "i-mode", name: "mode" }]),
                ]),
            ],
        },
        {
            kind: "fn",
            id: "fn-main",
            name: "main",
            params: [],
            effects: ["pure"],
            returnType: TInt,
            contracts: [],
            body: [{ kind: "literal", id: "l-zero", value: 0 }],
        },
    ];

    return makeModule("zero_copy_bytes_handles", defs, hostImports);
}

describe("Round 27: Zero-copy negative-handle Bytes ABI (Stage 0 + Stage 2)", () => {
    it("emits NO __get_ext_lens_ptr export and 0 overhead for non-Bytes modules (fibonacci + legacy Int rope)", async () => {
        const fibAst = JSON.parse(
            readFileSync(resolve(process.cwd(), "examples/fibonacci.edict.json"), "utf8"),
        ) as EdictModule;

        for (const backend of BACKENDS) {
            const wasm = await compileModule(fibAst, backend);
            const wasmMod = new WebAssembly.Module(wasm as BufferSource);
            const exportNames = WebAssembly.Module.exports(wasmMod).map(e => e.name);
            expect(exportNames, `${backend} fibonacci exports`).not.toContain("__get_ext_lens_ptr");

            for (const { runtime, exports } of await instantiateBoth(wasm)) {
                expect(exports.__get_ext_lens_ptr, `${backend}/${runtime}`).toBeUndefined();
                expect((exports.main as () => number)(), `${backend}/${runtime} fib`).toBe(55);
            }
        }

        // Legacy Int-handle rope builtins (`bytes_new` / `bytes_len`) do NOT use `Bytes` type
        const legacyRopeMod = makeModule("legacy_rope_only", [
            {
                kind: "fn",
                id: "fn-lr-main",
                name: "main",
                params: [],
                effects: ["pure"],
                returnType: TInt,
                contracts: [],
                body: [
                    {
                        kind: "call",
                        id: "c-lr-len",
                        fn: { kind: "ident", id: "i-lr-len", name: "bytes_len" },
                        args: [
                            {
                                kind: "call",
                                id: "c-lr-new",
                                fn: { kind: "ident", id: "i-lr-new", name: "bytes_new" },
                                args: [],
                            },
                        ],
                    },
                ],
            },
        ]);
        for (const backend of BACKENDS) {
            const wasm = await compileModule(legacyRopeMod, backend);
            const wasmMod = new WebAssembly.Module(wasm as BufferSource);
            const exportNames = WebAssembly.Module.exports(wasmMod).map(e => e.name);
            expect(exportNames, `${backend} legacy Int-rope exports`).not.toContain("__get_ext_lens_ptr");
        }
    });

    it("verifies extLens sidecar layout, negative handles (-1..-64), OOB safety, linear-memory Bytes, and single evaluation across Stage 0+2 & native+interpreter", async () => {
        const modAst = makeCompressAndLengthModule();

        for (const backend of BACKENDS) {
            const wasm = await compileModule(modAst, backend);

            let activeExports: Record<string, unknown> = {};
            const seenCompressArgs: number[] = [];
            let sideEffectCalls = 0;

            const writeExtLen = (slot: number, len: number): void => {
                const mem = activeExports.memory as WebAssembly.Memory;
                const extLensPtr = (activeExports.__get_ext_lens_ptr as () => number)();
                new DataView(mem.buffer).setInt32(extLensPtr + slot * 4, len, true);
            };

            const writeLinearBytes = (bytes: Uint8Array): number => {
                const alloc = activeExports.__alloc as (n: number) => number;
                const ptr = alloc(4 + bytes.length);
                const mem = activeExports.memory as WebAssembly.Memory;
                new DataView(mem.buffer).setInt32(ptr, bytes.length, true);
                new Uint8Array(mem.buffer, ptr + 4, bytes.length).set(bytes);
                return ptr;
            };

            const imports = {
                host: {
                    compress: (handle: number): number => {
                        seenCompressArgs.push(handle);
                        // Store compressed output length in slot 1 (handle -2)
                        writeExtLen(1, 170);
                        return -2;
                    },
                    side_effect_bytes: (mode: number): number => {
                        sideEffectCalls++;
                        if (mode === 0) {
                            // Negative handle -3 (slot 2)
                            writeExtLen(2, 9123);
                            return -3;
                        }
                        // Positive linear-memory Bytes pointer
                        return writeLinearBytes(encoder.encode("linear-side-effect"));
                    },
                },
            };

            for (const { runtime, exports } of await instantiateBoth(wasm, imports)) {
                activeExports = exports;
                seenCompressArgs.length = 0;
                const label = `${backend}/${runtime}`;

                // 1. Export & layout invariants
                expect(typeof exports.__get_ext_lens_ptr, `${label} exports __get_ext_lens_ptr`).toBe("function");
                const extLensPtr = (exports.__get_ext_lens_ptr as () => number)();
                const heapStart = (exports.__get_heap_start as () => number)();
                const mem = exports.memory as WebAssembly.Memory;

                expect(extLensPtr, `${label} extLensPtr >= 8`).toBeGreaterThanOrEqual(8);
                expect(extLensPtr % 4, `${label} extLensPtr 4-byte aligned`).toBe(0);
                expect(extLensPtr + 256, `${label} extLensPtr + 256 <= __get_heap_start()`).toBeLessThanOrEqual(heapStart);

                // Sidecar table starts zero-initialized
                const initView = new DataView(mem.buffer);
                for (let slot = 0; slot < 64; slot++) {
                    expect(initView.getInt32(extLensPtr + slot * 4, true), `${label} init slot ${slot}`).toBe(0);
                }

                const lenOf = exports.len_of as (h: number) => number;
                const compressPayload = exports.compress_payload as (h: number) => number;
                const measureCompress = exports.measure_compress as (h: number) => number;
                const linearBytesLen = exports.linear_bytes_len as () => number;
                const singleEvalLen = exports.single_eval_len as (mode: number) => number;
                const heapReset = exports.__heap_reset as () => void;

                // 2. Negative handle -1 -> slot 0 (length 3441)
                writeExtLen(0, 3441);
                expect(lenOf(-1), `${label} bytes_length(-1)`).toBe(3441);

                // 3. Pass-through to host.compress(-1) -> returns -2 (slot 1 = 170)
                expect(compressPayload(-1), `${label} compress_payload(-1)`).toBe(-2);
                expect(seenCompressArgs, `${label} host.compress received exact handle -1`).toEqual([-1]);
                expect(lenOf(-2), `${label} bytes_length(-2)`).toBe(170);

                // Combined in-WASM check of both input (-1 => 3441) and host output (-2 => 170)
                expect(measureCompress(-1), `${label} measure_compress(-1)`).toBe(34410170);
                expect(seenCompressArgs, `${label} host.compress called twice total`).toEqual([-1, -1]);

                // 4. Boundary slot 63 (handle -64)
                writeExtLen(63, 77777);
                expect(lenOf(-64), `${label} bytes_length(-64)`).toBe(77777);

                // 5. OOB negative handles safely return 0 (no memory trap)
                expect(lenOf(-65), `${label} bytes_length(-65)`).toBe(0);
                expect(lenOf(-999), `${label} bytes_length(-999)`).toBe(0);
                expect(lenOf(-2147483648), `${label} bytes_length(INT32_MIN)`).toBe(0);

                // 6. Linear-memory Bytes in the SAME module still return exact length
                expect(linearBytesLen(), `${label} WASM-allocated linear Bytes`).toBe("hello zero-copy!".length);
                const hostPtr = writeLinearBytes(new Uint8Array([1, 2, 3, 4, 5, 6, 7]));
                expect(hostPtr, `${label} hostPtr >= heapStart`).toBeGreaterThanOrEqual(heapStart);
                expect(lenOf(hostPtr), `${label} host-allocated linear Bytes`).toBe(7);

                // 7. Sidecar table survives __heap_reset() untouched
                heapReset();
                expect(lenOf(-1), `${label} slot 0 survives __heap_reset`).toBe(3441);
                expect(lenOf(-2), `${label} slot 1 survives __heap_reset`).toBe(170);
                expect(lenOf(-64), `${label} slot 63 survives __heap_reset`).toBe(77777);

                // 8. Single-evaluation proof: bytes_length(side_effect_bytes(mode)) calls host import ONCE
                sideEffectCalls = 0;
                expect(singleEvalLen(0), `${label} single_eval negative handle`).toBe(9123);
                expect(sideEffectCalls, `${label} single_eval negative handle call count`).toBe(1);

                sideEffectCalls = 0;
                expect(singleEvalLen(1), `${label} single_eval positive linear ptr`).toBe("linear-side-effect".length);
                expect(sideEffectCalls, `${label} single_eval positive linear ptr call count`).toBe(1);
            }
        }
    });

    it("exports __get_ext_lens_ptr whenever Bytes appears in record field, enum field, type alias, import signature, or bytes_empty", async () => {
        const cases: { label: string; mod: EdictModule }[] = [
            {
                label: "record field",
                mod: makeModule("bytes_record", [
                    {
                        kind: "record",
                        id: "rec-buf",
                        name: "Packet",
                        fields: [
                            { kind: "field", id: "f-id", name: "id", type: TInt },
                            { kind: "field", id: "f-data", name: "data", type: TBytes },
                        ],
                    },
                    {
                        kind: "fn",
                        id: "fn-main-rec",
                        name: "main",
                        params: [],
                        effects: ["pure"],
                        returnType: TInt,
                        contracts: [],
                        body: [{ kind: "literal", id: "l-rec", value: 1 }],
                    },
                ]),
            },
            {
                label: "enum variant field",
                mod: makeModule("bytes_enum", [
                    {
                        kind: "enum",
                        id: "en-msg",
                        name: "Msg",
                        variants: [
                            { kind: "variant", id: "v-empty", name: "Empty", fields: [] },
                            {
                                kind: "variant",
                                id: "v-bin",
                                name: "Bin",
                                fields: [{ kind: "field", id: "f-bin", name: "payload", type: TBytes }],
                            },
                        ],
                    },
                    {
                        kind: "fn",
                        id: "fn-main-en",
                        name: "main",
                        params: [],
                        effects: ["pure"],
                        returnType: TInt,
                        contracts: [],
                        body: [{ kind: "literal", id: "l-en", value: 2 }],
                    },
                ]),
            },
            {
                label: "type alias",
                mod: makeModule("bytes_alias", [
                    {
                        kind: "type",
                        id: "ty-blob",
                        name: "Blob",
                        definition: TBytes,
                    },
                    {
                        kind: "fn",
                        id: "fn-main-ty",
                        name: "main",
                        params: [],
                        effects: ["pure"],
                        returnType: TInt,
                        contracts: [],
                        body: [{ kind: "literal", id: "l-ty", value: 3 }],
                    },
                ]),
            },
            {
                label: "import signature only",
                mod: makeModule(
                    "bytes_import_sig",
                    [
                        {
                            kind: "fn",
                            id: "fn-main-imp",
                            name: "main",
                            params: [],
                            effects: ["pure"],
                            returnType: TInt,
                            contracts: [],
                            body: [{ kind: "literal", id: "l-imp", value: 4 }],
                        },
                    ],
                    [
                        {
                            kind: "import",
                            id: "imp-only",
                            module: "host",
                            names: ["sink"],
                            types: {
                                sink: {
                                    kind: "fn_type",
                                    params: [TBytes],
                                    effects: ["io"],
                                    returnType: TInt,
                                },
                            },
                        },
                    ],
                ),
            },
            {
                label: "bytes_empty + bytes_length call without Bytes param/return",
                mod: makeModule("bytes_builtin_only", [
                    {
                        kind: "fn",
                        id: "fn-main-bi",
                        name: "main",
                        params: [],
                        effects: ["pure"],
                        returnType: TInt,
                        contracts: [],
                        body: [
                            {
                                kind: "call",
                                id: "c-bi-len",
                                fn: { kind: "ident", id: "i-bi-len", name: "bytes_length" },
                                args: [
                                    {
                                        kind: "call",
                                        id: "c-bi-empty",
                                        fn: { kind: "ident", id: "i-bi-empty", name: "bytes_empty" },
                                        args: [],
                                    },
                                ],
                            },
                        ],
                    },
                ]),
            },
        ];

        for (const c of cases) {
            for (const backend of BACKENDS) {
                const wasm = await compileModule(c.mod, backend);
                const wasmMod = new WebAssembly.Module(wasm as BufferSource);
                const exportNames = WebAssembly.Module.exports(wasmMod).map(e => e.name);
                expect(exportNames, `${c.label} (${backend})`).toContain("__get_ext_lens_ptr");
            }
        }
    });
});

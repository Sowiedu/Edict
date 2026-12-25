// =============================================================================
// WASM-Native String Builtins — Parity & Zero-Import Verification
// =============================================================================
// Tests generateSubstring, generateIntToString, and generateStringCharCodeAt
// against exact JS host semantics across all edge cases (INT32_MIN/MAX, empty
// strings, negative/swapped/out-of-bounds indices, multi-byte UTF-8 & emoji
// surrogate pairs, static & growable COW strings) on both native WebAssembly
// and the pure-JS wasm-interpreter, verifying 0 host imports.

import { describe, it, expect } from "vitest";
import * as binaryen from "../../src/codegen/wasm-encoder.js";
import { StringTable } from "../../src/codegen/string-table.js";
import {
    generateStringLength,
    generateStringConcat,
    generateStringConcatCowHelper,
    generateSubstring,
    generateIntToString,
    generateStringCharCodeAt,
    WASM_NATIVE_STRING_GENERATORS,
} from "../../src/codegen/wasm-runtime-builtins.js";
import { wasmInstantiate } from "../../src/codegen/wasm-interpreter.js";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import { runDirect } from "../../src/codegen/runner.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Emit the standard bump allocator `__alloc` used by Edict codegen. */
function emitAllocHelper(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    const size = 0, ptr = 1, newPtr = 2, curPages = 3, pagesNeeded = 4, growPages = 5;
    const body = mod.block(null, [
        mod.local.set(ptr, mod.global.get("__heap_ptr", i32)),
        mod.local.set(
            newPtr,
            mod.i32.add(
                mod.local.get(ptr, i32),
                mod.i32.and(mod.i32.add(mod.local.get(size, i32), mod.i32.const(7)), mod.i32.const(-8)),
            ),
        ),
        mod.local.set(curPages, mod.mem.size()),
        mod.if(
            mod.i32.gt_s(
                mod.local.get(newPtr, i32),
                mod.i32.shl(mod.local.get(curPages, i32), mod.i32.const(16)),
            ),
            mod.block(null, [
                mod.local.set(
                    pagesNeeded,
                    mod.i32.shr_u(
                        mod.i32.add(
                            mod.i32.sub(
                                mod.local.get(newPtr, i32),
                                mod.i32.shl(mod.local.get(curPages, i32), mod.i32.const(16)),
                            ),
                            mod.i32.const(65535),
                        ),
                        mod.i32.const(16),
                    ),
                ),
                mod.local.set(
                    growPages,
                    mod.if(
                        mod.i32.gt_s(mod.local.get(pagesNeeded, i32), mod.local.get(curPages, i32)),
                        mod.local.get(pagesNeeded, i32),
                        mod.local.get(curPages, i32),
                    ),
                ),
                mod.if(
                    mod.i32.eq(mod.mem.grow(mod.local.get(growPages, i32)), mod.i32.const(-1)),
                    mod.if(
                        mod.i32.eq(mod.mem.grow(mod.local.get(pagesNeeded, i32)), mod.i32.const(-1)),
                        mod.unreachable(),
                    ),
                ),
            ], binaryen.none),
        ),
        mod.global.set("__heap_ptr", mod.local.get(newPtr, i32)),
        mod.local.get(ptr, i32),
    ], i32);
    mod.addFunction("__alloc", binaryen.createType([i32]), i32, [i32, i32, i32, i32, i32], body);
}

interface StringHarness {
    wasmBytes: Uint8Array;
    wasmModule: WebAssembly.Module;
    nativeExports: Record<string, unknown>;
    interpExports: Record<string, unknown>;
    staticOffsets: Map<string, number>;
    allocString: (exports: Record<string, unknown>, s: string) => number;
    readString: (exports: Record<string, unknown>, ptr: number) => string;
    readBytes: (exports: Record<string, unknown>, ptr: number) => Uint8Array;
}

/**
 * Build a 100% zero-import WASM module containing all WASM-native string
 * builtins plus a composed pure function (`compose_pipeline`) exercising
 * substring, intToString, string_charCodeAt, string_length, and string_concat.
 */
async function buildZeroImportHarness(staticStrings: string[]): Promise<StringHarness> {
    const mod = new binaryen.Module();
    const strings = new StringTable();
    const staticOffsets = new Map<string, number>();

    for (const s of staticStrings) {
        const entry = strings.intern(s);
        staticOffsets.set(s, entry.offset);
    }
    const colonEntry = strings.intern(":");
    const sepEntry = strings.intern("|");

    const segments = strings.toMemorySegments(mod);
    const pages = Math.max(1, Math.ceil(strings.totalBytes / 65536));
    mod.setMemory(pages, 64, "memory", segments);

    const heapStart = Math.max(8, Math.ceil(strings.totalBytes / 8) * 8);
    mod.addGlobal("__heap_start", binaryen.i32, false, mod.i32.const(heapStart));
    mod.addGlobal("__heap_ptr", binaryen.i32, true, mod.i32.const(heapStart));

    emitAllocHelper(mod);
    generateStringConcatCowHelper(mod);
    generateStringLength(mod);
    generateStringConcat(mod);
    generateSubstring(mod);
    generateIntToString(mod);
    generateStringCharCodeAt(mod);

    // Pure composed pipeline:
    // compose_pipeline(sPtr, start, end, n) ->
    //   let sub = substring(sPtr, start, end)
    //   let code = string_charCodeAt(sub, 0)
    //   let len = string_length(sub)
    //   string_concat(string_concat(sub, ":"), string_concat(intToString(n), string_concat("|", string_concat(intToString(code), string_concat("|", intToString(len))))))
    const i32 = binaryen.i32;
    const sPtr = 0, start = 1, end = 2, n = 3;
    const sub = 4, code = 5, len = 6;
    const concat = (a: binaryen.ExpressionRef, b: binaryen.ExpressionRef) =>
        mod.call("string_concat", [a, b], i32);

    mod.addFunction(
        "compose_pipeline",
        binaryen.createType([i32, i32, i32, i32]),
        i32,
        [i32, i32, i32],
        mod.block(null, [
            mod.local.set(sub, mod.call("substring", [
                mod.local.get(sPtr, i32),
                mod.local.get(start, i32),
                mod.local.get(end, i32),
            ], i32)),
            mod.local.set(code, mod.call("string_charCodeAt", [
                mod.local.get(sub, i32),
                mod.i32.const(0),
            ], i32)),
            mod.local.set(len, mod.call("string_length", [mod.local.get(sub, i32)], i32)),
            concat(
                concat(mod.local.get(sub, i32), mod.i32.const(colonEntry.offset)),
                concat(
                    mod.call("intToString", [mod.local.get(n, i32)], i32),
                    concat(
                        mod.i32.const(sepEntry.offset),
                        concat(
                            mod.call("intToString", [mod.local.get(code, i32)], i32),
                            concat(
                                mod.i32.const(sepEntry.offset),
                                mod.call("intToString", [mod.local.get(len, i32)], i32),
                            ),
                        ),
                    ),
                ),
            ),
        ], i32),
    );

    mod.addFunctionExport("__alloc", "__alloc");
    mod.addFunctionExport("string_length", "string_length");
    mod.addFunctionExport("string_concat", "string_concat");
    mod.addFunctionExport("__string_concat_cow", "__string_concat_cow");
    mod.addFunctionExport("substring", "substring");
    mod.addFunctionExport("intToString", "intToString");
    mod.addFunctionExport("string_charCodeAt", "string_charCodeAt");
    mod.addFunctionExport("compose_pipeline", "compose_pipeline");

    const wasmBytes = mod.emitBinary();
    const wasmModule = new WebAssembly.Module(wasmBytes as BufferSource);
    const nativeInst = await WebAssembly.instantiate(wasmModule, {});
    const interpInst = wasmInstantiate(wasmBytes, {});

    const allocString = (exports: Record<string, unknown>, s: string): number => {
        const bytes = encoder.encode(s);
        const alloc = exports.__alloc as (size: number) => number;
        const ptr = alloc(4 + bytes.length);
        const mem = exports.memory as { buffer: ArrayBuffer };
        new DataView(mem.buffer).setInt32(ptr, bytes.length, true);
        new Uint8Array(mem.buffer).set(bytes, ptr + 4);
        return ptr;
    };

    const readBytes = (exports: Record<string, unknown>, ptr: number): Uint8Array => {
        const mem = exports.memory as { buffer: ArrayBuffer };
        const len = new DataView(mem.buffer).getInt32(ptr, true);
        return new Uint8Array(mem.buffer, ptr + 4, len).slice();
    };

    const readString = (exports: Record<string, unknown>, ptr: number): string => {
        return decoder.decode(readBytes(exports, ptr));
    };

    return {
        wasmBytes,
        wasmModule,
        nativeExports: nativeInst.exports as Record<string, unknown>,
        interpExports: interpInst.instance.exports,
        staticOffsets,
        allocString,
        readString,
        readBytes,
    };
}

describe("WASM-Native String Builtins (substring, intToString, string_charCodeAt)", () => {
    it("exports all individual generator functions and registry map", () => {
        expect(typeof generateSubstring).toBe("function");
        expect(typeof generateIntToString).toBe("function");
        expect(typeof generateStringCharCodeAt).toBe("function");
        expect(WASM_NATIVE_STRING_GENERATORS.substring).toBe(generateSubstring);
        expect(WASM_NATIVE_STRING_GENERATORS.intToString).toBe(generateIntToString);
        expect(WASM_NATIVE_STRING_GENERATORS.string_charCodeAt).toBe(generateStringCharCodeAt);
        expect(WASM_NATIVE_STRING_GENERATORS.string_length).toBe(generateStringLength);
        expect(WASM_NATIVE_STRING_GENERATORS.string_concat).toBe(generateStringConcat);
    });

    it("compiles a pure string-processing WASM module with 0 host imports", async () => {
        const h = await buildZeroImportHarness(["hello world", "café🚀"]);
        expect(WebAssembly.Module.imports(h.wasmModule)).toEqual([]);
        expect(WebAssembly.Module.imports(h.wasmModule).length).toBe(0);

        for (const exports of [h.nativeExports, h.interpExports]) {
            const run = exports.compose_pipeline as (s: number, a: number, b: number, n: number) => number;
            const p1 = run(h.staticOffsets.get("hello world")!, 6, 11, -2147483648);
            expect(h.readString(exports, p1)).toBe("world:-2147483648|119|5");

            const p2 = run(h.staticOffsets.get("café🚀")!, 3, 6, 2147483647);
            expect(h.readString(exports, p2)).toBe("é🚀:2147483647|233|3");

            const p3 = run(h.staticOffsets.get("hello world")!, 5, 5, 0);
            expect(h.readString(exports, p3)).toBe(":0|-1|0");
        }
    });

    describe("intToString WASM generator", () => {
        const cases = [
            0,
            1,
            -1,
            7,
            -7,
            9,
            -9,
            10,
            -10,
            42,
            -42,
            99,
            -99,
            100,
            -100,
            123456,
            -123456,
            1000000000,
            -1000000000,
            2147483646,
            2147483647,  // INT32_MAX
            -2147483647, // INT32_MIN + 1
            -2147483648, // INT32_MIN
        ];

        it("matches JS String(n) on all i32 edge cases including INT32_MIN and INT32_MAX (native + interpreter)", async () => {
            const h = await buildZeroImportHarness([]);
            for (const exports of [h.nativeExports, h.interpExports]) {
                const fn = exports.intToString as (n: number) => number;
                const strLen = exports.string_length as (p: number) => number;
                for (const n of cases) {
                    const ptr = fn(n);
                    const actual = h.readString(exports, ptr);
                    const expected = String(n);
                    expect(actual).toBe(expected);
                    expect(strLen(ptr)).toBe(expected.length);
                }
            }
        });
    });

    describe("substring WASM generator", () => {
        const testStrings = [
            "",
            "a",
            "hello",
            "hello world",
            "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ", // >64B ASCII for SWAR fast path
            "café",
            "αβγδ",
            "日本語テスト",
            "a€b",
            "🚀",
            "🚀🚀",
            "a🚀b",
            "🚀a🚀",
            "aé日🚀b",
            "prefix_0123456789_café_日本語_🚀_suffix",
        ];

        const indexPairs: [number, number][] = [
            [0, 0],
            [0, 1],
            [0, 2],
            [0, 3],
            [0, 5],
            [0, 100],
            [1, 2],
            [1, 3],
            [1, 4],
            [2, 4],
            [2, 5],
            [3, 3],
            [4, 1],    // swapped: JS substring swaps start > end
            [11, 6],   // swapped
            [100, 2],  // swapped with out-of-bounds
            [-5, 3],   // negative start clamped to 0
            [2, -1],   // negative end clamped to 0, then swapped -> (0, 2)
            [-10, -2], // both negative -> empty
            [10, 20],  // both >= len -> empty
            [-100, 100],
            [5, 50],
            [17, 45],
            [-2147483648, 3],
            [2, 2147483647],
            [-2147483648, 2147483647],
        ];

        it("matches JS str.substring(start, end) byte-for-byte on static strings (native + interpreter)", async () => {
            const h = await buildZeroImportHarness(testStrings);
            for (const exports of [h.nativeExports, h.interpExports]) {
                const subFn = exports.substring as (p: number, s: number, e: number) => number;
                for (const s of testStrings) {
                    const sPtr = h.staticOffsets.get(s)!;
                    for (const [start, end] of indexPairs) {
                        const outPtr = subFn(sPtr, start, end);
                        const actualBytes = h.readBytes(exports, outPtr);
                        const expectedBytes = encoder.encode(s.substring(start, end));
                        expect(Array.from(actualBytes), `substring(${JSON.stringify(s)}, ${start}, ${end})`).toEqual(
                            Array.from(expectedBytes),
                        );
                    }
                }
            }
        });

        it("handles growable COW strings ([STRING_MAGIC][cap] prefix) identically to static strings", async () => {
            const h = await buildZeroImportHarness(["hello ", "café🚀!"]);
            for (const exports of [h.nativeExports, h.interpExports]) {
                const concatCow = exports.__string_concat_cow as (a: number, b: number, owned: number) => number;
                const subFn = exports.substring as (p: number, s: number, e: number) => number;
                const cowPtr = concatCow(
                    h.staticOffsets.get("hello ")!,
                    h.staticOffsets.get("café🚀!")!,
                    0,
                );
                const full = "hello café🚀!";
                for (const [start, end] of [[0, 5], [6, 10], [10, 12], [12, 13], [13, 6], [-3, 7], [2, 99]]) {
                    const outPtr = subFn(cowPtr, start!, end!);
                    expect(h.readBytes(exports, outPtr)).toEqual(encoder.encode(full.substring(start!, end!)));
                }
            }
        });
    });

    describe("string_charCodeAt WASM generator", () => {
        const testStrings = [
            "",
            "A",
            "AZ",
            "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ",
            "café",
            "日本語",
            "🚀",
            "a🚀b",
            "prefix_0123456789_café_日本語_🚀_end",
        ];

        it("matches JS charCodeAt (returning -1 out of bounds) on ASCII, UTF-8, and surrogate pairs (native + interpreter)", async () => {
            const h = await buildZeroImportHarness(testStrings);
            for (const exports of [h.nativeExports, h.interpExports]) {
                const cca = exports.string_charCodeAt as (p: number, idx: number) => number;
                for (const s of testStrings) {
                    const sPtr = h.staticOffsets.get(s)!;
                    const indices = [-2147483648, -100, -1, s.length, s.length + 1, 1000, 2147483647];
                    for (let k = 0; k < s.length; k++) indices.push(k);
                    for (const idx of indices) {
                        const expected = idx < 0 || idx >= s.length ? -1 : s.charCodeAt(idx);
                        expect(cca(sPtr, idx), `string_charCodeAt(${JSON.stringify(s)}, ${idx})`).toBe(expected);
                    }
                }
            }
        });

        it("handles growable COW strings ([STRING_MAGIC][cap] prefix) identically", async () => {
            const h = await buildZeroImportHarness(["ab", "🚀z"]);
            for (const exports of [h.nativeExports, h.interpExports]) {
                const concatCow = exports.__string_concat_cow as (a: number, b: number, owned: number) => number;
                const cca = exports.string_charCodeAt as (p: number, idx: number) => number;
                const cowPtr = concatCow(h.staticOffsets.get("ab")!, h.staticOffsets.get("🚀z")!, 0);
                const full = "ab🚀z";
                for (let idx = -1; idx <= full.length + 1; idx++) {
                    const expected = idx < 0 || idx >= full.length ? -1 : full.charCodeAt(idx);
                    expect(cca(cowPtr, idx)).toBe(expected);
                }
            }
        });
    });

    describe("TypeScript backend E2E parity with WASM-native generators", () => {
        const I = { kind: "basic", name: "Int" } as const;
        const S = { kind: "basic", name: "String" } as const;

        function makeHelpers() {
            let n = 0;
            const nid = () => `n${n++}`;
            const id = (name: string) => ({ kind: "ident", id: nid(), name });
            const lit = (value: unknown) => ({ kind: "literal", id: nid(), value });
            const bin = (op: string, left: unknown, right: unknown) => ({ kind: "binop", id: nid(), op, left, right });
            const call = (f: string, ...args: unknown[]) => ({ kind: "call", id: nid(), fn: id(f), args });
            const let_ = (name: string, type: unknown, value: unknown) => ({ kind: "let", id: nid(), name, type, value });
            const fn = (name: string, params: [string, unknown][], returnType: unknown, body: unknown[], effects = ["pure"]) => ({
                kind: "fn",
                id: nid(),
                name,
                params: params.map(([p, type]) => ({ kind: "param", id: nid(), name: p, type })),
                effects,
                returnType,
                contracts: [],
                body,
            });
            const mod = (...definitions: unknown[]) => ({
                kind: "module",
                id: nid(),
                name: "wasm_native_strings_test",
                imports: [],
                definitions,
            });
            return { id, lit, bin, call, let_, fn, mod };
        }

        async function compileAndRunTs(ast: unknown) {
            const ck = await check(ast);
            expect(ck.ok, JSON.stringify(ck.errors)).toBe(true);
            const comp = compile(ck.module!, { typeInfo: ck.typeInfo, backend: "typescript" });
            expect(comp.ok, JSON.stringify(comp.ok ? [] : comp.errors)).toBe(true);
            if (!comp.ok) throw new Error("compile failed");
            const res = await runDirect(comp.wasm, "main");
            expect(res.exitCode, res.error).toBe(0);
            return { wasm: comp.wasm, res };
        }

        it("matches Edict compile(..., { backend: 'typescript' }) on substring, intToString, string_charCodeAt, string_length, string_concat", async () => {
            const h = makeHelpers();
            const ast = h.mod(
                h.fn("main", [], I, [
                    h.let_("s1", S, h.call("substring", h.lit("hello world"), h.lit(6), h.lit(11))),
                    h.let_("s2", S, h.call("substring", h.lit("café🚀"), h.lit(3), h.lit(6))),
                    h.let_("s3", S, h.call("intToString", h.bin("-", h.lit(-2147483647), h.lit(1)))),
                    h.let_("s4", S, h.call("intToString", h.lit(2147483647))),
                    h.let_("s5", S, h.call("intToString", h.lit(0))),
                    h.let_("joined", S, h.call(
                        "string_concat",
                        h.call("string_concat", h.id("s1"), h.id("s2")),
                        h.call("string_concat", h.id("s3"), h.call("string_concat", h.id("s4"), h.id("s5"))),
                    )),
                    h.call("print", h.id("joined")),
                    h.bin(
                        "+",
                        h.call("string_length", h.id("joined")),
                        h.bin(
                            "+",
                            h.call("string_charCodeAt", h.id("s2"), h.lit(0)),
                            h.bin(
                                "+",
                                h.call("string_charCodeAt", h.id("s2"), h.lit(1)),
                                h.bin(
                                    "+",
                                    h.call("string_charCodeAt", h.id("s2"), h.lit(2)),
                                    h.call("string_charCodeAt", h.id("s2"), h.lit(99)),
                                ),
                            ),
                        ),
                    ),
                ], ["io"]),
            );

            const { res } = await compileAndRunTs(ast);
            const expectedJoined = "worldé🚀-214748364821474836470";
            expect(res.output).toBe(expectedJoined);
            const expectedRet =
                expectedJoined.length
                + "é🚀".charCodeAt(0)
                + "é🚀".charCodeAt(1)
                + "é🚀".charCodeAt(2)
                + (-1);
            expect(res.returnValue).toBe(expectedRet);

            // Also verify identical result from the standalone zero-import WASM generators
            const harness = await buildZeroImportHarness(["hello world", "café🚀"]);
            const ex = harness.nativeExports;
            const subFn = ex.substring as (p: number, a: number, b: number) => number;
            const itsFn = ex.intToString as (n: number) => number;
            const catFn = ex.string_concat as (a: number, b: number) => number;
            const lenFn = ex.string_length as (p: number) => number;
            const ccaFn = ex.string_charCodeAt as (p: number, i: number) => number;

            const ws1 = subFn(harness.staticOffsets.get("hello world")!, 6, 11);
            const ws2 = subFn(harness.staticOffsets.get("café🚀")!, 3, 6);
            const ws3 = itsFn(-2147483648);
            const ws4 = itsFn(2147483647);
            const ws5 = itsFn(0);
            const wJoined = catFn(catFn(ws1, ws2), catFn(ws3, catFn(ws4, ws5)));
            expect(harness.readString(ex, wJoined)).toBe(res.output);
            expect(
                lenFn(wJoined) + ccaFn(ws2, 0) + ccaFn(ws2, 1) + ccaFn(ws2, 2) + ccaFn(ws2, 99),
            ).toBe(res.returnValue);
        });
    });
});

// =============================================================================
// Round 5 Pure-WASM Structured JSON DOM Builders & Serializer (p5-7)
// =============================================================================
// Verifies:
//   1. All 11 builder/serializer generators exported individually and via
//      WASM_NATIVE_JSON_BUILDER_GENERATORS.
//   2. Zero WASM imports (WebAssembly.Module.imports(mod).length === 0) for a
//      standalone module containing all 26 JSON builtins (15 Round 4 + 11 Round 5).
//   3. Stage 2 bytecode-extraction compatibility: every builder/serializer
//      generator emits a single self-contained WASM function that ONLY calls
//      `__alloc`.
//   4. Native WebAssembly AND pure-JS wasm-interpreter parity across all 11
//      builtins, nested construction, strict immutability, insertion-order key
//      overwrites, RFC 8259 control-char & UTF-8 escaping, NaN/±Infinity -> null,
//      Int/Int64/Float formatting, invalid handles, deep nesting, and full
//      round-trips with json_parse & JSON.stringify(JSON.parse(...)).
//   5. Performance: building and serializing a 500-object JSON array in pure
//      WASM well under 100ms.

import { describe, it, expect } from "vitest";
import * as binaryen from "../../src/codegen/wasm-encoder.js";
import { ARRAY_MAGIC, generateFloatToString } from "../../src/codegen/wasm-runtime-builtins.js";
import {
    WASM_NATIVE_JSON_GENERATORS,
    WASM_NATIVE_JSON_BUILDER_GENERATORS,
    generateJsonNull,
    generateJsonFromBool,
    generateJsonFromInt,
    generateJsonFromInt64,
    generateJsonFromFloat,
    generateJsonFromStr,
    generateJsonArrNew,
    generateJsonArrPush,
    generateJsonObjNew,
    generateJsonObjSet,
    generateJsonToString,
} from "../../src/codegen/wasm-json-builtins.js";
import { wasmInstantiate } from "../../src/codegen/wasm-interpreter.js";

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

interface JsonBuilderHarness {
    wasmBytes: Uint8Array;
    wasmModule: WebAssembly.Module;
    nativeExports: Record<string, unknown>;
    interpExports: Record<string, unknown>;
    allocString: (exports: Record<string, unknown>, s: string) => number;
    readString: (exports: Record<string, unknown>, ptr: number) => string;
    readResult: (exports: Record<string, unknown>, ptr: number) => { tag: number; value: number };
    readGrowableStringArray: (exports: Record<string, unknown>, ptr: number) => {
        magic: number;
        cap: number;
        items: string[];
    };
}

async function buildHarness(maxSteps = 50_000_000): Promise<JsonBuilderHarness> {
    const mod = new binaryen.Module();
    mod.setMemory(4, 512, "memory", []);
    mod.addGlobal("__heap_start", binaryen.i32, false, mod.i32.const(16));
    mod.addGlobal("__heap_ptr", binaryen.i32, true, mod.i32.const(16));

    emitAllocHelper(mod);
    mod.addFunctionExport("__alloc", "__alloc");

    for (const [name, gen] of Object.entries(WASM_NATIVE_JSON_GENERATORS)) {
        gen(mod);
        mod.addFunctionExport(name, name);
    }
    for (const [name, gen] of Object.entries(WASM_NATIVE_JSON_BUILDER_GENERATORS)) {
        gen(mod);
        mod.addFunctionExport(name, name);
    }
    generateFloatToString(mod);
    mod.addFunctionExport("floatToString", "floatToString");

    const wasmBytes = mod.emitBinary();
    const wasmModule = new WebAssembly.Module(wasmBytes as BufferSource);
    const nativeInst = await WebAssembly.instantiate(wasmModule, {});
    const interpInst = wasmInstantiate(wasmBytes, {}, { maxSteps });

    const allocString = (exports: Record<string, unknown>, s: string): number => {
        const bytes = encoder.encode(s);
        const alloc = exports.__alloc as (size: number) => number;
        const ptr = alloc(4 + bytes.length);
        const mem = exports.memory as { buffer: ArrayBuffer };
        new DataView(mem.buffer).setInt32(ptr, bytes.length, true);
        new Uint8Array(mem.buffer).set(bytes, ptr + 4);
        return ptr;
    };

    const readString = (exports: Record<string, unknown>, ptr: number): string => {
        const mem = exports.memory as { buffer: ArrayBuffer };
        const len = new DataView(mem.buffer).getInt32(ptr, true);
        return decoder.decode(new Uint8Array(mem.buffer, ptr + 4, len).slice());
    };

    const readResult = (exports: Record<string, unknown>, ptr: number): { tag: number; value: number } => {
        const mem = exports.memory as { buffer: ArrayBuffer };
        const dv = new DataView(mem.buffer);
        return { tag: dv.getInt32(ptr, true), value: dv.getInt32(ptr + 8, true) };
    };

    const readGrowableStringArray = (exports: Record<string, unknown>, ptr: number) => {
        const mem = exports.memory as { buffer: ArrayBuffer };
        const dv = new DataView(mem.buffer);
        const magic = dv.getInt32(ptr - 8, true);
        const cap = dv.getInt32(ptr - 4, true);
        const len = dv.getInt32(ptr, true);
        const items: string[] = [];
        for (let i = 0; i < len; i++) {
            const strPtr = dv.getInt32(ptr + 4 + i * 4, true);
            items.push(readString(exports, strPtr));
        }
        return { magic, cap, items };
    };

    return {
        wasmBytes,
        wasmModule,
        nativeExports: nativeInst.exports as Record<string, unknown>,
        interpExports: interpInst.instance.exports,
        allocString,
        readString,
        readResult,
        readGrowableStringArray,
    };
}

/** Run `fn` against both native WebAssembly and the pure-JS wasm-interpreter, asserting identical results. */
function runBoth<T>(h: JsonBuilderHarness, fn: (ex: Record<string, unknown>) => T): T {
    const nativeRes = fn(h.nativeExports);
    const interpRes = fn(h.interpExports);
    expect(interpRes).toEqual(nativeRes);
    return nativeRes;
}

function extractSingleBodyBytes(wasm: Uint8Array): Uint8Array {
    let p = 8;
    const readU32 = (): number => {
        let res = 0, shift = 0;
        while (true) {
            const b = wasm[p++]!;
            res |= (b & 0x7F) << shift;
            if ((b & 0x80) === 0) return res >>> 0;
            shift += 7;
        }
    };
    while (p < wasm.length) {
        const secId = wasm[p++]!;
        const secLen = readU32();
        const secEnd = p + secLen;
        if (secId === 10) {
            const fnCount = readU32();
            expect(fnCount).toBe(1);
            const bodyLen = readU32();
            return wasm.subarray(p, p + bodyLen);
        }
        p = secEnd;
    }
    throw new Error("Code section not found");
}

// ---------------------------------------------------------------------------
// 1. Exports, Zero-Import Invariant & Stage 2 Extraction Compatibility
// ---------------------------------------------------------------------------

describe("WASM-native JSON DOM builders - exports & Stage 2 extraction", () => {
    it("exports all 11 builder/serializer generators individually and in WASM_NATIVE_JSON_BUILDER_GENERATORS", () => {
        const expected = {
            json_null: generateJsonNull,
            json_from_bool: generateJsonFromBool,
            json_from_int: generateJsonFromInt,
            json_from_int64: generateJsonFromInt64,
            json_from_float: generateJsonFromFloat,
            json_from_str: generateJsonFromStr,
            json_arr_new: generateJsonArrNew,
            json_arr_push: generateJsonArrPush,
            json_obj_new: generateJsonObjNew,
            json_obj_set: generateJsonObjSet,
            json_to_string: generateJsonToString,
        };
        expect(Object.keys(WASM_NATIVE_JSON_BUILDER_GENERATORS).sort()).toEqual(Object.keys(expected).sort());
        for (const [name, fn] of Object.entries(expected)) {
            expect(WASM_NATIVE_JSON_BUILDER_GENERATORS[name]).toBe(fn);
        }
    });

    it("standalone WASM module with all 26 JSON builtins has zero WASM imports", async () => {
        const h = await buildHarness();
        expect(WebAssembly.Module.imports(h.wasmModule)).toEqual([]);
    });

    it("every generator in WASM_NATIVE_JSON_BUILDER_GENERATORS passes Stage 2 __alloc-only sentinel extraction", () => {
        for (const [name, genFn] of Object.entries(WASM_NATIVE_JSON_BUILDER_GENERATORS)) {
            const compileWithAllocAt = (allocIdx: number): Uint8Array => {
                const m = new binaryen.Module();
                m.setMemory(1, 256, "memory");
                m.addGlobal("__heap_start", binaryen.i32, false, m.i32.const(1024));
                m.addGlobal("__heap_ptr", binaryen.i32, true, m.i32.const(1024));
                for (let i = 0; i < allocIdx; i++) {
                    m.addFunctionImport(`__pad_${i}`, "p", `p${i}`, binaryen.none, binaryen.none);
                }
                m.addFunctionImport("__alloc", "p", "__alloc", binaryen.createType([binaryen.i32]), binaryen.i32);
                genFn(m);
                const bin = m.emitBinary();
                // Must validate in native WebAssembly with ONLY __alloc imported
                new WebAssembly.Module(bin as BufferSource);
                return extractSingleBodyBytes(bin);
            };

            const bA = compileWithAllocAt(200);
            const bB = compileWithAllocAt(300);
            expect(bA.length, `${name}: sentinel body length mismatch`).toBe(bB.length);
            let i = 0;
            while (i < bA.length) {
                if (
                    i + 2 < bA.length
                    && bA[i] === 0x10 && bA[i + 1] === 0xC8 && bA[i + 2] === 0x01
                    && bB[i] === 0x10 && bB[i + 1] === 0xAC && bB[i + 2] === 0x02
                ) {
                    i += 3;
                } else {
                    expect(bA[i], `${name}: unexpected diff at byte ${i}`).toBe(bB[i]);
                    i++;
                }
            }
        }
    });
});

// ---------------------------------------------------------------------------
// 2. Scalar Builders & Formatting (Native WASM + Interpreter Parity)
// ---------------------------------------------------------------------------

describe("WASM-native JSON DOM builders - scalar values & number formatting", () => {
    it("builds null, bool, int, int64, float, and string nodes interchangeable with inspection accessors", async () => {
        const h = await buildHarness();

        const result = runBoth(h, (ex) => {
            const jNull = ex.json_null as () => number;
            const jBool = ex.json_from_bool as (b: number) => number;
            const jInt = ex.json_from_int as (n: number) => number;
            const jInt64 = ex.json_from_int64 as (n: bigint) => number;
            const jFloat = ex.json_from_float as (x: number) => number;
            const jStr = ex.json_from_str as (p: number) => number;
            const toStr = ex.json_to_string as (n: number) => number;
            const kind = ex.json_kind as (n: number) => number;
            const bool = ex.json_bool as (n: number) => number;
            const int = ex.json_int as (n: number) => number;
            const flt = ex.json_float as (n: number) => number;
            const isInt = ex.json_is_int as (n: number) => number;
            const str = ex.json_str as (n: number) => number;

            const nNull = jNull();
            const nTrue = jBool(1);
            const nTrueNonOne = jBool(42);
            const nFalse = jBool(0);
            const nIntMax = jInt(2147483647);
            const nIntMin = jInt(-2147483648);
            const nI64Safe = jInt64(9007199254740991n);
            const nI64Neg = jInt64(-1000000000000n);
            const nFltPi = jFloat(3.141592653589793);
            const nFltWhole = jFloat(42.0);
            const nFltNegZero = jFloat(-0.0);
            const nStr = jStr(h.allocString(ex, "hello"));
            const nStrBad = jStr(0);

            return {
                null: { kind: h.readString(ex, kind(nNull)), json: h.readString(ex, toStr(nNull)) },
                true: { kind: h.readString(ex, kind(nTrue)), val: bool(nTrue), json: h.readString(ex, toStr(nTrue)) },
                trueNonOne: { val: bool(nTrueNonOne), json: h.readString(ex, toStr(nTrueNonOne)) },
                false: { kind: h.readString(ex, kind(nFalse)), val: bool(nFalse), json: h.readString(ex, toStr(nFalse)) },
                intMax: { kind: h.readString(ex, kind(nIntMax)), int: int(nIntMax), isInt: isInt(nIntMax), json: h.readString(ex, toStr(nIntMax)) },
                intMin: { int: int(nIntMin), isInt: isInt(nIntMin), json: h.readString(ex, toStr(nIntMin)) },
                i64Safe: { flt: flt(nI64Safe), isInt: isInt(nI64Safe), json: h.readString(ex, toStr(nI64Safe)) },
                i64Neg: { flt: flt(nI64Neg), isInt: isInt(nI64Neg), json: h.readString(ex, toStr(nI64Neg)) },
                fltPi: { flt: flt(nFltPi), isInt: isInt(nFltPi), json: h.readString(ex, toStr(nFltPi)) },
                fltWhole: { flt: flt(nFltWhole), isInt: isInt(nFltWhole), json: h.readString(ex, toStr(nFltWhole)) },
                fltNegZero: { isInt: isInt(nFltNegZero), json: h.readString(ex, toStr(nFltNegZero)) },
                str: { kind: h.readString(ex, kind(nStr)), val: h.readString(ex, str(nStr)), json: h.readString(ex, toStr(nStr)) },
                strBad: { kind: h.readString(ex, kind(nStrBad)), val: h.readString(ex, str(nStrBad)), json: h.readString(ex, toStr(nStrBad)) },
            };
        });

        expect(result).toEqual({
            null: { kind: "null", json: "null" },
            true: { kind: "bool", val: 1, json: "true" },
            trueNonOne: { val: 1, json: "true" },
            false: { kind: "bool", val: 0, json: "false" },
            intMax: { kind: "number", int: 2147483647, isInt: 1, json: "2147483647" },
            intMin: { int: -2147483648, isInt: 1, json: "-2147483648" },
            i64Safe: { flt: 9007199254740991, isInt: 1, json: "9007199254740991" },
            i64Neg: { flt: -1000000000000, isInt: 1, json: "-1000000000000" },
            fltPi: { flt: 3.141592653589793, isInt: 0, json: "3.141592653589793" },
            fltWhole: { flt: 42, isInt: 1, json: "42" },
            fltNegZero: { isInt: 1, json: "0" },
            str: { kind: "string", val: "hello", json: '"hello"' },
            strBad: { kind: "string", val: "", json: '""' },
        });
    });

    it("maps NaN and +/-Infinity in json_from_float to null nodes matching JS JSON.stringify", async () => {
        const h = await buildHarness();
        for (const nonFinite of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
            const out = runBoth(h, (ex) => {
                const node = (ex.json_from_float as (x: number) => number)(nonFinite);
                return {
                    kind: h.readString(ex, (ex.json_kind as (n: number) => number)(node)),
                    isInt: (ex.json_is_int as (n: number) => number)(node),
                    json: h.readString(ex, (ex.json_to_string as (n: number) => number)(node)),
                };
            });
            expect(out).toEqual({
                kind: "null",
                isInt: 0,
                json: JSON.stringify(nonFinite),
            });
        }
    });

    it("formats finite floats, scientific notation, and Int/Int64 edge cases matching JS JSON.stringify and floatToString", async () => {
        const h = await buildHarness();
        const floatCases = [
            0, -0, 1, -1, 42, -42, 0.1, 0.2, 0.3, -0.5, 1.5e-3,
            1e-6, 1e-7, -1e-7, 1e20, 1e21, -1e21,
            3.141592653589793, 2.718281828459045, 1e100, -1e-100, 1e300, -1e-300,
        ];
        for (const v of floatCases) {
            const { json, f2s } = runBoth(h, (ex) => {
                const node = (ex.json_from_float as (x: number) => number)(v);
                return {
                    json: h.readString(ex, (ex.json_to_string as (n: number) => number)(node)),
                    f2s: h.readString(ex, (ex.floatToString as (x: number) => number)(v)),
                };
            });
            expect(json, `float ${v}`).toBe(JSON.stringify(v));
            expect(json, `floatToString parity ${v}`).toBe(f2s);
        }

        // Subnormal & extreme finite floats match floatToString identically
        for (const extreme of [Number.MIN_VALUE, Number.MAX_VALUE]) {
            const { json, f2s } = runBoth(h, (ex) => {
                const node = (ex.json_from_float as (x: number) => number)(extreme);
                return {
                    json: h.readString(ex, (ex.json_to_string as (n: number) => number)(node)),
                    f2s: h.readString(ex, (ex.floatToString as (x: number) => number)(extreme)),
                };
            });
            expect(json, `extreme floatToString parity ${extreme}`).toBe(f2s);
            if (extreme === Number.MIN_VALUE) {
                expect(JSON.parse(json)).toBe(extreme);
            }
        }

        const int64Cases: bigint[] = [
            0n, 1n, -1n, 9007199254740991n, -9007199254740991n,
            9223372036854775807n, -9223372036854775808n,
        ];
        for (const n of int64Cases) {
            const json = runBoth(h, (ex) => {
                const node = (ex.json_from_int64 as (v: bigint) => number)(n);
                return h.readString(ex, (ex.json_to_string as (p: number) => number)(node));
            });
            expect(json, `int64 ${n}`).toBe(JSON.stringify(Number(n)));
        }
    });

    it("escapes control chars (< 0x20), quotes, backslashes, and preserves UTF-8 verbatim", async () => {
        const h = await buildHarness();
        // Build a string containing every control character 0x00..0x1F plus quotes, slashes, and UTF-8
        let allCtrl = "";
        for (let c = 0; c < 0x20; c++) {
            allCtrl += String.fromCharCode(c);
        }
        const cases = [
            "",
            'quote " and backslash \\ and slash /',
            "bs:\b ff:\f nl:\n cr:\r tab:\t",
            allCtrl,
            "café 日本語 한국어 🚀 𝄞",
            'mixed "\n\t\x00\x01\x1f\\🚀"',
        ];

        for (const text of cases) {
            const json = runBoth(h, (ex) => {
                const node = (ex.json_from_str as (p: number) => number)(h.allocString(ex, text));
                return h.readString(ex, (ex.json_to_string as (n: number) => number)(node));
            });
            expect(json).toBe(JSON.stringify(text));
            expect(JSON.parse(json)).toBe(text);
        }
    });
});

// ---------------------------------------------------------------------------
// 3. Immutable Arrays & Objects, Key Overwrite Order & Invalid Handles
// ---------------------------------------------------------------------------

describe("WASM-native JSON DOM builders - immutability, nesting & edge cases", () => {
    it("json_arr_new / json_arr_push are strictly immutable and branch cleanly", async () => {
        const h = await buildHarness();
        const out = runBoth(h, (ex) => {
            const arrNew = ex.json_arr_new as () => number;
            const arrPush = ex.json_arr_push as (a: number, v: number) => number;
            const jInt = ex.json_from_int as (n: number) => number;
            const jStr = ex.json_from_str as (p: number) => number;
            const len = ex.json_len as (n: number) => number;
            const at = ex.json_at as (n: number, i: number) => number;
            const int = ex.json_int as (n: number) => number;
            const toStr = ex.json_to_string as (n: number) => number;

            const a0 = arrNew();
            const a1 = arrPush(a0, jInt(10));
            const a2 = arrPush(a1, jInt(20));
            const a2Alt = arrPush(a1, jStr(h.allocString(ex, "branch")));
            const a3 = arrPush(a2, jInt(30));

            return {
                distinctHandles: new Set([a0, a1, a2, a2Alt, a3]).size === 5,
                a0Len: len(a0),
                a1Len: len(a1),
                a2Len: len(a2),
                a2AltLen: len(a2Alt),
                a3Len: len(a3),
                a3At1: int(at(a3, 1)),
                s0: h.readString(ex, toStr(a0)),
                s1: h.readString(ex, toStr(a1)),
                s2: h.readString(ex, toStr(a2)),
                s2Alt: h.readString(ex, toStr(a2Alt)),
                s3: h.readString(ex, toStr(a3)),
            };
        });

        expect(out).toEqual({
            distinctHandles: true,
            a0Len: 0,
            a1Len: 1,
            a2Len: 2,
            a2AltLen: 2,
            a3Len: 3,
            a3At1: 20,
            s0: "[]",
            s1: "[10]",
            s2: "[10,20]",
            s2Alt: '[10,"branch"]',
            s3: "[10,20,30]",
        });
    });

    it("json_obj_new / json_obj_set are strictly immutable and overwrite existing keys in insertion order", async () => {
        const h = await buildHarness();
        const out = runBoth(h, (ex) => {
            const objNew = ex.json_obj_new as () => number;
            const objSet = ex.json_obj_set as (o: number, k: number, v: number) => number;
            const jInt = ex.json_from_int as (n: number) => number;
            const jStr = ex.json_from_str as (p: number) => number;
            const len = ex.json_len as (n: number) => number;
            const keys = ex.json_keys as (n: number) => number;
            const field = ex.json_field as (n: number, k: number) => number;
            const int = ex.json_int as (n: number) => number;
            const toStr = ex.json_to_string as (n: number) => number;

            const o0 = objNew();
            const o1 = objSet(o0, h.allocString(ex, "first"), jInt(1));
            const o2 = objSet(o1, h.allocString(ex, "café"), jInt(2));
            const o3 = objSet(o2, h.allocString(ex, "third"), jInt(3));
            // Overwrite middle key using a freshly allocated distinct string pointer
            const o4 = objSet(o3, h.allocString(ex, "café"), jStr(h.allocString(ex, "updated")));
            // Overwrite first key and add empty-string key
            const o5 = objSet(
                objSet(o4, h.allocString(ex, "first"), jInt(100)),
                h.allocString(ex, ""),
                jInt(0),
            );

            const o4Keys = h.readGrowableStringArray(ex, keys(o4));
            const o5Keys = h.readGrowableStringArray(ex, keys(o5));

            return {
                distinctHandles: new Set([o0, o1, o2, o3, o4, o5]).size === 6,
                o0Json: h.readString(ex, toStr(o0)),
                o1Json: h.readString(ex, toStr(o1)),
                o2Json: h.readString(ex, toStr(o2)),
                o3Json: h.readString(ex, toStr(o3)),
                o4Json: h.readString(ex, toStr(o4)),
                o5Json: h.readString(ex, toStr(o5)),
                o3CafeUntouched: int(field(o3, h.allocString(ex, "café"))),
                o4Len: len(o4),
                o4KeysMagic: o4Keys.magic,
                o4Keys: o4Keys.items,
                o5Keys: o5Keys.items,
            };
        });

        expect(out).toEqual({
            distinctHandles: true,
            o0Json: "{}",
            o1Json: '{"first":1}',
            o2Json: '{"first":1,"café":2}',
            o3Json: '{"first":1,"café":2,"third":3}',
            o4Json: '{"first":1,"café":"updated","third":3}',
            o5Json: '{"first":100,"café":"updated","third":3,"":0}',
            o3CafeUntouched: 2,
            o4Len: 3,
            o4KeysMagic: ARRAY_MAGIC,
            o4Keys: ["first", "café", "third"],
            o5Keys: ["first", "café", "third", ""],
        });
    });

    it("handles invalid or wrong-kind handles safely in json_arr_push, json_obj_set, and json_to_string", async () => {
        const h = await buildHarness();
        const out = runBoth(h, (ex) => {
            const arrPush = ex.json_arr_push as (a: number, v: number) => number;
            const objSet = ex.json_obj_set as (o: number, k: number, v: number) => number;
            const jInt = ex.json_from_int as (n: number) => number;
            const jNull = ex.json_null as () => number;
            const arrNew = ex.json_arr_new as () => number;
            const objNew = ex.json_obj_new as () => number;
            const toStr = ex.json_to_string as (n: number) => number;

            // Invalid / non-array handle passed to json_arr_push -> 1-element array
            const fromZeroArr = arrPush(0, jInt(7));
            const fromNegArr = arrPush(-5, jInt(8));
            const fromObjArr = arrPush(objNew(), jInt(9));

            // Invalid / non-object handle passed to json_obj_set -> 1-entry object
            const fromZeroObj = objSet(0, h.allocString(ex, "a"), jInt(1));
            const fromNegObj = objSet(-9, h.allocString(ex, "b"), jInt(2));
            const fromArrObj = objSet(arrNew(), h.allocString(ex, "c"), jNull());

            // Nested invalid child handles serialize cleanly to "null"
            const arrWithBadChild = arrPush(arrPush(arrNew(), -1), 0);
            const objWithBadChild = objSet(objNew(), h.allocString(ex, "missing"), -1);

            return {
                fromZeroArr: h.readString(ex, toStr(fromZeroArr)),
                fromNegArr: h.readString(ex, toStr(fromNegArr)),
                fromObjArr: h.readString(ex, toStr(fromObjArr)),
                fromZeroObj: h.readString(ex, toStr(fromZeroObj)),
                fromNegObj: h.readString(ex, toStr(fromNegObj)),
                fromArrObj: h.readString(ex, toStr(fromArrObj)),
                invalidRoot0: h.readString(ex, toStr(0)),
                invalidRootNeg1: h.readString(ex, toStr(-1)),
                invalidRootNeg999: h.readString(ex, toStr(-999)),
                arrWithBadChild: h.readString(ex, toStr(arrWithBadChild)),
                objWithBadChild: h.readString(ex, toStr(objWithBadChild)),
            };
        });

        expect(out).toEqual({
            fromZeroArr: "[7]",
            fromNegArr: "[8]",
            fromObjArr: "[9]",
            fromZeroObj: '{"a":1}',
            fromNegObj: '{"b":2}',
            fromArrObj: '{"c":null}',
            invalidRoot0: "null",
            invalidRootNeg1: "null",
            invalidRootNeg999: "null",
            arrWithBadChild: "[null,null]",
            objWithBadChild: '{"missing":null}',
        });
    });

    it("serializes deeply nested built structures (80 levels) iteratively without WASM recursion", async () => {
        const h = await buildHarness();
        const depth = 80;
        const json = runBoth(h, (ex) => {
            const arrNew = ex.json_arr_new as () => number;
            const arrPush = ex.json_arr_push as (a: number, v: number) => number;
            const objNew = ex.json_obj_new as () => number;
            const objSet = ex.json_obj_set as (o: number, k: number, v: number) => number;
            const jInt = ex.json_from_int as (n: number) => number;
            const toStr = ex.json_to_string as (n: number) => number;

            let cur = jInt(42);
            const kPtr = h.allocString(ex, "v");
            for (let i = 0; i < depth; i++) {
                cur = i % 2 === 0 ? arrPush(arrNew(), cur) : objSet(objNew(), kPtr, cur);
            }
            return h.readString(ex, toStr(cur));
        });

        let expected = "42";
        for (let i = 0; i < depth; i++) {
            expected = i % 2 === 0 ? `[${expected}]` : `{"v":${expected}}`;
        }
        expect(json).toBe(expected);
    });
});

// ---------------------------------------------------------------------------
// 4. Interchangeability & Round-Trip Parity with json_parse & JS JSON
// ---------------------------------------------------------------------------

describe("WASM-native JSON DOM builders - round-tripping & interoperability", () => {
    it("json_to_string(json_parse(raw)) === JSON.stringify(JSON.parse(raw)) on diverse payloads", async () => {
        const h = await buildHarness();
        const rawCases = [
            "null",
            "true",
            "false",
            "0",
            "-0",
            "123456789",
            "-987654321",
            "3.141592653589793",
            "1.5e-3",
            "1e-7",
            "1e21",
            "[]",
            "{}",
            '  { "a": [1, 2.5, true, false, null, "hi\\n\\"there\\"\\u0001🚀"], "b": { "empty": {}, "arr": [] } }  ',
            '{"dup": 1, "keep": "ok", "dup": 2}',
            '{"keys": ["\\b\\f\\n\\r\\t", "\\uD83D\\uDE80", "日本語"]}',
        ];

        for (const raw of rawCases) {
            const out = runBoth(h, (ex) => {
                const parse = ex.json_parse as (p: number) => number;
                const toStr = ex.json_to_string as (n: number) => number;
                const res = h.readResult(ex, parse(h.allocString(ex, raw)));
                expect(res.tag).toBe(0);
                return h.readString(ex, toStr(res.value));
            });
            expect(out, `round-trip ${raw}`).toBe(JSON.stringify(JSON.parse(raw)));
        }
    });

    it("supports immutable builder updates on top of json_parse nodes and json_parse(json_to_string(built)) round-trips", async () => {
        const h = await buildHarness();
        const out = runBoth(h, (ex) => {
            const parse = ex.json_parse as (p: number) => number;
            const toStr = ex.json_to_string as (n: number) => number;
            const arrPush = ex.json_arr_push as (a: number, v: number) => number;
            const objSet = ex.json_obj_set as (o: number, k: number, v: number) => number;
            const arrNew = ex.json_arr_new as () => number;
            const objNew = ex.json_obj_new as () => number;
            const jNull = ex.json_null as () => number;
            const jBool = ex.json_from_bool as (b: number) => number;
            const jInt = ex.json_from_int as (n: number) => number;
            const jFloat = ex.json_from_float as (x: number) => number;
            const jStr = ex.json_from_str as (p: number) => number;
            const field = ex.json_field as (n: number, k: number) => number;
            const fieldStr = ex.json_field_str as (n: number, k: number) => number;
            const at = ex.json_at as (n: number, i: number) => number;
            const int = ex.json_int as (n: number) => number;

            // 1. Mutate-immutably on parsed empty & non-empty containers (where empty parsed aux === 0)
            const parsedEmptyArr = h.readResult(ex, parse(h.allocString(ex, "[]"))).value;
            const parsedEmptyObj = h.readResult(ex, parse(h.allocString(ex, "{}"))).value;
            const pushedParsedArr = arrPush(parsedEmptyArr, jInt(1));
            const setParsedObj = objSet(parsedEmptyObj, h.allocString(ex, "k"), jBool(1));

            const parsedObj = h.readResult(ex, parse(h.allocString(ex, '{"x":1,"y":[10,20]}'))).value;
            const updatedObj = objSet(
                parsedObj,
                h.allocString(ex, "y"),
                arrPush(field(parsedObj, h.allocString(ex, "y")), jInt(30)),
            );

            // 2. Build a complex nested document from scratch and round-trip through json_parse
            let tags = arrNew();
            tags = arrPush(tags, jStr(h.allocString(ex, "alpha")));
            tags = arrPush(tags, jStr(h.allocString(ex, 'beta\n"quoted"')));
            tags = arrPush(tags, jStr(h.allocString(ex, "🚀")));

            let meta = objNew();
            meta = objSet(meta, h.allocString(ex, "ratio"), jFloat(0.25));
            meta = objSet(meta, h.allocString(ex, "nanVal"), jFloat(Number.NaN));
            meta = objSet(meta, h.allocString(ex, "empty"), jNull());

            let built = objNew();
            built = objSet(built, h.allocString(ex, "id"), jInt(77));
            built = objSet(built, h.allocString(ex, "ok"), jBool(1));
            built = objSet(built, h.allocString(ex, "tags"), tags);
            built = objSet(built, h.allocString(ex, "meta"), meta);

            const serialized = toStr(built);
            const reparsedRes = h.readResult(ex, parse(serialized));
            expect(reparsedRes.tag).toBe(0);
            const reparsed = reparsedRes.value;

            return {
                parsedEmptyArrStillEmpty: h.readString(ex, toStr(parsedEmptyArr)),
                pushedParsedArr: h.readString(ex, toStr(pushedParsedArr)),
                parsedEmptyObjStillEmpty: h.readString(ex, toStr(parsedEmptyObj)),
                setParsedObj: h.readString(ex, toStr(setParsedObj)),
                parsedObjUntouched: h.readString(ex, toStr(parsedObj)),
                updatedObj: h.readString(ex, toStr(updatedObj)),
                serialized: h.readString(ex, serialized),
                reserialized: h.readString(ex, toStr(reparsed)),
                reparsedId: int(field(reparsed, h.allocString(ex, "id"))),
                reparsedTag1: h.readString(ex, (ex.json_str as (n: number) => number)(at(field(reparsed, h.allocString(ex, "tags")), 1))),
                reparsedMissingStr: h.readString(ex, fieldStr(reparsed, h.allocString(ex, "id"))),
            };
        });

        const expectedBuilt = JSON.stringify({
            id: 77,
            ok: true,
            tags: ["alpha", 'beta\n"quoted"', "🚀"],
            meta: { ratio: 0.25, nanVal: null, empty: null },
        });
        expect(out).toEqual({
            parsedEmptyArrStillEmpty: "[]",
            pushedParsedArr: "[1]",
            parsedEmptyObjStillEmpty: "{}",
            setParsedObj: '{"k":true}',
            parsedObjUntouched: '{"x":1,"y":[10,20]}',
            updatedObj: '{"x":1,"y":[10,20,30]}',
            serialized: expectedBuilt,
            reserialized: expectedBuilt,
            reparsedId: 77,
            reparsedTag1: 'beta\n"quoted"',
            reparsedMissingStr: "",
        });
    });
});

// ---------------------------------------------------------------------------
// 5. Performance: Build + Serialize 500-Object JSON Array Well Under 100ms
// ---------------------------------------------------------------------------

describe("WASM-native JSON DOM builders - performance", () => {
    it("builds and serializes a 500-object JSON array in pure WASM well under 100ms", async () => {
        const h = await buildHarness();
        const ex = h.nativeExports;
        const arrNew = ex.json_arr_new as () => number;
        const arrPush = ex.json_arr_push as (a: number, v: number) => number;
        const objNew = ex.json_obj_new as () => number;
        const objSet = ex.json_obj_set as (o: number, k: number, v: number) => number;
        const jInt = ex.json_from_int as (n: number) => number;
        const jFloat = ex.json_from_float as (x: number) => number;
        const jBool = ex.json_from_bool as (b: number) => number;
        const jStr = ex.json_from_str as (p: number) => number;
        const toStr = ex.json_to_string as (n: number) => number;

        // Pre-allocate reused key strings (matching how compiled Edict code passes string literals)
        const kId = h.allocString(ex, "id");
        const kName = h.allocString(ex, "name");
        const kScore = h.allocString(ex, "score");
        const kActive = h.allocString(ex, "active");
        const kTags = h.allocString(ex, "tags");
        const tA = h.allocString(ex, "core");
        const tB = h.allocString(ex, "wasm");
        const names: number[] = [];
        for (let i = 0; i < 500; i++) {
            names.push(h.allocString(ex, `item-${i}`));
        }

        const t0 = performance.now();
        let arr = arrNew();
        for (let i = 0; i < 500; i++) {
            let tags = arrNew();
            tags = arrPush(tags, jStr(tA));
            tags = arrPush(tags, jStr(tB));

            let item = objNew();
            item = objSet(item, kId, jInt(i));
            item = objSet(item, kName, jStr(names[i]!));
            item = objSet(item, kScore, jFloat(i * 1.25));
            item = objSet(item, kActive, jBool(i % 2 === 0 ? 1 : 0));
            item = objSet(item, kTags, tags);

            arr = arrPush(arr, item);
        }
        const outPtr = toStr(arr);
        const elapsedMs = performance.now() - t0;

        const serialized = h.readString(ex, outPtr);
        const parsed = JSON.parse(serialized) as Array<{
            id: number;
            name: string;
            score: number;
            active: boolean;
            tags: string[];
        }>;

        expect(parsed).toHaveLength(500);
        expect(parsed[0]).toEqual({ id: 0, name: "item-0", score: 0, active: true, tags: ["core", "wasm"] });
        expect(parsed[499]).toEqual({ id: 499, name: "item-499", score: 623.75, active: false, tags: ["core", "wasm"] });
        expect(elapsedMs).toBeLessThan(100);
    });
});

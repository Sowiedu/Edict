// =============================================================================
// WASM-Native Round 3 Builtins (p3-5 & p3-8 b/c/d) — Comprehensive Parity Suite
// =============================================================================
// Verifies 0-import WASM compilation, native WebAssembly + pure-JS
// wasm-interpreter parity, verdict.status === "verified", and exact semantics
// for all 34 Round 3 WASM-native generators:
//   - Numeric casts (5): intToFloat, floatToInt, intToInt64, int64ToInt, int64ToFloat
//   - Math & Bitwise (9): sqrt, pow, bit_and, bit_or, bit_xor, bit_not, bit_shl, bit_shr, bit_ushr
//   - String & Formatting (7): int64ToString, boolToString, floatToString,
//       string_fromCharCode, string_replace, string_compare_locale, format_currency
//   - DateTime & Timezone (5): diffMs, datetime_week_start, datetime_utc_date,
//       datetime_format_short, datetime_format_tz
//   - Persistent Map (8): map_new, map_set, map_get, map_has, map_size,
//       map_keys, map_delete, map_values

import { describe, it, expect } from "vitest";
import * as binaryen from "../../src/codegen/wasm-encoder.js";
import {
    ARRAY_MAGIC,
    WASM_NATIVE_ROUND3_GENERATORS,
    generateIntToFloat,
    generateFloatToInt,
    generateIntToInt64,
    generateInt64ToInt,
    generateInt64ToFloat,
    generateMathSqrt,
    generateMathPow,
    generateBitAnd,
    generateBitOr,
    generateBitXor,
    generateBitNot,
    generateBitShl,
    generateBitShr,
    generateBitUshr,
    generateInt64ToString,
    generateBoolToString,
    generateFloatToString,
    generateStringFromCharCode,
    generateStringReplace,
    generateStringCompareLocale,
    generateFormatCurrency,
    generateDiffMs,
    generateDatetimeWeekStart,
    generateDatetimeUtcDate,
    generateDatetimeFormatShort,
    generateDatetimeFormatTz,
    generateMapNew,
    generateMapSet,
    generateMapGet,
    generateMapHas,
    generateMapSize,
    generateMapKeys,
    generateMapDelete,
    generateMapValues,
} from "../../src/codegen/wasm-runtime-builtins.js";
import { wasmInstantiate } from "../../src/codegen/wasm-interpreter.js";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import { runDirect } from "../../src/codegen/runner.js";
import { buildVerificationVerdict } from "../../src/contracts/verdict.js";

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

interface Harness {
    wasmBytes: Uint8Array;
    wasmModule: WebAssembly.Module;
    nativeExports: Record<string, unknown>;
    interpExports: Record<string, unknown>;
    allocString: (exports: Record<string, unknown>, s: string) => number;
    readString: (exports: Record<string, unknown>, ptr: number) => string;
    readI32Array: (exports: Record<string, unknown>, ptr: number) => number[];
    readStringArray: (exports: Record<string, unknown>, ptr: number) => string[];
}

async function buildRound3Harness(): Promise<Harness> {
    const mod = new binaryen.Module();
    mod.setMemory(2, 64, "memory", []);
    mod.addGlobal("__heap_start", binaryen.i32, false, mod.i32.const(16));
    mod.addGlobal("__heap_ptr", binaryen.i32, true, mod.i32.const(16));

    emitAllocHelper(mod);
    mod.addFunctionExport("__alloc", "__alloc");

    for (const [name, gen] of Object.entries(WASM_NATIVE_ROUND3_GENERATORS)) {
        gen(mod);
        mod.addFunctionExport(name, name);
    }

    const wasmBytes = mod.emitBinary();
    const wasmModule = new WebAssembly.Module(wasmBytes as BufferSource);
    const nativeInst = await WebAssembly.instantiate(wasmModule, {});
    const interpInst = wasmInstantiate(wasmBytes, {}, { maxSteps: 20_000_000 });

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

    const readI32Array = (exports: Record<string, unknown>, ptr: number): number[] => {
        const mem = exports.memory as { buffer: ArrayBuffer };
        const dv = new DataView(mem.buffer);
        const len = dv.getInt32(ptr, true);
        const out: number[] = [];
        for (let i = 0; i < len; i++) {
            out.push(dv.getInt32(ptr + 4 + i * 4, true));
        }
        return out;
    };

    const readStringArray = (exports: Record<string, unknown>, ptr: number): string[] =>
        readI32Array(exports, ptr).map((p) => readString(exports, p));

    return {
        wasmBytes,
        wasmModule,
        nativeExports: nativeInst.exports as Record<string, unknown>,
        interpExports: interpInst.instance.exports,
        allocString,
        readString,
        readI32Array,
        readStringArray,
    };
}

/** Reference Intl timezone formatter matching the legacy JS implementation. */
function referenceFormatTz(epochMs: number, timeZone: string, fmt: string): string {
    const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const d = new Date(epochMs);
    const formatter = new Intl.DateTimeFormat("en-US", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hourCycle: "h23",
    });
    const parts = formatter.formatToParts(d);
    let year = "0000", month = "01", day = "01", hour = "00", minute = "00", second = "00";
    for (const p of parts) {
        if (p.type === "year") year = p.value.padStart(4, "0");
        if (p.type === "month") month = p.value.padStart(2, "0");
        if (p.type === "day") day = p.value.padStart(2, "0");
        if (p.type === "hour") hour = p.value === "24" ? "00" : p.value.padStart(2, "0");
        if (p.type === "minute") minute = p.value.padStart(2, "0");
        if (p.type === "second") second = p.value.padStart(2, "0");
    }
    const tokens: Record<string, string> = {
        YYYY: year,
        MMM: months[Number(month) - 1]!,
        MM: month,
        DD: day,
        HH: hour,
        mm: minute,
        ss: second,
    };
    return fmt.replace(/YYYY|MMM|MM|DD|HH|mm|ss/g, (t) => tokens[t] ?? t);
}

// =============================================================================
// 1. WASM Encoder & Interpreter New Opcode Parity
// =============================================================================

describe("WASM Encoder & Interpreter — Round 3 Opcodes (Binary + WAT + Native/Interp Parity)", () => {
    it("encodes, emits WAT for, and executes all new i64/f64/conversion opcodes identically in native & interpreter", async () => {
        const mod = new binaryen.Module();
        const { i32, i64, f64 } = binaryen;

        mod.addFunction("i64_eqz", binaryen.createType([i64]), i32, [], mod.i64.eqz(mod.local.get(0, i64)));
        mod.addFunctionExport("i64_eqz", "i64_eqz");

        mod.addFunction(
            "i64_bits",
            binaryen.createType([i64, i64]),
            i64,
            [],
            mod.i64.xor(
                mod.i64.or(
                    mod.i64.and(mod.local.get(0, i64), mod.local.get(1, i64)),
                    mod.i64.shl(mod.local.get(0, i64), mod.i64.const(3, 0)),
                ),
                mod.i64.add(
                    mod.i64.shr_s(mod.local.get(0, i64), mod.i64.const(2, 0)),
                    mod.i64.shr_u(mod.local.get(0, i64), mod.i64.const(4, 0)),
                ),
            ),
        );
        mod.addFunctionExport("i64_bits", "i64_bits");

        mod.addFunction("f64_ops", binaryen.createType([f64]), f64, [],
            mod.f64.add(
                mod.f64.add(mod.f64.abs(mod.local.get(0, f64)), mod.f64.ceil(mod.local.get(0, f64))),
                mod.f64.add(mod.f64.floor(mod.local.get(0, f64)), mod.f64.trunc(mod.local.get(0, f64))),
            ),
        );
        mod.addFunctionExport("f64_ops", "f64_ops");

        mod.addFunction("f64_nearest", binaryen.createType([f64]), f64, [], mod.f64.nearest(mod.local.get(0, f64)));
        mod.addFunctionExport("f64_nearest", "f64_nearest");

        mod.addFunction("f64_sqrt", binaryen.createType([f64]), f64, [], mod.f64.sqrt(mod.local.get(0, f64)));
        mod.addFunctionExport("f64_sqrt", "f64_sqrt");

        mod.addFunction("i32_trunc_sat", binaryen.createType([f64]), i32, [], mod.i32.trunc_s_sat.f64(mod.local.get(0, f64)));
        mod.addFunctionExport("i32_trunc_sat", "i32_trunc_sat");

        mod.addFunction("i64_trunc_sat", binaryen.createType([f64]), i64, [], mod.i64.trunc_s_sat.f64(mod.local.get(0, f64)));
        mod.addFunctionExport("i64_trunc_sat", "i64_trunc_sat");

        mod.addFunction("i32_trunc_s", binaryen.createType([f64]), i32, [], mod.i32.trunc_s.f64(mod.local.get(0, f64)));
        mod.addFunctionExport("i32_trunc_s", "i32_trunc_s");

        mod.addFunction(
            "reinterpret_rt",
            binaryen.createType([f64]),
            f64,
            [],
            mod.f64.reinterpret.i64(mod.i64.reinterpret.f64(mod.local.get(0, f64))),
        );
        mod.addFunctionExport("reinterpret_rt", "reinterpret_rt");

        // WAT verification
        const wat = mod.emitText();
        for (const opName of [
            "i64.eqz", "i64.and", "i64.or", "i64.xor", "i64.shl", "i64.shr_s", "i64.shr_u",
            "f64.abs", "f64.ceil", "f64.floor", "f64.trunc", "f64.nearest", "f64.sqrt",
            "i32.trunc_sat_f64_s", "i64.trunc_sat_f64_s", "i32.trunc_f64_s",
            "i64.reinterpret_f64", "f64.reinterpret_i64",
        ]) {
            expect(wat, `WAT contains ${opName}`).toContain(opName);
        }

        const bytes = mod.emitBinary();
        const wasmMod = new WebAssembly.Module(bytes as BufferSource);
        expect(WebAssembly.Module.imports(wasmMod)).toEqual([]);

        const nat = (await WebAssembly.instantiate(wasmMod, {})).exports as Record<string, Function>;
        const itp = wasmInstantiate(bytes, {}).instance.exports as Record<string, Function>;

        for (const [a, b] of [[0n, 0n], [1n, 0n], [-1n, 0xFFn], [0x123456789ABCDEFn, 0xF0F0F0F0n], [-9223372036854775808n, 1n]] as const) {
            expect(itp.i64_eqz!(a)).toBe(nat.i64_eqz!(a));
            expect(itp.i64_bits!(a, b)).toBe(nat.i64_bits!(a, b));
        }

        for (const x of [-3.7, -2.5, -1.5, -0.5, -0.0, 0.0, 0.5, 1.5, 2.5, 3.7, 16.0, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
            expect(Object.is(itp.f64_nearest!(x), nat.f64_nearest!(x)), `nearest(${x})`).toBe(true);
            expect(Object.is(itp.f64_sqrt!(x), nat.f64_sqrt!(x)), `sqrt(${x})`).toBe(true);
            expect(Object.is(itp.f64_ops!(x), nat.f64_ops!(x)), `f64_ops(${x})`).toBe(true);
            expect(itp.i32_trunc_sat!(x), `i32_trunc_sat(${x})`).toBe(nat.i32_trunc_sat!(x));
            expect(itp.i64_trunc_sat!(x), `i64_trunc_sat(${x})`).toBe(nat.i64_trunc_sat!(x));
            expect(Object.is(itp.reinterpret_rt!(x), nat.reinterpret_rt!(x)), `reinterpret(${x})`).toBe(true);
        }
        expect(itp.i32_trunc_s!(42.9)).toBe(42);
        expect(nat.i32_trunc_s!(42.9)).toBe(42);
        expect(() => itp.i32_trunc_s!(Number.NaN)).toThrow();
    });
});

// =============================================================================
// 2. Exports & Zero-Import Standalone Harness
// =============================================================================

describe("WASM-Native Round 3 Generators — Registry & Zero-Import Harness", () => {
    it("exports all 34 generators individually and in WASM_NATIVE_ROUND3_GENERATORS", () => {
        const expected: Record<string, unknown> = {
            intToFloat: generateIntToFloat,
            floatToInt: generateFloatToInt,
            intToInt64: generateIntToInt64,
            int64ToInt: generateInt64ToInt,
            int64ToFloat: generateInt64ToFloat,
            sqrt: generateMathSqrt,
            pow: generateMathPow,
            bit_and: generateBitAnd,
            bit_or: generateBitOr,
            bit_xor: generateBitXor,
            bit_not: generateBitNot,
            bit_shl: generateBitShl,
            bit_shr: generateBitShr,
            bit_ushr: generateBitUshr,
            int64ToString: generateInt64ToString,
            boolToString: generateBoolToString,
            floatToString: generateFloatToString,
            string_fromCharCode: generateStringFromCharCode,
            string_replace: generateStringReplace,
            string_compare_locale: generateStringCompareLocale,
            format_currency: generateFormatCurrency,
            diffMs: generateDiffMs,
            datetime_week_start: generateDatetimeWeekStart,
            datetime_utc_date: generateDatetimeUtcDate,
            datetime_format_short: generateDatetimeFormatShort,
            datetime_format_tz: generateDatetimeFormatTz,
            map_new: generateMapNew,
            map_set: generateMapSet,
            map_get: generateMapGet,
            map_has: generateMapHas,
            map_size: generateMapSize,
            map_keys: generateMapKeys,
            map_delete: generateMapDelete,
            map_values: generateMapValues,
        };

        expect(Object.keys(WASM_NATIVE_ROUND3_GENERATORS).sort()).toEqual(Object.keys(expected).sort());
        for (const [k, v] of Object.entries(expected)) {
            expect(WASM_NATIVE_ROUND3_GENERATORS[k]).toBe(v);
        }
    });

    it("standalone module containing all 34 Round 3 generators has 0 WASM imports", async () => {
        const h = await buildRound3Harness();
        expect(WebAssembly.Module.imports(h.wasmModule)).toEqual([]);
        expect(WebAssembly.Module.imports(h.wasmModule).length).toBe(0);
    });
});

// =============================================================================
// 3. Numeric Casts, Math, Bitwise (Native + Interpreter)
// =============================================================================

describe("Round 3a & 3b — Numeric Casts, Math & Bitwise", () => {
    it("numeric casts match exact JS semantics across boundaries, NaN, and Infinity", async () => {
        const h = await buildRound3Harness();
        for (const exp of [h.nativeExports, h.interpExports]) {
            const intToFloat = exp.intToFloat as (x: number) => number;
            const floatToInt = exp.floatToInt as (x: number) => number;
            const intToInt64 = exp.intToInt64 as (x: number) => bigint;
            const int64ToInt = exp.int64ToInt as (x: bigint) => number;
            const int64ToFloat = exp.int64ToFloat as (x: bigint) => number;

            for (const x of [-2147483648, -1, 0, 1, 42, 2147483647]) {
                expect(intToFloat(x)).toBe(x);
                expect(intToInt64(x)).toBe(BigInt(x));
            }
            for (const v of [
                0.0, -0.0, 3.7, -2.9, 5.0, -0.9, 0.9,
                2147483647.9, -2147483648.9, 3000000000.7, -3000000000.7,
                1e15, -1e15, 1e20, -1e20, 1e30,
                Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY,
            ]) {
                expect(floatToInt(v), `floatToInt(${v})`).toBe(Math.trunc(v) | 0);
            }
            for (const x of [0n, 42n, -1n, 5000000000n, -5000000000n, 9223372036854775807n, -9223372036854775808n]) {
                expect(int64ToInt(x), `int64ToInt(${x})`).toBe(Number(BigInt.asIntN(32, x)));
                expect(int64ToFloat(x), `int64ToFloat(${x})`).toBe(Number(x));
            }
        }
    });

    it("sqrt, pow, and all 7 bitwise ops match JS semantics", async () => {
        const h = await buildRound3Harness();
        for (const exp of [h.nativeExports, h.interpExports]) {
            const sqrt = exp.sqrt as (x: number) => number;
            const pow = exp.pow as (b: number, e: number) => number;
            const bitAnd = exp.bit_and as (a: number, b: number) => number;
            const bitOr = exp.bit_or as (a: number, b: number) => number;
            const bitXor = exp.bit_xor as (a: number, b: number) => number;
            const bitNot = exp.bit_not as (a: number) => number;
            const bitShl = exp.bit_shl as (a: number, n: number) => number;
            const bitShr = exp.bit_shr as (a: number, n: number) => number;
            const bitUshr = exp.bit_ushr as (a: number, n: number) => number;

            for (const x of [0, 0.25, 1, 2, 4, 9, 16, 1234.5678, -1, Number.POSITIVE_INFINITY]) {
                expect(Object.is(sqrt(x), Math.sqrt(x)), `sqrt(${x})`).toBe(true);
            }
            for (const [b, e] of [
                [2, 10], [2, 0], [0, 0], [0, 5], [0, -1], [1, -7], [-1, -2], [-1, -3],
                [2, -3], [-2, 3], [-2, 4], [3, 12], [2, 31], [2, 32], [5, 7],
            ] as const) {
                expect(pow(b, e), `pow(${b}, ${e})`).toBe(Math.pow(b, e) | 0);
            }
            const vals = [-2147483648, -8, -1, 0, 1, 0xAB, 0x0F, 0x55AA55AA, 2147483647];
            for (const a of vals) {
                expect(bitNot(a)).toBe((~a) | 0);
                for (const b of [0, 1, 4, 15, 24, 31, 33]) {
                    expect(bitShl(a, b)).toBe((a << b) | 0);
                    expect(bitShr(a, b)).toBe((a >> b) | 0);
                    expect(bitUshr(a, b)).toBe((a >>> b) | 0);
                }
                for (const b of [-1, 0, 0x0F, 0xA0, 0x55AA55AA]) {
                    expect(bitAnd(a, b)).toBe((a & b) | 0);
                    expect(bitOr(a, b)).toBe((a | b) | 0);
                    expect(bitXor(a, b)).toBe((a ^ b) | 0);
                }
            }
        }
    });
});

// =============================================================================
// 4. String & Formatting Builtins (Native + Interpreter)
// =============================================================================

describe("Round 3c — String & Formatting Builtins", () => {
    it("int64ToString handles 0, positives, negatives, INT64_MAX, and INT64_MIN without overflow", async () => {
        const h = await buildRound3Harness();
        const cases = [
            0n, 1n, -1n, 9n, -9n, 10n, -10n, 42n, -42n,
            2147483647n, -2147483648n, 1000000000000n, -1000000000000n,
            9223372036854775807n, -9223372036854775808n,
        ];
        for (const exp of [h.nativeExports, h.interpExports]) {
            const fn = exp.int64ToString as (x: bigint) => number;
            for (const x of cases) {
                expect(h.readString(exp, fn(x)), `int64ToString(${x})`).toBe(x.toString());
            }
        }
    });

    it("boolToString returns 'true' or 'false'", async () => {
        const h = await buildRound3Harness();
        for (const exp of [h.nativeExports, h.interpExports]) {
            const fn = exp.boolToString as (b: number) => number;
            expect(h.readString(exp, fn(0))).toBe("false");
            expect(h.readString(exp, fn(1))).toBe("true");
            expect(h.readString(exp, fn(99))).toBe("true");
        }
    });

    it("floatToString matches JS String(x) across NaN, ±Inf, ±0, integers, decimals, and scientific notation", async () => {
        const h = await buildRound3Harness();
        const exactCases = [
            Number.NaN,
            Number.POSITIVE_INFINITY,
            Number.NEGATIVE_INFINITY,
            0.0,
            -0.0,
            1.0,
            -1.0,
            42.0,
            -42.0,
            1000000.0,
            -1000000.0,
            3.14,
            -3.14,
            0.5,
            -0.5,
            99.95,
            -12.345,
            0.1,
            0.2,
            0.1 + 0.2,
            0.000001,
            -0.000001,
            1e-7,
            -1e-7,
            1e20,
            1e21,
            -1e21,
            0.000123,
            123456.789,
            1.0000001,
            Math.PI,
            9007199254740992,
        ];
        for (const exp of [h.nativeExports, h.interpExports]) {
            const fn = exp.floatToString as (x: number) => number;
            for (const x of exactCases) {
                expect(h.readString(exp, fn(x)), `floatToString(${x})`).toBe(String(x));
            }
            // Extreme exponents parse back accurately
            for (const x of [1.5e-25, -2.75e50, 3.25e-100]) {
                const s = h.readString(exp, fn(x));
                expect(Number(s), `roundtrip floatToString(${x}) -> ${s}`).toBeCloseTo(x, 12);
            }
        }
    });

    it("string_fromCharCode encodes ASCII, 2-byte, 3-byte UTF-8, masking, and lone surrogates", async () => {
        const h = await buildRound3Harness();
        const codes = [0, 32, 65, 97, 127, 0x80, 0xE9, 0x07FF, 0x0800, 0x20AC, 0x65E5, 0xFFFF, 0x10041, 0xD800, 0xDFFF];
        for (const exp of [h.nativeExports, h.interpExports]) {
            const fn = exp.string_fromCharCode as (c: number) => number;
            for (const c of codes) {
                // Reference: JS String.fromCharCode encoded via TextEncoder (replaces lone surrogates with U+FFFD)
                const expected = decoder.decode(encoder.encode(String.fromCharCode(c)));
                expect(h.readString(exp, fn(c)), `fromCharCode(0x${c.toString(16)})`).toBe(expected);
            }
        }
    });

    it("string_replace replaces all non-overlapping occurrences and leaves empty search unchanged", async () => {
        const h = await buildRound3Harness();
        const cases: [string, string, string, string][] = [
            ["hello world", "world", "edict", "hello edict"],
            ["foo bar foo baz foo", "foo", "X", "X bar X baz X"],
            ["aaa", "aa", "b", "ba"],
            ["aaaa", "aa", "b", "bb"],
            ["hello", "", "X", "hello"], // empty search returns str unchanged
            ["", "a", "b", ""],
            ["hello", "xyz", "abc", "hello"],
            ["a-b-c", "-", "", "abc"],
            ["a-b-c", "-", "___", "a___b___c"],
            ["café au café", "é", "e", "cafe au cafe"],
            ["🚀->🚀", "🚀", "star", "star->star"],
        ];
        for (const exp of [h.nativeExports, h.interpExports]) {
            const fn = exp.string_replace as (s: number, k: number, r: number) => number;
            for (const [s, search, repl, expected] of cases) {
                const res = fn(h.allocString(exp, s), h.allocString(exp, search), h.allocString(exp, repl));
                expect(h.readString(exp, res), `replace(${JSON.stringify(s)}, ${JSON.stringify(search)}, ${JSON.stringify(repl)})`).toBe(expected);
            }
        }
    });

    it("string_compare_locale provides deterministic total ordering ('apple' < 'Banana' < 'banana')", async () => {
        const h = await buildRound3Harness();
        const ordered = ["", "A", "a", "app", "apple", "ApplePie", "B", "b", "Banana", "banana", "zebra"];
        for (const exp of [h.nativeExports, h.interpExports]) {
            const cmp = exp.string_compare_locale as (a: number, b: number) => number;
            for (let i = 0; i < ordered.length; i++) {
                const pi = h.allocString(exp, ordered[i]!);
                expect(cmp(pi, pi)).toBe(0);
                for (let j = i + 1; j < ordered.length; j++) {
                    const pj = h.allocString(exp, ordered[j]!);
                    expect(cmp(pi, pj), `cmp(${ordered[i]}, ${ordered[j]})`).toBe(-1);
                    expect(cmp(pj, pi), `cmp(${ordered[j]}, ${ordered[i]})`).toBe(1);
                }
            }
        }
    });

    it("format_currency handles positive, negative, zero, commas, multi-byte symbols, and INT64_MIN", async () => {
        const h = await buildRound3Harness();
        const cases: [bigint, string, string][] = [
            [0n, "$", "$0.00"],
            [5n, "$", "$0.05"],
            [-5n, "$", "-$0.05"],
            [99n, "$", "$0.99"],
            [-500n, "$", "-$5.00"],
            [123456n, "$", "$1,234.56"],
            [100000000n, "€", "€1,000,000.00"],
            [5000000000n, "$", "$50,000,000.00"],
            [-99999999n, "£", "-£999,999.99"],
            [12345n, "", "123.45"],
            [12345n, "USD ", "USD 123.45"],
            [9223372036854775807n, "$", "$92,233,720,368,547,758.07"],
            [-9223372036854775808n, "$", "-$92,233,720,368,547,758.08"],
        ];
        for (const exp of [h.nativeExports, h.interpExports]) {
            const fn = exp.format_currency as (c: bigint, s: number) => number;
            for (const [cents, sym, expected] of cases) {
                const res = fn(cents, h.allocString(exp, sym));
                expect(h.readString(exp, res), `format_currency(${cents}, ${JSON.stringify(sym)})`).toBe(expected);
            }
        }
    });
});

// =============================================================================
// 5. Pure-WASM DateTime & Timezone Builtins (Native + Interpreter)
// =============================================================================

describe("Round 3d — DateTime & Timezone Builtins", () => {
    it("diffMs, datetime_week_start, datetime_utc_date, and datetime_format_short match exact Gregorian UTC", async () => {
        const h = await buildRound3Harness();
        const fri = BigInt(Date.UTC(2026, 11, 25, 18, 36, 51, 123));
        const mon = BigInt(Date.UTC(2026, 11, 21, 0, 0, 0, 0));
        const sun = BigInt(Date.UTC(2026, 11, 27, 23, 59, 59, 999));
        const newYear = BigInt(Date.UTC(2025, 0, 1, 12, 0, 0));
        const leapDay = BigInt(Date.UTC(2024, 1, 29, 8, 0, 0));
        const leapFri = BigInt(Date.UTC(2024, 2, 1, 8, 0, 0));
        const preEpoch = BigInt(Date.UTC(1969, 11, 31, 23, 59, 59));
        const jan1 = BigInt(Date.UTC(2026, 0, 1, 0, 0, 0));

        for (const exp of [h.nativeExports, h.interpExports]) {
            const diffMs = exp.diffMs as (a: bigint, b: bigint) => bigint;
            const weekStart = exp.datetime_week_start as (ts: bigint) => bigint;
            const utcDate = exp.datetime_utc_date as (ts: bigint) => number;
            const fmtShort = exp.datetime_format_short as (ts: bigint) => number;

            expect(diffMs(1000n, 300n)).toBe(700n);
            expect(diffMs(100n, 500n)).toBe(-400n);
            expect(diffMs(fri, mon)).toBe(fri - mon);

            expect(weekStart(fri)).toBe(mon);
            expect(weekStart(mon)).toBe(mon);
            expect(weekStart(sun)).toBe(mon);
            expect(h.readString(exp, utcDate(weekStart(newYear)))).toBe("2024-12-30");
            expect(h.readString(exp, utcDate(weekStart(leapFri)))).toBe("2024-02-26");
            expect(h.readString(exp, utcDate(weekStart(0n)))).toBe("1969-12-29");

            expect(h.readString(exp, utcDate(0n))).toBe("1970-01-01");
            expect(h.readString(exp, utcDate(leapDay))).toBe("2024-02-29");
            expect(h.readString(exp, utcDate(preEpoch))).toBe("1969-12-31");
            expect(h.readString(exp, utcDate(BigInt(Date.UTC(2000, 1, 29))))).toBe("2000-02-29");
            expect(h.readString(exp, utcDate(BigInt(Date.UTC(1900, 2, 1))))).toBe("1900-03-01");
            expect(h.readString(exp, utcDate(9_000_000_000_000_000n))).toBe("");

            expect(h.readString(exp, fmtShort(jan1))).toBe("Jan 1");
            expect(h.readString(exp, fmtShort(fri))).toBe("Dec 25");
            expect(h.readString(exp, fmtShort(leapDay))).toBe("Feb 29");
            expect(h.readString(exp, fmtShort(9_000_000_000_000_000n))).toBe("");
        }
    });

    it("datetime_format_tz matches Intl bit-for-bit across EU/UK/US/AU DST boundaries, fixed zones, numeric offsets, and fallback", async () => {
        const h = await buildRound3Harness();
        const fmt = "YYYY-MM-DD (MMM) HH:mm:ss";

        // Exact DST transition boundaries in 2026
        const ianaCases: [number, string][] = [
            // UTC / Etc/UTC / GMT
            [Date.UTC(2026, 0, 15, 0, 5, 9), "UTC"],
            [Date.UTC(2026, 6, 15, 14, 30, 45), "Etc/UTC"],
            [Date.UTC(2026, 11, 31, 23, 59, 59), "GMT"],
            // Europe/Berlin winter (+1), spring-forward boundary (Mar 29 01:00Z), summer (+2), fall-back boundary (Oct 25 01:00Z)
            [Date.UTC(2026, 0, 15, 23, 30, 45), "Europe/Berlin"],
            [Date.UTC(2026, 2, 29, 0, 59, 59), "Europe/Berlin"],
            [Date.UTC(2026, 2, 29, 1, 0, 0), "Europe/Berlin"],
            [Date.UTC(2026, 6, 15, 14, 30, 45), "Europe/Berlin"],
            [Date.UTC(2026, 9, 25, 0, 59, 59), "Europe/Berlin"],
            [Date.UTC(2026, 9, 25, 1, 0, 0), "Europe/Berlin"],
            // Other EU + UK zones
            [Date.UTC(2026, 6, 15, 12, 0, 0), "Europe/Paris"],
            [Date.UTC(2026, 0, 15, 12, 0, 0), "Europe/Amsterdam"],
            [Date.UTC(2026, 6, 15, 12, 0, 0), "Europe/Zurich"],
            [Date.UTC(2026, 6, 15, 12, 0, 0), "Europe/Vienna"],
            [Date.UTC(2026, 6, 15, 12, 0, 0), "Europe/Madrid"],
            [Date.UTC(2026, 6, 15, 12, 0, 0), "Europe/Rome"],
            [Date.UTC(2026, 0, 15, 12, 0, 0), "CET"],
            [Date.UTC(2026, 0, 15, 12, 0, 0), "Europe/London"],
            [Date.UTC(2026, 6, 15, 12, 0, 0), "Europe/London"],
            // America/New_York winter (-5), spring-forward (Mar 8 07:00Z), summer (-4), fall-back (Nov 1 06:00Z)
            [Date.UTC(2026, 0, 15, 2, 15, 0), "America/New_York"],
            [Date.UTC(2026, 2, 8, 6, 59, 59), "America/New_York"],
            [Date.UTC(2026, 2, 8, 7, 0, 0), "America/New_York"],
            [Date.UTC(2026, 6, 15, 18, 0, 0), "America/New_York"],
            [Date.UTC(2026, 10, 1, 5, 59, 59), "America/New_York"],
            [Date.UTC(2026, 10, 1, 6, 0, 0), "America/New_York"],
            // Other US zones
            [Date.UTC(2026, 6, 15, 18, 0, 0), "America/Chicago"],
            [Date.UTC(2026, 0, 15, 18, 0, 0), "America/Denver"],
            [Date.UTC(2026, 6, 15, 5, 30, 0), "America/Los_Angeles"],
            // Fixed Asia zones
            [Date.UTC(2026, 0, 15, 2, 15, 0), "Asia/Tokyo"],
            [Date.UTC(2026, 6, 15, 18, 45, 0), "Asia/Singapore"],
            // Australia/Sydney Southern Hemisphere DST (ends 1st Sun Apr = Apr 5 02:00 AEST = Apr 4 16:00Z; starts 1st Sun Oct = Oct 4 02:00 AEST = Oct 3 16:00Z)
            [Date.UTC(2026, 0, 15, 14, 0, 0), "Australia/Sydney"],
            [Date.UTC(2026, 3, 4, 15, 59, 59), "Australia/Sydney"],
            [Date.UTC(2026, 3, 4, 16, 0, 0), "Australia/Sydney"],
            [Date.UTC(2026, 6, 15, 14, 0, 0), "Australia/Sydney"],
            [Date.UTC(2026, 9, 3, 15, 59, 59), "Australia/Sydney"],
            [Date.UTC(2026, 9, 3, 16, 0, 0), "Australia/Sydney"],
        ];

        for (const exp of [h.nativeExports, h.interpExports]) {
            const formatTz = exp.datetime_format_tz as (ts: bigint, tz: number, f: number) => number;
            const fmtPtr = h.allocString(exp, fmt);

            for (const [ts, tz] of ianaCases) {
                const actual = h.readString(exp, formatTz(BigInt(ts), h.allocString(exp, tz), fmtPtr));
                const expected = referenceFormatTz(ts, tz, fmt);
                expect(actual, `tz=${tz} ts=${new Date(ts).toISOString()}`).toBe(expected);
            }

            // Explicit fixed numeric offsets
            const baseTs = BigInt(Date.UTC(2026, 5, 15, 10, 0, 0));
            expect(h.readString(exp, formatTz(baseTs, h.allocString(exp, "+02:00"), fmtPtr))).toBe("2026-06-15 (Jun) 12:00:00");
            expect(h.readString(exp, formatTz(baseTs, h.allocString(exp, "-05:00"), fmtPtr))).toBe("2026-06-15 (Jun) 05:00:00");
            expect(h.readString(exp, formatTz(baseTs, h.allocString(exp, "+05:30"), fmtPtr))).toBe("2026-06-15 (Jun) 15:30:00");
            expect(h.readString(exp, formatTz(baseTs, h.allocString(exp, "-09:30"), fmtPtr))).toBe("2026-06-15 (Jun) 00:30:00");

            // Unknown timezone & empty timezone fall back to UTC
            expect(h.readString(exp, formatTz(baseTs, h.allocString(exp, "Mars/Olympus_Mons"), fmtPtr))).toBe("2026-06-15 (Jun) 10:00:00");
            expect(h.readString(exp, formatTz(baseTs, h.allocString(exp, ""), fmtPtr))).toBe("2026-06-15 (Jun) 10:00:00");
        }
    });
});

// =============================================================================
// 6. Pure-WASM Persistent Map<String, T> (Native + Interpreter)
// =============================================================================

describe("Round 3e — Persistent Immutable Map<String, T>", () => {
    it("preserves 100% immutability across forks, overwrites, deletes, collisions, and >64 keys", async () => {
        const h = await buildRound3Harness();

        for (const exp of [h.nativeExports, h.interpExports]) {
            const mapNew = exp.map_new as () => number;
            const mapSet = exp.map_set as (m: number, k: number, v: number) => number;
            const mapGet = exp.map_get as (m: number, k: number, d: number) => number;
            const mapHas = exp.map_has as (m: number, k: number) => number;
            const mapSize = exp.map_size as (m: number) => number;
            const mapDelete = exp.map_delete as (m: number, k: number) => number;
            const mapKeys = exp.map_keys as (m: number) => number;
            const mapValues = exp.map_values as (m: number) => number;
            const s = (str: string) => h.allocString(exp, str);

            // Invalid/null handles
            expect(mapSize(0)).toBe(0);
            expect(mapSize(-1)).toBe(0);
            expect(mapHas(-1, s("x"))).toBe(0);
            expect(mapGet(-1, s("x"), 42)).toBe(42);
            expect(h.readI32Array(exp, mapKeys(-1))).toEqual([]);
            expect(h.readI32Array(exp, mapValues(-1))).toEqual([]);
            expect(mapSize(mapDelete(-1, s("x")))).toBe(0);

            // Empty map
            const m0 = mapNew();
            expect(mapSize(m0)).toBe(0);
            expect(mapDelete(m0, s("missing"))).toBe(m0);

            // Fork immutability: m1 -> m2a, m1 -> m2b
            const m1 = mapSet(m0, s("a"), 10);
            const m2a = mapSet(m1, s("a"), 99);
            const m2b = mapSet(m1, s("b"), 20);
            expect(mapSize(m0)).toBe(0);
            expect(mapSize(m1)).toBe(1);
            expect(mapGet(m1, s("a"), -1)).toBe(10);
            expect(mapHas(m1, s("b"))).toBe(0);
            expect(mapGet(m2a, s("a"), -1)).toBe(99);
            expect(mapSize(m2a)).toBe(1);
            expect(mapGet(m2b, s("a"), -1)).toBe(10);
            expect(mapGet(m2b, s("b"), -1)).toBe(20);
            expect(mapSize(m2b)).toBe(2);

            // No-op fast paths
            expect(mapSet(m2b, s("b"), 20)).toBe(m2b);
            expect(mapDelete(m2b, s("absent"))).toBe(m2b);

            // Insertion order preserved on keys/values (even after overwrite!)
            const m2bUpd = mapSet(m2b, s("a"), 111);
            const keysPtr = mapKeys(m2bUpd);
            const valsPtr = mapValues(m2bUpd);
            // Verify standard growable ARRAY_MAGIC header at [ptr - 8]
            const mem = exp.memory as { buffer: ArrayBuffer };
            const dv = new DataView(mem.buffer);
            expect(dv.getInt32(keysPtr - 8, true)).toBe(ARRAY_MAGIC);
            expect(dv.getInt32(valsPtr - 8, true)).toBe(ARRAY_MAGIC);
            expect(h.readStringArray(exp, keysPtr)).toEqual(["a", "b"]);
            expect(h.readI32Array(exp, valsPtr)).toEqual([111, 20]);

            // Exact 32-bit FNV-1a hash collision pair ("costarring" and "liquid" both hash to 0x5e4daa9d)
            let mc = mapSet(m0, s("costarring"), 11);
            mc = mapSet(mc, s("liquid"), 22);
            expect(mapSize(mc)).toBe(2);
            expect(mapGet(mc, s("costarring"), -1)).toBe(11);
            expect(mapGet(mc, s("liquid"), -1)).toBe(22);
            const mcUpd = mapSet(mc, s("liquid"), 33);
            expect(mapGet(mc, s("liquid"), -1)).toBe(22);
            expect(mapGet(mcUpd, s("liquid"), -1)).toBe(33);
            const mcDel = mapDelete(mcUpd, s("costarring"));
            expect(mapSize(mcDel)).toBe(1);
            expect(mapHas(mcDel, s("costarring"))).toBe(0);
            expect(mapGet(mcDel, s("liquid"), -1)).toBe(33);
            expect(mapHas(mcUpd, s("costarring"))).toBe(1);

            // >64 keys forcing heavy bucket collisions across all 64 buckets
            const snapshots: number[] = [m0];
            let cur = m0;
            for (let i = 0; i < 120; i++) {
                cur = mapSet(cur, s(`key_${i}`), i * 10);
                snapshots.push(cur);
            }
            expect(mapSize(cur)).toBe(120);
            for (let i = 0; i < 120; i++) {
                expect(mapGet(cur, s(`key_${i}`), -1)).toBe(i * 10);
            }
            // Delete first 50 keys from tip; older snapshot[40] stays intact
            let pruned = cur;
            for (let i = 0; i < 50; i++) {
                pruned = mapDelete(pruned, s(`key_${i}`));
            }
            expect(mapSize(pruned)).toBe(70);
            expect(mapHas(pruned, s("key_0"))).toBe(0);
            expect(mapHas(pruned, s("key_49"))).toBe(0);
            expect(mapGet(pruned, s("key_50"), -1)).toBe(500);
            expect(mapGet(pruned, s("key_119"), -1)).toBe(1190);
            expect(h.readStringArray(exp, mapKeys(pruned))).toEqual(
                Array.from({ length: 70 }, (_, idx) => `key_${idx + 50}`),
            );
            expect(h.readI32Array(exp, mapValues(pruned))).toEqual(
                Array.from({ length: 70 }, (_, idx) => (idx + 50) * 10),
            );

            // Snapshot at 40 untouched!
            expect(mapSize(snapshots[40]!)).toBe(40);
            expect(mapGet(snapshots[40]!, s("key_0"), -1)).toBe(0);
            expect(mapGet(snapshots[40]!, s("key_39"), -1)).toBe(390);
            expect(mapHas(snapshots[40]!, s("key_40"))).toBe(0);
        }
    });
});

// =============================================================================
// 7. Full Edict Pipeline E2E: Zero WASM Imports & verdict.status === "verified"
// =============================================================================

describe("Full Edict Pipeline — Zero-Import Pure Module Calling ALL Registered Round 3 Builtins", () => {
    const I = { kind: "basic", name: "Int" } as const;
    const I64 = { kind: "basic", name: "Int64" } as const;
    const F = { kind: "basic", name: "Float" } as const;
    const B = { kind: "basic", name: "Bool" } as const;
    const S = { kind: "basic", name: "String" } as const;
    const ARR_S = { kind: "array", element: S } as const;
    const ARR_I = { kind: "array", element: I } as const;

    let n = 0;
    const nid = () => `r3_${++n}`;
    const id = (name: string) => ({ kind: "ident", id: nid(), name });
    const lit = (value: unknown, type?: unknown) =>
        type ? { kind: "literal", id: nid(), value, type } : { kind: "literal", id: nid(), value };
    const call = (fnName: string, ...args: unknown[]) => ({ kind: "call", id: nid(), fn: id(fnName), args });
    const bin = (op: string, left: unknown, right: unknown) => ({ kind: "binop", id: nid(), op, left, right });
    const let_ = (name: string, type: unknown, value: unknown) => ({ kind: "let", id: nid(), name, type, value });
    const if_ = (cond: unknown, t: unknown[], e: unknown[]) => ({ kind: "if", id: nid(), condition: cond, then: t, else: e });
    const b2i = (expr: unknown) => if_(expr, [lit(1)], [lit(0)]);

    it("compiles a pure module using ALL 33 registered Round 3 builtins with 0 WASM imports and verdict 'verified'", async () => {
        const berlinSummer = Date.UTC(2026, 6, 15, 14, 30, 45);
        const ast = {
            kind: "module",
            id: nid(),
            name: "pure_all_round3",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    id: nid(),
                    name: "main",
                    params: [],
                    effects: ["pure"],
                    returnType: I,
                    contracts: [],
                    body: [
                        // Numeric casts
                        let_("f1", F, call("intToFloat", lit(16))),
                        let_("sq", F, call("sqrt", id("f1"))),
                        let_("i1", I, call("floatToInt", id("sq"))), // 4
                        let_("p1", I, call("pow", lit(2), lit(5))),  // 32
                        let_("x64", I64, call("intToInt64", id("p1"))),
                        let_("f64v", F, call("int64ToFloat", id("x64"))),
                        let_("i2", I, call("int64ToInt", id("x64"))), // 32
                        // Bitwise
                        let_("ba", I, call("bit_and", lit(0xAB), lit(0x0F))), // 11
                        let_("bo", I, call("bit_or", id("ba"), lit(0xA0))),   // 171
                        let_("bx", I, call("bit_xor", id("bo"), lit(0xFF))),  // 84
                        let_("bn", I, call("bit_not", lit(-2))),              // 1
                        let_("bs1", I, call("bit_shl", lit(1), lit(3))),      // 8
                        let_("bs2", I, call("bit_shr", lit(-8), lit(1))),     // -4
                        let_("bs3", I, call("bit_ushr", lit(16), lit(2))),    // 4
                        // String & formatting
                        let_("s64", S, call("int64ToString", id("x64"))),
                        let_("sb", S, call("boolToString", lit(true))),
                        let_("sf", S, call("floatToString", id("f64v"))),
                        let_("sc", S, call("string_fromCharCode", lit(65))),
                        let_("cmp1", I, call("string_compare_locale", lit("apple"), lit("Banana"))), // -1
                        let_("cmp2", I, call("string_compare_locale", lit("Banana"), lit("banana"))), // -1
                        let_("cur", S, call("format_currency", lit(123456, I64), lit("$"))),
                        // DateTime & Timezone
                        let_("dm", I64, call("diffMs", lit(1000, I64), lit(300, I64))),
                        let_("ws", I64, call("datetime_week_start", lit(berlinSummer, I64))),
                        let_("ud", S, call("datetime_utc_date", id("ws"))),
                        let_("sh", S, call("datetime_format_short", lit(berlinSummer, I64))),
                        let_("tz", S, call("datetime_format_tz", lit(berlinSummer, I64), lit("Europe/Berlin"), lit("YYYY-MM-DD HH:mm:ss"))),
                        // Persistent Map
                        let_("m0", I, call("map_new")),
                        let_("m1", I, call("map_set", id("m0"), lit("a"), lit(10))),
                        let_("m2", I, call("map_set", id("m1"), lit("b"), lit(20))),
                        let_("m3", I, call("map_delete", id("m2"), lit("a"))),
                        let_("mh", B, call("map_has", id("m3"), lit("b"))),
                        let_("mg", I, call("map_get", id("m3"), lit("b"), lit(0))), // 20
                        let_("ms", I, call("map_size", id("m3"))),                  // 1
                        let_("mk", ARR_S, call("map_keys", id("m3"))),
                        let_("mv", ARR_I, call("map_values", id("m3"))),
                        // Combine deterministic verification checks:
                        // Expect all checks true -> return 100
                        if_(
                            bin(
                                "and",
                                bin("==", id("i1"), lit(4)),
                                bin(
                                    "and",
                                    bin("==", id("i2"), lit(32)),
                                    bin(
                                        "and",
                                        bin("==", bin("+", id("bx"), bin("+", id("bn"), bin("+", id("bs1"), bin("+", id("bs2"), id("bs3"))))), lit(93)),
                                        bin(
                                            "and",
                                            bin("==", id("s64"), lit("32")),
                                            bin(
                                                "and",
                                                bin("==", id("sb"), lit("true")),
                                                bin(
                                                    "and",
                                                    bin("==", id("sf"), lit("32")),
                                                    bin(
                                                        "and",
                                                        bin("==", id("sc"), lit("A")),
                                                        bin(
                                                            "and",
                                                            bin("==", bin("+", id("cmp1"), id("cmp2")), lit(-2)),
                                                            bin(
                                                                "and",
                                                                bin("==", id("cur"), lit("$1,234.56")),
                                                                bin(
                                                                    "and",
                                                                    bin("==", call("int64ToInt", id("dm")), lit(700)),
                                                                    bin(
                                                                        "and",
                                                                        bin("==", id("ud"), lit("2026-07-13")),
                                                                        bin(
                                                                            "and",
                                                                            bin("==", id("sh"), lit("Jul 15")),
                                                                            bin(
                                                                                "and",
                                                                                bin("==", id("tz"), lit("2026-07-15 16:30:45")),
                                                                                bin(
                                                                                    "and",
                                                                                    id("mh"),
                                                                                    bin(
                                                                                        "and",
                                                                                        bin("==", id("mg"), lit(20)),
                                                                                        bin(
                                                                                            "and",
                                                                                            bin("==", id("ms"), lit(1)),
                                                                                            bin(
                                                                                                "and",
                                                                                                bin("==", call("array_get", id("mk"), lit(0)), lit("b")),
                                                                                                bin("==", call("array_get", id("mv"), lit(0)), lit(20)),
                                                                                            ),
                                                                                        ),
                                                                                    ),
                                                                                ),
                                                                            ),
                                                                        ),
                                                                    ),
                                                                ),
                                                            ),
                                                        ),
                                                    ),
                                                ),
                                            ),
                                        ),
                                    ),
                                ),
                            ),
                            [bin("+", lit(99), b2i(lit(true)))],
                            [lit(0)],
                        ),
                    ],
                },
            ],
        };

        const ck = await check(ast);
        expect(ck.ok, JSON.stringify(ck.errors)).toBe(true);

        const verdict = buildVerificationVerdict({
            module: ck.module!,
            diagnostics: ck.diagnostics ?? [],
            errors: ck.errors,
        });
        expect(verdict.status).toBe("verified");
        expect(verdict.guarantees.zeroImportWasm).toBe(true);
        expect(verdict.guarantees.deterministic).toBe(true);
        expect(verdict.trustedAxioms).toEqual([]);

        const comp = compile(ck.module!, { typeInfo: ck.typeInfo });
        expect(comp.ok, JSON.stringify(comp.ok ? [] : comp.errors)).toBe(true);
        if (!comp.ok) throw new Error("compile failed");

        const wasmMod = new WebAssembly.Module(comp.wasm as BufferSource);
        expect(WebAssembly.Module.imports(wasmMod)).toEqual([]);
        expect(WebAssembly.Module.imports(wasmMod).length).toBe(0);

        // Execute with zero imports in native WebAssembly
        const nativeInst = await WebAssembly.instantiate(wasmMod, {});
        expect((nativeInst.exports.main as () => number)()).toBe(100);

        // Execute via runDirect
        const directRes = await runDirect(comp.wasm, "main");
        expect(directRes.exitCode, directRes.error).toBe(0);
        expect(directRes.returnValue).toBe(100);

        // Execute with zero imports in pure-JS wasm-interpreter
        const interpInst = wasmInstantiate(comp.wasm, {});
        expect((interpInst.instance.exports.main as () => number)()).toBe(100);
    });
});

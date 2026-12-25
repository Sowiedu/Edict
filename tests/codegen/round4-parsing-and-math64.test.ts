// =============================================================================
// WASM-Native Round 4 Builtins (p4-3) — Numeric Parsing & 64-Bit Float Math
// =============================================================================
// Verifies 0-import WASM compilation, Stage 2 standalone extraction compatibility,
// native WebAssembly + pure-JS wasm-interpreter parity, and full edge-case coverage
// for all 7 Round 4 WASM-native generators:
//   - Numeric parsing & conversion (4): stringToInt, stringToInt64, stringToFloat, floatToInt64
//   - 64-bit Float rounding (3): roundFloat, floorFloat, ceilFloat

import { describe, it, expect } from "vitest";
import * as binaryen from "../../src/codegen/wasm-encoder.js";
import {
    WASM_NATIVE_ROUND4_GENERATORS,
    WASM_NATIVE_MATH_GENERATORS,
    generateStringToInt,
    generateStringToInt64,
    generateStringToFloat,
    generateFloatToInt64,
    generateRoundFloat,
    generateFloorFloat,
    generateCeilFloat,
} from "../../src/codegen/wasm-runtime-builtins.js";
import { wasmInstantiate } from "../../src/codegen/wasm-interpreter.js";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import { runDirect } from "../../src/codegen/runner.js";

const encoder = new TextEncoder();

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

interface Round4Harness {
    wasmBytes: Uint8Array;
    wasmModule: WebAssembly.Module;
    nativeExports: Record<string, unknown>;
    interpExports: Record<string, unknown>;
    allocString: (exports: Record<string, unknown>, s: string) => number;
    readOptionInt: (exports: Record<string, unknown>, ptr: number) => { some: true; value: number } | { some: false };
    readOptionInt64: (exports: Record<string, unknown>, ptr: number) => { some: true; value: bigint } | { some: false };
    readOptionFloat: (exports: Record<string, unknown>, ptr: number) => { some: true; value: number } | { some: false };
}

async function buildRound4Harness(): Promise<Round4Harness> {
    const mod = new binaryen.Module();
    mod.setMemory(2, 64, "memory", []);
    mod.addGlobal("__heap_start", binaryen.i32, false, mod.i32.const(16));
    mod.addGlobal("__heap_ptr", binaryen.i32, true, mod.i32.const(16));

    emitAllocHelper(mod);
    mod.addFunctionExport("__alloc", "__alloc");

    for (const [name, gen] of Object.entries(WASM_NATIVE_ROUND4_GENERATORS)) {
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

    const readOptionInt = (exports: Record<string, unknown>, ptr: number) => {
        const mem = exports.memory as { buffer: ArrayBuffer };
        const dv = new DataView(mem.buffer);
        const tag = dv.getInt32(ptr, true);
        if (tag === 0) return { some: false as const };
        expect(tag).toBe(1);
        return { some: true as const, value: dv.getInt32(ptr + 8, true) };
    };

    const readOptionInt64 = (exports: Record<string, unknown>, ptr: number) => {
        const mem = exports.memory as { buffer: ArrayBuffer };
        const dv = new DataView(mem.buffer);
        const tag = dv.getInt32(ptr, true);
        if (tag === 0) return { some: false as const };
        expect(tag).toBe(1);
        return { some: true as const, value: dv.getBigInt64(ptr + 8, true) };
    };

    const readOptionFloat = (exports: Record<string, unknown>, ptr: number) => {
        const mem = exports.memory as { buffer: ArrayBuffer };
        const dv = new DataView(mem.buffer);
        const tag = dv.getInt32(ptr, true);
        if (tag === 0) return { some: false as const };
        expect(tag).toBe(1);
        return { some: true as const, value: dv.getFloat64(ptr + 8, true) };
    };

    return {
        wasmBytes,
        wasmModule,
        nativeExports: nativeInst.exports as Record<string, unknown>,
        interpExports: interpInst.instance.exports,
        allocString,
        readOptionInt,
        readOptionInt64,
        readOptionFloat,
    };
}

// =============================================================================
// 1. Registry Exports, Zero Imports, and Stage 2 Standalone Extractability
// =============================================================================

describe("Round 4 WASM-native registry and Stage 2 extractability", () => {
    it("exports all 7 generators individually and in WASM_NATIVE_ROUND4_GENERATORS", () => {
        expect(Object.keys(WASM_NATIVE_ROUND4_GENERATORS).sort()).toEqual([
            "ceilFloat",
            "floatToInt64",
            "floorFloat",
            "roundFloat",
            "stringToFloat",
            "stringToInt",
            "stringToInt64",
        ]);
        expect(WASM_NATIVE_ROUND4_GENERATORS.stringToInt).toBe(generateStringToInt);
        expect(WASM_NATIVE_ROUND4_GENERATORS.stringToInt64).toBe(generateStringToInt64);
        expect(WASM_NATIVE_ROUND4_GENERATORS.stringToFloat).toBe(generateStringToFloat);
        expect(WASM_NATIVE_ROUND4_GENERATORS.floatToInt64).toBe(generateFloatToInt64);
        expect(WASM_NATIVE_ROUND4_GENERATORS.roundFloat).toBe(generateRoundFloat);
        expect(WASM_NATIVE_ROUND4_GENERATORS.floorFloat).toBe(generateFloorFloat);
        expect(WASM_NATIVE_ROUND4_GENERATORS.ceilFloat).toBe(generateCeilFloat);

        expect(WASM_NATIVE_MATH_GENERATORS.roundFloat).toBe(generateRoundFloat);
        expect(WASM_NATIVE_MATH_GENERATORS.floorFloat).toBe(generateFloorFloat);
        expect(WASM_NATIVE_MATH_GENERATORS.ceilFloat).toBe(generateCeilFloat);
    });

    it("standalone harness containing all 7 Round 4 generators has 0 WASM imports", async () => {
        const h = await buildRound4Harness();
        expect(WebAssembly.Module.imports(h.wasmModule)).toEqual([]);
        expect(WebAssembly.Module.imports(h.wasmModule).length).toBe(0);
    });

    it("every Round 4 generator compiles standalone with only __alloc (Stage 2 extraction contract)", () => {
        for (const [name, gen] of Object.entries(WASM_NATIVE_ROUND4_GENERATORS)) {
            const m = new binaryen.Module();
            m.setMemory(1, 256, "memory");
            m.addGlobal("__heap_start", binaryen.i32, false, m.i32.const(1024));
            m.addGlobal("__heap_ptr", binaryen.i32, true, m.i32.const(1024));
            const needsAlloc = name.startsWith("stringTo");
            if (needsAlloc) {
                m.addFunctionImport("__alloc", "p", "__alloc", binaryen.createType([binaryen.i32]), binaryen.i32);
            }
            gen(m);
            const bytes = m.emitBinary();
            const compiled = new WebAssembly.Module(bytes as BufferSource);
            const imports = WebAssembly.Module.imports(compiled);
            if (needsAlloc) {
                expect(imports).toEqual([{ module: "p", name: "__alloc", kind: "function" }]);
            } else {
                expect(imports).toEqual([]);
            }
        }
    });
});

// =============================================================================
// 2. stringToInt — Native + Interpreter Parity
// =============================================================================

describe("stringToInt (native + wasm-interpreter parity)", () => {
    it("parses valid integers including whitespace, signs, and 32-bit boundaries", async () => {
        const h = await buildRound4Harness();
        const cases: [string, number][] = [
            ["0", 0],
            ["-0", 0],
            ["+0", 0],
            ["42", 42],
            ["+42", 42],
            ["-42", -42],
            ["  123  ", 123],
            ["\t\r\n -987 \n\t\r", -987],
            ["0000000000000000000042", 42],
            ["-0000000000000000000042", -42],
            ["2147483647", 2147483647],
            ["+2147483647", 2147483647],
            ["-2147483648", -2147483648],
        ];

        for (const [input, expected] of cases) {
            const nFn = h.nativeExports.stringToInt as (p: number) => number;
            const iFn = h.interpExports.stringToInt as (p: number) => number;
            const nRes = h.readOptionInt(h.nativeExports, nFn(h.allocString(h.nativeExports, input)));
            const iRes = h.readOptionInt(h.interpExports, iFn(h.allocString(h.interpExports, input)));
            expect(nRes, `native stringToInt(${JSON.stringify(input)})`).toEqual({ some: true, value: expected });
            expect(iRes, `interp stringToInt(${JSON.stringify(input)})`).toEqual({ some: true, value: expected });
        }
    });

    it("returns None on invalid strings and 32-bit overflow", async () => {
        const h = await buildRound4Harness();
        const invalidCases = [
            "",
            "   ",
            "\t\r\n",
            "+",
            "-",
            ".",
            "--1",
            "++1",
            "+-1",
            "-+1",
            "12abc",
            "abc12",
            "1 2",
            "1.5",
            "1e3",
            "2147483648",
            "-2147483649",
            "999999999999999999999999999",
            "-999999999999999999999999999",
        ];

        for (const input of invalidCases) {
            const nFn = h.nativeExports.stringToInt as (p: number) => number;
            const iFn = h.interpExports.stringToInt as (p: number) => number;
            const nRes = h.readOptionInt(h.nativeExports, nFn(h.allocString(h.nativeExports, input)));
            const iRes = h.readOptionInt(h.interpExports, iFn(h.allocString(h.interpExports, input)));
            expect(nRes, `native stringToInt(${JSON.stringify(input)})`).toEqual({ some: false });
            expect(iRes, `interp stringToInt(${JSON.stringify(input)})`).toEqual({ some: false });
        }
    });
});

// =============================================================================
// 3. stringToInt64 — Native + Interpreter Parity
// =============================================================================

describe("stringToInt64 (native + wasm-interpreter parity)", () => {
    it("parses valid 64-bit integers including INT64_MIN and INT64_MAX", async () => {
        const h = await buildRound4Harness();
        const cases: [string, bigint][] = [
            ["0", 0n],
            ["-0", 0n],
            ["+0", 0n],
            ["42", 42n],
            ["+42", 42n],
            ["-42", -42n],
            [" \t\r\n 1766000000000 \n\t ", 1766000000000n],
            ["-1766000000000", -1766000000000n],
            ["0000000000000000000000000099", 99n],
            ["2147483648", 2147483648n],
            ["-2147483649", -2147483649n],
            ["9223372036854775807", 9223372036854775807n],
            ["+9223372036854775807", 9223372036854775807n],
            ["-9223372036854775808", -9223372036854775808n],
            ["-9223372036854775807", -9223372036854775807n],
        ];

        for (const [input, expected] of cases) {
            const nFn = h.nativeExports.stringToInt64 as (p: number) => number;
            const iFn = h.interpExports.stringToInt64 as (p: number) => number;
            const nRes = h.readOptionInt64(h.nativeExports, nFn(h.allocString(h.nativeExports, input)));
            const iRes = h.readOptionInt64(h.interpExports, iFn(h.allocString(h.interpExports, input)));
            expect(nRes, `native stringToInt64(${JSON.stringify(input)})`).toEqual({ some: true, value: expected });
            expect(iRes, `interp stringToInt64(${JSON.stringify(input)})`).toEqual({ some: true, value: expected });
        }
    });

    it("returns None on invalid strings and exact 64-bit signed overflow", async () => {
        const h = await buildRound4Harness();
        const invalidCases = [
            "",
            "   ",
            "\t\r\n",
            "+",
            "-",
            ".",
            "--1",
            "12abc",
            "1.5",
            "1 2",
            "9223372036854775808",
            "-9223372036854775809",
            "9223372036854775810",
            "-9223372036854775810",
            "18446744073709551615",
            "18446744073709551616",
            "99999999999999999999999999",
            "-99999999999999999999999999",
        ];

        for (const input of invalidCases) {
            const nFn = h.nativeExports.stringToInt64 as (p: number) => number;
            const iFn = h.interpExports.stringToInt64 as (p: number) => number;
            const nRes = h.readOptionInt64(h.nativeExports, nFn(h.allocString(h.nativeExports, input)));
            const iRes = h.readOptionInt64(h.interpExports, iFn(h.allocString(h.interpExports, input)));
            expect(nRes, `native stringToInt64(${JSON.stringify(input)})`).toEqual({ some: false });
            expect(iRes, `interp stringToInt64(${JSON.stringify(input)})`).toEqual({ some: false });
        }
    });
});

// =============================================================================
// 4. stringToFloat — Native + Interpreter Parity
// =============================================================================

describe("stringToFloat (native + wasm-interpreter parity)", () => {
    it("parses decimal and scientific floats accurately in native and interpreter", async () => {
        const h = await buildRound4Harness();
        const exactCases: [string, number][] = [
            ["0", 0],
            ["+0", 0],
            ["-0", -0],
            ["0.0", 0],
            ["-0.0", -0],
            ["42", 42],
            ["+42", 42],
            ["-42", -42],
            ["  1.5 \t\r\n", 1.5],
            ["-0.25", -0.25],
            [".5", 0.5],
            ["+.5", 0.5],
            ["-.5", -0.5],
            ["5.", 5.0],
            ["-5.", -5.0],
            ["0.1", 0.1],
            ["3.141592653589793", 3.141592653589793],
            ["1e-6", 1e-6],
            ["1E-6", 1e-6],
            ["1e+6", 1e6],
            ["1e6", 1e6],
            ["1.766e12", 1.766e12],
            ["-1.766E12", -1.766e12],
            [".5e2", 50],
            ["5.e-1", 0.5],
            ["0.000000000000000000005", 5e-21],
            ["0e999999", 0],
            ["-0e999999", -0],
            ["1e-400", 0],
            ["-1e-400", -0],
            ["1e-9999999999", 0],
            ["1e308", 1e308],
            ["1.7976931348623157e308", 1.7976931348623157e308],
        ];

        for (const [input, expected] of exactCases) {
            const nFn = h.nativeExports.stringToFloat as (p: number) => number;
            const iFn = h.interpExports.stringToFloat as (p: number) => number;
            const nRes = h.readOptionFloat(h.nativeExports, nFn(h.allocString(h.nativeExports, input)));
            const iRes = h.readOptionFloat(h.interpExports, iFn(h.allocString(h.interpExports, input)));
            expect(nRes.some, `native stringToFloat(${JSON.stringify(input)})`).toBe(true);
            expect(iRes.some, `interp stringToFloat(${JSON.stringify(input)})`).toBe(true);
            if (nRes.some && iRes.some) {
                // Native and interpreter must be bit-identical
                expect(Object.is(nRes.value, iRes.value), `parity stringToFloat(${JSON.stringify(input)})`).toBe(true);
                if (Object.is(expected, -0)) {
                    expect(Object.is(nRes.value, -0), `neg-zero stringToFloat(${JSON.stringify(input)})`).toBe(true);
                } else {
                    expect(nRes.value, `value stringToFloat(${JSON.stringify(input)})`).toBe(expected);
                }
            }
        }
    });

    it("returns None on invalid strings and overflow to ±Infinity", async () => {
        const h = await buildRound4Harness();
        const invalidCases = [
            "",
            "   ",
            "\t\r\n",
            "+",
            "-",
            ".",
            "+.",
            "-.",
            "--1",
            "++1",
            "12abc",
            "abc",
            "1.2.3",
            "1 2",
            "1e",
            "1E",
            "1e+",
            "1e-",
            "e5",
            ".e5",
            "1e2e3",
            "1e2.5",
            "NaN",
            "Infinity",
            "-Infinity",
            "1e309",
            "-1e309",
            "1.8e308",
            "-1.8e308",
            "1e99999999",
        ];

        for (const input of invalidCases) {
            const nFn = h.nativeExports.stringToFloat as (p: number) => number;
            const iFn = h.interpExports.stringToFloat as (p: number) => number;
            const nRes = h.readOptionFloat(h.nativeExports, nFn(h.allocString(h.nativeExports, input)));
            const iRes = h.readOptionFloat(h.interpExports, iFn(h.allocString(h.interpExports, input)));
            expect(nRes, `native stringToFloat(${JSON.stringify(input)})`).toEqual({ some: false });
            expect(iRes, `interp stringToFloat(${JSON.stringify(input)})`).toEqual({ some: false });
        }
    });
});

// =============================================================================
// 5. floatToInt64 — Native + Interpreter Parity
// =============================================================================

describe("floatToInt64 (native + wasm-interpreter parity)", () => {
    it("truncates toward zero, handles >2^31 timestamps, and saturates NaN/±Infinity without trapping", async () => {
        const h = await buildRound4Harness();
        const nFn = h.nativeExports.floatToInt64 as (x: number) => bigint;
        const iFn = h.interpExports.floatToInt64 as (x: number) => bigint;

        const cases: [number, bigint][] = [
            [0.0, 0n],
            [-0.0, 0n],
            [3.7, 3n],
            [-2.9, -2n],
            [2147483648.0, 2147483648n],
            [-2147483649.0, -2147483649n],
            [1766000000000.9, 1766000000000n],
            [-1766000000000.9, -1766000000000n],
            [9007199254740991.0, 9007199254740991n],
            [-9007199254740991.0, -9007199254740991n],
            [Number.NaN, 0n],
            [Number.POSITIVE_INFINITY, 9223372036854775807n],
            [Number.NEGATIVE_INFINITY, -9223372036854775808n],
            [1e30, 9223372036854775807n],
            [-1e30, -9223372036854775808n],
        ];

        for (const [x, expected] of cases) {
            expect(nFn(x), `native floatToInt64(${x})`).toBe(expected);
            expect(iFn(x), `interp floatToInt64(${x})`).toBe(expected);
        }
    });
});

// =============================================================================
// 6. roundFloat / floorFloat / ceilFloat — Native + Interpreter + JS Parity
// =============================================================================

describe("roundFloat, floorFloat, ceilFloat (native + wasm-interpreter + JS Math parity)", () => {
    const testFloats = [
        0.0,
        -0.0,
        0.25,
        -0.25,
        0.49999999999999994,
        -0.49999999999999994,
        0.5,
        -0.5,
        -0.5000000000000001,
        1.5,
        -1.5,
        2.5,
        -2.5,
        3.4,
        3.5,
        -3.4,
        -3.5,
        2147483648.5,
        -2147483648.5,
        1770000000000.2,
        1770000000000.5,
        1770000000000.8,
        -1770000000000.2,
        -1770000000000.5,
        -1770000000000.8,
        4503599627370497.0, // 2^52 + 1
        -4503599627370497.0,
        1e20,
        -1e20,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
    ];

    it("roundFloat matches JS Math.round bit-for-bit across all edge cases", async () => {
        const h = await buildRound4Harness();
        const nFn = h.nativeExports.roundFloat as (x: number) => number;
        const iFn = h.interpExports.roundFloat as (x: number) => number;

        for (const x of testFloats) {
            const expected = Math.round(x);
            const nVal = nFn(x);
            const iVal = iFn(x);
            expect(Object.is(nVal, expected), `native roundFloat(${x}): got ${nVal}, expected ${expected}`).toBe(true);
            expect(Object.is(iVal, expected), `interp roundFloat(${x}): got ${iVal}, expected ${expected}`).toBe(true);
        }
    });

    it("floorFloat matches JS Math.floor bit-for-bit across all edge cases", async () => {
        const h = await buildRound4Harness();
        const nFn = h.nativeExports.floorFloat as (x: number) => number;
        const iFn = h.interpExports.floorFloat as (x: number) => number;

        for (const x of testFloats) {
            const expected = Math.floor(x);
            const nVal = nFn(x);
            const iVal = iFn(x);
            expect(Object.is(nVal, expected), `native floorFloat(${x}): got ${nVal}, expected ${expected}`).toBe(true);
            expect(Object.is(iVal, expected), `interp floorFloat(${x}): got ${iVal}, expected ${expected}`).toBe(true);
        }
    });

    it("ceilFloat matches JS Math.ceil bit-for-bit across all edge cases", async () => {
        const h = await buildRound4Harness();
        const nFn = h.nativeExports.ceilFloat as (x: number) => number;
        const iFn = h.interpExports.ceilFloat as (x: number) => number;

        for (const x of testFloats) {
            const expected = Math.ceil(x);
            const nVal = nFn(x);
            const iVal = iFn(x);
            expect(Object.is(nVal, expected), `native ceilFloat(${x}): got ${nVal}, expected ${expected}`).toBe(true);
            expect(Object.is(iVal, expected), `interp ceilFloat(${x}): got ${iVal}, expected ${expected}`).toBe(true);
        }
    });
});

// =============================================================================
// 7. Full Edict Pipeline E2E — Zero-Import Module Calling All 7 Builtins
// =============================================================================

describe("Edict E2E — zero-import module calling all 7 Round 4 builtins", () => {
    it("compiles a module calling all 7 builtins with match on Option<Int>, Option<Int64>, Option<Float> with 0 WASM imports", async () => {
        const ast = {
            kind: "module",
            id: "mod-r4-001",
            name: "round4_all",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    id: "fn-main-001",
                    name: "main",
                    params: [],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        // 1. stringToInt + match on Option<Int>
                        {
                            kind: "let",
                            id: "let-i",
                            name: "parsedInt",
                            type: { kind: "basic", name: "Int" },
                            value: {
                                kind: "match",
                                id: "m-i",
                                target: {
                                    kind: "call",
                                    id: "c-sti",
                                    fn: { kind: "ident", id: "id-sti", name: "stringToInt" },
                                    args: [{ kind: "literal", id: "l-sti", value: "  -42 " }],
                                },
                                arms: [
                                    {
                                        kind: "arm",
                                        id: "a-i-some",
                                        pattern: { kind: "constructor", name: "Some", fields: [{ kind: "binding", name: "v" }] },
                                        body: [{ kind: "ident", id: "id-vi", name: "v" }],
                                    },
                                    {
                                        kind: "arm",
                                        id: "a-i-none",
                                        pattern: { kind: "constructor", name: "None", fields: [] },
                                        body: [{ kind: "literal", id: "l-i-none", value: 0 }],
                                    },
                                ],
                            },
                        },
                        // 2. stringToInt64 + match on Option<Int64>
                        {
                            kind: "let",
                            id: "let-i64",
                            name: "parsedI64",
                            type: { kind: "basic", name: "Int64" },
                            value: {
                                kind: "match",
                                id: "m-i64",
                                target: {
                                    kind: "call",
                                    id: "c-sti64",
                                    fn: { kind: "ident", id: "id-sti64", name: "stringToInt64" },
                                    args: [{ kind: "literal", id: "l-sti64", value: "1766000000000" }],
                                },
                                arms: [
                                    {
                                        kind: "arm",
                                        id: "a-i64-some",
                                        pattern: { kind: "constructor", name: "Some", fields: [{ kind: "binding", name: "v64" }] },
                                        body: [{ kind: "ident", id: "id-v64", name: "v64" }],
                                    },
                                    {
                                        kind: "arm",
                                        id: "a-i64-none",
                                        pattern: { kind: "constructor", name: "None", fields: [] },
                                        body: [{ kind: "literal", id: "l-i64-none", value: 0, type: { kind: "basic", name: "Int64" } }],
                                    },
                                ],
                            },
                        },
                        // 3. stringToFloat + match on Option<Float>
                        {
                            kind: "let",
                            id: "let-f",
                            name: "parsedFloat",
                            type: { kind: "basic", name: "Float" },
                            value: {
                                kind: "match",
                                id: "m-f",
                                target: {
                                    kind: "call",
                                    id: "c-stf",
                                    fn: { kind: "ident", id: "id-stf", name: "stringToFloat" },
                                    args: [{ kind: "literal", id: "l-stf", value: "1766000000000.5" }],
                                },
                                arms: [
                                    {
                                        kind: "arm",
                                        id: "a-f-some",
                                        pattern: { kind: "constructor", name: "Some", fields: [{ kind: "binding", name: "vf" }] },
                                        body: [{ kind: "ident", id: "id-vf", name: "vf" }],
                                    },
                                    {
                                        kind: "arm",
                                        id: "a-f-none",
                                        pattern: { kind: "constructor", name: "None", fields: [] },
                                        body: [{ kind: "literal", id: "l-f-none", value: 0.0, type: { kind: "basic", name: "Float" } }],
                                    },
                                ],
                            },
                        },
                        // 4. roundFloat, floorFloat, ceilFloat, floatToInt64 on large >2^31 float
                        {
                            kind: "let",
                            id: "let-r",
                            name: "rounded",
                            type: { kind: "basic", name: "Int64" },
                            value: {
                                kind: "call",
                                id: "c-f2i64-1",
                                fn: { kind: "ident", id: "id-f2i64-1", name: "floatToInt64" },
                                args: [{
                                    kind: "call",
                                    id: "c-rf",
                                    fn: { kind: "ident", id: "id-rf", name: "roundFloat" },
                                    args: [{ kind: "ident", id: "id-pf-1", name: "parsedFloat" }],
                                }],
                            },
                        },
                        {
                            kind: "let",
                            id: "let-fl",
                            name: "floored",
                            type: { kind: "basic", name: "Int64" },
                            value: {
                                kind: "call",
                                id: "c-f2i64-2",
                                fn: { kind: "ident", id: "id-f2i64-2", name: "floatToInt64" },
                                args: [{
                                    kind: "call",
                                    id: "c-ff",
                                    fn: { kind: "ident", id: "id-ff", name: "floorFloat" },
                                    args: [{ kind: "ident", id: "id-pf-2", name: "parsedFloat" }],
                                }],
                            },
                        },
                        {
                            kind: "let",
                            id: "let-cl",
                            name: "ceiled",
                            type: { kind: "basic", name: "Int64" },
                            value: {
                                kind: "call",
                                id: "c-f2i64-3",
                                fn: { kind: "ident", id: "id-f2i64-3", name: "floatToInt64" },
                                args: [{
                                    kind: "call",
                                    id: "c-cf",
                                    fn: { kind: "ident", id: "id-cf", name: "ceilFloat" },
                                    args: [{ kind: "ident", id: "id-pf-3", name: "parsedFloat" }],
                                }],
                            },
                        },
                        // Combine: parsedInt (-42) + int64ToInt((rounded - parsedI64) + (ceiled - floored))
                        // = -42 + (1 + 1) = -40
                        {
                            kind: "binop",
                            id: "b-final",
                            op: "+",
                            left: { kind: "ident", id: "id-pi-out", name: "parsedInt" },
                            right: {
                                kind: "call",
                                id: "c-i64toi",
                                fn: { kind: "ident", id: "id-i64toi", name: "int64ToInt" },
                                args: [{
                                    kind: "binop",
                                    id: "b-sum64",
                                    op: "+",
                                    left: {
                                        kind: "binop",
                                        id: "b-diff1",
                                        op: "-",
                                        left: { kind: "ident", id: "id-r-out", name: "rounded" },
                                        right: { kind: "ident", id: "id-i64-out", name: "parsedI64" },
                                    },
                                    right: {
                                        kind: "binop",
                                        id: "b-diff2",
                                        op: "-",
                                        left: { kind: "ident", id: "id-cl-out", name: "ceiled" },
                                        right: { kind: "ident", id: "id-fl-out", name: "floored" },
                                    },
                                }],
                            },
                        },
                    ],
                },
            ],
        };

        const checkRes = await check(ast);
        expect(checkRes.ok, JSON.stringify(checkRes.errors)).toBe(true);

        const compRes = compile(checkRes.module!, { typeInfo: checkRes.typeInfo });
        expect(compRes.ok, JSON.stringify(!compRes.ok ? compRes.errors : [])).toBe(true);
        if (!compRes.ok) return;

        // Verify ZERO WebAssembly imports
        const wasmMod = new WebAssembly.Module(compRes.wasm as BufferSource);
        expect(WebAssembly.Module.imports(wasmMod).length).toBe(0);

        // Verify native execution
        const nativeRes = await runDirect(compRes.wasm);
        expect(nativeRes.exitCode).toBe(0);
        expect(nativeRes.returnValue).toBe(-40);

        // Verify wasm-interpreter execution parity
        const interp = wasmInstantiate(compRes.wasm, {}, { maxSteps: 10_000_000 });
        const mainFn = interp.instance.exports.main as () => number;
        expect(mainFn()).toBe(-40);
    });

    it("handles None branches for Option<Int>, Option<Int64>, and Option<Float> with 0 WASM imports", async () => {
        const ast = {
            kind: "module",
            id: "mod-r4-002",
            name: "round4_none",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    id: "fn-main-002",
                    name: "main",
                    params: [],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        {
                            kind: "let",
                            id: "let-ni",
                            name: "a",
                            type: { kind: "basic", name: "Int" },
                            value: {
                                kind: "match",
                                id: "m-ni",
                                target: {
                                    kind: "call",
                                    id: "c-ni",
                                    fn: { kind: "ident", id: "id-ni", name: "stringToInt" },
                                    args: [{ kind: "literal", id: "l-ni", value: "2147483648" }],
                                },
                                arms: [
                                    {
                                        kind: "arm",
                                        id: "a-ni-some",
                                        pattern: { kind: "constructor", name: "Some", fields: [{ kind: "binding", name: "v" }] },
                                        body: [{ kind: "ident", id: "id-niv", name: "v" }],
                                    },
                                    {
                                        kind: "arm",
                                        id: "a-ni-none",
                                        pattern: { kind: "constructor", name: "None", fields: [] },
                                        body: [{ kind: "literal", id: "l-ni-def", value: 10 }],
                                    },
                                ],
                            },
                        },
                        {
                            kind: "let",
                            id: "let-n64",
                            name: "b",
                            type: { kind: "basic", name: "Int64" },
                            value: {
                                kind: "match",
                                id: "m-n64",
                                target: {
                                    kind: "call",
                                    id: "c-n64",
                                    fn: { kind: "ident", id: "id-n64", name: "stringToInt64" },
                                    args: [{ kind: "literal", id: "l-n64", value: "-9223372036854775809" }],
                                },
                                arms: [
                                    {
                                        kind: "arm",
                                        id: "a-n64-some",
                                        pattern: { kind: "constructor", name: "Some", fields: [{ kind: "binding", name: "v" }] },
                                        body: [{ kind: "ident", id: "id-n64v", name: "v" }],
                                    },
                                    {
                                        kind: "arm",
                                        id: "a-n64-none",
                                        pattern: { kind: "constructor", name: "None", fields: [] },
                                        body: [{ kind: "literal", id: "l-n64-def", value: 20, type: { kind: "basic", name: "Int64" } }],
                                    },
                                ],
                            },
                        },
                        {
                            kind: "let",
                            id: "let-nf",
                            name: "c",
                            type: { kind: "basic", name: "Float" },
                            value: {
                                kind: "match",
                                id: "m-nf",
                                target: {
                                    kind: "call",
                                    id: "c-nf",
                                    fn: { kind: "ident", id: "id-nf", name: "stringToFloat" },
                                    args: [{ kind: "literal", id: "l-nf", value: "1e309" }],
                                },
                                arms: [
                                    {
                                        kind: "arm",
                                        id: "a-nf-some",
                                        pattern: { kind: "constructor", name: "Some", fields: [{ kind: "binding", name: "v" }] },
                                        body: [{ kind: "ident", id: "id-nfv", name: "v" }],
                                    },
                                    {
                                        kind: "arm",
                                        id: "a-nf-none",
                                        pattern: { kind: "constructor", name: "None", fields: [] },
                                        body: [{ kind: "literal", id: "l-nf-def", value: 30.0, type: { kind: "basic", name: "Float" } }],
                                    },
                                ],
                            },
                        },
                        {
                            kind: "binop",
                            id: "b-none-total",
                            op: "+",
                            left: {
                                kind: "binop",
                                id: "b-none-ab",
                                op: "+",
                                left: { kind: "ident", id: "id-a", name: "a" },
                                right: {
                                    kind: "call",
                                    id: "c-b-i32",
                                    fn: { kind: "ident", id: "id-b-i32", name: "int64ToInt" },
                                    args: [{ kind: "ident", id: "id-b", name: "b" }],
                                },
                            },
                            right: {
                                kind: "call",
                                id: "c-c-i32",
                                fn: { kind: "ident", id: "id-c-i32", name: "floatToInt" },
                                args: [{ kind: "ident", id: "id-c", name: "c" }],
                            },
                        },
                    ],
                },
            ],
        };

        const checkRes = await check(ast);
        expect(checkRes.ok, JSON.stringify(checkRes.errors)).toBe(true);

        const compRes = compile(checkRes.module!, { typeInfo: checkRes.typeInfo });
        expect(compRes.ok, JSON.stringify(!compRes.ok ? compRes.errors : [])).toBe(true);
        if (!compRes.ok) return;

        const wasmMod = new WebAssembly.Module(compRes.wasm as BufferSource);
        expect(WebAssembly.Module.imports(wasmMod).length).toBe(0);

        const nativeRes = await runDirect(compRes.wasm);
        expect(nativeRes.exitCode).toBe(0);
        expect(nativeRes.returnValue).toBe(60);

        const interp = wasmInstantiate(compRes.wasm, {}, { maxSteps: 10_000_000 });
        const mainFn = interp.instance.exports.main as () => number;
        expect(mainFn()).toBe(60);
    });
});

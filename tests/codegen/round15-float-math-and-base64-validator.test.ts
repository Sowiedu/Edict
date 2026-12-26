// =============================================================================
// WASM-Native Round 15 (p15-2 & p15-3b):
//   - Zero-import, zero-allocation pure-WASM IEEE-754 f64 transcendents:
//       float_exp, float_log, float_pow
//   - Zero-import, zero-allocation pure-WASM RFC 4648 Base64 validator:
//       bytes_is_valid_base64
// =============================================================================

import { describe, it, expect } from "vitest";
import { performance } from "node:perf_hooks";
import * as binaryen from "../../src/codegen/wasm-encoder.js";
import {
    generateFloatExp,
    generateFloatLog,
    generateFloatPow,
    generateBytesIsValidBase64,
    generateBytesDecodeBase64,
    generateBytesEncodeBase64,
    WASM_NATIVE_MATH_GENERATORS,
    WASM_NATIVE_ROUND15_GENERATORS,
} from "../../src/codegen/wasm-runtime-builtins.js";
import { wasmInstantiate } from "../../src/codegen/wasm-interpreter.js";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import { runDirect } from "../../src/codegen/runner.js";

const TEXT_ENCODER = new TextEncoder();

// =============================================================================
// IEEE-754 ULP & Bit Helpers
// =============================================================================

const F64_BUF = new ArrayBuffer(8);
const F64_DV = new DataView(F64_BUF);

function f64ToBits(x: number): bigint {
    F64_DV.setFloat64(0, x, true);
    return F64_DV.getBigInt64(0, true);
}

function bitsToF64(bits: bigint): number {
    F64_DV.setBigInt64(0, bits, true);
    return F64_DV.getFloat64(0, true);
}

/** Exact signed-magnitude ULP distance between two IEEE-754 f64 values. */
function ulpDistance(a: number, b: number): bigint {
    if (Number.isNaN(a) && Number.isNaN(b)) return 0n;
    if (Number.isNaN(a) || Number.isNaN(b)) return 999_999_999n;
    if (a === b) return 0n;
    if (!Number.isFinite(a) || !Number.isFinite(b)) return 999_999_999n;
    const ia = f64ToBits(a);
    const ib = f64ToBits(b);
    const oa = ia < 0n ? 0x8000000000000000n - ia : ia;
    const ob = ib < 0n ? 0x8000000000000000n - ib : ib;
    return oa > ob ? oa - ob : ob - oa;
}

/** Exact value + sign equality (treats NaN == NaN and distinguishes +0.0 vs -0.0). */
function sameFloat(a: number, b: number): boolean {
    if (Number.isNaN(a) && Number.isNaN(b)) return true;
    return Object.is(a, b);
}

// =============================================================================
// WASM Harness & Stage 2 Sentinel Helpers
// =============================================================================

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

function extractCodeSectionBodies(wasm: Uint8Array): Uint8Array[] {
    let pos = 8;
    const readU32 = (): number => {
        let result = 0;
        let shift = 0;
        while (true) {
            const b = wasm[pos++]!;
            result |= (b & 0x7f) << shift;
            if ((b & 0x80) === 0) return result >>> 0;
            shift += 7;
        }
    };
    while (pos < wasm.length) {
        const secId = wasm[pos++]!;
        const secLen = readU32();
        const secEnd = pos + secLen;
        if (secId === 10) {
            const count = readU32();
            const bodies: Uint8Array[] = [];
            for (let k = 0; k < count; k++) {
                const bodyLen = readU32();
                bodies.push(wasm.subarray(pos, pos + bodyLen));
                pos += bodyLen;
            }
            return bodies;
        }
        pos = secEnd;
    }
    throw new Error("Code section not found");
}

/**
 * Verify Stage 2 single-body leaf sentinel extractability:
 * Compiles `gen(mod)` with 0 imports (confirming standalone leaf validity) and
 * twice with `__alloc` at distinct sentinel indices (200 vs 300), asserting
 * exactly 1 function body and byte-for-byte identity (0 calls, 0 __alloc sites).
 */
function verifyLeafSentinelExtraction(
    label: string,
    gen: (mod: binaryen.Module) => void,
): { bodyLength: number } {
    const i32 = binaryen.i32;

    // Standalone zero-import build
    const standalone = new binaryen.Module();
    standalone.setMemory(1, 16, "memory");
    gen(standalone);
    const standaloneWasm = standalone.emitBinary();
    const standaloneCompiled = new WebAssembly.Module(standaloneWasm as BufferSource);
    expect(WebAssembly.Module.imports(standaloneCompiled), `${label} standalone imports`).toEqual([]);
    const standaloneBodies = extractCodeSectionBodies(standaloneWasm);
    expect(standaloneBodies.length, `${label} must emit exactly 1 function body`).toBe(1);

    // Dual sentinel offset check (must be 100% byte-identical => 0 call instructions)
    const compileWithOffset = (baseIdx: number): Uint8Array => {
        const m = new binaryen.Module();
        m.setMemory(1, 16, "memory");
        m.addGlobal("__heap_start", i32, false, m.i32.const(1024));
        m.addGlobal("__heap_ptr", i32, true, m.i32.const(1024));
        for (let i = 0; i < baseIdx; i++) {
            m.addFunctionImport(`__pad_${i}`, "p", `p${i}`, binaryen.none, binaryen.none);
        }
        m.addFunctionImport("__alloc", "p", "__alloc", binaryen.createType([i32]), i32);
        gen(m);
        const wasm = m.emitBinary();
        new WebAssembly.Module(wasm as BufferSource);
        const bodies = extractCodeSectionBodies(wasm);
        expect(bodies.length, `${label} sentinel body count`).toBe(1);
        return bodies[0]!;
    };

    const bA = compileWithOffset(200);
    const bB = compileWithOffset(300);
    expect(bA.length, `${label} sentinel body length`).toBe(bB.length);
    expect(bA, `${label} must contain 0 call relocations`).toEqual(bB);

    return { bodyLength: standaloneBodies[0]!.length };
}

interface DualRuntimeHarness {
    wasmBytes: Uint8Array;
    wasmModule: WebAssembly.Module;
    nativeExports: Record<string, unknown>;
    interpExports: Record<string, unknown>;
    allocString: (exports: Record<string, unknown>, s: string) => number;
    allocRawBytesAsString: (exports: Record<string, unknown>, bytes: Uint8Array) => number;
    readOptionTag: (exports: Record<string, unknown>, optPtr: number) => number;
    getHeapPtr: (exports: Record<string, unknown>) => number;
}

async function buildHarness(register: (mod: binaryen.Module) => void): Promise<DualRuntimeHarness> {
    const mod = new binaryen.Module();
    mod.setMemory(4, 128, "memory", []);
    mod.addGlobal("__heap_start", binaryen.i32, false, mod.i32.const(16));
    mod.addGlobal("__heap_ptr", binaryen.i32, true, mod.i32.const(16));
    emitAllocHelper(mod);
    mod.addFunctionExport("__alloc", "__alloc");
    mod.addFunction("__get_heap_ptr", binaryen.none, binaryen.i32, [], mod.global.get("__heap_ptr", binaryen.i32));
    mod.addFunctionExport("__get_heap_ptr", "__get_heap_ptr");

    register(mod);

    const wasmBytes = mod.emitBinary();
    const wasmModule = new WebAssembly.Module(wasmBytes as BufferSource);
    const nativeInst = await WebAssembly.instantiate(wasmModule, {});
    const interpInst = wasmInstantiate(wasmBytes, {}, { maxSteps: 50_000_000 });

    const allocRawBytesAsString = (exports: Record<string, unknown>, bytes: Uint8Array): number => {
        const alloc = exports.__alloc as (size: number) => number;
        const ptr = alloc(4 + bytes.length);
        const mem = exports.memory as { buffer: ArrayBuffer };
        new DataView(mem.buffer).setInt32(ptr, bytes.length, true);
        new Uint8Array(mem.buffer).set(bytes, ptr + 4);
        return ptr;
    };

    const allocString = (exports: Record<string, unknown>, s: string): number =>
        allocRawBytesAsString(exports, TEXT_ENCODER.encode(s));

    const readOptionTag = (exports: Record<string, unknown>, optPtr: number): number => {
        const mem = exports.memory as { buffer: ArrayBuffer };
        return new DataView(mem.buffer).getInt32(optPtr, true);
    };

    const getHeapPtr = (exports: Record<string, unknown>): number =>
        (exports.__get_heap_ptr as () => number)();

    return {
        wasmBytes,
        wasmModule,
        nativeExports: nativeInst.exports as Record<string, unknown>,
        interpExports: interpInst.instance.exports,
        allocString,
        allocRawBytesAsString,
        readOptionTag,
        getHeapPtr,
    };
}

// =============================================================================
// 1. Exports, Zero Imports, Zero Allocation & Stage 2 Leaf Sentinel Extraction
// =============================================================================

describe("Round 15 exports, zero imports, zero allocations, and Stage 2 sentinel extraction", () => {
    it("exports all 4 generators individually, in WASM_NATIVE_ROUND15_GENERATORS, and updates WASM_NATIVE_MATH_GENERATORS", () => {
        expect(WASM_NATIVE_ROUND15_GENERATORS).toBeInstanceOf(Map);
        expect([...WASM_NATIVE_ROUND15_GENERATORS.keys()]).toEqual([
            "float_exp",
            "float_log",
            "float_pow",
            "bytes_is_valid_base64",
        ]);
        expect(WASM_NATIVE_ROUND15_GENERATORS.get("float_exp")).toBe(generateFloatExp);
        expect(WASM_NATIVE_ROUND15_GENERATORS.get("float_log")).toBe(generateFloatLog);
        expect(WASM_NATIVE_ROUND15_GENERATORS.get("float_pow")).toBe(generateFloatPow);
        expect(WASM_NATIVE_ROUND15_GENERATORS.get("bytes_is_valid_base64")).toBe(generateBytesIsValidBase64);

        expect(WASM_NATIVE_MATH_GENERATORS.float_exp).toBe(generateFloatExp);
        expect(WASM_NATIVE_MATH_GENERATORS.float_log).toBe(generateFloatLog);
        expect(WASM_NATIVE_MATH_GENERATORS.float_pow).toBe(generateFloatPow);
    });

    it("emits ZERO WASM imports individually and combined", async () => {
        for (const [name, gen] of WASM_NATIVE_ROUND15_GENERATORS) {
            const mod = new binaryen.Module();
            mod.setMemory(1, 16, "memory");
            gen(mod);
            mod.addFunctionExport(name, name);
            const wasm = mod.emitBinary();
            const compiled = new WebAssembly.Module(wasm as BufferSource);
            expect(WebAssembly.Module.imports(compiled), `${name} imports`).toEqual([]);
        }

        const combined = new binaryen.Module();
        combined.setMemory(1, 16, "memory");
        for (const [name, gen] of WASM_NATIVE_ROUND15_GENERATORS) {
            gen(combined);
            combined.addFunctionExport(name, name);
        }
        const combinedCompiled = new WebAssembly.Module(combined.emitBinary() as BufferSource);
        expect(WebAssembly.Module.imports(combinedCompiled)).toEqual([]);
    });

    it("extracts all 4 leaf generators cleanly via Stage 2 sentinels (1 body, 0 calls, 0 __alloc)", () => {
        const sizes: Record<string, number> = {};
        for (const [name, gen] of WASM_NATIVE_ROUND15_GENERATORS) {
            const { bodyLength } = verifyLeafSentinelExtraction(name, gen);
            sizes[name] = bodyLength;
        }
        expect(sizes.float_exp!).toBeLessThan(600);
        expect(sizes.float_log!).toBeLessThan(700);
        expect(sizes.float_pow!).toBeLessThan(3500);
        expect(sizes.bytes_is_valid_base64!).toBeLessThan(300);
    });

    it("performs ZERO heap allocations across all 4 builtins on native + interpreter", async () => {
        const h = await buildHarness(mod => {
            for (const [name, gen] of WASM_NATIVE_ROUND15_GENERATORS) {
                gen(mod);
                mod.addFunctionExport(name, name);
            }
        });

        for (const [label, exp] of [
            ["native", h.nativeExports],
            ["interp", h.interpExports],
        ] as const) {
            const fExp = exp.float_exp as (x: number) => number;
            const fLog = exp.float_log as (x: number) => number;
            const fPow = exp.float_pow as (x: number, y: number) => number;
            const isValidB64 = exp.bytes_is_valid_base64 as (sPtr: number) => number;

            const sPtr = h.allocString(exp, "Zm9vYmFy");
            const heapBefore = h.getHeapPtr(exp);

            expect(fExp(1.5)).toBeCloseTo(Math.exp(1.5), 14);
            expect(fLog(2.5)).toBeCloseTo(Math.log(2.5), 14);
            expect(fPow(0.88, 12.0)).toBeCloseTo(Math.pow(0.88, 12.0), 14);
            expect(fPow(0.5, 7.0 / 21.0)).toBeCloseTo(Math.pow(0.5, 7.0 / 21.0), 14);
            expect(isValidB64(sPtr)).toBe(1);

            const heapAfter = h.getHeapPtr(exp);
            expect(heapAfter, `${label} heap pointer must not move`).toBe(heapBefore);
        }
    });
});

// =============================================================================
// 2. float_exp — IEEE-754 Special Cases, Subnormals & <= 2 ULP Accuracy
// =============================================================================

describe("float_exp (native WebAssembly + wasm-interpreter + Math.exp parity)", () => {
    it("matches IEEE-754 special cases and achieves <= 2 ULP across normal, subnormal, and boundary ranges", async () => {
        const h = await buildHarness(mod => {
            generateFloatExp(mod);
            mod.addFunctionExport("float_exp", "float_exp");
        });

        const nativeExp = h.nativeExports.float_exp as (x: number) => number;
        const interpExp = h.interpExports.float_exp as (x: number) => number;

        // Special cases
        const specials = [
            NaN,
            Infinity,
            -Infinity,
            0.0,
            -0.0,
            709.78271289338397, // largest finite x with finite exp(x)
            bitsToF64(f64ToBits(709.78271289338397) + 1n), // smallest x with +Inf
            710.0,
            1e100,
            -745.1332191019412, // smallest negative x with 0.0
            bitsToF64(f64ToBits(-745.1332191019412) - 1n), // subnormal 5e-324
            -746.0,
            -1e100,
        ];

        for (const x of specials) {
            const nVal = nativeExp(x);
            const iVal = interpExp(x);
            const ref = Math.exp(x);
            expect(sameFloat(nVal, iVal), `native vs interp exp(${x})`).toBe(true);
            if (!Number.isFinite(ref) || ref === 0 || x === 0) {
                expect(sameFloat(nVal, ref), `special exp(${x}): got=${nVal}, ref=${ref}`).toBe(true);
            } else {
                expect(ulpDistance(nVal, ref), `boundary exp(${x})`).toBeLessThanOrEqual(2n);
            }
        }

        // Dense sweep across normal + subnormal range [-745.2, 709.78]
        const inputs: number[] = [
            1e-17, -1e-17, 1e-12, -1e-12, 1e-6, -1e-6,
            0.001, -0.001, 0.34657359027997264, -0.34657359027997264,
            0.5, -0.5, 1.0, -1.0, Math.LN2, -Math.LN2, 2.0, -2.0, 10.0, -10.0,
            100.0, -100.0, 500.0, -500.0, 709.0, -708.3964185322641,
            -709.0, -720.0, -730.0, -740.0, -744.4400719213812, -745.0,
        ];
        for (let i = 0; i < 1500; i++) {
            inputs.push(-745.13 + (i / 1500) * 1454.9);
        }
        for (let d = -25; d <= 25; d++) {
            inputs.push(bitsToF64(f64ToBits(709.78271289338397) + BigInt(d)));
            inputs.push(bitsToF64(f64ToBits(-745.1332191019412) + BigInt(d)));
        }

        let maxUlp = 0n;
        for (const x of inputs) {
            const nVal = nativeExp(x);
            const iVal = interpExp(x);
            const ref = Math.exp(x);
            expect(sameFloat(nVal, iVal), `native vs interp exp(${x})`).toBe(true);
            const u = ulpDistance(nVal, ref);
            if (u > maxUlp) maxUlp = u;
            expect(u, `exp(${x}): got=${nVal}, ref=${ref}, ulp=${u}`).toBeLessThanOrEqual(2n);
        }
        expect(maxUlp).toBeLessThanOrEqual(2n);
    });
});

// =============================================================================
// 3. float_log — IEEE-754 Special Cases, Subnormals & <= 2 ULP Accuracy
// =============================================================================

describe("float_log (native WebAssembly + wasm-interpreter + Math.log parity)", () => {
    it("matches IEEE-754 special cases and achieves <= 2 ULP across subnormals, near-1, and full positive f64 range", async () => {
        const h = await buildHarness(mod => {
            generateFloatLog(mod);
            mod.addFunctionExport("float_log", "float_log");
        });

        const nativeLog = h.nativeExports.float_log as (x: number) => number;
        const interpLog = h.interpExports.float_log as (x: number) => number;

        // Special cases
        for (const x of [NaN, -Infinity, -1e300, -1.0, -1e-300, -Number.MIN_VALUE, 0.0, -0.0, 1.0, Infinity]) {
            const nVal = nativeLog(x);
            const iVal = interpLog(x);
            const ref = Math.log(x);
            expect(sameFloat(nVal, iVal), `native vs interp log(${x})`).toBe(true);
            expect(sameFloat(nVal, ref), `special log(${x}): got=${nVal}, ref=${ref}`).toBe(true);
        }

        const inputs: number[] = [
            Number.MIN_VALUE,
            bitsToF64(2n),
            bitsToF64(0x000fffffffffffffn), // largest subnormal
            bitsToF64(0x0010000000000000n), // smallest normal 2^-1022
            1e-320, 1e-310, 1e-308, 1e-300, 1e-100, 1e-10,
            0.25, 0.5, Math.SQRT1_2, 0.999999, 1 - 1e-12, 1 - 1e-15,
            1 + 1e-15, 1 + 1e-12, 1.000001, Math.SQRT2, 1.5, 2.0, Math.E, 10.0,
            1e10, 1e100, 1e300, Number.MAX_VALUE,
        ];
        for (let i = 0; i < 1500; i++) {
            const exp10 = -323 + (i / 1500) * 631;
            const v = Math.pow(10, exp10);
            if (v > 0 && Number.isFinite(v)) inputs.push(v);
        }
        for (let d = -30; d <= 30; d++) {
            if (d !== 0) inputs.push(bitsToF64(f64ToBits(1.0) + BigInt(d)));
            inputs.push(bitsToF64(f64ToBits(Math.SQRT2) + BigInt(d)));
        }

        let maxUlp = 0n;
        for (const x of inputs) {
            const nVal = nativeLog(x);
            const iVal = interpLog(x);
            const ref = Math.log(x);
            expect(sameFloat(nVal, iVal), `native vs interp log(${x})`).toBe(true);
            const u = ulpDistance(nVal, ref);
            if (u > maxUlp) maxUlp = u;
            expect(u, `log(${x}): got=${nVal}, ref=${ref}, ulp=${u}`).toBeLessThanOrEqual(2n);
        }
        expect(maxUlp).toBeLessThanOrEqual(2n);
    });
});

// =============================================================================
// 4. float_pow — Full ECMA-262 Matrix, Decay Formula & <= 4 ULP Accuracy
// =============================================================================

describe("float_pow (native WebAssembly + wasm-interpreter + Math.pow parity)", () => {
    it("matches ECMAScript Math.pow across the entire 21x21 special-case matrix", async () => {
        const h = await buildHarness(mod => {
            generateFloatPow(mod);
            mod.addFunctionExport("float_pow", "float_pow");
        });

        const nativePow = h.nativeExports.float_pow as (x: number, y: number) => number;
        const interpPow = h.interpExports.float_pow as (x: number, y: number) => number;

        const specials = [
            NaN, Infinity, -Infinity, 0.0, -0.0, 1.0, -1.0,
            0.5, -0.5, 2.0, -2.0, 3.0, -3.0, 1.5, -1.5,
            1025.0, -1075.0, 1e20, -1e20, Number.MAX_VALUE, Number.MIN_VALUE,
        ];

        for (const x of specials) {
            for (const y of specials) {
                const nVal = nativePow(x, y);
                const iVal = interpPow(x, y);
                const ref = Math.pow(x, y);
                expect(sameFloat(nVal, iVal), `native vs interp pow(${x}, ${y})`).toBe(true);
                if (!Number.isFinite(ref) || ref === 0 || Number.isNaN(ref)) {
                    expect(sameFloat(nVal, ref), `special pow(${x}, ${y}): got=${nVal}, ref=${ref}`).toBe(true);
                } else {
                    expect(ulpDistance(nVal, ref), `matrix pow(${x}, ${y}): got=${nVal}, ref=${ref}`).toBeLessThanOrEqual(4n);
                }
            }
        }
    });

    it("achieves <= 4 ULP on integer squaring, exponential decay 0.88^i * 0.5^(age/21.0), cancellation stress cases, and random sweep", async () => {
        const h = await buildHarness(mod => {
            generateFloatPow(mod);
            mod.addFunctionExport("float_pow", "float_pow");
        });

        const nativePow = h.nativeExports.float_pow as (x: number, y: number) => number;
        const interpPow = h.interpExports.float_pow as (x: number, y: number) => number;

        const pairs: [number, number][] = [
            // Exact binary powers & subnormal negatives
            [2, 0], [2, 1], [2, 10], [2, 53], [2, 1023], [2, -1], [2, -1022], [2, -1024], [2, -1074],
            [10, -310], [10, 308], [10, -308],
            // Integer exponentiation-by-squaring stress
            [0.88, 10], [0.88, 100], [0.88, 500], [0.88, 1000], [0.88, 1024], [0.88, -100],
            [-0.88, 101], [-0.88, 102], [-2.5, 7], [-2.5, -7], [-2.5, 8], [-2.5, -8],
            // Cancellation & large-exponent stress
            [1 + 1e-12, 1e12], [1 - 1e-12, 1e12], [1 + 1e-15, 1e15],
            [0.999999999999, 1e9], [1.0000001, 7000000000],
            [Math.SQRT2, 2000], [Math.SQRT2, -2000], [Math.SQRT2, 2046], [Math.SQRT2, -2148],
            [Math.E, 709], [Math.E, -744], [3, 0.5], [3, -0.5],
            [Number.MIN_VALUE, 0.5], [Number.MAX_VALUE, 0.5], [Number.MAX_VALUE, -0.5],
        ];

        // Exponential decay weights: 0.88^i and 0.5^(age / 21.0)
        for (let i = 0; i <= 60; i++) {
            pairs.push([0.88, i]);
            pairs.push([0.5, i / 21.0]);
            pairs.push([0.5, (i * 6) / 21.0]);
        }

        // Deterministic PRNG sweep
        let seed = 0x15_2026;
        const rnd = (): number => {
            seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
            return seed / 4294967296;
        };
        for (let i = 0; i < 600; i++) {
            const bx = Math.pow(10, (rnd() - 0.5) * 40);
            const by = (rnd() - 0.5) * 16;
            pairs.push([bx, by]);
        }
        for (let i = 0; i < 200; i++) {
            const bx = 1.0 + (rnd() - 0.5) * 1e-8;
            const by = (rnd() - 0.5) * 1e9;
            pairs.push([bx, by]);
        }

        let maxUlp = 0n;
        for (const [x, y] of pairs) {
            const nVal = nativePow(x, y);
            const iVal = interpPow(x, y);
            const ref = Math.pow(x, y);
            expect(sameFloat(nVal, iVal), `native vs interp pow(${x}, ${y})`).toBe(true);
            const u = ulpDistance(nVal, ref);
            if (u > maxUlp) maxUlp = u;
            expect(u, `pow(${x}, ${y}): got=${nVal}, ref=${ref}, ulp=${u}`).toBeLessThanOrEqual(4n);
        }
        expect(maxUlp).toBeLessThanOrEqual(4n);

        // Combined decay weight check: 0.88^i * 0.5^(age / 21.0)
        for (const [i, age] of [
            [0, 0],
            [1, 7],
            [5, 21],
            [12, 42.5],
            [30, 90],
            [60, 365],
        ] as const) {
            const got = nativePow(0.88, i) * nativePow(0.5, age / 21.0);
            const ref = Math.pow(0.88, i) * Math.pow(0.5, age / 21.0);
            expect(ulpDistance(got, ref), `decay(${i}, ${age})`).toBeLessThanOrEqual(4n);
        }
    });
});

// =============================================================================
// 5. bytes_is_valid_base64 — 100% Parity vs bytes_decode_base64 + 4 KB Speed
// =============================================================================

describe("bytes_is_valid_base64 (100% parity with bytes_decode_base64, dual-runtime, 4 KB throughput)", () => {
    it("matches isSome(bytes_decode_base64(s)) identically across all edge cases on native + interpreter", async () => {
        const h = await buildHarness(mod => {
            generateBytesIsValidBase64(mod);
            mod.addFunctionExport("bytes_is_valid_base64", "bytes_is_valid_base64");
            generateBytesDecodeBase64(mod);
            mod.addFunctionExport("bytes_decode_base64", "bytes_decode_base64");
            generateBytesEncodeBase64(mod);
            mod.addFunctionExport("bytes_encode_base64", "bytes_encode_base64");
        });

        // Synthesize valid 4 KB binary/WebP-header payloads (lengths 4094, 4095, 4096, 4097)
        const makeBinaryPayload = (len: number): string => {
            const raw = new Uint8Array(len);
            const header = TEXT_ENCODER.encode("RIFF\x00\x10\x00\x00WEBPVP8 ");
            raw.set(header, 0);
            for (let i = header.length; i < len; i++) {
                raw[i] = (i * 73 + 19) & 0xff;
            }
            return Buffer.from(raw).toString("base64");
        };

        const payload4k = makeBinaryPayload(4096);
        const cases: { label: string; input: string; expected: boolean }[] = [
            // Empty & RFC 4648 standard vectors
            { label: "empty", input: "", expected: true },
            { label: "rfc f", input: "Zg==", expected: true },
            { label: "rfc fo", input: "Zm8=", expected: true },
            { label: "rfc foo", input: "Zm9v", expected: true },
            { label: "rfc foob", input: "Zm9vYg==", expected: true },
            { label: "rfc fooba", input: "Zm9vYmE=", expected: true },
            { label: "rfc foobar", input: "Zm9vYmFy", expected: true },
            { label: "all alphabet chars", input: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/", expected: true },
            // Unpadded & ASCII whitespace (matching bytes_decode_base64)
            { label: "unpadded len 2", input: "Zg", expected: true },
            { label: "unpadded len 3", input: "Zm8", expected: true },
            { label: "whitespace only", input: "  \r\n\t ", expected: true },
            { label: "multiline MIME ws", input: "Zm9v\r\n YmFy\t", expected: true },
            { label: "space before pad", input: "Zg ==\n", expected: true },
            // Valid 4 KB payloads across all padding remainders (0, 1, 2)
            { label: "4094B payload (=)", input: makeBinaryPayload(4094), expected: true },
            { label: "4095B payload (none)", input: makeBinaryPayload(4095), expected: true },
            { label: "4096B payload (==)", input: payload4k, expected: true },
            { label: "4097B payload (=)", input: makeBinaryPayload(4097), expected: true },
            // Invalid length (dataCount % 4 === 1)
            { label: "len 1", input: "A", expected: false },
            { label: "len 5", input: "Zm9vA", expected: false },
            { label: "len 5 ABCDE", input: "ABCDE", expected: false },
            // Malformed padding
            { label: "single =", input: "=", expected: false },
            { label: "double ==", input: "==", expected: false },
            { label: "triple ===", input: "===", expected: false },
            { label: "quad ====", input: "====", expected: false },
            { label: "A===", input: "A===", expected: false },
            { label: "short pad Zg=", input: "Zg=", expected: false },
            { label: "extra pad Zm8==", input: "Zm8==", expected: false },
            { label: "trailing pad Zm9v=", input: "Zm9v=", expected: false },
            { label: "trailing pad Zm9v==", input: "Zm9v==", expected: false },
            { label: "embedded = Zg==Zm9v", input: "Zg==Zm9v", expected: false },
            { label: "embedded = Zm=v", input: "Zm=v", expected: false },
            { label: "embedded = A=AA", input: "A=AA", expected: false },
            { label: "embedded = AA=A", input: "AA=A", expected: false },
            // URL-safe base64 chars & punctuation
            { label: "url-safe - _", input: "Zm9v-_==", expected: false },
            { label: "url-safe -", input: "Zm9-", expected: false },
            { label: "url-safe _", input: "Zm9_", expected: false },
            { label: "bang", input: "Zm9v!", expected: false },
            { label: "dollar", input: "$===", expected: false },
            { label: "NUL byte", input: "Zm\x009v", expected: false },
            // Non-ASCII whitespace & control chars
            { label: "vtab \\x0b", input: "Zm9v\x0b", expected: false },
            { label: "ff \\x0c", input: "Zm9v\x0c", expected: false },
            { label: "NBSP", input: "Zm9v\u00a0", expected: false },
            // Non-ASCII UTF-8 & emojis
            { label: "latin1 e-acute", input: "é", expected: false },
            { label: "cjk", input: "日本語", expected: false },
            { label: "emoji", input: "😀", expected: false },
            { label: "valid + emoji", input: "Zm9v😀", expected: false },
            // Corrupted byte near end of 4 KB payload
            { label: "4KB corrupted tail", input: payload4k.slice(0, -4) + "Zm9!", expected: false },
        ];

        // Exhaustive check across all 128 ASCII characters embedded in "Zm9" + ch
        for (let code = 0; code < 128; code++) {
            const ch = String.fromCharCode(code);
            const isData =
                (code >= 65 && code <= 90) ||
                (code >= 97 && code <= 122) ||
                (code >= 48 && code <= 57) ||
                code === 43 ||
                code === 47;
            const isPad = code === 61;
            const isWs = code === 32 || code === 10 || code === 13 || code === 9;
            cases.push({
                label: `ascii 0x${code.toString(16)}`,
                input: "Zm9" + ch,
                expected: isData || isPad || isWs,
            });
        }

        for (const [runtime, exp] of [
            ["native", h.nativeExports],
            ["interp", h.interpExports],
        ] as const) {
            const isValid = exp.bytes_is_valid_base64 as (sPtr: number) => number;
            const decode = exp.bytes_decode_base64 as (sPtr: number) => number;

            for (const tc of cases) {
                const sPtr = h.allocString(exp, tc.input);
                const heapBefore = h.getHeapPtr(exp);
                const gotBool = isValid(sPtr);
                const heapAfter = h.getHeapPtr(exp);
                expect(heapAfter, `${runtime} ${tc.label} zero-alloc`).toBe(heapBefore);

                const decodeIsSome = h.readOptionTag(exp, decode(sPtr)) === 1;
                expect(gotBool === 1, `${runtime} ${tc.label}: validator vs expected`).toBe(tc.expected);
                expect(gotBool === 1, `${runtime} ${tc.label}: validator vs bytes_decode_base64`).toBe(decodeIsSome);
            }
        }

        // 4 KB throughput check on native WebAssembly (< 50 us CI-safe ceiling)
        const isValidNative = h.nativeExports.bytes_is_valid_base64 as (sPtr: number) => number;
        const p4kPtr = h.allocString(h.nativeExports, payload4k);
        // Warmup
        for (let i = 0; i < 200; i++) {
            expect(isValidNative(p4kPtr)).toBe(1);
        }
        const iters = 2000;
        const t0 = performance.now();
        let acc = 0;
        for (let i = 0; i < iters; i++) {
            acc += isValidNative(p4kPtr);
        }
        const elapsedUsPerCall = ((performance.now() - t0) * 1000) / iters;
        expect(acc).toBe(iters);
        expect(elapsedUsPerCall, `4 KB base64 validation latency ${elapsedUsPerCall.toFixed(2)} us`).toBeLessThan(50);
    });
});

// =============================================================================
// 6. End-to-End Edict Pipeline (check -> Stage 0 compile -> runDirect)
// =============================================================================

describe("Round 15 end-to-end Edict pipeline (check + Stage 0 compile + execute)", () => {
    it("compiles and executes float_exp, float_log, float_pow, and bytes_is_valid_base64 with 0 WASM imports", async () => {
        const lit = (id: string, value: number | string | boolean) => ({ kind: "literal", id, value });
        const idRef = (id: string, name: string) => ({ kind: "ident", id, name });
        const call = (id: string, fn: string, args: unknown[]) => ({
            kind: "call",
            id,
            fn: idRef(`${id}-fn`, fn),
            args,
        });
        const binop = (id: string, op: string, left: unknown, right: unknown) => ({
            kind: "binop",
            id,
            op,
            left,
            right,
        });
        const letBind = (id: string, name: string, value: unknown) => ({ kind: "let", id, name, value });

        // Computes:
        //   e1 = float_exp(1.0)
        //   l1 = float_log(e1)                         (~1.0)
        //   decay = float_pow(0.88, 5.0) * float_pow(0.5, 21.0 / 21.0)
        //   ok1 = bytes_is_valid_base64("Zm9vYmFy")    (true)
        //   ok2 = bytes_is_valid_base64("Zm9v!")       (false)
        // Returns 1 iff every numeric & boolean assertion holds.
        const ast = {
            kind: "module",
            id: "mod-r15-e2e",
            name: "r15_float_b64_e2e",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    id: "fn-main",
                    name: "main",
                    params: [],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        letBind("l-e1", "e1", call("c-exp", "float_exp", [lit("x-1", 1.0)])),
                        letBind("l-l1", "l1", call("c-log", "float_log", [idRef("r-e1", "e1")])),
                        letBind(
                            "l-decay",
                            "decay",
                            binop(
                                "b-mul",
                                "*",
                                call("c-pow1", "float_pow", [lit("p-base1", 0.88), lit("p-exp1", 5.0)]),
                                call("c-pow2", "float_pow", [lit("p-base2", 0.5), lit("p-exp2", 1.0)]),
                            ),
                        ),
                        letBind("l-ok1", "ok1", call("c-b64-1", "bytes_is_valid_base64", [lit("s-1", "Zm9vYmFy")])),
                        letBind("l-ok2", "ok2", call("c-b64-2", "bytes_is_valid_base64", [lit("s-2", "Zm9v!")])),
                        {
                            kind: "if",
                            id: "if-check",
                            condition: binop(
                                "b-all",
                                "and",
                                binop(
                                    "b-num",
                                    "and",
                                    binop(
                                        "b-log-ok",
                                        "and",
                                        binop("b-l1-lo", ">", idRef("r-l1a", "l1"), lit("n-lo", 0.999999999999)),
                                        binop("b-l1-hi", "<", idRef("r-l1b", "l1"), lit("n-hi", 1.000000000001)),
                                    ),
                                    binop(
                                        "b-dec-ok",
                                        "and",
                                        binop("b-d-lo", ">", idRef("r-da", "decay"), lit("d-lo", 0.263865)),
                                        binop("b-d-hi", "<", idRef("r-db", "decay"), lit("d-hi", 0.263867)),
                                    ),
                                ),
                                binop(
                                    "b-b64-ok",
                                    "and",
                                    idRef("r-ok1", "ok1"),
                                    { kind: "unop", id: "u-not", op: "not", operand: idRef("r-ok2", "ok2") },
                                ),
                            ),
                            then: [lit("ret-ok", 1)],
                            else: [lit("ret-fail", 0)],
                        },
                    ],
                },
            ],
        };

        const checked = await check(ast);
        expect(checked.ok, JSON.stringify(checked.errors)).toBe(true);

        const compiled = compile(checked.module!, { backend: "typescript" });
        expect(compiled.ok).toBe(true);
        if (!compiled.ok) throw new Error(compiled.errors.join(", "));

        const wasmModule = new WebAssembly.Module(compiled.wasm as BufferSource);
        expect(WebAssembly.Module.imports(wasmModule)).toEqual([]);

        const ran = await runDirect(compiled.wasm);
        expect(ran.exitCode).toBe(0);
        expect(ran.returnValue).toBe(1);

        // Stage 2 self-hosted WASM compiler produces identical zero-import behavior
        const stage2 = compile(checked.module!);
        expect(stage2.ok).toBe(true);
        if (!stage2.ok) throw new Error(stage2.errors.join(", "));
        const stage2Mod = new WebAssembly.Module(stage2.wasm as BufferSource);
        expect(WebAssembly.Module.imports(stage2Mod)).toEqual([]);
        const ranS2 = await runDirect(stage2.wasm);
        expect(ranS2.exitCode).toBe(0);
        expect(ranS2.returnValue).toBe(1);
    });
});

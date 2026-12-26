// =============================================================================
// WASM-Native Round 9 (p9-3 & p9-4):
//   - 9 Zero-Import Pure-WASM Binary Integer Readers on `Bytes`
//   - Compact AST `et` shorthand key for `ArrayType.element`
// =============================================================================

import { describe, it, expect } from "vitest";
import * as binaryen from "../../src/codegen/wasm-encoder.js";
import {
    generateBytesReadU32LeI64,
    generateBytesReadU16Be,
    generateBytesReadU32BeI64,
    generateBytesReadU64Le,
    generateBytesReadU64Be,
    generateBytesU16LeAt,
    generateBytesU32LeAt,
    generateBytesU16BeAt,
    generateBytesU32BeAt,
    WASM_NATIVE_ROUND9_BYTES_GENERATORS,
} from "../../src/codegen/wasm-runtime-builtins.js";
import { wasmInstantiate } from "../../src/codegen/wasm-interpreter.js";
import {
    KEY_MAP,
    compactAst,
    expandCompact,
    assignMissingIds,
} from "../../src/compact/expand.js";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import { runDirect } from "../../src/codegen/runner.js";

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

/** Extract WASM code-section function bodies (mirrors Stage 2 extraction). */
function extractCodeSectionBodies(wasm: Uint8Array): Uint8Array[] {
    let pos = 8; // skip magic + version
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

function encodeU32Leb(val: number): number[] {
    const out: number[] = [];
    let v = val >>> 0;
    do {
        let b = v & 0x7f;
        v >>>= 7;
        if (v !== 0) b |= 0x80;
        out.push(b);
    } while (v !== 0);
    return out;
}

/**
 * Verify Stage 2 sentinel extractability for a single-function generator:
 * Compiles `gen(mod)` twice with `__alloc` at distinct 2-byte LEB128 sentinel
 * indices (200 vs 300), verifies exactly 1 emitted function body, and asserts
 * that the two binaries differ ONLY at `0x10 <sentinelIdx>` call sites.
 */
function verifyStage2SentinelExtraction(
    label: string,
    gen: (mod: binaryen.Module) => void,
    expectedAllocCalls: number,
): { bodyLength: number; allocCalls: number } {
    const i32 = binaryen.i32;
    const compileWithOffset = (baseIdx: number): Uint8Array => {
        const m = new binaryen.Module();
        m.setMemory(1, 256, "memory");
        m.addGlobal("__heap_start", i32, false, m.i32.const(1024));
        m.addGlobal("__heap_ptr", i32, true, m.i32.const(1024));
        for (let i = 0; i < baseIdx; i++) {
            m.addFunctionImport(`__pad_${i}`, "p", `p${i}`, binaryen.none, binaryen.none);
        }
        m.addFunctionImport("__alloc", "p", "__alloc", binaryen.createType([i32]), i32);
        gen(m);
        const wasm = m.emitBinary();
        const compiled = new WebAssembly.Module(wasm as BufferSource);
        if (baseIdx === 0) {
            expect(
                WebAssembly.Module.imports(compiled).map(imp => imp.name),
                `${label} declared imports`,
            ).toEqual(["__alloc"]);
        }
        const bodies = extractCodeSectionBodies(wasm);
        expect(bodies.length, `${label} must emit exactly 1 function body`).toBe(1);
        return bodies[0]!;
    };

    compileWithOffset(0);
    const bA = compileWithOffset(200);
    const bB = compileWithOffset(300);
    expect(bA.length, `${label} sentinel body length`).toBe(bB.length);

    const seqA = [0x10, ...encodeU32Leb(200)];
    const seqB = [0x10, ...encodeU32Leb(300)];
    let allocCalls = 0;

    for (let i = 0; i < bA.length; ) {
        if (
            i + seqA.length <= bA.length &&
            seqA.every((byte, k) => bA[i + k] === byte) &&
            seqB.every((byte, k) => bB[i + k] === byte)
        ) {
            allocCalls++;
            i += seqA.length;
        } else {
            expect(bA[i], `${label} unexpected non-sentinel diff at byte ${i}`).toBe(bB[i]);
            i++;
        }
    }

    expect(allocCalls, `${label} __alloc call count`).toBe(expectedAllocCalls);
    return { bodyLength: bA.length, allocCalls };
}

interface DualRuntimeHarness {
    wasmBytes: Uint8Array;
    wasmModule: WebAssembly.Module;
    nativeExports: Record<string, unknown>;
    interpExports: Record<string, unknown>;
    allocBytes: (exports: Record<string, unknown>, data: Uint8Array) => number;
    readOptionI32: (exports: Record<string, unknown>, optPtr: number) => { tag: number; value: number };
    readOptionI64: (exports: Record<string, unknown>, optPtr: number) => { tag: number; value: bigint };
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

    const allocBytes = (exports: Record<string, unknown>, data: Uint8Array): number => {
        const alloc = exports.__alloc as (size: number) => number;
        const ptr = alloc(4 + data.length);
        const mem = exports.memory as { buffer: ArrayBuffer };
        new DataView(mem.buffer).setInt32(ptr, data.length, true);
        new Uint8Array(mem.buffer).set(data, ptr + 4);
        return ptr;
    };

    const readOptionI32 = (exports: Record<string, unknown>, optPtr: number): { tag: number; value: number } => {
        const mem = exports.memory as { buffer: ArrayBuffer };
        const dv = new DataView(mem.buffer);
        const tag = dv.getInt32(optPtr, true);
        const value = tag === 1 ? dv.getInt32(optPtr + 8, true) : 0;
        return { tag, value };
    };

    const readOptionI64 = (exports: Record<string, unknown>, optPtr: number): { tag: number; value: bigint } => {
        const mem = exports.memory as { buffer: ArrayBuffer };
        const dv = new DataView(mem.buffer);
        const tag = dv.getInt32(optPtr, true);
        const value = tag === 1 ? dv.getBigInt64(optPtr + 8, true) : 0n;
        return { tag, value };
    };

    return {
        wasmBytes,
        wasmModule,
        nativeExports: nativeInst.exports as Record<string, unknown>,
        interpExports: interpInst.instance.exports,
        allocBytes,
        readOptionI32,
        readOptionI64,
    };
}

// =============================================================================
// 1. Exports, Zero Imports & Stage 2 Sentinel Extraction
// =============================================================================

describe("Round 9 exports, zero imports, and Stage 2 sentinel extraction", () => {
    it("exports all 9 Bytes integer reader generators and WASM_NATIVE_ROUND9_BYTES_GENERATORS", () => {
        expect(WASM_NATIVE_ROUND9_BYTES_GENERATORS).toBeInstanceOf(Map);
        expect([...WASM_NATIVE_ROUND9_BYTES_GENERATORS.keys()]).toEqual([
            "bytes_read_u32_le_i64",
            "bytes_read_u16_be",
            "bytes_read_u32_be_i64",
            "bytes_read_u64_le",
            "bytes_read_u64_be",
            "bytes_u16_le_at",
            "bytes_u32_le_at",
            "bytes_u16_be_at",
            "bytes_u32_be_at",
        ]);
        expect(WASM_NATIVE_ROUND9_BYTES_GENERATORS.get("bytes_read_u32_le_i64")).toBe(generateBytesReadU32LeI64);
        expect(WASM_NATIVE_ROUND9_BYTES_GENERATORS.get("bytes_read_u16_be")).toBe(generateBytesReadU16Be);
        expect(WASM_NATIVE_ROUND9_BYTES_GENERATORS.get("bytes_read_u32_be_i64")).toBe(generateBytesReadU32BeI64);
        expect(WASM_NATIVE_ROUND9_BYTES_GENERATORS.get("bytes_read_u64_le")).toBe(generateBytesReadU64Le);
        expect(WASM_NATIVE_ROUND9_BYTES_GENERATORS.get("bytes_read_u64_be")).toBe(generateBytesReadU64Be);
        expect(WASM_NATIVE_ROUND9_BYTES_GENERATORS.get("bytes_u16_le_at")).toBe(generateBytesU16LeAt);
        expect(WASM_NATIVE_ROUND9_BYTES_GENERATORS.get("bytes_u32_le_at")).toBe(generateBytesU32LeAt);
        expect(WASM_NATIVE_ROUND9_BYTES_GENERATORS.get("bytes_u16_be_at")).toBe(generateBytesU16BeAt);
        expect(WASM_NATIVE_ROUND9_BYTES_GENERATORS.get("bytes_u32_be_at")).toBe(generateBytesU32BeAt);
    });

    it("emits ZERO WASM imports for all 9 builtins individually and combined", async () => {
        for (const [name, gen] of WASM_NATIVE_ROUND9_BYTES_GENERATORS) {
            const h = await buildHarness(mod => {
                gen(mod);
                mod.addFunctionExport(name, name);
            });
            expect(WebAssembly.Module.imports(h.wasmModule), `${name} must have 0 imports`).toEqual([]);
        }

        const combined = await buildHarness(mod => {
            for (const [name, gen] of WASM_NATIVE_ROUND9_BYTES_GENERATORS) {
                gen(mod);
                mod.addFunctionExport(name, name);
            }
        });
        expect(WebAssembly.Module.imports(combined.wasmModule)).toEqual([]);
    });

    it("extracts all 9 generators cleanly via Stage 2 sentinels (0 __alloc for *_at, __alloc-only for Option readers)", () => {
        // Group A: 5 Option-returning readers call ONLY __alloc (2 sites: Some + None)
        for (const [name, gen, maxBody] of [
            ["bytes_read_u32_le_i64", generateBytesReadU32LeI64, 160],
            ["bytes_read_u16_be", generateBytesReadU16Be, 180],
            ["bytes_read_u32_be_i64", generateBytesReadU32BeI64, 240],
            ["bytes_read_u64_le", generateBytesReadU64Le, 160],
            ["bytes_read_u64_be", generateBytesReadU64Be, 320],
        ] as const) {
            const res = verifyStage2SentinelExtraction(name, gen, 2);
            expect(res.bodyLength, `${name} body length`).toBeLessThan(maxBody);
        }

        // Group B: 4 *_at fast-scan readers have ZERO __alloc calls
        for (const [name, gen, maxBody] of [
            ["bytes_u16_le_at", generateBytesU16LeAt, 100],
            ["bytes_u32_le_at", generateBytesU32LeAt, 80],
            ["bytes_u16_be_at", generateBytesU16BeAt, 100],
            ["bytes_u32_be_at", generateBytesU32BeAt, 140],
        ] as const) {
            const res = verifyStage2SentinelExtraction(name, gen, 0);
            expect(res.bodyLength, `${name} body length`).toBeLessThan(maxBody);
        }
    });
});

// =============================================================================
// 2. Native WebAssembly + Pure-JS wasm-interpreter Parity Across All 9 Readers
// =============================================================================

describe("Round 9 pure-WASM Bytes integer readers (native + wasm-interpreter parity)", () => {
    it("reads unsigned 32-bit values cleanly as non-negative Int64 (0xFFFFFFFF, 0x80000000, 0x06054b50) for both LE and BE", async () => {
        const h = await buildHarness(mod => {
            for (const [name, gen] of WASM_NATIVE_ROUND9_BYTES_GENERATORS) {
                gen(mod);
                mod.addFunctionExport(name, name);
            }
        });

        // Buffer layout:
        // [0..3]:   FF FF FF FF  -> u32 LE = 4294967295n, u32 BE = 4294967295n
        // [4..7]:   00 00 00 80  -> u32 LE = 2147483648n, u32 BE = 128n
        // [8..11]:  80 00 00 00  -> u32 LE = 128n,        u32 BE = 2147483648n
        // [12..15]: 50 4b 05 06  -> u32 LE = 101010256n (0x06054b50), u32 BE = 1347093766n (0x504b0506)
        // [16..19]: 06 05 4b 50  -> u32 LE = 1347093766n, u32 BE = 101010256n (0x06054b50)
        // [20..23]: 00 00 00 00  -> u32 LE = 0n,          u32 BE = 0n
        // [24..25]: 12 34        -> u16 LE = 0x3412,      u16 BE = 0x1234
        // [26..27]: FF FF        -> u16 LE = 65535,       u16 BE = 65535
        // [28..29]: 80 00        -> u16 LE = 0x0080 (128), u16 BE = 0x8000 (32768)
        const buf = new Uint8Array([
            0xff, 0xff, 0xff, 0xff,
            0x00, 0x00, 0x00, 0x80,
            0x80, 0x00, 0x00, 0x00,
            0x50, 0x4b, 0x05, 0x06,
            0x06, 0x05, 0x4b, 0x50,
            0x00, 0x00, 0x00, 0x00,
            0x12, 0x34,
            0xff, 0xff,
            0x80, 0x00,
        ]);

        for (const [label, exp] of [
            ["native", h.nativeExports],
            ["interp", h.interpExports],
        ] as const) {
            const readU32LeI64 = exp.bytes_read_u32_le_i64 as (b: number, off: number) => number;
            const readU16Be = exp.bytes_read_u16_be as (b: number, off: number) => number;
            const readU32BeI64 = exp.bytes_read_u32_be_i64 as (b: number, off: number) => number;
            const u16LeAt = exp.bytes_u16_le_at as (b: number, off: number) => number;
            const u32LeAt = exp.bytes_u32_le_at as (b: number, off: number) => bigint;
            const u16BeAt = exp.bytes_u16_be_at as (b: number, off: number) => number;
            const u32BeAt = exp.bytes_u32_be_at as (b: number, off: number) => bigint;

            const bPtr = h.allocBytes(exp, buf);

            // u32 LE (Option<Int64> and *_at Int64)
            const u32LeCases: [number, bigint][] = [
                [0, 4294967295n],
                [1, 0x00ffffffn],
                [4, 2147483648n],
                [8, 128n],
                [12, 101010256n], // 0x06054b50
                [16, 0x504b0506n],
                [20, 0n],
                [26, 0x0080ffffn],
            ];
            for (const [off, expected] of u32LeCases) {
                expect(h.readOptionI64(exp, readU32LeI64(bPtr, off)), `${label} read_u32_le_i64@${off}`).toEqual({
                    tag: 1,
                    value: expected,
                });
                expect(u32LeAt(bPtr, off), `${label} u32_le_at@${off}`).toBe(expected);
            }

            // u32 BE (Option<Int64> and *_at Int64)
            const u32BeCases: [number, bigint][] = [
                [0, 4294967295n],
                [1, 0xffffff00n],
                [4, 128n],
                [8, 2147483648n],
                [12, 0x504b0506n],
                [16, 101010256n], // 0x06054b50
                [20, 0n],
                [26, 0xffff8000n],
            ];
            for (const [off, expected] of u32BeCases) {
                expect(h.readOptionI64(exp, readU32BeI64(bPtr, off)), `${label} read_u32_be_i64@${off}`).toEqual({
                    tag: 1,
                    value: expected,
                });
                expect(u32BeAt(bPtr, off), `${label} u32_be_at@${off}`).toBe(expected);
            }

            // u16 BE (Option<Int> and *_at Int) + u16 LE (*_at Int)
            expect(h.readOptionI32(exp, readU16Be(bPtr, 24)), `${label} read_u16_be@24`).toEqual({ tag: 1, value: 0x1234 });
            expect(h.readOptionI32(exp, readU16Be(bPtr, 25)), `${label} read_u16_be@25`).toEqual({ tag: 1, value: 0x34ff });
            expect(h.readOptionI32(exp, readU16Be(bPtr, 26)), `${label} read_u16_be@26`).toEqual({ tag: 1, value: 65535 });
            expect(h.readOptionI32(exp, readU16Be(bPtr, 28)), `${label} read_u16_be@28`).toEqual({ tag: 1, value: 32768 });

            expect(u16BeAt(bPtr, 24), `${label} u16_be_at@24`).toBe(0x1234);
            expect(u16BeAt(bPtr, 25), `${label} u16_be_at@25`).toBe(0x34ff);
            expect(u16BeAt(bPtr, 26), `${label} u16_be_at@26`).toBe(65535);
            expect(u16BeAt(bPtr, 28), `${label} u16_be_at@28`).toBe(32768);

            expect(u16LeAt(bPtr, 24), `${label} u16_le_at@24`).toBe(0x3412);
            expect(u16LeAt(bPtr, 25), `${label} u16_le_at@25`).toBe(0xff34);
            expect(u16LeAt(bPtr, 26), `${label} u16_le_at@26`).toBe(65535);
            expect(u16LeAt(bPtr, 28), `${label} u16_le_at@28`).toBe(128);
        }
    });

    it("reads full 64-bit u64_le and u64_be values (0n, 1n, 0x0102030405060708n, -1n, INT64_MAX, INT64_MIN, unaligned)", async () => {
        const h = await buildHarness(mod => {
            generateBytesReadU64Le(mod);
            mod.addFunctionExport("bytes_read_u64_le", "bytes_read_u64_le");
            generateBytesReadU64Be(mod);
            mod.addFunctionExport("bytes_read_u64_be", "bytes_read_u64_be");
        });

        // 8-byte blocks at aligned offsets + 1 unaligned check
        const buf = new Uint8Array([
            // [0..7]: 0n
            0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
            // [8..15]: LE = 1n, BE = 0x0100000000000000n
            0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
            // [16..23]: LE = 0x0100000000000000n, BE = 1n
            0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01,
            // [24..31]: LE = 0x0102030405060708n, BE = 0x0807060504030201n
            0x08, 0x07, 0x06, 0x05, 0x04, 0x03, 0x02, 0x01,
            // [32..39]: LE = 0x0807060504030201n, BE = 0x0102030405060708n
            0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08,
            // [40..47]: 0xFFFFFFFFFFFFFFFFn (-1n)
            0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
            // [48..55]: LE = INT64_MAX (0x7FFFFFFFFFFFFFFFn)
            0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x7f,
            // [56..63]: LE = INT64_MIN (-9223372036854775808n)
            0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x80,
            // [64..71]: BE = INT64_MAX (0x7FFFFFFFFFFFFFFFn)
            0x7f, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
            // [72..79]: BE = INT64_MIN (-9223372036854775808n)
            0x80, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        ]);

        for (const [label, exp] of [
            ["native", h.nativeExports],
            ["interp", h.interpExports],
        ] as const) {
            const readU64Le = exp.bytes_read_u64_le as (b: number, off: number) => number;
            const readU64Be = exp.bytes_read_u64_be as (b: number, off: number) => number;
            const bPtr = h.allocBytes(exp, buf);

            expect(h.readOptionI64(exp, readU64Le(bPtr, 0)), `${label} u64_le@0`).toEqual({ tag: 1, value: 0n });
            expect(h.readOptionI64(exp, readU64Be(bPtr, 0)), `${label} u64_be@0`).toEqual({ tag: 1, value: 0n });

            expect(h.readOptionI64(exp, readU64Le(bPtr, 8)), `${label} u64_le@8`).toEqual({ tag: 1, value: 1n });
            expect(h.readOptionI64(exp, readU64Be(bPtr, 16)), `${label} u64_be@16`).toEqual({ tag: 1, value: 1n });

            expect(h.readOptionI64(exp, readU64Le(bPtr, 24)), `${label} u64_le@24`).toEqual({
                tag: 1,
                value: 0x0102030405060708n,
            });
            expect(h.readOptionI64(exp, readU64Be(bPtr, 32)), `${label} u64_be@32`).toEqual({
                tag: 1,
                value: 0x0102030405060708n,
            });

            // Unaligned offset (offset = 25 spans [25..32]: 07 06 05 04 03 02 01 01)
            expect(h.readOptionI64(exp, readU64Le(bPtr, 25)), `${label} u64_le@25 unaligned`).toEqual({
                tag: 1,
                value: 0x0101020304050607n,
            });
            expect(h.readOptionI64(exp, readU64Be(bPtr, 25)), `${label} u64_be@25 unaligned`).toEqual({
                tag: 1,
                value: 0x0706050403020101n,
            });

            expect(h.readOptionI64(exp, readU64Le(bPtr, 40)), `${label} u64_le@40 -1n`).toEqual({ tag: 1, value: -1n });
            expect(h.readOptionI64(exp, readU64Be(bPtr, 40)), `${label} u64_be@40 -1n`).toEqual({ tag: 1, value: -1n });

            expect(h.readOptionI64(exp, readU64Le(bPtr, 48)), `${label} u64_le INT64_MAX`).toEqual({
                tag: 1,
                value: 9223372036854775807n,
            });
            expect(h.readOptionI64(exp, readU64Le(bPtr, 56)), `${label} u64_le INT64_MIN`).toEqual({
                tag: 1,
                value: -9223372036854775808n,
            });
            expect(h.readOptionI64(exp, readU64Be(bPtr, 64)), `${label} u64_be INT64_MAX`).toEqual({
                tag: 1,
                value: 9223372036854775807n,
            });
            expect(h.readOptionI64(exp, readU64Be(bPtr, 72)), `${label} u64_be INT64_MIN`).toEqual({
                tag: 1,
                value: -9223372036854775808n,
            });
        }
    });

    it("guards out-of-bounds and integer-overflow offsets (-2147483648, -1, len-width+1, len, 2147483647) across all 9 readers", async () => {
        const h = await buildHarness(mod => {
            for (const [name, gen] of WASM_NATIVE_ROUND9_BYTES_GENERATORS) {
                gen(mod);
                mod.addFunctionExport(name, name);
            }
        });

        for (const [label, exp] of [
            ["native", h.nativeExports],
            ["interp", h.interpExports],
        ] as const) {
            const readU32LeI64 = exp.bytes_read_u32_le_i64 as (b: number, off: number) => number;
            const readU16Be = exp.bytes_read_u16_be as (b: number, off: number) => number;
            const readU32BeI64 = exp.bytes_read_u32_be_i64 as (b: number, off: number) => number;
            const readU64Le = exp.bytes_read_u64_le as (b: number, off: number) => number;
            const readU64Be = exp.bytes_read_u64_be as (b: number, off: number) => number;
            const u16LeAt = exp.bytes_u16_le_at as (b: number, off: number) => number;
            const u32LeAt = exp.bytes_u32_le_at as (b: number, off: number) => bigint;
            const u16BeAt = exp.bytes_u16_be_at as (b: number, off: number) => number;
            const u32BeAt = exp.bytes_u32_be_at as (b: number, off: number) => bigint;

            const buf10 = h.allocBytes(exp, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]));
            const empty = h.allocBytes(exp, new Uint8Array(0));
            const len1 = h.allocBytes(exp, new Uint8Array([0xaa]));
            const len3 = h.allocBytes(exp, new Uint8Array([0xaa, 0xbb, 0xcc]));
            const len7 = h.allocBytes(exp, new Uint8Array([1, 2, 3, 4, 5, 6, 7]));

            // Width = 2 OOB offsets on len=10
            for (const badOff of [-2147483648, -1, 9, 10, 100, 2147483646, 2147483647]) {
                expect(h.readOptionI32(exp, readU16Be(buf10, badOff)).tag, `${label} read_u16_be@${badOff}`).toBe(0);
                expect(u16LeAt(buf10, badOff), `${label} u16_le_at@${badOff}`).toBe(-1);
                expect(u16BeAt(buf10, badOff), `${label} u16_be_at@${badOff}`).toBe(-1);
            }
            for (const shortBuf of [empty, len1]) {
                expect(h.readOptionI32(exp, readU16Be(shortBuf, 0)).tag, `${label} read_u16_be short`).toBe(0);
                expect(u16LeAt(shortBuf, 0), `${label} u16_le_at short`).toBe(-1);
                expect(u16BeAt(shortBuf, 0), `${label} u16_be_at short`).toBe(-1);
            }

            // Width = 4 OOB offsets on len=10
            for (const badOff of [-2147483648, -1, 7, 8, 9, 10, 100, 2147483645, 2147483647]) {
                expect(h.readOptionI64(exp, readU32LeI64(buf10, badOff)).tag, `${label} read_u32_le_i64@${badOff}`).toBe(0);
                expect(h.readOptionI64(exp, readU32BeI64(buf10, badOff)).tag, `${label} read_u32_be_i64@${badOff}`).toBe(0);
                expect(u32LeAt(buf10, badOff), `${label} u32_le_at@${badOff}`).toBe(-1n);
                expect(u32BeAt(buf10, badOff), `${label} u32_be_at@${badOff}`).toBe(-1n);
            }
            for (const shortBuf of [empty, len1, len3]) {
                expect(h.readOptionI64(exp, readU32LeI64(shortBuf, 0)).tag, `${label} read_u32_le_i64 short`).toBe(0);
                expect(h.readOptionI64(exp, readU32BeI64(shortBuf, 0)).tag, `${label} read_u32_be_i64 short`).toBe(0);
                expect(u32LeAt(shortBuf, 0), `${label} u32_le_at short`).toBe(-1n);
                expect(u32BeAt(shortBuf, 0), `${label} u32_be_at short`).toBe(-1n);
            }

            // Width = 8 OOB offsets on len=10
            for (const badOff of [-2147483648, -1, 3, 4, 9, 10, 100, 2147483640, 2147483647]) {
                expect(h.readOptionI64(exp, readU64Le(buf10, badOff)).tag, `${label} read_u64_le@${badOff}`).toBe(0);
                expect(h.readOptionI64(exp, readU64Be(buf10, badOff)).tag, `${label} read_u64_be@${badOff}`).toBe(0);
            }
            for (const shortBuf of [empty, len1, len3, len7]) {
                expect(h.readOptionI64(exp, readU64Le(shortBuf, 0)).tag, `${label} read_u64_le short`).toBe(0);
                expect(h.readOptionI64(exp, readU64Be(shortBuf, 0)).tag, `${label} read_u64_be short`).toBe(0);
            }
        }
    });

    it("Zero-allocation proof: 65,000 iterations of all 4 *_at readers on a 65 KB buffer advance __get_heap_ptr() by 0 bytes", async () => {
        const h = await buildHarness(mod => {
            generateBytesU16LeAt(mod);
            mod.addFunctionExport("bytes_u16_le_at", "bytes_u16_le_at");
            generateBytesU32LeAt(mod);
            mod.addFunctionExport("bytes_u32_le_at", "bytes_u32_le_at");
            generateBytesU16BeAt(mod);
            mod.addFunctionExport("bytes_u16_be_at", "bytes_u16_be_at");
            generateBytesU32BeAt(mod);
            mod.addFunctionExport("bytes_u32_be_at", "bytes_u32_be_at");
        });

        // 65,536-byte buffer with recognizable 4-byte signature near the end
        const bigBuf = new Uint8Array(65536);
        for (let i = 0; i < bigBuf.length; i++) {
            bigBuf[i] = (i * 31 + 7) & 0xff;
        }
        // Place 0x06054b50 LE at offset 64990 and 0xFFFFFFFF at offset 64994
        bigBuf.set([0x50, 0x4b, 0x05, 0x06, 0xff, 0xff, 0xff, 0xff], 64990);

        for (const [label, exp] of [
            ["native", h.nativeExports],
            ["interp", h.interpExports],
        ] as const) {
            const getHeapPtr = exp.__get_heap_ptr as () => number;
            const u16LeAt = exp.bytes_u16_le_at as (b: number, off: number) => number;
            const u32LeAt = exp.bytes_u32_le_at as (b: number, off: number) => bigint;
            const u16BeAt = exp.bytes_u16_be_at as (b: number, off: number) => number;
            const u32BeAt = exp.bytes_u32_be_at as (b: number, off: number) => bigint;

            const bPtr = h.allocBytes(exp, bigBuf);
            const heapBefore = getHeapPtr();

            let foundSigAt = -1;
            let foundMaxU32At = -1;
            let u16LeSum = 0;
            let u16BeSum = 0;
            let u32BeHits = 0;

            for (let i = 0; i < 65000; i++) {
                const v32Le = u32LeAt(bPtr, i);
                if (v32Le === 0x06054b50n) foundSigAt = i;
                if (v32Le === 4294967295n) foundMaxU32At = i;
                u16LeSum = (u16LeSum + u16LeAt(bPtr, i)) | 0;
                u16BeSum = (u16BeSum + u16BeAt(bPtr, i)) | 0;
                if (u32BeAt(bPtr, i) === 4294967295n) u32BeHits++;
            }

            // Also hit OOB path
            expect(u32LeAt(bPtr, 65533)).toBe(-1n);
            expect(u32BeAt(bPtr, 65533)).toBe(-1n);
            expect(u16LeAt(bPtr, 65535)).toBe(-1);
            expect(u16BeAt(bPtr, 65535)).toBe(-1);

            const heapAfter = getHeapPtr();
            expect(heapAfter - heapBefore, `${label} heap delta after 65,000x4 *_at reads`).toBe(0);
            expect(foundSigAt, `${label} signature scan offset`).toBe(64990);
            expect(foundMaxU32At, `${label} 0xFFFFFFFF scan offset`).toBe(64994);
            expect(u32BeHits, `${label} 0xFFFFFFFF BE hits`).toBeGreaterThanOrEqual(1);
            expect(u16LeSum, `${label} non-trivial u16LeSum`).not.toBe(0);
            expect(u16BeSum, `${label} non-trivial u16BeSum`).not.toBe(0);
        }
    });
});

// =============================================================================
// 3. Full Edict Compiler End-to-End Integration for All 9 Readers
// =============================================================================

describe("Full Edict AST compilation & execution using all 9 Round 9 Bytes readers", () => {
    it("type-checks, compiles to zero-import WASM, and runs an Edict program exercising all 9 readers", async () => {
        const ast = {
            k: "mod",
            n: "r9_bytes_readers_e2e",
            ds: [
                {
                    k: "fn",
                    n: "main",
                    fx: ["pure"],
                    rt: { k: "b", n: "Int" },
                    b: [
                        // 8-byte buffer: [0x50, 0x4b, 0x05, 0x06, 0xff, 0xff, 0xff, 0xff]
                        {
                            k: "let",
                            n: "b",
                            v: {
                                k: "c",
                                fn: { k: "id", n: "bytes_from_array" },
                                as: [
                                    {
                                        k: "arr",
                                        es: [
                                            { k: "lit", v: 0x50 },
                                            { k: "lit", v: 0x4b },
                                            { k: "lit", v: 0x05 },
                                            { k: "lit", v: 0x06 },
                                            { k: "lit", v: 0xff },
                                            { k: "lit", v: 0xff },
                                            { k: "lit", v: 0xff },
                                            { k: "lit", v: 0xff },
                                        ],
                                    },
                                ],
                            },
                        },
                        // 1. bytes_read_u32_le_i64(b, 4) -> Some(4294967295n)
                        {
                            k: "let",
                            n: "rU32Le",
                            v: {
                                k: "m",
                                tg: { k: "c", fn: { k: "id", n: "bytes_read_u32_le_i64" }, as: [{ k: "id", n: "b" }, { k: "lit", v: 4 }] },
                                am: [
                                    { pt: { k: "ct", n: "Some", fs: [{ k: "bd", n: "v" }] }, b: [{ k: "id", n: "v" }] },
                                    { pt: { k: "ct", n: "None", fs: [] }, b: [{ k: "c", fn: { k: "id", n: "intToInt64" }, as: [{ k: "lit", v: 0 }] }] },
                                ],
                            },
                        },
                        // 2. bytes_read_u16_be(b, 0) -> Some(0x504b = 20555)
                        {
                            k: "let",
                            n: "rU16Be",
                            v: {
                                k: "m",
                                tg: { k: "c", fn: { k: "id", n: "bytes_read_u16_be" }, as: [{ k: "id", n: "b" }, { k: "lit", v: 0 }] },
                                am: [
                                    { pt: { k: "ct", n: "Some", fs: [{ k: "bd", n: "v" }] }, b: [{ k: "id", n: "v" }] },
                                    { pt: { k: "ct", n: "None", fs: [] }, b: [{ k: "lit", v: 0 }] },
                                ],
                            },
                        },
                        // 3. bytes_read_u32_be_i64(b, 4) -> Some(4294967295n)
                        {
                            k: "let",
                            n: "rU32Be",
                            v: {
                                k: "m",
                                tg: { k: "c", fn: { k: "id", n: "bytes_read_u32_be_i64" }, as: [{ k: "id", n: "b" }, { k: "lit", v: 4 }] },
                                am: [
                                    { pt: { k: "ct", n: "Some", fs: [{ k: "bd", n: "v" }] }, b: [{ k: "id", n: "v" }] },
                                    { pt: { k: "ct", n: "None", fs: [] }, b: [{ k: "c", fn: { k: "id", n: "intToInt64" }, as: [{ k: "lit", v: 0 }] }] },
                                ],
                            },
                        },
                        // 4. bytes_read_u64_le(b, 0) -> Some(...)
                        {
                            k: "let",
                            n: "rU64Le",
                            v: {
                                k: "m",
                                tg: { k: "c", fn: { k: "id", n: "bytes_read_u64_le" }, as: [{ k: "id", n: "b" }, { k: "lit", v: 0 }] },
                                am: [
                                    { pt: { k: "ct", n: "Some", fs: [{ k: "bd", n: "v" }] }, b: [{ k: "id", n: "v" }] },
                                    { pt: { k: "ct", n: "None", fs: [] }, b: [{ k: "c", fn: { k: "id", n: "intToInt64" }, as: [{ k: "lit", v: 0 }] }] },
                                ],
                            },
                        },
                        // 5. bytes_read_u64_be(b, 0) -> Some(...)
                        {
                            k: "let",
                            n: "rU64Be",
                            v: {
                                k: "m",
                                tg: { k: "c", fn: { k: "id", n: "bytes_read_u64_be" }, as: [{ k: "id", n: "b" }, { k: "lit", v: 0 }] },
                                am: [
                                    { pt: { k: "ct", n: "Some", fs: [{ k: "bd", n: "v" }] }, b: [{ k: "id", n: "v" }] },
                                    { pt: { k: "ct", n: "None", fs: [] }, b: [{ k: "c", fn: { k: "id", n: "intToInt64" }, as: [{ k: "lit", v: 0 }] }] },
                                ],
                            },
                        },
                        // 6-9. *_at readers (in-bounds & OOB)
                        { k: "let", n: "a16Le", v: { k: "c", fn: { k: "id", n: "bytes_u16_le_at" }, as: [{ k: "id", n: "b" }, { k: "lit", v: 0 }] } },
                        { k: "let", n: "a32Le", v: { k: "c", fn: { k: "id", n: "bytes_u32_le_at" }, as: [{ k: "id", n: "b" }, { k: "lit", v: 0 }] } },
                        { k: "let", n: "a16Be", v: { k: "c", fn: { k: "id", n: "bytes_u16_be_at" }, as: [{ k: "id", n: "b" }, { k: "lit", v: 4 }] } },
                        { k: "let", n: "a32Be", v: { k: "c", fn: { k: "id", n: "bytes_u32_be_at" }, as: [{ k: "id", n: "b" }, { k: "lit", v: 4 }] } },
                        { k: "let", n: "oob32", v: { k: "c", fn: { k: "id", n: "bytes_u32_le_at" }, as: [{ k: "id", n: "b" }, { k: "lit", v: 2147483647 }] } },
                        {
                            k: "if",
                            cd: {
                                k: "bin",
                                op: "and",
                                l: {
                                    k: "bin",
                                    op: "and",
                                    l: {
                                        k: "bin",
                                        op: "==",
                                        l: { k: "c", fn: { k: "id", n: "int64ToString" }, as: [{ k: "id", n: "rU32Le" }] },
                                        r: { k: "lit", v: "4294967295" },
                                    },
                                    r: {
                                        k: "bin",
                                        op: "==",
                                        l: { k: "c", fn: { k: "id", n: "int64ToString" }, as: [{ k: "id", n: "rU32Be" }] },
                                        r: { k: "lit", v: "4294967295" },
                                    },
                                },
                                r: {
                                    k: "bin",
                                    op: "and",
                                    l: {
                                        k: "bin",
                                        op: "and",
                                        l: { k: "bin", op: "==", l: { k: "id", n: "rU16Be" }, r: { k: "lit", v: 0x504b } },
                                        r: {
                                            k: "bin",
                                            op: "and",
                                            l: { k: "bin", op: "==", l: { k: "id", n: "a16Le" }, r: { k: "lit", v: 0x4b50 } },
                                            r: { k: "bin", op: "==", l: { k: "id", n: "a16Be" }, r: { k: "lit", v: 65535 } },
                                        },
                                    },
                                    r: {
                                        k: "bin",
                                        op: "and",
                                        l: {
                                            k: "bin",
                                            op: "and",
                                            l: {
                                                k: "bin",
                                                op: "==",
                                                l: { k: "c", fn: { k: "id", n: "int64ToString" }, as: [{ k: "id", n: "a32Le" }] },
                                                r: { k: "lit", v: "101010256" },
                                            },
                                            r: {
                                                k: "bin",
                                                op: "==",
                                                l: { k: "c", fn: { k: "id", n: "int64ToString" }, as: [{ k: "id", n: "a32Be" }] },
                                                r: { k: "lit", v: "4294967295" },
                                            },
                                        },
                                        r: {
                                            k: "bin",
                                            op: "and",
                                            l: {
                                                k: "bin",
                                                op: "==",
                                                l: { k: "c", fn: { k: "id", n: "int64ToString" }, as: [{ k: "id", n: "oob32" }] },
                                                r: { k: "lit", v: "-1" },
                                            },
                                            r: {
                                                k: "bin",
                                                op: "and",
                                                // [0x50, 0x4b, 0x05, 0x06, 0xff, 0xff, 0xff, 0xff] LE = -4193957040 (0xffffffff06054b50)
                                                l: {
                                                    k: "bin",
                                                    op: "==",
                                                    l: { k: "c", fn: { k: "id", n: "int64ToString" }, as: [{ k: "id", n: "rU64Le" }] },
                                                    r: { k: "lit", v: "-4193957040" },
                                                },
                                                // [0x50, 0x4b, 0x05, 0x06, 0xff, 0xff, 0xff, 0xff] BE = 0x504b0506ffffffff = 5785723673910444031
                                                r: {
                                                    k: "bin",
                                                    op: "==",
                                                    l: { k: "c", fn: { k: "id", n: "int64ToString" }, as: [{ k: "id", n: "rU64Be" }] },
                                                    r: { k: "lit", v: "5785723673910444031" },
                                                },
                                            },
                                        },
                                    },
                                },
                            },
                            th: [{ k: "lit", v: 1 }],
                            el: [{ k: "lit", v: 0 }],
                        },
                    ],
                },
            ],
        };

        const checked = await check(ast);
        expect(checked.ok, JSON.stringify(checked.errors)).toBe(true);
        const compiled = compile(checked.module!);
        expect(compiled.ok).toBe(true);
        if (!compiled.ok) throw new Error(compiled.errors.join(", "));

        const wasmMod = new WebAssembly.Module(compiled.wasm as BufferSource);
        expect(WebAssembly.Module.imports(wasmMod)).toEqual([]);

        const ran = await runDirect(compiled.wasm);
        expect(ran.exitCode).toBe(0);
        expect(ran.returnValue).toBe(1);
    });
});

// =============================================================================
// 4. Compact AST `et` Shorthand Key for `ArrayType.element` (p9-4)
// =============================================================================

describe("Compact AST `et` shorthand key for ArrayType.element", () => {
    it("registers et -> element in KEY_MAP without collisions", () => {
        expect(KEY_MAP.et).toBe("element");
        expect(KEY_MAP.es).toBe("elements");
        expect(KEY_MAP.el).toBe("else");
    });

    it("expands { k: 'arr', et: ... } and { k: 'array', et: ... } to ArrayType with no injected id", () => {
        expect(expandCompact({ k: "arr", et: { k: "basic", n: "Int" } })).toEqual({
            kind: "array",
            element: { kind: "basic", name: "Int" },
        });
        expect(expandCompact({ k: "arr", et: { k: "b", n: "Int" } })).toEqual({
            kind: "array",
            element: { kind: "basic", name: "Int" },
        });
        expect(expandCompact({ k: "array", et: { k: "basic", n: "Bytes" } })).toEqual({
            kind: "array",
            element: { kind: "basic", name: "Bytes" },
        });
        // Legacy full field name `element` continues working identically
        expect(expandCompact({ k: "arr", element: { k: "b", n: "String" } })).toEqual({
            kind: "array",
            element: { kind: "basic", name: "String" },
        });
    });

    it("compacts ArrayType using `et` and round-trips identically through expandCompact", () => {
        const canonical = { kind: "array", element: { kind: "basic", name: "Int" } };
        const compacted = compactAst(canonical);
        expect(compacted).toEqual({ k: "arr", et: { k: "b", n: "Int" } });
        expect(expandCompact(compacted)).toEqual(canonical);

        // Idempotent when called again on compact form (both `et` and legacy `element`)
        expect(compactAst(compacted)).toEqual(compacted);
        expect(compactAst({ k: "arr", element: { k: "b", n: "Int" } })).toEqual(compacted);
    });

    it("handles nested Array<Array<Bytes>> without injecting any spurious ids", () => {
        const compactNested = {
            k: "arr",
            et: { k: "arr", et: { k: "b", n: "Bytes" } },
        };
        const expectedCanonical = {
            kind: "array",
            element: {
                kind: "array",
                element: { kind: "basic", name: "Bytes" },
            },
        };
        const expanded = expandCompact(compactNested);
        expect(expanded).toEqual(expectedCanonical);
        expect(compactAst(expanded)).toEqual(compactNested);
        expect(assignMissingIds(compactNested)).toEqual(compactNested);
    });

    it("disambiguates ArrayType (et / element, no id) from ArrayExpr (es / elements, gets id) inside a full module", async () => {
        const compactMod = {
            k: "mod",
            n: "compact_et_demo",
            ds: [
                {
                    k: "fn",
                    n: "count_nested",
                    ps: [
                        { n: "chunks", t: { k: "arr", et: { k: "arr", et: { k: "b", n: "Bytes" } } } },
                        { n: "legacy", t: { k: "arr", element: { k: "b", n: "Int" } } },
                    ],
                    fx: ["pure"],
                    rt: { k: "arr", et: { k: "b", n: "Int" } },
                    b: [
                        {
                            k: "arr",
                            es: [
                                { k: "c", fn: { k: "id", n: "array_length" }, as: [{ k: "id", n: "chunks" }] },
                                { k: "c", fn: { k: "id", n: "array_length" }, as: [{ k: "id", n: "legacy" }] },
                            ],
                        },
                    ],
                },
                {
                    k: "fn",
                    n: "main",
                    fx: ["pure"],
                    rt: { k: "b", n: "Int" },
                    b: [
                        {
                            k: "let",
                            n: "res",
                            v: {
                                k: "c",
                                fn: { k: "id", n: "count_nested" },
                                as: [
                                    {
                                        k: "arr",
                                        es: [
                                            {
                                                k: "arr",
                                                es: [{ k: "c", fn: { k: "id", n: "bytes_empty" }, as: [] }],
                                            },
                                        ],
                                    },
                                    { k: "arr", es: [{ k: "lit", v: 10 }, { k: "lit", v: 20 }] },
                                ],
                            },
                        },
                        { k: "c", fn: { k: "id", n: "array_length" }, as: [{ k: "id", n: "res" }] },
                    ],
                },
            ],
        };

        const expanded = expandCompact(compactMod) as Record<string, unknown>;
        const defs = expanded.definitions as Record<string, unknown>[];
        const fnCount = defs[0]!;
        const params = fnCount.params as Record<string, unknown>[];
        const p0Type = params[0]!.type as Record<string, unknown>;
        const p0Inner = p0Type.element as Record<string, unknown>;
        const p1Type = params[1]!.type as Record<string, unknown>;
        const retType = fnCount.returnType as Record<string, unknown>;
        const bodyArr = (fnCount.body as Record<string, unknown>[])[0]!;

        // ArrayTypes never receive an id
        expect(p0Type.id).toBeUndefined();
        expect(p0Inner.id).toBeUndefined();
        expect(p1Type.id).toBeUndefined();
        expect(retType.id).toBeUndefined();
        // ArrayExpr ALWAYS receives an id
        expect(typeof bodyArr.id).toBe("string");

        // Round-trips through compactAst using `et` for every ArrayType and `es` for every ArrayExpr
        const recompacted = compactAst(expanded) as Record<string, unknown>;
        const rcDefs = recompacted.ds as Record<string, unknown>[];
        const rcFn = rcDefs[0]!;
        const rcParams = rcFn.ps as Record<string, unknown>[];
        expect(rcParams[0]!.t).toEqual({ k: "arr", et: { k: "arr", et: { k: "b", n: "Bytes" } } });
        expect(rcParams[1]!.t).toEqual({ k: "arr", et: { k: "b", n: "Int" } });
        expect(rcFn.rt).toEqual({ k: "arr", et: { k: "b", n: "Int" } });
        expect(((rcFn.b as Record<string, unknown>[])[0]!).es).toBeDefined();
        expect(((rcFn.b as Record<string, unknown>[])[0]!).et).toBeUndefined();

        // Full compiler pipeline check + compile + execute
        const checked = await check(compactMod);
        expect(checked.ok, JSON.stringify(checked.errors)).toBe(true);
        const compiled = compile(checked.module!);
        expect(compiled.ok).toBe(true);
        if (!compiled.ok) throw new Error(compiled.errors.join(", "));
        const ran = await runDirect(compiled.wasm);
        expect(ran.exitCode).toBe(0);
        expect(ran.returnValue).toBe(2);
    });
});

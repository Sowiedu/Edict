// =============================================================================
// WASM v128 SIMD (0x7B valtype + 0xFD prefix) Tooling Tests
// =============================================================================
// End-to-end verification across all 3 WASM binary tooling layers:
//   1. Pure-Edict WAT disassembler (`bootstrap/wat-disassembler.edict.json` ->
//      `dist/wat-disassembler.wasm` via `disassembleWasmToWat`), including
//      round-trip validation through `wasm-tools parse` + `wasm-tools validate`.
//   2. Static WASI WASM linker (`src/codegen/wasi-wasm-linker.ts`), verifying
//      exact function-index remapping across functions containing all `0xFD`
//      immediate layouts followed by `call` + `if/else`, validated via
//      `wasm-tools validate` and executed live under `wasmtime`.
//   3. Pure-JS WASM interpreter (`src/codegen/wasm-interpreter.ts`), verifying
//      bit-for-bit execution parity against native V8 `WebAssembly.Instance`
//      across every Stage 2 SIMD kernel and edge case.

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import { disassembleWasmToWat } from "../../src/codegen/wasm-disassembler.js";
import { wasmInstantiate } from "../../src/codegen/wasm-interpreter.js";
import { inspectUserWasm, linkWasiAdapter } from "../../src/codegen/wasi-wasm-linker.js";

// =============================================================================
// Binary Encoding Helpers (Hand-Encoded Spec-Compliant WASM Modules)
// =============================================================================

const I32 = 0x7F;
const I64 = 0x7E;
const F32 = 0x7D;
const F64 = 0x7C;
const V128 = 0x7B;
const VOID = 0x40;

function uleb(v: number): number[] {
    const out: number[] = [];
    let x = v >>> 0;
    do {
        let b = x & 0x7F;
        x >>>= 7;
        if (x !== 0) b |= 0x80;
        out.push(b);
    } while (x !== 0);
    return out;
}

function sleb(v: number): number[] {
    let x = v | 0;
    const out: number[] = [];
    while (true) {
        const b = x & 0x7F;
        x >>= 7;
        if ((x === 0 && (b & 0x40) === 0) || (x === -1 && (b & 0x40) !== 0)) {
            out.push(b);
            break;
        }
        out.push(b | 0x80);
    }
    return out;
}

function sleb64(v: bigint): number[] {
    let x = BigInt.asIntN(64, v);
    const out: number[] = [];
    while (true) {
        const b = Number(x & 0x7Fn);
        x >>= 7n;
        if ((x === 0n && (b & 0x40) === 0) || (x === -1n && (b & 0x40) !== 0)) {
            out.push(b);
            break;
        }
        out.push(b | 0x80);
    }
    return out;
}

function strBytes(s: string): number[] {
    const raw = Array.from(new TextEncoder().encode(s));
    return [...uleb(raw.length), ...raw];
}

function f32Bytes(v: number): number[] {
    const buf = new ArrayBuffer(4);
    new DataView(buf).setFloat32(0, v, true);
    return Array.from(new Uint8Array(buf));
}

function f64Bytes(v: number): number[] {
    const buf = new ArrayBuffer(8);
    new DataView(buf).setFloat64(0, v, true);
    return Array.from(new Uint8Array(buf));
}

function i32x4Bytes(a: number, b: number, c: number, d: number): number[] {
    const buf = new ArrayBuffer(16);
    const dv = new DataView(buf);
    dv.setInt32(0, a, true);
    dv.setInt32(4, b, true);
    dv.setInt32(8, c, true);
    dv.setInt32(12, d, true);
    return Array.from(new Uint8Array(buf));
}

function section(id: number, payload: number[]): number[] {
    return [id, ...uleb(payload.length), ...payload];
}

function funcType(params: number[], results: number[]): number[] {
    return [0x60, ...uleb(params.length), ...params, ...uleb(results.length), ...results];
}

function funcBody(locals: Array<[number, number]>, instrs: number[]): number[] {
    const body = [
        ...uleb(locals.length),
        ...locals.flatMap(([count, valtype]) => [...uleb(count), valtype]),
        ...instrs,
        0x0B, // end
    ];
    return [...uleb(body.length), ...body];
}

function fd(subOp: number, ...imms: number[]): number[] {
    return [0xFD, ...uleb(subOp), ...imms];
}

function i32Const(n: number): number[] {
    return [0x41, ...sleb(n)];
}

function i64Const(n: bigint): number[] {
    return [0x42, ...sleb64(n)];
}

function f32Const(n: number): number[] {
    return [0x43, ...f32Bytes(n)];
}

function f64Const(n: number): number[] {
    return [0x44, ...f64Bytes(n)];
}

function buildModule(sections: number[][]): Uint8Array {
    return new Uint8Array([
        0x00, 0x61, 0x73, 0x6D, 0x01, 0x00, 0x00, 0x00,
        ...sections.flat(),
    ]);
}

function hasTool(cmd: string): boolean {
    try {
        execFileSync(cmd, ["--version"], { stdio: "ignore" });
        return true;
    } catch {
        return false;
    }
}

const hasWasmTools = hasTool("wasm-tools");
const hasWasmtime = hasTool("wasmtime");

function assertValidWasm(bytes: Uint8Array): void {
    expect(WebAssembly.validate(bytes as BufferSource)).toBe(true);
    if (hasWasmTools) {
        execFileSync("wasm-tools", ["validate", "-"], { input: bytes, stdio: ["pipe", "pipe", "pipe"] });
    }
}

function f64Bits(v: number): bigint {
    const buf = new ArrayBuffer(8);
    const dv = new DataView(buf);
    dv.setFloat64(0, v, true);
    return dv.getBigUint64(0, true);
}

// =============================================================================
// Comprehensive SIMD Kernel Suite Module (Hand-Encoded Binary)
// =============================================================================
// Exports:
//   - memory (1 page)
//   - simd_bytes_kernel(ptrA, ptrB, targetByte) -> i32
//       Exercises v128.load, v128.store, i8x16.splat, i8x16.eq, i8x16.ne,
//       i8x16.bitmask, i8x16.all_true, v128.xor, v128.or, v128.and, v128.andnot,
//       v128.not, v128.bitselect, v128.any_true, i8x16.extract_lane_s/u, replace_lane
//   - simd_i32x4_kernel(ptrA, ptrB, outPtr, scale) -> i32
//       Exercises i32x4.splat, i32x4.add, i32x4.sub, i32x4.mul, i32x4.eq,
//       i32x4.extract_lane, i32x4.replace_lane, v128.store
//   - simd_f64x2_kernel(a0, a1, b0, b1, mode) -> f64
//       Exercises f64x2.splat, f64x2.replace_lane, f64x2.add/sub/mul/div/min/max,
//       f64x2.extract_lane (mode selects op, tested including -0.0 and NaN)
//   - simd_const_shuffle_lane_control(branch, ptr) -> i32
//       Exercises v128.const with embedded WASM control bytes (0x02/0x03/0x04/0x05/0x0B/0x10),
//       i8x16.shuffle, v128.load64_lane, v128.store64_lane, v128.load32_zero,
//       v128.load64_zero, i16x8.splat, i64x2.splat/extract_lane, f32x4.splat/extract_lane,
//       v128 global, v128 block result, internal v128 helper call, and if/else control flow!

function buildSimdKernelsModule(): Uint8Array {
    // Type table:
    // 0: (i32, i32, i32) -> (i32)          simd_bytes_kernel
    // 1: (i32, i32, i32, i32) -> (i32)     simd_i32x4_kernel
    // 2: (f64, f64, f64, f64, i32) -> (f64) simd_f64x2_kernel
    // 3: (v128, v128) -> (v128)            internal v128 helper (v128_mix)
    // 4: (i32, i32) -> (i32)               simd_const_shuffle_lane_control
    const typeSec = section(1, [
        ...uleb(5),
        ...funcType([I32, I32, I32], [I32]),
        ...funcType([I32, I32, I32, I32], [I32]),
        ...funcType([F64, F64, F64, F64, I32], [F64]),
        ...funcType([V128, V128], [V128]),
        ...funcType([I32, I32], [I32]),
    ]);

    const funcSec = section(3, [...uleb(5), 0, 1, 2, 3, 4]);
    const memSec = section(5, [...uleb(1), 0x00, ...uleb(1)]);

    // Global 0: immutable v128 initialized with v128.const containing control bytes
    const globalSec = section(6, [
        ...uleb(1),
        V128,
        0x00, // immutable
        ...fd(12, 0x02, 0x03, 0x04, 0x05, 0x0B, 0x10, 0x20, 0x7F, 0x80, 0x90, 0xA0, 0xB0, 0xC0, 0xD0, 0xE0, 0xF0),
        0x0B,
    ]);

    const exportSec = section(7, [
        ...uleb(5),
        ...strBytes("memory"), 0x02, 0,
        ...strBytes("simd_bytes_kernel"), 0x00, 0,
        ...strBytes("simd_i32x4_kernel"), 0x00, 1,
        ...strBytes("simd_f64x2_kernel"), 0x00, 2,
        ...strBytes("simd_const_shuffle_lane_control"), 0x00, 4,
    ]);

    // Func 0: simd_bytes_kernel(ptrA: 0, ptrB: 1, targetByte: 2) -> i32
    // Locals: 3: v128 (va), 4: v128 (vb), 5: v128 (vtmp), 6: i32 (acc)
    const body0 = funcBody([[3, V128], [1, I32]], [
        // va = v128.load(ptrA)
        0x20, 0, ...fd(0, 4, 0), 0x21, 3,
        // vb = v128.load(ptrB, offset=0, align=2^3=8)
        0x20, 1, ...fd(0, 3, 0), 0x21, 4,
        // vtmp = i8x16.eq(va, i8x16.splat(targetByte))
        0x20, 3, 0x20, 2, ...fd(15), ...fd(35), 0x21, 5,
        // acc = i8x16.bitmask(vtmp)
        0x20, 5, ...fd(100), 0x21, 6,
        // acc += i8x16.all_true(i8x16.ne(va, vb)) * 100000
        0x20, 6,
        0x20, 3, 0x20, 4, ...fd(36), ...fd(99),
        ...i32Const(100000), 0x6C, 0x6A, 0x21, 6,
        // vtmp = v128.bitselect(v128.xor(va, vb), v128.andnot(v128.or(va, vb), v128.and(va, vb)), v128.not(vtmp))
        0x20, 3, 0x20, 4, ...fd(81), // xor
        0x20, 3, 0x20, 4, ...fd(80), // or
        0x20, 3, 0x20, 4, ...fd(78), // and
        ...fd(79), // andnot
        0x20, 5, ...fd(77), // not(vtmp)
        ...fd(82), // bitselect
        0x22, 5, // local.tee 5
        // store at offset 256
        ...i32Const(256), 0x20, 5, ...fd(11, 4, 0),
        // drop tee value -> actually use it for any_true!
        ...fd(83), // v128.any_true
        0x20, 6, 0x6A,
        // add extract_lane_s(0) and extract_lane_u(15) of replace_lane(15, vtmp, 0xFE)
        0x20, 5, ...i32Const(0xFE), ...fd(23, 15), 0x21, 5,
        0x20, 5, ...fd(21, 0), 0x6A,
        0x20, 5, ...fd(22, 15), 0x6A,
    ]);

    // Func 1: simd_i32x4_kernel(ptrA: 0, ptrB: 1, outPtr: 2, scale: 3) -> i32
    // Locals: 4: v128 (va), 5: v128 (vb), 6: v128 (res)
    const body1 = funcBody([[3, V128]], [
        0x20, 0, ...fd(0, 2, 0), 0x21, 4, // va = v128.load align=4
        0x20, 1, ...fd(0, 2, 0), 0x21, 5, // vb = v128.load align=4
        // res = i32x4.mul(i32x4.add(va, vb), i32x4.splat(scale)) - i32x4.sub(va, vb)
        0x20, 4, 0x20, 5, ...fd(174), // i32x4.add
        0x20, 3, ...fd(17), // i32x4.splat
        ...fd(181), // i32x4.mul
        0x20, 4, 0x20, 5, ...fd(177), // i32x4.sub
        ...fd(177), // i32x4.sub
        ...i32Const(77), ...fd(28, 3), // i32x4.replace_lane 3
        0x21, 6,
        // v128.store(outPtr, res)
        0x20, 2, 0x20, 6, ...fd(11, 2, 0),
        // return sum of lanes 0..3 + i8x16.bitmask(i32x4.eq(va, vb))
        0x20, 6, ...fd(27, 0),
        0x20, 6, ...fd(27, 1), 0x6A,
        0x20, 6, ...fd(27, 2), 0x6A,
        0x20, 6, ...fd(27, 3), 0x6A,
        0x20, 4, 0x20, 5, ...fd(55), ...fd(100), 0x6A,
    ]);

    // Func 2: simd_f64x2_kernel(a0: 0, a1: 1, b0: 2, b1: 3, mode: 4) -> f64
    // Locals: 5: v128 (va), 6: v128 (vb), 7: v128 (vr)
    const body2 = funcBody([[3, V128]], [
        // va = f64x2.replace_lane 1 (f64x2.splat a0) a1
        0x20, 0, ...fd(20), 0x20, 1, ...fd(34, 1), 0x21, 5,
        // vb = f64x2.replace_lane 1 (f64x2.splat b0) b1
        0x20, 2, ...fd(20), 0x20, 3, ...fd(34, 1), 0x21, 6,
        // mode 0: add, 1: sub, 2: mul, 3: div, 4: min, 5: max, 6: min lane0 only (preserves -0/NaN)
        0x20, 4, ...i32Const(0), 0x46,
        0x04, V128,
            0x20, 5, 0x20, 6, ...fd(240), // f64x2.add
        0x05,
            0x20, 4, ...i32Const(1), 0x46,
            0x04, V128,
                0x20, 5, 0x20, 6, ...fd(241), // f64x2.sub
            0x05,
                0x20, 4, ...i32Const(2), 0x46,
                0x04, V128,
                    0x20, 5, 0x20, 6, ...fd(242), // f64x2.mul
                0x05,
                    0x20, 4, ...i32Const(3), 0x46,
                    0x04, V128,
                        0x20, 5, 0x20, 6, ...fd(243), // f64x2.div
                    0x05,
                        0x20, 4, ...i32Const(4), 0x46,
                        0x04, V128,
                            0x20, 5, 0x20, 6, ...fd(244), // f64x2.min
                        0x05,
                            0x20, 4, ...i32Const(5), 0x46,
                            0x04, V128,
                                0x20, 5, 0x20, 6, ...fd(245), // f64x2.max
                            0x05,
                                0x20, 5, 0x20, 6, ...fd(244), // f64x2.min (lane0-only mode=6)
                            0x0B,
                        0x0B,
                    0x0B,
                0x0B,
            0x0B,
        0x0B,
        0x21, 7,
        // If mode == 6, return extract_lane 0 directly (tests exact -0.0 / NaN bits);
        // else return lane0 + lane1 * 10.0
        0x20, 4, ...i32Const(6), 0x46,
        0x04, F64,
            0x20, 7, ...fd(33, 0),
        0x05,
            0x20, 7, ...fd(33, 0),
            0x20, 7, ...fd(33, 1),
            ...f64Const(10.0), 0xA2, 0xA0,
        0x0B,
    ]);

    // Func 3: internal v128_mix(a: v128, b: v128) -> v128
    const body3 = funcBody([], [
        0x20, 0,
        0x20, 1,
        ...fd(13, 0, 1, 2, 3, 16, 17, 18, 19, 4, 5, 11, 16, 20, 21, 22, 23), // i8x16.shuffle
    ]);

    // Func 4: simd_const_shuffle_lane_control(branch: 0, ptr: 1) -> i32
    // Tests v128.const with 0x04/0x05/0x0B/0x10 inside if/else branches,
    // v128.load64_lane, v128.store64_lane, v128.load32_zero, v128.load64_zero,
    // i16x8.splat, i64x2.splat/extract_lane, f32x4.splat/extract_lane,
    // global.get 0 (v128), and internal call to func 3 (v128_mix)!
    const body4 = funcBody([[2, V128], [1, I32]], [
        // if (branch) { v0 = v128.const (with 0x05, 0x0B, 0x04, 0x10 bytes!) }
        // else { v0 = global.get 0 }
        0x20, 0,
        0x04, VOID,
            ...fd(12, 0x05, 0x0B, 0x04, 0x10, 0x02, 0x03, 0x0B, 0x05, 1, 2, 3, 4, 5, 6, 7, 8),
            0x21, 2,
        0x05,
            0x23, 0, // global.get 0 (v128)
            0x21, 2,
        0x0B,
        // v1 = v128.load64_lane offset=8 lane=1 (ptr, v128.load64_zero(ptr))
        0x20, 1,
        0x20, 1, ...fd(93, 3, 0), // v128.load64_zero
        ...fd(87, 3, 8, 1), // v128.load64_lane offset=8 lane=1
        0x21, 3,
        // v0 = call v128_mix(v0, v1)
        0x20, 2, 0x20, 3, 0x10, 3, 0x21, 2,
        // v128.store64_lane offset=32 lane=0 (ptr, v0)
        0x20, 1, 0x20, 2, ...fd(91, 3, 32, 0),
        // Exercise i16x8.splat, i64x2.splat/extract_lane, f32x4.splat/extract_lane, load32_zero
        ...i32Const(1234), ...fd(16), ...fd(24, 3), // i16x8.extract_lane_s 3 -> 1234
        ...i64Const(0x1122334455n), ...fd(18), ...fd(29, 1), 0xA7, // i32.wrap_i64(i64x2.extract_lane 1)
        0x6A,
        ...f32Const(3.0), ...fd(19), ...fd(31, 2), 0x1A, // drop f32x4.extract_lane 2
        0x20, 1, ...fd(92, 2, 0), ...fd(27, 0), 0x6A, // v128.load32_zero -> lane 0
        0x20, 2, ...fd(27, 0), 0x6A,
        0x20, 2, ...fd(27, 1), 0x6A,
    ]);

    const codeSec = section(10, [...uleb(5), ...body0, ...body1, ...body2, ...body3, ...body4]);

    return buildModule([typeSec, funcSec, memSec, globalSec, exportSec, codeSec]);
}

// =============================================================================
// WASI Linker Test Module (User WASM with SIMD + host import + internal call)
// =============================================================================

function buildSimdUserWasmForLinker(): Uint8Array {
    // Types:
    // 0: (i32) -> ()        host.report_i32
    // 1: () -> (i32)        __get_heap_start, __get_heap_ptr, main
    // 2: (v128, v128) -> (v128)  internal_simd_add
    const typeSec = section(1, [
        ...uleb(3),
        ...funcType([I32], []),
        ...funcType([], [I32]),
        ...funcType([V128, V128], [V128]),
    ]);

    // Import 0: host.report_i32 : (i32) -> ()
    const importSec = section(2, [
        ...uleb(1),
        ...strBytes("host"), ...strBytes("report_i32"), 0x00, 0,
    ]);

    // Defined funcs:
    // func 1: __get_heap_start (type 1)
    // func 2: __get_heap_ptr (type 1)
    // func 3: internal_simd_add (type 2)
    // func 4: main (type 1)
    const funcSec = section(3, [...uleb(4), 1, 1, 2, 1]);
    const memSec = section(5, [...uleb(1), 0x00, ...uleb(1)]);

    // Globals:
    // 0: __heap_start = 64 (immutable i32)
    // 1: __heap_ptr = 64 (mutable i32)
    const globalSec = section(6, [
        ...uleb(2),
        I32, 0x00, ...i32Const(64), 0x0B,
        I32, 0x01, ...i32Const(64), 0x0B,
    ]);

    const exportSec = section(7, [
        ...uleb(4),
        ...strBytes("memory"), 0x02, 0,
        ...strBytes("__get_heap_start"), 0x00, 1,
        ...strBytes("__get_heap_ptr"), 0x00, 2,
        ...strBytes("main"), 0x00, 4,
    ]);

    const bodyGetHeapStart = funcBody([], [0x23, 0]);
    const bodyGetHeapPtr = funcBody([], [0x23, 1]);

    // func 3: internal_simd_add(a, b) -> i32x4.add(a, b)
    const bodySimdAdd = funcBody([], [0x20, 0, 0x20, 1, ...fd(174)]);

    // func 4: main() -> i32
    // Exercises ALL 0xFD immediate classes BEFORE calling func 3 (internal) and func 0 (host.report_i32)!
    // Deliberately embeds byte 0x10 (call) and 0x23 (global.get) inside v128.const and i8x16.shuffle
    // so any immediate-skip bug in wasi-wasm-linker would corrupt the bytecode!
    const bodyMain = funcBody([[2, V128], [1, I32]], [
        // v0 = v128.const i32x4 [10, 20, 30, 40] -> wait, also include a v128.const with 0x10/0x23 bytes!
        ...fd(12, ...i32x4Bytes(10, 20, 30, 40)), 0x21, 0,
        // v1 = v128.const with tricky bytes (0x10, 0x00, 0x23, 0x01...) -> dropped after store/load64_lane
        ...fd(12, 0x10, 0x00, 0x23, 0x01, 0x10, 0x03, 0x04, 0x05, 0x0B, 0x10, 0x01, 0x11, 0x00, 0x00, 0xFC, 0xFD),
        0x21, 1,
        // store v0 at addr 16, reload via v128.load + v128.load64_lane
        ...i32Const(16), 0x20, 0, ...fd(11, 4, 0),
        ...i32Const(16), ...fd(0, 4, 0), 0x21, 0,
        ...i32Const(16), 0x20, 1, ...fd(87, 3, 8, 1), 0x1A, // v128.load64_lane offset=8 lane=1; drop
        // i8x16.shuffle with lane index 16 (0x10!) inside immediate -> must NOT be mistaken for `call`!
        0x20, 0, ...fd(12, ...i32x4Bytes(1, 2, 3, 4)),
        ...fd(13, 0, 1, 2, 3, 4, 5, 6, 7, 16, 17, 18, 19, 20, 21, 22, 23),
        // lanes are now [10, 20, 1, 2]; call internal_simd_add(that, i32x4.splat(5)) -> [15, 25, 6, 7]
        ...i32Const(5), ...fd(17),
        0x10, 3, // call func 3 (MUST be remapped!)
        0x21, 0,
        // sum = lane0 + lane1 + lane2 + lane3 = 15 + 25 + 6 + 7 = 53
        0x20, 0, ...fd(27, 0),
        0x20, 0, ...fd(27, 1), 0x6A,
        0x20, 0, ...fd(27, 2), 0x6A,
        0x20, 0, ...fd(27, 3), 0x6A,
        // Also run an f64x2 op (2-byte LEB sub-op 242 = f64x2.mul) + if/else before host call!
        ...f64Const(3.0), ...fd(20),
        ...f64Const(4.0), ...fd(20),
        ...fd(242), // f64x2.mul -> [12.0, 12.0]
        ...fd(33, 0), // f64x2.extract_lane 0 -> 12.0
        0xAA, // i32.trunc_f64_s -> 12
        0x6A, // 53 + 12 = 65 ('A')!
        0x22, 2, // local.tee 2 (res = 65)
        // if (res == 65) call host.report_i32(res) else call host.report_i32(0)
        ...i32Const(65), 0x46,
        0x04, VOID,
            0x20, 2, 0x10, 0, // call host.report_i32 (MUST be remapped to adapter export!)
        0x05,
            ...i32Const(0), 0x10, 0,
        0x0B,
        0x20, 2,
    ]);

    const codeSec = section(10, [
        ...uleb(4),
        ...bodyGetHeapStart,
        ...bodyGetHeapPtr,
        ...bodySimdAdd,
        ...bodyMain,
    ]);

    return buildModule([typeSec, importSec, funcSec, memSec, globalSec, exportSec, codeSec]);
}

function buildMinimalWasiP1Adapter(scratchAddr: number): Uint8Array {
    // Types:
    // 0: (i32, i32, i32, i32) -> (i32)  wasi_snapshot_preview1.fd_write
    // 1: () -> (i32)                    __user.main
    // 2: (i32) -> ()                    report_i32 (implements host.report_i32)
    // 3: () -> ()                       _start
    const typeSec = section(1, [
        ...uleb(4),
        ...funcType([I32, I32, I32, I32], [I32]),
        ...funcType([], [I32]),
        ...funcType([I32], []),
        ...funcType([], []),
    ]);

    // Imports:
    // 0: wasi_snapshot_preview1.fd_write (type 0)
    // 1: __user.main (type 1)
    const importSec = section(2, [
        ...uleb(2),
        ...strBytes("wasi_snapshot_preview1"), ...strBytes("fd_write"), 0x00, 0,
        ...strBytes("__user"), ...strBytes("main"), 0x00, 1,
    ]);

    // Defined funcs:
    // 2: report_i32 (type 2): writes ASCII byte `val` + '\n' via fd_write(1, iov, 1, nwritten)
    // 3: _start (type 3): calls __user.main(), drops result
    const funcSec = section(3, [...uleb(2), 2, 3]);
    const memSec = section(5, [...uleb(1), 0x00, ...uleb(1)]);
    const exportSec = section(7, [
        ...uleb(2),
        ...strBytes("report_i32"), 0x00, 2,
        ...strBytes("_start"), 0x00, 3,
    ]);

    const bufAddr = scratchAddr;
    const iovAddr = scratchAddr + 8;
    const nwrittenAddr = scratchAddr + 16;

    const bodyReport = funcBody([], [
        // mem[bufAddr] = arg0 (byte), mem[bufAddr + 1] = 10 ('\n')
        ...i32Const(bufAddr), 0x20, 0, 0x3A, 0, 0, // i32.store8
        ...i32Const(bufAddr + 1), ...i32Const(10), 0x3A, 0, 0,
        // iov = { ptr: bufAddr, len: 2 }
        ...i32Const(iovAddr), ...i32Const(bufAddr), 0x36, 2, 0,
        ...i32Const(iovAddr + 4), ...i32Const(2), 0x36, 2, 0,
        // fd_write(1, iovAddr, 1, nwrittenAddr)
        ...i32Const(1), ...i32Const(iovAddr), ...i32Const(1), ...i32Const(nwrittenAddr),
        0x10, 0, 0x1A,
    ]);

    const bodyStart = funcBody([], [
        0x10, 1, 0x1A, // call __user.main; drop
    ]);

    const codeSec = section(10, [...uleb(2), ...bodyReport, ...bodyStart]);
    return buildModule([typeSec, importSec, funcSec, memSec, exportSec, codeSec]);
}

// =============================================================================
// Tests
// =============================================================================

describe("WASM v128 SIMD tooling (disassembler, WASI linker, pure-JS interpreter)", () => {
    const kernelsWasm = buildSimdKernelsModule();

    it("hand-encoded SIMD kernel module validates under WebAssembly.validate and wasm-tools", () => {
        assertValidWasm(kernelsWasm);
    });

    it("disassembles all v128 types, globals, blocktypes, and 0xFD SIMD ops to valid WAT", () => {
        const wat = disassembleWasmToWat(kernelsWasm);

        expect(wat.startsWith("(module")).toBe(true);
        expect(wat).not.toContain("unknown_opcode");
        expect(wat).not.toContain("simd_opcode");
        expect(wat).not.toContain("truncated");

        // v128 value types, locals, params/results, globals, block result
        expect(wat).toContain("(local v128 v128 v128 i32)");
        expect(wat).toContain("(param v128 v128) (result v128)");
        expect(wat).toContain("(global $global_0 v128 (v128.const i32x4 0x05040302 0x7f20100b 0xb0a09080 0xf0e0d0c0))");
        expect(wat).toContain("if (result v128)");

        // Memory + lane + const + shuffle mnemonics
        expect(wat).toContain("v128.load");
        expect(wat).toContain("v128.load align=8");
        expect(wat).toContain("v128.store");
        expect(wat).toContain("v128.load64_zero");
        expect(wat).toContain("v128.load32_zero");
        expect(wat).toContain("v128.load64_lane offset=8 1");
        expect(wat).toContain("v128.store64_lane offset=32 0");
        expect(wat).toContain("v128.const i32x4 0x10040b05 0x050b0302 0x04030201 0x08070605");
        expect(wat).toContain("i8x16.shuffle 0 1 2 3 16 17 18 19 4 5 11 16 20 21 22 23");

        // Core Stage 2 SIMD mnemonics
        for (const op of [
            "i8x16.splat",
            "i16x8.splat",
            "i32x4.splat",
            "i64x2.splat",
            "f32x4.splat",
            "f64x2.splat",
            "i8x16.extract_lane_s 0",
            "i8x16.extract_lane_u 15",
            "i8x16.replace_lane 15",
            "i16x8.extract_lane_s 3",
            "i32x4.extract_lane 0",
            "i32x4.replace_lane 3",
            "i64x2.extract_lane 1",
            "f32x4.extract_lane 2",
            "f64x2.extract_lane 0",
            "f64x2.replace_lane 1",
            "i8x16.eq",
            "i8x16.ne",
            "i32x4.eq",
            "v128.not",
            "v128.and",
            "v128.andnot",
            "v128.or",
            "v128.xor",
            "v128.bitselect",
            "v128.any_true",
            "i8x16.all_true",
            "i8x16.bitmask",
            "i32x4.add",
            "i32x4.sub",
            "i32x4.mul",
            "f64x2.add",
            "f64x2.sub",
            "f64x2.mul",
            "f64x2.div",
            "f64x2.min",
            "f64x2.max",
        ]) {
            expect(wat, `missing WAT mnemonic: ${op}`).toContain(op);
        }

        // Round-trip disassembled WAT through wasm-tools parse + validate!
        if (hasWasmTools) {
            const reparsed = execFileSync("wasm-tools", ["parse", "-"], {
                input: wat,
                stdio: ["pipe", "pipe", "pipe"],
            });
            execFileSync("wasm-tools", ["validate", "-"], {
                input: reparsed,
                stdio: ["pipe", "pipe", "pipe"],
            });
        }
    });

    it("links SIMD user WASM with WASI P1 adapter without desyncing function indices and runs under wasmtime", () => {
        const userWasm = buildSimdUserWasmForLinker();
        assertValidWasm(userWasm);

        const info = inspectUserWasm(userWasm);
        expect(info.hostImports).toEqual(["report_i32"]);

        const scratchAddr = info.adapterStaticBase;
        const adapterWasm = buildMinimalWasiP1Adapter(scratchAddr);
        assertValidWasm(adapterWasm);

        const linked = linkWasiAdapter(userWasm, adapterWasm, {
            newHeapStart: scratchAddr + 64,
            adapterExportsToPublish: ["_start"],
        });

        assertValidWasm(linked);

        // Verify ZERO host.* imports remain and only wasi_snapshot_preview1.fd_write is imported
        const mod = new WebAssembly.Module(linked as BufferSource);
        expect(WebAssembly.Module.imports(mod)).toEqual([
            { module: "wasi_snapshot_preview1", name: "fd_write", kind: "function" },
        ]);

        // Also disassemble the linked SIMD binary cleanly!
        const linkedWat = disassembleWasmToWat(linked);
        expect(linkedWat).toContain("v128.load64_lane offset=8 1");
        expect(linkedWat).toContain("i32x4.add");
        expect(linkedWat).toContain("f64x2.mul");
        expect(linkedWat).not.toContain("unknown_opcode");

        if (hasWasmtime) {
            const dir = mkdtempSync(join(tmpdir(), "edict-simd-wasi-"));
            const wasmPath = join(dir, "simd-linked.wasm");
            try {
                writeFileSync(wasmPath, linked);
                const stdout = execFileSync("wasmtime", ["run", wasmPath], { encoding: "utf8" });
                // 65 = ASCII 'A' + '\n'
                expect(stdout).toBe("A\n");
            } finally {
                rmSync(dir, { recursive: true, force: true });
            }
        }
    });

    it("executes all SIMD kernels in pure-JS wasm-interpreter with bit-for-bit V8 WebAssembly.Instance parity", () => {
        const v8Mod = new WebAssembly.Module(kernelsWasm as BufferSource);
        const v8Inst = new WebAssembly.Instance(v8Mod, {});
        const jsInst = wasmInstantiate(kernelsWasm, {}).instance;

        const v8Mem = new Uint8Array((v8Inst.exports.memory as WebAssembly.Memory).buffer);
        const jsMem = new Uint8Array((jsInst.exports.memory as { buffer: ArrayBuffer }).buffer);

        // Seed identical input buffers into both memories
        const seedA = new Uint8Array([0x41, 0x00, 0x41, 0x80, 0xFF, 0x41, 0x12, 0x34, 0x56, 0x78, 0x9A, 0xBC, 0xDE, 0x41, 0x01, 0x41]);
        const seedB = new Uint8Array([0x01, 0x02, 0x03, 0x80, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0A, 0x0B, 0x0C, 0x0D, 0x0E, 0x0F, 0x10]);
        v8Mem.set(seedA, 0);
        jsMem.set(seedA, 0);
        v8Mem.set(seedB, 32);
        jsMem.set(seedB, 32);

        // 1. simd_bytes_kernel
        const v8BytesFn = v8Inst.exports.simd_bytes_kernel as (a: number, b: number, t: number) => number;
        const jsBytesFn = jsInst.exports.simd_bytes_kernel as (a: number, b: number, t: number) => number;
        expect(jsBytesFn(0, 32, 0x41)).toBe(v8BytesFn(0, 32, 0x41));
        expect(jsBytesFn(0, 0, 0x41)).toBe(v8BytesFn(0, 0, 0x41));
        // Check stored v128 bytes at offset 256 match bit-for-bit
        expect(Array.from(jsMem.subarray(256, 272))).toEqual(Array.from(v8Mem.subarray(256, 272)));

        // 2. simd_i32x4_kernel (including wrapping signed overflow)
        const v8Dv = new DataView(v8Mem.buffer);
        const jsDv = new DataView(jsMem.buffer);
        const vecA = [10, -20, 0x7FFFFFF0, -1000];
        const vecB = [10, 5, 100, -1000];
        for (let i = 0; i < 4; i++) {
            v8Dv.setInt32(64 + i * 4, vecA[i]!, true);
            jsDv.setInt32(64 + i * 4, vecA[i]!, true);
            v8Dv.setInt32(80 + i * 4, vecB[i]!, true);
            jsDv.setInt32(80 + i * 4, vecB[i]!, true);
        }
        const v8I32Fn = v8Inst.exports.simd_i32x4_kernel as (a: number, b: number, o: number, s: number) => number;
        const jsI32Fn = jsInst.exports.simd_i32x4_kernel as (a: number, b: number, o: number, s: number) => number;
        expect(jsI32Fn(64, 80, 128, 3)).toBe(v8I32Fn(64, 80, 128, 3));
        expect(Array.from(jsMem.subarray(128, 144))).toEqual(Array.from(v8Mem.subarray(128, 144)));

        // 3. simd_f64x2_kernel (add, sub, mul, div, min, max + IEEE-754 -0.0 and NaN)
        const v8F64Fn = v8Inst.exports.simd_f64x2_kernel as (a0: number, a1: number, b0: number, b1: number, mode: number) => number;
        const jsF64Fn = jsInst.exports.simd_f64x2_kernel as (a0: number, a1: number, b0: number, b1: number, mode: number) => number;
        for (let mode = 0; mode <= 5; mode++) {
            const v8Res = v8F64Fn(3.5, -2.25, 1.5, 4.0, mode);
            const jsRes = jsF64Fn(3.5, -2.25, 1.5, 4.0, mode);
            expect(f64Bits(jsRes), `f64x2 mode=${mode}`).toBe(f64Bits(v8Res));
        }
        // -0.0 vs +0.0 min/max bit-level parity
        expect(f64Bits(jsF64Fn(-0.0, 1.0, 0.0, 1.0, 6))).toBe(f64Bits(v8F64Fn(-0.0, 1.0, 0.0, 1.0, 6)));
        expect(f64Bits(jsF64Fn(0.0, 1.0, -0.0, 1.0, 6))).toBe(f64Bits(v8F64Fn(0.0, 1.0, -0.0, 1.0, 6)));
        // NaN propagation
        expect(Number.isNaN(jsF64Fn(Number.NaN, 1.0, 2.0, 1.0, 6))).toBe(true);
        expect(Number.isNaN(v8F64Fn(Number.NaN, 1.0, 2.0, 1.0, 6))).toBe(true);

        // 4. simd_const_shuffle_lane_control (both if and else branches, v128.const with 0x05/0x0B bytes,
        //    v128 global, v128.load64_lane, v128.store64_lane, internal v128 call)
        const laneSeed = new Uint8Array(48);
        for (let i = 0; i < 16; i++) laneSeed[i] = 0x10 + i * 7;
        v8Mem.set(laneSeed, 512);
        jsMem.set(laneSeed, 512);

        const v8CtrlFn = v8Inst.exports.simd_const_shuffle_lane_control as (branch: number, ptr: number) => number;
        const jsCtrlFn = jsInst.exports.simd_const_shuffle_lane_control as (branch: number, ptr: number) => number;
        expect(jsCtrlFn(1, 512)).toBe(v8CtrlFn(1, 512));
        expect(Array.from(jsMem.subarray(512 + 32, 512 + 40))).toEqual(Array.from(v8Mem.subarray(512 + 32, 512 + 40)));
        expect(jsCtrlFn(0, 512)).toBe(v8CtrlFn(0, 512));
        expect(Array.from(jsMem.subarray(512 + 32, 512 + 40))).toEqual(Array.from(v8Mem.subarray(512 + 32, 512 + 40)));
    });

    it("executes extended v128 lane/bitwise/swizzle/f64x2/bitcount ops in wasm-interpreter with exact V8 parity", () => {
        // Build a compact valid WASM module exercising remaining SIMD + i32 bitcount opcodes
        const typeSec = section(1, [
            ...uleb(1),
            ...funcType([I32], [I32]),
        ]);
        const funcSec = section(3, [...uleb(1), 0]);
        const memSec = section(5, [...uleb(1), 0x00, ...uleb(1)]);
        const exportSec = section(7, [
            ...uleb(2),
            ...strBytes("memory"), 0x02, 0,
            ...strBytes("ext_simd"), 0x00, 0,
        ]);

        // Local 0 = ptr: i32, Local 1 = v0: v128, Local 2 = v1: v128, Local 3 = acc: i32
        const body = funcBody([[2, V128], [1, I32]], [
            // v0 = v128.load(ptr), v1 = v128.load(ptr + 16)
            0x20, 0, ...fd(0, 0, 0), 0x21, 1,
            0x20, 0, ...fd(0, 0, 16), 0x21, 2,
            // i8x16.swizzle + i8x16.ne + i8x16.replace_lane + extract_lane_s/u
            0x20, 1, 0x20, 2, ...fd(14), // i8x16.swizzle
            0x20, 2, ...fd(36),          // i8x16.ne
            ...i32Const(0xAB), ...fd(23, 5), // i8x16.replace_lane 5
            0x22, 1, // local.tee 1
            ...fd(21, 5), // i8x16.extract_lane_s 5
            0x20, 1, ...fd(22, 5), // i8x16.extract_lane_u 5
            0x6A,
            // i16x8.replace_lane + extract_lane_u
            0x20, 1, ...i32Const(0x1234), ...fd(26, 2), ...fd(25, 2), 0x6A,
            // i32x4.replace_lane + i32x4.ne + i32x4.all_true + i32x4.bitmask
            0x20, 1, ...i32Const(-7), ...fd(28, 1), 0x21, 1,
            0x20, 1, 0x20, 2, ...fd(56), // i32x4.ne
            0x22, 2,
            ...fd(163), 0x6A, // i32x4.all_true
            0x20, 2, ...fd(164), 0x6A, // i32x4.bitmask
            // i64x2.replace_lane + f32x4.replace_lane
            0x20, 1, ...i64Const(0x123456789n), ...fd(30, 0), ...fd(29, 0), 0xA7, 0x6A,
            0x20, 1, ...f32Const(2.5), ...fd(32, 3), ...fd(31, 3), 0x1A,
            // v128.not, v128.andnot, v128.bitselect
            0x20, 1, ...fd(77), // v128.not
            0x20, 2, ...fd(79), // v128.andnot
            0x20, 1, 0x20, 2, ...fd(82), // v128.bitselect
            0x21, 1,
            // v128.load{8,16,32}_lane + v128.store{8,16,32}_lane
            0x20, 0, 0x20, 1, ...fd(84, 0, 3, 2), 0x21, 1, // load8_lane
            0x20, 0, 0x20, 1, ...fd(85, 1, 4, 1), 0x21, 1, // load16_lane
            0x20, 0, 0x20, 1, ...fd(86, 2, 8, 3), 0x21, 1, // load32_lane
            0x20, 0, 0x20, 1, ...fd(88, 0, 64, 2), // store8_lane
            0x20, 0, 0x20, 1, ...fd(89, 1, 66, 1), // store16_lane
            0x20, 0, 0x20, 1, ...fd(90, 2, 68, 3), // store32_lane
            0x20, 1, ...fd(27, 0), 0x6A,
            // f64x2.abs, neg, sqrt, pmin, pmax
            ...f64Const(-9.0), ...fd(20), ...fd(236), ...fd(239), ...fd(237), // -sqrt(|-9|) = -3
            ...f64Const(4.0), ...fd(20), ...fd(246), // pmin(-3, 4) = -3
            ...f64Const(-5.0), ...fd(20), ...fd(247), // pmax(-3, -5) = -3
            ...fd(33, 0), 0xAA, 0x6A, // i32.trunc_f64_s
            // i32.clz, i32.ctz, i32.popcnt
            0x21, 3,
            0x20, 3, 0x67, // i32.clz
            0x20, 3, 0x68, // i32.ctz
            0x6A,
            0x20, 3, 0x69, // i32.popcnt
            0x6A,
            0x20, 3, 0x6A,
        ]);
        const codeSec = section(10, [...uleb(1), ...body]);
        const wasm = buildModule([typeSec, funcSec, memSec, exportSec, codeSec]);

        expect(WebAssembly.validate(wasm as BufferSource)).toBe(true);
        const v8Inst = new WebAssembly.Instance(new WebAssembly.Module(wasm as BufferSource));
        const jsInst = wasmInstantiate(wasm, {}).instance;
        const v8Mem = new Uint8Array((v8Inst.exports.memory as WebAssembly.Memory).buffer);
        const jsMem = new Uint8Array((jsInst.exports.memory as { buffer: ArrayBuffer }).buffer);
        for (let i = 0; i < 32; i++) {
            v8Mem[i] = (i * 19 + 7) & 0xFF;
            jsMem[i] = (i * 19 + 7) & 0xFF;
        }
        const v8Fn = v8Inst.exports.ext_simd as (p: number) => number;
        const jsFn = jsInst.exports.ext_simd as (p: number) => number;
        expect(jsFn(0)).toBe(v8Fn(0));
        expect(Array.from(jsMem.subarray(64, 72))).toEqual(Array.from(v8Mem.subarray(64, 72)));
    });
});

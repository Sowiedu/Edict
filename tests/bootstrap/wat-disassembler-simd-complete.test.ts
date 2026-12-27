// =============================================================================
// Complete WASM 1.0 SIMD (0xFD) Disassembler Round-Trip & Fail-Closed Tests
// =============================================================================
// Verifies:
//   1. ALL 236 standard WebAssembly 1.0 (2.0 fixed-width) 0xFD SIMD opcodes
//      (0x00..0xFF minus the 20 unassigned slots) assemble via `wasm-tools parse`,
//      validate under `WebAssembly.validate` + `wasm-tools validate`, disassemble
//      via `disassembleWasmToWat` with exact mnemonics and zero comments/errors,
//      and round-trip cleanly through `wasm-tools parse` + `wasm-tools validate`
//      + idempotent re-disassembly.
//   2. Exact Astra Finding #1 repro: `i16x8.extend_low_i8x16_u` (`0xFD 0x89 0x01`)
//      and `i16x8.extend_high_i8x16_s` (`0xFD 0x88 0x01`) round-trip through
//      `disassembleWasmToWat` -> `wasm-tools parse` -> V8 execution returning `5`
//      (NEVER `1285` from a silently commented-out instruction!).
//   3. Fail-closed error handling: unknown/unsupported `0xFD` sub-opcodes
//      (including sub-op 511 = `0xFD 0xFF 0x03`, all 20 unassigned slots in
//      0..255, relaxed SIMD >= 256, multi-function modules, and truncated
//      immediates) throw an explicit `Error` from `disassembleWasmToWat()` and
//      never emit a silent WAT comment or corrupt subsequent calls.

import { execFileSync } from "node:child_process";
import { describe, it, expect } from "vitest";
import { disassembleWasmToWat } from "../../src/codegen/wasm-disassembler.js";

// =============================================================================
// Spec Table: ALL 236 Standard WASM 1.0 SIMD 0xFD Opcodes (0..255)
// =============================================================================

type SimdSig =
    | "mem_load"
    | "mem_store"
    | "const"
    | "shuffle"
    | "splat_i32"
    | "splat_i64"
    | "splat_f32"
    | "splat_f64"
    | "extract_i32"
    | "replace_i32"
    | "extract_i64"
    | "replace_i64"
    | "extract_f32"
    | "replace_f32"
    | "extract_f64"
    | "replace_f64"
    | "load_lane"
    | "store_lane"
    | "v128_unary"
    | "v128_binary"
    | "v128_ternary"
    | "v128_to_i32"
    | "v128_shift";

interface SimdOpSpec {
    sub: number;
    mnemonic: string;
    sig: SimdSig;
    watImm?: string;
}

const STANDARD_SIMD_OPS: readonly SimdOpSpec[] = [
    // 0..11: memory loads & store
    { sub: 0, mnemonic: "v128.load", sig: "mem_load", watImm: " offset=16 align=8" },
    { sub: 1, mnemonic: "v128.load8x8_s", sig: "mem_load" },
    { sub: 2, mnemonic: "v128.load8x8_u", sig: "mem_load" },
    { sub: 3, mnemonic: "v128.load16x4_s", sig: "mem_load" },
    { sub: 4, mnemonic: "v128.load16x4_u", sig: "mem_load" },
    { sub: 5, mnemonic: "v128.load32x2_s", sig: "mem_load" },
    { sub: 6, mnemonic: "v128.load32x2_u", sig: "mem_load" },
    { sub: 7, mnemonic: "v128.load8_splat", sig: "mem_load" },
    { sub: 8, mnemonic: "v128.load16_splat", sig: "mem_load" },
    { sub: 9, mnemonic: "v128.load32_splat", sig: "mem_load" },
    { sub: 10, mnemonic: "v128.load64_splat", sig: "mem_load" },
    { sub: 11, mnemonic: "v128.store", sig: "mem_store", watImm: " offset=32 align=16" },
    // 12..14: const, shuffle, swizzle
    { sub: 12, mnemonic: "v128.const", sig: "const", watImm: " i32x4 0x01020304 0x05060708 0x090a0b0c 0x0d0e0f10" },
    { sub: 13, mnemonic: "i8x16.shuffle", sig: "shuffle", watImm: " 0 1 2 3 4 5 6 7 16 17 18 19 20 21 22 23" },
    { sub: 14, mnemonic: "i8x16.swizzle", sig: "v128_binary" },
    // 15..20: splats
    { sub: 15, mnemonic: "i8x16.splat", sig: "splat_i32" },
    { sub: 16, mnemonic: "i16x8.splat", sig: "splat_i32" },
    { sub: 17, mnemonic: "i32x4.splat", sig: "splat_i32" },
    { sub: 18, mnemonic: "i64x2.splat", sig: "splat_i64" },
    { sub: 19, mnemonic: "f32x4.splat", sig: "splat_f32" },
    { sub: 20, mnemonic: "f64x2.splat", sig: "splat_f64" },
    // 21..34: extract_lane & replace_lane
    { sub: 21, mnemonic: "i8x16.extract_lane_s", sig: "extract_i32", watImm: " 15" },
    { sub: 22, mnemonic: "i8x16.extract_lane_u", sig: "extract_i32", watImm: " 14" },
    { sub: 23, mnemonic: "i8x16.replace_lane", sig: "replace_i32", watImm: " 13" },
    { sub: 24, mnemonic: "i16x8.extract_lane_s", sig: "extract_i32", watImm: " 7" },
    { sub: 25, mnemonic: "i16x8.extract_lane_u", sig: "extract_i32", watImm: " 6" },
    { sub: 26, mnemonic: "i16x8.replace_lane", sig: "replace_i32", watImm: " 5" },
    { sub: 27, mnemonic: "i32x4.extract_lane", sig: "extract_i32", watImm: " 3" },
    { sub: 28, mnemonic: "i32x4.replace_lane", sig: "replace_i32", watImm: " 2" },
    { sub: 29, mnemonic: "i64x2.extract_lane", sig: "extract_i64", watImm: " 1" },
    { sub: 30, mnemonic: "i64x2.replace_lane", sig: "replace_i64", watImm: " 0" },
    { sub: 31, mnemonic: "f32x4.extract_lane", sig: "extract_f32", watImm: " 3" },
    { sub: 32, mnemonic: "f32x4.replace_lane", sig: "replace_f32", watImm: " 2" },
    { sub: 33, mnemonic: "f64x2.extract_lane", sig: "extract_f64", watImm: " 1" },
    { sub: 34, mnemonic: "f64x2.replace_lane", sig: "replace_f64", watImm: " 0" },
    // 35..76: comparisons
    { sub: 35, mnemonic: "i8x16.eq", sig: "v128_binary" },
    { sub: 36, mnemonic: "i8x16.ne", sig: "v128_binary" },
    { sub: 37, mnemonic: "i8x16.lt_s", sig: "v128_binary" },
    { sub: 38, mnemonic: "i8x16.lt_u", sig: "v128_binary" },
    { sub: 39, mnemonic: "i8x16.gt_s", sig: "v128_binary" },
    { sub: 40, mnemonic: "i8x16.gt_u", sig: "v128_binary" },
    { sub: 41, mnemonic: "i8x16.le_s", sig: "v128_binary" },
    { sub: 42, mnemonic: "i8x16.le_u", sig: "v128_binary" },
    { sub: 43, mnemonic: "i8x16.ge_s", sig: "v128_binary" },
    { sub: 44, mnemonic: "i8x16.ge_u", sig: "v128_binary" },
    { sub: 45, mnemonic: "i16x8.eq", sig: "v128_binary" },
    { sub: 46, mnemonic: "i16x8.ne", sig: "v128_binary" },
    { sub: 47, mnemonic: "i16x8.lt_s", sig: "v128_binary" },
    { sub: 48, mnemonic: "i16x8.lt_u", sig: "v128_binary" },
    { sub: 49, mnemonic: "i16x8.gt_s", sig: "v128_binary" },
    { sub: 50, mnemonic: "i16x8.gt_u", sig: "v128_binary" },
    { sub: 51, mnemonic: "i16x8.le_s", sig: "v128_binary" },
    { sub: 52, mnemonic: "i16x8.le_u", sig: "v128_binary" },
    { sub: 53, mnemonic: "i16x8.ge_s", sig: "v128_binary" },
    { sub: 54, mnemonic: "i16x8.ge_u", sig: "v128_binary" },
    { sub: 55, mnemonic: "i32x4.eq", sig: "v128_binary" },
    { sub: 56, mnemonic: "i32x4.ne", sig: "v128_binary" },
    { sub: 57, mnemonic: "i32x4.lt_s", sig: "v128_binary" },
    { sub: 58, mnemonic: "i32x4.lt_u", sig: "v128_binary" },
    { sub: 59, mnemonic: "i32x4.gt_s", sig: "v128_binary" },
    { sub: 60, mnemonic: "i32x4.gt_u", sig: "v128_binary" },
    { sub: 61, mnemonic: "i32x4.le_s", sig: "v128_binary" },
    { sub: 62, mnemonic: "i32x4.le_u", sig: "v128_binary" },
    { sub: 63, mnemonic: "i32x4.ge_s", sig: "v128_binary" },
    { sub: 64, mnemonic: "i32x4.ge_u", sig: "v128_binary" },
    { sub: 65, mnemonic: "f32x4.eq", sig: "v128_binary" },
    { sub: 66, mnemonic: "f32x4.ne", sig: "v128_binary" },
    { sub: 67, mnemonic: "f32x4.lt", sig: "v128_binary" },
    { sub: 68, mnemonic: "f32x4.gt", sig: "v128_binary" },
    { sub: 69, mnemonic: "f32x4.le", sig: "v128_binary" },
    { sub: 70, mnemonic: "f32x4.ge", sig: "v128_binary" },
    { sub: 71, mnemonic: "f64x2.eq", sig: "v128_binary" },
    { sub: 72, mnemonic: "f64x2.ne", sig: "v128_binary" },
    { sub: 73, mnemonic: "f64x2.lt", sig: "v128_binary" },
    { sub: 74, mnemonic: "f64x2.gt", sig: "v128_binary" },
    { sub: 75, mnemonic: "f64x2.le", sig: "v128_binary" },
    { sub: 76, mnemonic: "f64x2.ge", sig: "v128_binary" },
    // 77..83: v128 bitwise & any_true
    { sub: 77, mnemonic: "v128.not", sig: "v128_unary" },
    { sub: 78, mnemonic: "v128.and", sig: "v128_binary" },
    { sub: 79, mnemonic: "v128.andnot", sig: "v128_binary" },
    { sub: 80, mnemonic: "v128.or", sig: "v128_binary" },
    { sub: 81, mnemonic: "v128.xor", sig: "v128_binary" },
    { sub: 82, mnemonic: "v128.bitselect", sig: "v128_ternary" },
    { sub: 83, mnemonic: "v128.any_true", sig: "v128_to_i32" },
    // 84..93: lane memory ops & load*_zero
    { sub: 84, mnemonic: "v128.load8_lane", sig: "load_lane", watImm: " offset=1 15" },
    { sub: 85, mnemonic: "v128.load16_lane", sig: "load_lane", watImm: " offset=2 align=1 7" },
    { sub: 86, mnemonic: "v128.load32_lane", sig: "load_lane", watImm: " offset=4 align=2 3" },
    { sub: 87, mnemonic: "v128.load64_lane", sig: "load_lane", watImm: " offset=8 align=4 1" },
    { sub: 88, mnemonic: "v128.store8_lane", sig: "store_lane", watImm: " offset=1 15" },
    { sub: 89, mnemonic: "v128.store16_lane", sig: "store_lane", watImm: " offset=2 align=1 7" },
    { sub: 90, mnemonic: "v128.store32_lane", sig: "store_lane", watImm: " offset=4 align=2 3" },
    { sub: 91, mnemonic: "v128.store64_lane", sig: "store_lane", watImm: " offset=8 align=4 1" },
    { sub: 92, mnemonic: "v128.load32_zero", sig: "mem_load", watImm: " offset=4 align=2" },
    { sub: 93, mnemonic: "v128.load64_zero", sig: "mem_load", watImm: " offset=8 align=4" },
    // 94..95: float demote/promote
    { sub: 94, mnemonic: "f32x4.demote_f64x2_zero", sig: "v128_unary" },
    { sub: 95, mnemonic: "f64x2.promote_low_f32x4", sig: "v128_unary" },
    // 96..127: i8x16 + float rounding + extadd_pairwise
    { sub: 96, mnemonic: "i8x16.abs", sig: "v128_unary" },
    { sub: 97, mnemonic: "i8x16.neg", sig: "v128_unary" },
    { sub: 98, mnemonic: "i8x16.popcnt", sig: "v128_unary" },
    { sub: 99, mnemonic: "i8x16.all_true", sig: "v128_to_i32" },
    { sub: 100, mnemonic: "i8x16.bitmask", sig: "v128_to_i32" },
    { sub: 101, mnemonic: "i8x16.narrow_i16x8_s", sig: "v128_binary" },
    { sub: 102, mnemonic: "i8x16.narrow_i16x8_u", sig: "v128_binary" },
    { sub: 103, mnemonic: "f32x4.ceil", sig: "v128_unary" },
    { sub: 104, mnemonic: "f32x4.floor", sig: "v128_unary" },
    { sub: 105, mnemonic: "f32x4.trunc", sig: "v128_unary" },
    { sub: 106, mnemonic: "f32x4.nearest", sig: "v128_unary" },
    { sub: 107, mnemonic: "i8x16.shl", sig: "v128_shift" },
    { sub: 108, mnemonic: "i8x16.shr_s", sig: "v128_shift" },
    { sub: 109, mnemonic: "i8x16.shr_u", sig: "v128_shift" },
    { sub: 110, mnemonic: "i8x16.add", sig: "v128_binary" },
    { sub: 111, mnemonic: "i8x16.add_sat_s", sig: "v128_binary" },
    { sub: 112, mnemonic: "i8x16.add_sat_u", sig: "v128_binary" },
    { sub: 113, mnemonic: "i8x16.sub", sig: "v128_binary" },
    { sub: 114, mnemonic: "i8x16.sub_sat_s", sig: "v128_binary" },
    { sub: 115, mnemonic: "i8x16.sub_sat_u", sig: "v128_binary" },
    { sub: 116, mnemonic: "f64x2.ceil", sig: "v128_unary" },
    { sub: 117, mnemonic: "f64x2.floor", sig: "v128_unary" },
    { sub: 118, mnemonic: "i8x16.min_s", sig: "v128_binary" },
    { sub: 119, mnemonic: "i8x16.min_u", sig: "v128_binary" },
    { sub: 120, mnemonic: "i8x16.max_s", sig: "v128_binary" },
    { sub: 121, mnemonic: "i8x16.max_u", sig: "v128_binary" },
    { sub: 122, mnemonic: "f64x2.trunc", sig: "v128_unary" },
    { sub: 123, mnemonic: "i8x16.avgr_u", sig: "v128_binary" },
    { sub: 124, mnemonic: "i16x8.extadd_pairwise_i8x16_s", sig: "v128_unary" },
    { sub: 125, mnemonic: "i16x8.extadd_pairwise_i8x16_u", sig: "v128_unary" },
    { sub: 126, mnemonic: "i32x4.extadd_pairwise_i16x8_s", sig: "v128_unary" },
    { sub: 127, mnemonic: "i32x4.extadd_pairwise_i16x8_u", sig: "v128_unary" },
    // 128..159: i16x8 + f64x2.nearest (154 unassigned)
    { sub: 128, mnemonic: "i16x8.abs", sig: "v128_unary" },
    { sub: 129, mnemonic: "i16x8.neg", sig: "v128_unary" },
    { sub: 130, mnemonic: "i16x8.q15mulr_sat_s", sig: "v128_binary" },
    { sub: 131, mnemonic: "i16x8.all_true", sig: "v128_to_i32" },
    { sub: 132, mnemonic: "i16x8.bitmask", sig: "v128_to_i32" },
    { sub: 133, mnemonic: "i16x8.narrow_i32x4_s", sig: "v128_binary" },
    { sub: 134, mnemonic: "i16x8.narrow_i32x4_u", sig: "v128_binary" },
    { sub: 135, mnemonic: "i16x8.extend_low_i8x16_s", sig: "v128_unary" },
    { sub: 136, mnemonic: "i16x8.extend_high_i8x16_s", sig: "v128_unary" },
    { sub: 137, mnemonic: "i16x8.extend_low_i8x16_u", sig: "v128_unary" },
    { sub: 138, mnemonic: "i16x8.extend_high_i8x16_u", sig: "v128_unary" },
    { sub: 139, mnemonic: "i16x8.shl", sig: "v128_shift" },
    { sub: 140, mnemonic: "i16x8.shr_s", sig: "v128_shift" },
    { sub: 141, mnemonic: "i16x8.shr_u", sig: "v128_shift" },
    { sub: 142, mnemonic: "i16x8.add", sig: "v128_binary" },
    { sub: 143, mnemonic: "i16x8.add_sat_s", sig: "v128_binary" },
    { sub: 144, mnemonic: "i16x8.add_sat_u", sig: "v128_binary" },
    { sub: 145, mnemonic: "i16x8.sub", sig: "v128_binary" },
    { sub: 146, mnemonic: "i16x8.sub_sat_s", sig: "v128_binary" },
    { sub: 147, mnemonic: "i16x8.sub_sat_u", sig: "v128_binary" },
    { sub: 148, mnemonic: "f64x2.nearest", sig: "v128_unary" },
    { sub: 149, mnemonic: "i16x8.mul", sig: "v128_binary" },
    { sub: 150, mnemonic: "i16x8.min_s", sig: "v128_binary" },
    { sub: 151, mnemonic: "i16x8.min_u", sig: "v128_binary" },
    { sub: 152, mnemonic: "i16x8.max_s", sig: "v128_binary" },
    { sub: 153, mnemonic: "i16x8.max_u", sig: "v128_binary" },
    { sub: 155, mnemonic: "i16x8.avgr_u", sig: "v128_binary" },
    { sub: 156, mnemonic: "i16x8.extmul_low_i8x16_s", sig: "v128_binary" },
    { sub: 157, mnemonic: "i16x8.extmul_high_i8x16_s", sig: "v128_binary" },
    { sub: 158, mnemonic: "i16x8.extmul_low_i8x16_u", sig: "v128_binary" },
    { sub: 159, mnemonic: "i16x8.extmul_high_i8x16_u", sig: "v128_binary" },
    // 160..191: i32x4 (162, 165, 166, 175, 176, 178, 179, 180, 187 unassigned)
    { sub: 160, mnemonic: "i32x4.abs", sig: "v128_unary" },
    { sub: 161, mnemonic: "i32x4.neg", sig: "v128_unary" },
    { sub: 163, mnemonic: "i32x4.all_true", sig: "v128_to_i32" },
    { sub: 164, mnemonic: "i32x4.bitmask", sig: "v128_to_i32" },
    { sub: 167, mnemonic: "i32x4.extend_low_i16x8_s", sig: "v128_unary" },
    { sub: 168, mnemonic: "i32x4.extend_high_i16x8_s", sig: "v128_unary" },
    { sub: 169, mnemonic: "i32x4.extend_low_i16x8_u", sig: "v128_unary" },
    { sub: 170, mnemonic: "i32x4.extend_high_i16x8_u", sig: "v128_unary" },
    { sub: 171, mnemonic: "i32x4.shl", sig: "v128_shift" },
    { sub: 172, mnemonic: "i32x4.shr_s", sig: "v128_shift" },
    { sub: 173, mnemonic: "i32x4.shr_u", sig: "v128_shift" },
    { sub: 174, mnemonic: "i32x4.add", sig: "v128_binary" },
    { sub: 177, mnemonic: "i32x4.sub", sig: "v128_binary" },
    { sub: 181, mnemonic: "i32x4.mul", sig: "v128_binary" },
    { sub: 182, mnemonic: "i32x4.min_s", sig: "v128_binary" },
    { sub: 183, mnemonic: "i32x4.min_u", sig: "v128_binary" },
    { sub: 184, mnemonic: "i32x4.max_s", sig: "v128_binary" },
    { sub: 185, mnemonic: "i32x4.max_u", sig: "v128_binary" },
    { sub: 186, mnemonic: "i32x4.dot_i16x8_s", sig: "v128_binary" },
    { sub: 188, mnemonic: "i32x4.extmul_low_i16x8_s", sig: "v128_binary" },
    { sub: 189, mnemonic: "i32x4.extmul_high_i16x8_s", sig: "v128_binary" },
    { sub: 190, mnemonic: "i32x4.extmul_low_i16x8_u", sig: "v128_binary" },
    { sub: 191, mnemonic: "i32x4.extmul_high_i16x8_u", sig: "v128_binary" },
    // 192..223: i64x2 (194, 197, 198, 207, 208, 210, 211, 212 unassigned)
    { sub: 192, mnemonic: "i64x2.abs", sig: "v128_unary" },
    { sub: 193, mnemonic: "i64x2.neg", sig: "v128_unary" },
    { sub: 195, mnemonic: "i64x2.all_true", sig: "v128_to_i32" },
    { sub: 196, mnemonic: "i64x2.bitmask", sig: "v128_to_i32" },
    { sub: 199, mnemonic: "i64x2.extend_low_i32x4_s", sig: "v128_unary" },
    { sub: 200, mnemonic: "i64x2.extend_high_i32x4_s", sig: "v128_unary" },
    { sub: 201, mnemonic: "i64x2.extend_low_i32x4_u", sig: "v128_unary" },
    { sub: 202, mnemonic: "i64x2.extend_high_i32x4_u", sig: "v128_unary" },
    { sub: 203, mnemonic: "i64x2.shl", sig: "v128_shift" },
    { sub: 204, mnemonic: "i64x2.shr_s", sig: "v128_shift" },
    { sub: 205, mnemonic: "i64x2.shr_u", sig: "v128_shift" },
    { sub: 206, mnemonic: "i64x2.add", sig: "v128_binary" },
    { sub: 209, mnemonic: "i64x2.sub", sig: "v128_binary" },
    { sub: 213, mnemonic: "i64x2.mul", sig: "v128_binary" },
    { sub: 214, mnemonic: "i64x2.eq", sig: "v128_binary" },
    { sub: 215, mnemonic: "i64x2.ne", sig: "v128_binary" },
    { sub: 216, mnemonic: "i64x2.lt_s", sig: "v128_binary" },
    { sub: 217, mnemonic: "i64x2.gt_s", sig: "v128_binary" },
    { sub: 218, mnemonic: "i64x2.le_s", sig: "v128_binary" },
    { sub: 219, mnemonic: "i64x2.ge_s", sig: "v128_binary" },
    { sub: 220, mnemonic: "i64x2.extmul_low_i32x4_s", sig: "v128_binary" },
    { sub: 221, mnemonic: "i64x2.extmul_high_i32x4_s", sig: "v128_binary" },
    { sub: 222, mnemonic: "i64x2.extmul_low_i32x4_u", sig: "v128_binary" },
    { sub: 223, mnemonic: "i64x2.extmul_high_i32x4_u", sig: "v128_binary" },
    // 224..235: f32x4 (226 unassigned)
    { sub: 224, mnemonic: "f32x4.abs", sig: "v128_unary" },
    { sub: 225, mnemonic: "f32x4.neg", sig: "v128_unary" },
    { sub: 227, mnemonic: "f32x4.sqrt", sig: "v128_unary" },
    { sub: 228, mnemonic: "f32x4.add", sig: "v128_binary" },
    { sub: 229, mnemonic: "f32x4.sub", sig: "v128_binary" },
    { sub: 230, mnemonic: "f32x4.mul", sig: "v128_binary" },
    { sub: 231, mnemonic: "f32x4.div", sig: "v128_binary" },
    { sub: 232, mnemonic: "f32x4.min", sig: "v128_binary" },
    { sub: 233, mnemonic: "f32x4.max", sig: "v128_binary" },
    { sub: 234, mnemonic: "f32x4.pmin", sig: "v128_binary" },
    { sub: 235, mnemonic: "f32x4.pmax", sig: "v128_binary" },
    // 236..247: f64x2 (238 unassigned)
    { sub: 236, mnemonic: "f64x2.abs", sig: "v128_unary" },
    { sub: 237, mnemonic: "f64x2.neg", sig: "v128_unary" },
    { sub: 239, mnemonic: "f64x2.sqrt", sig: "v128_unary" },
    { sub: 240, mnemonic: "f64x2.add", sig: "v128_binary" },
    { sub: 241, mnemonic: "f64x2.sub", sig: "v128_binary" },
    { sub: 242, mnemonic: "f64x2.mul", sig: "v128_binary" },
    { sub: 243, mnemonic: "f64x2.div", sig: "v128_binary" },
    { sub: 244, mnemonic: "f64x2.min", sig: "v128_binary" },
    { sub: 245, mnemonic: "f64x2.max", sig: "v128_binary" },
    { sub: 246, mnemonic: "f64x2.pmin", sig: "v128_binary" },
    { sub: 247, mnemonic: "f64x2.pmax", sig: "v128_binary" },
    // 248..255: int <-> float conversions
    { sub: 248, mnemonic: "i32x4.trunc_sat_f32x4_s", sig: "v128_unary" },
    { sub: 249, mnemonic: "i32x4.trunc_sat_f32x4_u", sig: "v128_unary" },
    { sub: 250, mnemonic: "f32x4.convert_i32x4_s", sig: "v128_unary" },
    { sub: 251, mnemonic: "f32x4.convert_i32x4_u", sig: "v128_unary" },
    { sub: 252, mnemonic: "i32x4.trunc_sat_f64x2_s_zero", sig: "v128_unary" },
    { sub: 253, mnemonic: "i32x4.trunc_sat_f64x2_u_zero", sig: "v128_unary" },
    { sub: 254, mnemonic: "f64x2.convert_low_i32x4_s", sig: "v128_unary" },
    { sub: 255, mnemonic: "f64x2.convert_low_i32x4_u", sig: "v128_unary" },
];

const UNASSIGNED_SUB_OPS_0_255: readonly number[] = [
    154, 162, 165, 166, 175, 176, 178, 179, 180, 187,
    194, 197, 198, 207, 208, 210, 211, 212, 226, 238,
];

function hasWasmTools(): boolean {
    try {
        execFileSync("wasm-tools", ["--version"], { stdio: "ignore" });
        return true;
    } catch {
        return false;
    }
}

function wasmToolsParse(wat: string): Uint8Array {
    return new Uint8Array(
        execFileSync("wasm-tools", ["parse", "-"], {
            input: wat,
            stdio: ["pipe", "pipe", "pipe"],
        }),
    );
}

function wasmToolsValidate(wasm: Uint8Array): void {
    execFileSync("wasm-tools", ["validate", "-"], {
        input: wasm,
        stdio: ["pipe", "pipe", "pipe"],
    });
}

function uleb(v: number): number[] {
    const out: number[] = [];
    let x = v >>> 0;
    do {
        let b = x & 0x7f;
        x >>>= 7;
        if (x !== 0) b |= 0x80;
        out.push(b);
    } while (x !== 0);
    return out;
}

function buildRawSingleFuncModule(bodyInstrs: number[], extraBodies: number[][] = []): Uint8Array {
    const bodies = [...extraBodies, bodyInstrs].map((instrs) => {
        const raw = [0, ...instrs, 0x0b];
        return [...uleb(raw.length), ...raw];
    });
    const typeSec = [1, 4, 1, 0x60, 0, 0];
    const funcPayload = [...uleb(bodies.length), ...bodies.map(() => 0)];
    const funcSec = [3, ...uleb(funcPayload.length), ...funcPayload];
    const codePayload = [...uleb(bodies.length), ...bodies.flat()];
    const codeSec = [10, ...uleb(codePayload.length), ...codePayload];
    return new Uint8Array([
        0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
        ...typeSec,
        ...funcSec,
        ...codeSec,
    ]);
}

function emitWatFuncForOp(op: SimdOpSpec): string {
    const instr = `${op.mnemonic}${op.watImm ?? ""}`;
    const name = `$op_${op.sub}`;
    switch (op.sig) {
        case "mem_load":
            return `  (func ${name} (param i32) (result v128)\n    local.get 0\n    ${instr}\n  )`;
        case "mem_store":
            return `  (func ${name} (param i32 v128)\n    local.get 0\n    local.get 1\n    ${instr}\n  )`;
        case "const":
            return `  (func ${name} (result v128)\n    ${instr}\n  )`;
        case "shuffle":
            return `  (func ${name} (param v128 v128) (result v128)\n    local.get 0\n    local.get 1\n    ${instr}\n  )`;
        case "splat_i32":
            return `  (func ${name} (param i32) (result v128)\n    local.get 0\n    ${instr}\n  )`;
        case "splat_i64":
            return `  (func ${name} (param i64) (result v128)\n    local.get 0\n    ${instr}\n  )`;
        case "splat_f32":
            return `  (func ${name} (param f32) (result v128)\n    local.get 0\n    ${instr}\n  )`;
        case "splat_f64":
            return `  (func ${name} (param f64) (result v128)\n    local.get 0\n    ${instr}\n  )`;
        case "extract_i32":
            return `  (func ${name} (param v128) (result i32)\n    local.get 0\n    ${instr}\n  )`;
        case "replace_i32":
            return `  (func ${name} (param v128 i32) (result v128)\n    local.get 0\n    local.get 1\n    ${instr}\n  )`;
        case "extract_i64":
            return `  (func ${name} (param v128) (result i64)\n    local.get 0\n    ${instr}\n  )`;
        case "replace_i64":
            return `  (func ${name} (param v128 i64) (result v128)\n    local.get 0\n    local.get 1\n    ${instr}\n  )`;
        case "extract_f32":
            return `  (func ${name} (param v128) (result f32)\n    local.get 0\n    ${instr}\n  )`;
        case "replace_f32":
            return `  (func ${name} (param v128 f32) (result v128)\n    local.get 0\n    local.get 1\n    ${instr}\n  )`;
        case "extract_f64":
            return `  (func ${name} (param v128) (result f64)\n    local.get 0\n    ${instr}\n  )`;
        case "replace_f64":
            return `  (func ${name} (param v128 f64) (result v128)\n    local.get 0\n    local.get 1\n    ${instr}\n  )`;
        case "load_lane":
            return `  (func ${name} (param i32 v128) (result v128)\n    local.get 0\n    local.get 1\n    ${instr}\n  )`;
        case "store_lane":
            return `  (func ${name} (param i32 v128)\n    local.get 0\n    local.get 1\n    ${instr}\n  )`;
        case "v128_unary":
            return `  (func ${name} (param v128) (result v128)\n    local.get 0\n    ${instr}\n  )`;
        case "v128_binary":
            return `  (func ${name} (param v128 v128) (result v128)\n    local.get 0\n    local.get 1\n    ${instr}\n  )`;
        case "v128_ternary":
            return `  (func ${name} (param v128 v128 v128) (result v128)\n    local.get 0\n    local.get 1\n    local.get 2\n    ${instr}\n  )`;
        case "v128_to_i32":
            return `  (func ${name} (param v128) (result i32)\n    local.get 0\n    ${instr}\n  )`;
        case "v128_shift":
            return `  (func ${name} (param v128 i32) (result v128)\n    local.get 0\n    local.get 1\n    ${instr}\n  )`;
    }
}

function containsSubsequence(haystack: Uint8Array, needle: number[]): boolean {
    outer: for (let i = 0; i <= haystack.length - needle.length; i++) {
        for (let j = 0; j < needle.length; j++) {
            if (haystack[i + j] !== needle[j]) continue outer;
        }
        return true;
    }
    return false;
}

describe("Pure-Edict WAT disassembler: complete WASM 1.0 SIMD 0xFD & fail-closed errors", () => {
    const wasmToolsAvailable = hasWasmTools();

    it("partitions 0..255 completely into 236 standard SIMD opcodes + 20 unassigned slots", () => {
        expect(STANDARD_SIMD_OPS.length).toBe(236);
        expect(UNASSIGNED_SUB_OPS_0_255.length).toBe(20);
        const seen = new Set<number>([
            ...STANDARD_SIMD_OPS.map((o) => o.sub),
            ...UNASSIGNED_SUB_OPS_0_255,
        ]);
        expect(seen.size).toBe(256);
        for (let i = 0; i < 256; i++) {
            expect(seen.has(i), `slot ${i} missing from partition`).toBe(true);
        }
    });

    it.skipIf(!wasmToolsAvailable)(
        "round-trips ALL 236 standard WASM 1.0 0xFD SIMD opcodes through wasm-tools parse -> disassembleWasmToWat -> wasm-tools parse -> wasm-tools validate",
        () => {
            const sourceWat = [
                "(module",
                "  (memory 1)",
                ...STANDARD_SIMD_OPS.map(emitWatFuncForOp),
                ")",
            ].join("\n");

            const origWasm = wasmToolsParse(sourceWat);
            expect(WebAssembly.validate(origWasm as BufferSource)).toBe(true);
            wasmToolsValidate(origWasm);

            // Verify every single one of the 236 binary 0xFD <uleb(sub)> sequences is present
            for (const op of STANDARD_SIMD_OPS) {
                expect(
                    containsSubsequence(origWasm, [0xfd, ...uleb(op.sub)]),
                    `missing binary encoding 0xFD ${op.sub} (${op.mnemonic})`,
                ).toBe(true);
            }

            // Disassemble via pure-Edict wat-disassembler.wasm
            const disasmWat = disassembleWasmToWat(origWasm);
            expect(disasmWat.startsWith("(module\n")).toBe(true);
            expect(disasmWat).not.toContain("simd_opcode");
            expect(disasmWat).not.toContain("unknown_opcode");
            expect(disasmWat).not.toContain(";; error:");
            expect(disasmWat).not.toContain(";; truncated");

            // Every single one of the 236 mnemonics must appear in the disassembled WAT
            for (const op of STANDARD_SIMD_OPS) {
                expect(
                    disasmWat,
                    `missing mnemonic for 0xFD ${op.sub}: ${op.mnemonic}`,
                ).toContain(op.mnemonic);
            }

            // Re-assemble the disassembled WAT with wasm-tools parse and validate!
            const roundTripWasm = wasmToolsParse(disasmWat);
            expect(WebAssembly.validate(roundTripWasm as BufferSource)).toBe(true);
            wasmToolsValidate(roundTripWasm);

            // Verify re-disassembly is exact and idempotent
            const secondWat = disassembleWasmToWat(roundTripWasm);
            expect(secondWat).toBe(disasmWat);
        },
    );

    it.skipIf(!wasmToolsAvailable)(
        "Astra Finding #1 repro: i16x8.extend_low_i8x16_u round-trips and returns 5 on V8 (NOT 1285)",
        () => {
            const reproWat = `(module
  (func (export "extend_low_u") (result i32)
    v128.const i8x16 5 5 0 0 0 0 0 0 0 0 0 0 0 0 0 0
    i16x8.extend_low_i8x16_u
    i16x8.extract_lane_u 0
  )
  (func (export "extend_high_s") (result i32)
    v128.const i8x16 0 0 0 0 0 0 0 0 5 5 0 0 0 0 0 0
    i16x8.extend_high_i8x16_s
    i16x8.extract_lane_s 0
  )
)`;
            const origWasm = wasmToolsParse(reproWat);
            wasmToolsValidate(origWasm);
            // Exact binary encodings: 137 = 0x89 0x01 (extend_low_i8x16_u), 136 = 0x88 0x01 (extend_high_i8x16_s)
            expect(containsSubsequence(origWasm, [0xfd, 0x89, 0x01])).toBe(true);
            expect(containsSubsequence(origWasm, [0xfd, 0x88, 0x01])).toBe(true);

            const origInst = new WebAssembly.Instance(new WebAssembly.Module(origWasm as BufferSource));
            expect((origInst.exports.extend_low_u as () => number)()).toBe(5);
            expect((origInst.exports.extend_high_s as () => number)()).toBe(5);

            const disasmWat = disassembleWasmToWat(origWasm);
            expect(disasmWat).toContain("i16x8.extend_low_i8x16_u");
            expect(disasmWat).toContain("i16x8.extend_high_i8x16_s");
            expect(disasmWat).not.toContain("simd_opcode");

            const reparsedWasm = wasmToolsParse(disasmWat);
            wasmToolsValidate(reparsedWasm);

            const rtInst = new WebAssembly.Instance(new WebAssembly.Module(reparsedWasm as BufferSource));
            const lowResult = (rtInst.exports.extend_low_u as () => number)();
            const highResult = (rtInst.exports.extend_high_s as () => number)();
            expect(lowResult).toBe(5);
            expect(lowResult).not.toBe(1285);
            expect(highResult).toBe(5);
            expect(highResult).not.toBe(1285);
        },
    );

    it("fails closed (throws Error) on unknown/unsupported 0xFD sub-opcodes and never emits a silent comment", () => {
        // Explicit prompt repro: sub-opcode 511 (0xFD 0xFF 0x03)
        const unknown511 = buildRawSingleFuncModule([0xfd, 0xff, 0x03]);
        expect(() => disassembleWasmToWat(unknown511)).toThrow(/unsupported SIMD opcode 0xfd 511/);

        // Relaxed SIMD sub-opcode 256 (0xFD 0x80 0x02) must also fail closed
        const relaxed256 = buildRawSingleFuncModule([0xfd, 0x80, 0x02]);
        expect(() => disassembleWasmToWat(relaxed256)).toThrow(/unsupported SIMD opcode 0xfd 256/);

        // All 20 unassigned slots in 0..255 must fail closed
        for (const sub of UNASSIGNED_SUB_OPS_0_255) {
            const mod = buildRawSingleFuncModule([0xfd, ...uleb(sub)]);
            expect(
                () => disassembleWasmToWat(mod),
                `unassigned slot 0xFD ${sub} must throw`,
            ).toThrow(new RegExp(`unsupported SIMD opcode 0xfd ${sub}\\b`));
        }

        // Error in a later function (func 1 after a valid func 0) must propagate out of emit_funcs & disassemble_wasm
        const multiFuncUnknown = buildRawSingleFuncModule([0xfd, 0xff, 0x03], [[0x01]]);
        expect(() => disassembleWasmToWat(multiFuncUnknown)).toThrow(/unsupported SIMD opcode 0xfd 511/);
    });

    it("fails closed on truncated 0xFD instructions and leaves cached disassembler instance healthy", () => {
        const truncatedCases: Array<{ label: string; body: number[]; pattern: RegExp }> = [
            {
                label: "truncated 0xFD sub-opcode (unterminated LEB128)",
                body: [0xfd, 0x80],
                pattern: /truncated SIMD opcode 0xfd/,
            },
            {
                label: "truncated v128.const (< 16 bytes)",
                body: [0xfd, 12, 1, 2, 3, 4],
                pattern: /truncated v128\.const/,
            },
            {
                label: "truncated i8x16.shuffle (< 16 bytes)",
                body: [0xfd, 13, 0, 1, 2],
                pattern: /truncated i8x16\.shuffle/,
            },
            {
                label: "truncated v128.load memarg",
                body: [0xfd, 0, 0x80],
                pattern: /truncated v128\.load/,
            },
            {
                label: "truncated i8x16.extract_lane_s (missing lane byte)",
                body: [0xfd, 21],
                pattern: /truncated i8x16\.extract_lane_s/,
            },
            {
                label: "truncated v128.load8_lane (missing lane byte)",
                body: [0xfd, 84, 0, 0],
                pattern: /truncated v128\.load8_lane/,
            },
        ];

        for (const tc of truncatedCases) {
            // Craft a body whose declared byte length ends immediately after tc.body (no trailing 0x0B)
            const raw = [0, ...tc.body];
            const body = [...uleb(raw.length), ...raw];
            const codePayload = [1, ...body];
            const mod = new Uint8Array([
                0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
                1, 4, 1, 0x60, 0, 0,
                3, 2, 1, 0,
                10, ...uleb(codePayload.length), ...codePayload,
            ]);
            expect(() => disassembleWasmToWat(mod), tc.label).toThrow(tc.pattern);
        }

        // Verify cached instance remains healthy after errors
        const valid = buildRawSingleFuncModule([0x01]);
        expect(disassembleWasmToWat(valid)).toContain("nop");
    });
});

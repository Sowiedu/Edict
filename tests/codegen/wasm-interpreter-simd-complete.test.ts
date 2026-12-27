// =============================================================================
// Complete WASM 1.0 SIMD (all 236 0xFD opcodes) + Multi-Memory Parity Tests
// =============================================================================
// Verifies bit-for-bit execution parity between `src/codegen/wasm-interpreter.ts`
// and native V8 `WebAssembly.Instance` across:
//   1. Multi-memory isolation & operations (Section 2/5/7/11, scalar loads/stores
//      0x28..0x3E, memory.size/grow, memory.copy/fill, SIMD loads/stores, prescan)
//   2. Every single standard WASM 1.0 SIMD 0xFD opcode (all 236 opcodes),
//      including saturation, narrowing, extending, extmul, dot, q15mulr,
//      shifts, rounding ties-to-even, NaN, and -0.0 edge cases.

import { describe, it, expect } from "vitest";
import { wasmInstantiate } from "../../src/codegen/wasm-interpreter.js";

// =============================================================================
// Minimal Spec-Compliant WASM Binary Encoding Helpers
// =============================================================================

const I32 = 0x7F;
const I64 = 0x7E;
const F32 = 0x7D;
const F64 = 0x7C;
const V128 = 0x7B;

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
    for (;;) {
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

function strBytes(s: string): number[] {
    const raw = Array.from(new TextEncoder().encode(s));
    return [...uleb(raw.length), ...raw];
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
        ...locals.flatMap(([count, vt]) => [...uleb(count), vt]),
        ...instrs,
        0x0B,
    ];
    return [...uleb(body.length), ...body];
}

function fd(subOp: number, ...imms: number[]): number[] {
    return [0xFD, ...uleb(subOp), ...imms];
}

function memArg(align: number, offset: number, memIdx = 0): number[] {
    if (memIdx === 0) return [...uleb(align), ...uleb(offset)];
    return [...uleb(align | 0x40), ...uleb(memIdx), ...uleb(offset)];
}

function i32Const(n: number): number[] {
    return [0x41, ...sleb(n)];
}

function buildModule(sections: number[][]): Uint8Array {
    return new Uint8Array([
        0x00, 0x61, 0x73, 0x6D, 0x01, 0x00, 0x00, 0x00,
        ...sections.flat(),
    ]);
}

// =============================================================================
// Vector Construction & Bit-Exact Comparison Helpers
// =============================================================================

function vecI8(vals: number[]): Uint8Array {
    const out = new Uint8Array(16);
    for (let i = 0; i < 16; i++) out[i] = vals[i]! & 0xFF;
    return out;
}

function vecI16(vals: number[]): Uint8Array {
    const out = new Uint8Array(16);
    const dv = new DataView(out.buffer);
    for (let i = 0; i < 8; i++) dv.setInt16(i * 2, vals[i]!, true);
    return out;
}

function vecI32(vals: number[]): Uint8Array {
    const out = new Uint8Array(16);
    const dv = new DataView(out.buffer);
    for (let i = 0; i < 4; i++) dv.setInt32(i * 4, vals[i]!, true);
    return out;
}

function vecI64(vals: bigint[]): Uint8Array {
    const out = new Uint8Array(16);
    const dv = new DataView(out.buffer);
    for (let i = 0; i < 2; i++) dv.setBigInt64(i * 8, vals[i]!, true);
    return out;
}

function vecF32(vals: number[]): Uint8Array {
    const out = new Uint8Array(16);
    const dv = new DataView(out.buffer);
    for (let i = 0; i < 4; i++) dv.setFloat32(i * 4, vals[i]!, true);
    return out;
}

function vecF64(vals: number[]): Uint8Array {
    const out = new Uint8Array(16);
    const dv = new DataView(out.buffer);
    for (let i = 0; i < 2; i++) dv.setFloat64(i * 8, vals[i]!, true);
    return out;
}

function assertVecEqual(
    actual: Uint8Array,
    expected: Uint8Array,
    label: string,
    floatLaneWidth?: 4 | 8,
): void {
    if (!floatLaneWidth) {
        expect(Array.from(actual), label).toEqual(Array.from(expected));
        return;
    }
    const dvA = new DataView(actual.buffer, actual.byteOffset, 16);
    const dvE = new DataView(expected.buffer, expected.byteOffset, 16);
    const lanes = 16 / floatLaneWidth;
    for (let i = 0; i < lanes; i++) {
        const off = i * floatLaneWidth;
        if (floatLaneWidth === 4) {
            const fa = dvA.getFloat32(off, true);
            const fe = dvE.getFloat32(off, true);
            if (Number.isNaN(fe)) {
                expect(Number.isNaN(fa), `${label} lane ${i} expected NaN`).toBe(true);
            } else {
                expect(dvA.getUint32(off, true), `${label} lane ${i} bits`).toBe(dvE.getUint32(off, true));
            }
        } else {
            const fa = dvA.getFloat64(off, true);
            const fe = dvE.getFloat64(off, true);
            if (Number.isNaN(fe)) {
                expect(Number.isNaN(fa), `${label} lane ${i} expected NaN`).toBe(true);
            } else {
                expect(dvA.getBigUint64(off, true), `${label} lane ${i} bits`).toBe(dvE.getBigUint64(off, true));
            }
        }
    }
}

// =============================================================================
// Part 1: Multi-Memory Isolation & Operations (Astra Finding #2)
// =============================================================================

describe("WASM interpreter — multi-memory support (Finding #2)", () => {
    it("exact Astra repro: v128.load 1 reads empty memory 1 (returns 0, not 'A' from mem 0) and v128.store 1 isolates mem 1", () => {
        // Two memories: mem0 has 'A' (65) at byte 0 via data segment flag 0; mem1 is empty.
        // Functions:
        //   0: load_m0() -> i32   (v128.load mem=0 at 0, extract byte 0)
        //   1: load_m1() -> i32   (v128.load mem=1 at 0, extract byte 0)
        //   2: store_m1(val: i32) -> ()  (v128.store mem=1 at 0 of i8x16.splat(val))
        const wasm = buildModule([
            section(1, [
                ...uleb(2),
                ...funcType([], [I32]),
                ...funcType([I32], []),
            ]),
            section(3, [...uleb(3), 0, 0, 1]),
            section(5, [
                ...uleb(2),
                0x00, ...uleb(1), // mem 0: initial 1
                0x00, ...uleb(1), // mem 1: initial 1
            ]),
            section(7, [
                ...uleb(5),
                ...strBytes("mem0"), 0x02, 0,
                ...strBytes("mem1"), 0x02, 1,
                ...strBytes("load_m0"), 0x00, 0,
                ...strBytes("load_m1"), 0x00, 1,
                ...strBytes("store_m1"), 0x00, 2,
            ]),
            section(10, [
                ...uleb(3),
                ...funcBody([], [...i32Const(0), ...fd(0, ...memArg(4, 0, 0)), ...fd(22, 0)]),
                ...funcBody([], [...i32Const(0), ...fd(0, ...memArg(4, 0, 1)), ...fd(22, 0)]),
                ...funcBody([], [...i32Const(0), 0x20, 0, ...fd(15), ...fd(11, ...memArg(4, 0, 1))]),
            ]),
            section(11, [
                ...uleb(1),
                0x00, ...i32Const(0), 0x0B, ...uleb(1), 65, // 'A' in mem 0 at 0
            ]),
        ]);

        expect(WebAssembly.validate(wasm as BufferSource)).toBe(true);

        const v8 = new WebAssembly.Instance(new WebAssembly.Module(wasm as BufferSource)).exports as Record<string, any>;
        const js = wasmInstantiate(wasm).instance.exports as Record<string, any>;

        expect(v8.load_m0()).toBe(65);
        expect(js.load_m0()).toBe(65);
        expect(v8.load_m1()).toBe(0);
        expect(js.load_m1()).toBe(0);

        v8.store_m1(0x5A);
        js.store_m1(0x5A);

        // mem 1 updated, mem 0 completely untouched
        expect(v8.load_m1()).toBe(0x5A);
        expect(js.load_m1()).toBe(0x5A);
        expect(v8.load_m0()).toBe(65);
        expect(js.load_m0()).toBe(65);
        expect(Array.from(new Uint8Array(js.mem0.buffer).subarray(0, 16)))
            .toEqual(Array.from(new Uint8Array(v8.mem0.buffer).subarray(0, 16)));
        expect(Array.from(new Uint8Array(js.mem1.buffer).subarray(0, 16)))
            .toEqual(Array.from(new Uint8Array(v8.mem1.buffer).subarray(0, 16)));
    });

    it("supports Section 11 data segments (flags 0, 1 passive, 2 multi-mem), scalar loads/stores 0x28..0x3E, prescan with 0x40 memarg, memory.size/grow, memory.copy/fill", () => {
        // 3 memories:
        //   mem 0: initial 1, max 2  (data flag 0: [10, 20, 30, 40] at 0)
        //   mem 1: initial 1, max 3  (data flag 2: [0x80, 0xFF, 0x12, 0x34] at 16)
        //   mem 2: initial 1, no max (passive segment flag 1 must NOT overwrite offset 0)
        const wasm = buildModule([
            section(1, [
                ...uleb(2),
                ...funcType([I32], [I32]),
                ...funcType([], [I32]),
            ]),
            section(3, [...uleb(4), 0, 1, 1, 1]),
            section(5, [
                ...uleb(3),
                0x01, ...uleb(1), ...uleb(2), // mem 0: 1..2
                0x01, ...uleb(1), ...uleb(3), // mem 1: 1..3
                0x00, ...uleb(1),             // mem 2: 1..unlimited
            ]),
            section(7, [
                ...uleb(7),
                ...strBytes("m0"), 0x02, 0,
                ...strBytes("m1"), 0x02, 1,
                ...strBytes("m2"), 0x02, 2,
                ...strBytes("scalar_multi"), 0x00, 0,
                ...strBytes("grow_and_size"), 0x00, 1,
                ...strBytes("copy_and_fill"), 0x00, 2,
                ...strBytes("simd_mem1_all"), 0x00, 3,
            ]),
            section(10, [
                ...uleb(4),
                // Func 0: scalar_multi(branch: i32) -> i32
                // Exercises scalar loads/stores on mem 1 with offset=5 (0x05 == else byte!) inside if/else
                // to verify prescan() handles (rawAlign & 0x40) multi-memory memarg properly!
                ...funcBody([], [
                    // Store i32/i64/f32/f64/u8/u16/i64-narrow into mem 1
                    ...i32Const(100), ...i32Const(0x11223344), 0x36, ...memArg(2, 5, 1), // i32.store mem=1 offset=5
                    ...i32Const(120), 0x42, ...sleb(0x01020304), 0x37, ...memArg(3, 0, 1), // i64.store mem=1
                    ...i32Const(140), 0x43, 0, 0, 0x80, 0x3F, 0x38, ...memArg(2, 0, 1), // f32.store 1.0 mem=1
                    ...i32Const(160), 0x44, 0, 0, 0, 0, 0, 0, 0x08, 0x40, 0x39, ...memArg(3, 0, 1), // f64.store 3.0 mem=1
                    ...i32Const(180), ...i32Const(0xAB), 0x3A, ...memArg(0, 0, 1), // i32.store8 mem=1
                    ...i32Const(184), ...i32Const(0xCDEF), 0x3B, ...memArg(1, 0, 1), // i32.store16 mem=1
                    ...i32Const(190), 0x42, ...sleb(0x7E), 0x3C, ...memArg(0, 0, 1), // i64.store8 mem=1
                    ...i32Const(192), 0x42, ...sleb(0x1234), 0x3D, ...memArg(1, 0, 1), // i64.store16 mem=1
                    ...i32Const(196), 0x42, ...sleb(0x556677), 0x3E, ...memArg(2, 0, 1), // i64.store32 mem=1
                    // Branch with offset=5 (0x05) inside `if` true branch!
                    0x20, 0,
                    0x04, I32,
                        ...i32Const(100), 0x28, ...memArg(2, 5, 1), // i32.load mem=1 offset=5
                        ...i32Const(120), 0x29, ...memArg(3, 0, 1), 0xA7, 0x6A, // i64.load + wrap
                        ...i32Const(140), 0x2A, ...memArg(2, 0, 1), 0x1A, // f32.load drop
                        ...i32Const(160), 0x2B, ...memArg(3, 0, 1), 0xAA, 0x6A, // f64.load + trunc
                        ...i32Const(180), 0x2C, ...memArg(0, 0, 1), 0x6A, // i32.load8_s
                        ...i32Const(180), 0x2D, ...memArg(0, 0, 1), 0x6A, // i32.load8_u
                        ...i32Const(184), 0x2E, ...memArg(1, 0, 1), 0x6A, // i32.load16_s
                        ...i32Const(184), 0x2F, ...memArg(1, 0, 1), 0x6A, // i32.load16_u
                        ...i32Const(190), 0x30, ...memArg(0, 0, 1), 0xA7, 0x6A, // i64.load8_s
                        ...i32Const(190), 0x31, ...memArg(0, 0, 1), 0xA7, 0x6A, // i64.load8_u
                        ...i32Const(192), 0x32, ...memArg(1, 0, 1), 0xA7, 0x6A, // i64.load16_s
                        ...i32Const(192), 0x33, ...memArg(1, 0, 1), 0xA7, 0x6A, // i64.load16_u
                        ...i32Const(196), 0x34, ...memArg(2, 0, 1), 0xA7, 0x6A, // i64.load32_s
                        ...i32Const(196), 0x35, ...memArg(2, 0, 1), 0xA7, 0x6A, // i64.load32_u
                    0x05,
                        ...i32Const(0), 0x2D, ...memArg(0, 0, 0), // mem0[0] = 10
                        ...i32Const(16), 0x2D, ...memArg(0, 0, 1), 0x6A, // mem1[16] = 0x80
                        ...i32Const(0), 0x2D, ...memArg(0, 0, 2), 0x6A, // mem2[0] = 0 (passive untouched!)
                    0x0B,
                ]),
                // Func 1: grow_and_size() -> i32
                // Grow mem 1 by 2 (succeeds, returns 1 -> size becomes 3),
                // then try growing mem 1 by 1 again (exceeds max 3 -> returns -1),
                // verify mem 0 size is still 1!
                ...funcBody([], [
                    ...i32Const(2), 0x40, 1, // memory.grow 1 -> 1
                    ...i32Const(100), 0x6C,
                    0x3F, 1, 0x6A,           // + memory.size 1 (=3) -> 103
                    0x3F, 0, ...i32Const(10), 0x6C, 0x6A, // + memory.size 0 * 10 (=10) -> 113
                    ...i32Const(1), 0x40, 1, // memory.grow 1 -> -1 (exceeds max=3)
                    0x6A,                    // -> 112
                ]),
                // Func 2: copy_and_fill() -> i32
                // memory.fill mem 2 [0..8) with 0x77,
                // memory.copy dst=mem1(32) src=mem0(0) len=4,
                // memory.copy dst=mem1(36) src=mem2(0) len=4,
                // return sum of mem1[32..39]
                ...funcBody([], [
                    ...i32Const(0), ...i32Const(0x77), ...i32Const(8), 0xFC, 0x0B, 2, // memory.fill 2
                    ...i32Const(32), ...i32Const(0), ...i32Const(4), 0xFC, 0x0A, 1, 0, // memory.copy 1 <- 0
                    ...i32Const(36), ...i32Const(0), ...i32Const(4), 0xFC, 0x0A, 1, 2, // memory.copy 1 <- 2
                    ...i32Const(32), 0x2D, ...memArg(0, 0, 1),
                    ...i32Const(33), 0x2D, ...memArg(0, 0, 1), 0x6A,
                    ...i32Const(34), 0x2D, ...memArg(0, 0, 1), 0x6A,
                    ...i32Const(35), 0x2D, ...memArg(0, 0, 1), 0x6A,
                    ...i32Const(36), 0x2D, ...memArg(0, 0, 1), 0x6A,
                    ...i32Const(39), 0x2D, ...memArg(0, 0, 1), 0x6A,
                ]),
                // Func 3: simd_mem1_all() -> i32
                // Exercises v128.load{8x8,16x4,32x2}_{s,u}, load{8,16,32,64}_splat,
                // load{8,16,32,64}_lane, store{8,16,32,64}_lane, load{32,64}_zero on mem 1
                ...funcBody([[1, V128]], [
                    // load8x8_s from mem1[16]
                    ...i32Const(16), ...fd(1, ...memArg(3, 0, 1)), 0x21, 0,
                    // store32_lane lane=0 to mem1[256]
                    ...i32Const(256), 0x20, 0, ...fd(90, ...memArg(2, 0, 1), 0),
                    // load16_lane lane=1 (addr=16, vec=load8_splat from mem1[16])
                    ...i32Const(16),
                    ...i32Const(16), ...fd(7, ...memArg(0, 0, 1)),
                    ...fd(85, ...memArg(1, 0, 1), 1),
                    // load32_zero from mem1[16] + add i32x4
                    ...i32Const(16), ...fd(92, ...memArg(2, 0, 1)), ...fd(174),
                    // load64_zero from mem1[16] + add i32x4
                    ...i32Const(16), ...fd(93, ...memArg(3, 0, 1)), ...fd(174),
                    ...fd(27, 0),
                    ...i32Const(256), 0x28, ...memArg(2, 0, 1), 0x6A,
                ]),
            ]),
            section(11, [
                ...uleb(3),
                0x00, ...i32Const(0), 0x0B, ...uleb(4), 10, 20, 30, 40,       // flag 0 -> mem 0
                0x01, ...uleb(3), 0xEE, 0xEE, 0xEE,                           // flag 1 -> passive
                0x02, 1, ...i32Const(16), 0x0B, ...uleb(4), 0x80, 0xFF, 0x12, 0x34, // flag 2 -> mem 1
            ]),
        ]);

        expect(WebAssembly.validate(wasm as BufferSource)).toBe(true);
        const v8 = new WebAssembly.Instance(new WebAssembly.Module(wasm as BufferSource)).exports as Record<string, any>;
        const js = wasmInstantiate(wasm).instance.exports as Record<string, any>;

        expect(js.scalar_multi(1)).toBe(v8.scalar_multi(1));
        expect(js.scalar_multi(0)).toBe(v8.scalar_multi(0));
        expect(js.grow_and_size()).toBe(v8.grow_and_size());
        expect(js.copy_and_fill()).toBe(v8.copy_and_fill());
        expect(js.simd_mem1_all()).toBe(v8.simd_mem1_all());

        // Verify mem 0 was NOT dirtied by mem 1 stores or mem 2 fills
        expect(Array.from(new Uint8Array(js.m0.buffer).subarray(0, 256)))
            .toEqual(Array.from(new Uint8Array(v8.m0.buffer).subarray(0, 256)));
        expect(Array.from(new Uint8Array(js.m1.buffer).subarray(0, 272)))
            .toEqual(Array.from(new Uint8Array(v8.m1.buffer).subarray(0, 272)));
        expect(Array.from(new Uint8Array(js.m2.buffer).subarray(0, 16)))
            .toEqual(Array.from(new Uint8Array(v8.m2.buffer).subarray(0, 16)));
    });

    it("links imported memory 0 alongside locally defined memory 1", () => {
        const wasm = buildModule([
            section(1, [...uleb(1), ...funcType([], [I32])]),
            section(2, [
                ...uleb(1),
                ...strBytes("env"), ...strBytes("m0"), 0x02, 0x00, ...uleb(1),
            ]),
            section(3, [...uleb(1), 0]),
            section(5, [...uleb(1), 0x00, ...uleb(1)]), // defined mem 1
            section(7, [
                ...uleb(3),
                ...strBytes("m0"), 0x02, 0,
                ...strBytes("m1"), 0x02, 1,
                ...strBytes("read_both"), 0x00, 0,
            ]),
            section(10, [
                ...uleb(1),
                ...funcBody([], [
                    ...i32Const(0), 0x2D, ...memArg(0, 0, 0),
                    ...i32Const(256), 0x6C,
                    ...i32Const(0), 0x2D, ...memArg(0, 0, 1),
                    0x6A,
                ]),
            ]),
            section(11, [
                ...uleb(1),
                0x02, 1, ...i32Const(0), 0x0B, ...uleb(1), 0x42, // mem 1[0] = 0x42
            ]),
        ]);

        expect(WebAssembly.validate(wasm as BufferSource)).toBe(true);
        const hostMemV8 = new WebAssembly.Memory({ initial: 1 });
        new Uint8Array(hostMemV8.buffer)[0] = 0x21;
        const hostMemJs = new WebAssembly.Memory({ initial: 1 });
        new Uint8Array(hostMemJs.buffer)[0] = 0x21;

        const v8 = new WebAssembly.Instance(new WebAssembly.Module(wasm as BufferSource), { env: { m0: hostMemV8 } }).exports as Record<string, any>;
        const js = wasmInstantiate(wasm, { env: { m0: hostMemJs } }).instance.exports as Record<string, any>;

        expect(js.read_both()).toBe(0x2142);
        expect(js.read_both()).toBe(v8.read_both());
    });
});

// =============================================================================
// Part 2: Complete WASM 1.0 SIMD 0xFD Parity Suite (All 236 Standard Opcodes)
// =============================================================================

// Unassigned sub-opcodes in 0..255 per WebAssembly 2.0 Fixed-Width 128-bit SIMD spec
const UNASSIGNED_SIMD_OPCODES = new Set([
    154, 162, 165, 166, 175, 176, 178, 179, 180, 187,
    194, 197, 198, 207, 208, 210, 211, 212, 226, 238,
]);

// Helper: compile a 1-function WASM module that executes a SIMD body reading inputs
// from memory[0..32) and writing output to memory[64..80) (or returning an i32),
// run it in BOTH V8 and wasm-interpreter, and verify exact bit-for-bit parity!
function runSimdOpModule(
    bodyInstrs: number[],
    returnsI32: boolean,
    memSetup: (u8: Uint8Array) => void,
    label: string,
    floatLaneWidth?: 4 | 8,
    extraParam?: number,
): void {
    const params = extraParam !== undefined ? [I32] : [];
    const results = returnsI32 ? [I32] : [];
    const wasm = buildModule([
        section(1, [...uleb(1), ...funcType(params, results)]),
        section(3, [...uleb(1), 0]),
        section(5, [...uleb(1), 0x00, ...uleb(1)]),
        section(7, [
            ...uleb(2),
            ...strBytes("memory"), 0x02, 0,
            ...strBytes("run"), 0x00, 0,
        ]),
        section(10, [...uleb(1), ...funcBody([], bodyInstrs)]),
    ]);

    expect(WebAssembly.validate(wasm as BufferSource), `invalid WASM for ${label}`).toBe(true);

    const v8Inst = new WebAssembly.Instance(new WebAssembly.Module(wasm as BufferSource));
    const jsInst = wasmInstantiate(wasm).instance;
    const v8U8 = new Uint8Array((v8Inst.exports.memory as WebAssembly.Memory).buffer);
    const jsU8 = new Uint8Array((jsInst.exports.memory as { buffer: ArrayBuffer }).buffer);
    memSetup(v8U8);
    memSetup(jsU8);

    const v8Fn = v8Inst.exports.run as (...a: number[]) => number;
    const jsFn = jsInst.exports.run as (...a: number[]) => number;
    const args = extraParam !== undefined ? [extraParam] : [];
    const v8Ret = v8Fn(...args);
    const jsRet = jsFn(...args);

    if (returnsI32) {
        expect(jsRet, `${label} return value`).toBe(v8Ret);
    } else {
        assertVecEqual(jsU8.subarray(64, 80), v8U8.subarray(64, 80), label, floatLaneWidth);
    }
}

describe("WASM interpreter — complete 236-opcode WASM 1.0 SIMD 0xFD parity vs V8", () => {
    const verifiedOpcodes = new Set<number>();

    function verifyUnary(
        subOp: number,
        inputs: Uint8Array[],
        floatLaneWidth?: 4 | 8,
    ): void {
        const body = [
            ...i32Const(64),
            ...i32Const(0), ...fd(0, 4, 0),
            ...fd(subOp),
            ...fd(11, 4, 0),
        ];
        for (let idx = 0; idx < inputs.length; idx++) {
            runSimdOpModule(
                body,
                false,
                (u8) => u8.set(inputs[idx]!, 0),
                `fd:${subOp} unary case#${idx}`,
                floatLaneWidth,
            );
        }
        verifiedOpcodes.add(subOp);
    }

    function verifyUnaryToI32(subOp: number, inputs: Uint8Array[]): void {
        const body = [
            ...i32Const(0), ...fd(0, 4, 0),
            ...fd(subOp),
        ];
        for (let idx = 0; idx < inputs.length; idx++) {
            runSimdOpModule(
                body,
                true,
                (u8) => u8.set(inputs[idx]!, 0),
                `fd:${subOp} unary->i32 case#${idx}`,
            );
        }
        verifiedOpcodes.add(subOp);
    }

    function verifyBinary(
        subOp: number,
        pairs: Array<[Uint8Array, Uint8Array]>,
        floatLaneWidth?: 4 | 8,
    ): void {
        const body = [
            ...i32Const(64),
            ...i32Const(0), ...fd(0, 4, 0),
            ...i32Const(16), ...fd(0, 4, 0),
            ...fd(subOp),
            ...fd(11, 4, 0),
        ];
        for (let idx = 0; idx < pairs.length; idx++) {
            const [a, b] = pairs[idx]!;
            runSimdOpModule(
                body,
                false,
                (u8) => { u8.set(a, 0); u8.set(b, 16); },
                `fd:${subOp} binary case#${idx}`,
                floatLaneWidth,
            );
        }
        verifiedOpcodes.add(subOp);
    }

    function verifyShift(subOp: number, inputs: Uint8Array[], shifts: number[]): void {
        const body = [
            ...i32Const(64),
            ...i32Const(0), ...fd(0, 4, 0),
            0x20, 0,
            ...fd(subOp),
            ...fd(11, 4, 0),
        ];
        for (let idx = 0; idx < inputs.length; idx++) {
            for (const s of shifts) {
                runSimdOpModule(
                    body,
                    false,
                    (u8) => u8.set(inputs[idx]!, 0),
                    `fd:${subOp} shift=${s} case#${idx}`,
                    undefined,
                    s,
                );
            }
        }
        verifiedOpcodes.add(subOp);
    }

    it("verifies memory, const, shuffle, swizzle, splats, extract/replace lanes, bitwise (0..34, 77..93)", () => {
        const seedA = vecI8([0x00, 0x01, 0x7F, 0x80, 0x81, 0xFE, 0xFF, 0x42, 0x10, 0x20, 0x30, 0x90, 0xA0, 0xB0, 0xC0, 0xD0]);
        const seedB = vecI8([0xFF, 0x01, 0x80, 0x7F, 0x05, 0x10, 0x11, 0x00, 0x0F, 0x02, 0x03, 0x04, 0x1F, 0x20, 0xFF, 0x07]);

        // 0..10: v128.load, load{8x8,16x4,32x2}_{s,u}, load{8,16,32,64}_splat; 11: v128.store
        for (let subOp = 0; subOp <= 10; subOp++) {
            runSimdOpModule(
                [...i32Const(64), ...i32Const(0), ...fd(subOp, 0, 0), ...fd(11, 4, 0)],
                false,
                (u8) => u8.set(seedA, 0),
                `fd:${subOp}`,
            );
            verifiedOpcodes.add(subOp);
        }
        verifiedOpcodes.add(11);

        // 12: v128.const
        runSimdOpModule(
            [...i32Const(64), ...fd(12, ...Array.from(seedA)), ...fd(11, 4, 0)],
            false,
            () => {},
            "fd:12 v128.const",
        );
        verifiedOpcodes.add(12);

        // 13: i8x16.shuffle
        runSimdOpModule(
            [
                ...i32Const(64),
                ...i32Const(0), ...fd(0, 4, 0),
                ...i32Const(16), ...fd(0, 4, 0),
                ...fd(13, 0, 16, 1, 17, 15, 31, 7, 23, 8, 24, 3, 19, 12, 28, 2, 18),
                ...fd(11, 4, 0),
            ],
            false,
            (u8) => { u8.set(seedA, 0); u8.set(seedB, 16); },
            "fd:13 i8x16.shuffle",
        );
        verifiedOpcodes.add(13);

        // 14: i8x16.swizzle (includes out-of-range indices >= 16 -> 0)
        verifyBinary(14, [[seedA, seedB]]);

        // 15..20: splats
        runSimdOpModule([...i32Const(64), ...i32Const(-55), ...fd(15), ...fd(11, 4, 0)], false, () => {}, "fd:15");
        runSimdOpModule([...i32Const(64), ...i32Const(-12345), ...fd(16), ...fd(11, 4, 0)], false, () => {}, "fd:16");
        runSimdOpModule([...i32Const(64), ...i32Const(-0x1234567), ...fd(17), ...fd(11, 4, 0)], false, () => {}, "fd:17");
        runSimdOpModule([...i32Const(64), 0x42, ...sleb(-99999), ...fd(18), ...fd(11, 4, 0)], false, () => {}, "fd:18");
        runSimdOpModule([...i32Const(64), 0x43, 0x00, 0x00, 0xC0, 0xBF, ...fd(19), ...fd(11, 4, 0)], false, () => {}, "fd:19");
        runSimdOpModule([...i32Const(64), 0x44, 0, 0, 0, 0, 0, 0, 0xF8, 0xBF, ...fd(20), ...fd(11, 4, 0)], false, () => {}, "fd:20");
        for (let s = 15; s <= 20; s++) verifiedOpcodes.add(s);

        // 21..34: extract_lane / replace_lane
        runSimdOpModule([...i32Const(0), ...fd(0, 4, 0), ...fd(21, 3)], true, (u8) => u8.set(seedA, 0), "fd:21");
        runSimdOpModule([...i32Const(0), ...fd(0, 4, 0), ...fd(22, 3)], true, (u8) => u8.set(seedA, 0), "fd:22");
        runSimdOpModule([...i32Const(64), ...i32Const(0), ...fd(0, 4, 0), ...i32Const(0x99), ...fd(23, 5), ...fd(11, 4, 0)], false, (u8) => u8.set(seedA, 0), "fd:23");
        runSimdOpModule([...i32Const(0), ...fd(0, 4, 0), ...fd(24, 1)], true, (u8) => u8.set(seedA, 0), "fd:24");
        runSimdOpModule([...i32Const(0), ...fd(0, 4, 0), ...fd(25, 1)], true, (u8) => u8.set(seedA, 0), "fd:25");
        runSimdOpModule([...i32Const(64), ...i32Const(0), ...fd(0, 4, 0), ...i32Const(-1234), ...fd(26, 3), ...fd(11, 4, 0)], false, (u8) => u8.set(seedA, 0), "fd:26");
        runSimdOpModule([...i32Const(0), ...fd(0, 4, 0), ...fd(27, 2)], true, (u8) => u8.set(seedA, 0), "fd:27");
        runSimdOpModule([...i32Const(64), ...i32Const(0), ...fd(0, 4, 0), ...i32Const(-777), ...fd(28, 1), ...fd(11, 4, 0)], false, (u8) => u8.set(seedA, 0), "fd:28");
        runSimdOpModule([...i32Const(0), ...fd(0, 4, 0), ...fd(29, 1), 0xA7], true, (u8) => u8.set(seedA, 0), "fd:29");
        runSimdOpModule([...i32Const(64), ...i32Const(0), ...fd(0, 4, 0), 0x42, ...sleb(-123456), ...fd(30, 0), ...fd(11, 4, 0)], false, (u8) => u8.set(seedA, 0), "fd:30");
        runSimdOpModule([...i32Const(64), ...i32Const(0), ...fd(0, 4, 0), ...i32Const(0), ...fd(0, 4, 0), ...fd(31, 0), ...fd(32, 3), ...fd(11, 4, 0)], false, (u8) => u8.set(vecF32([1.25, -2.5, 3.75, 0.0]), 0), "fd:31+32");
        runSimdOpModule([...i32Const(64), ...i32Const(0), ...fd(0, 4, 0), ...i32Const(0), ...fd(0, 4, 0), ...fd(33, 1), ...fd(34, 0), ...fd(11, 4, 0)], false, (u8) => u8.set(vecF64([1.5, -9.25]), 0), "fd:33+34");
        for (let s = 21; s <= 34; s++) verifiedOpcodes.add(s);

        // 77..83: bitwise & v128.any_true
        verifyUnary(77, [seedA]);
        for (const s of [78, 79, 80, 81]) verifyBinary(s, [[seedA, seedB]]);
        runSimdOpModule(
            [
                ...i32Const(64),
                ...i32Const(0), ...fd(0, 4, 0),
                ...i32Const(16), ...fd(0, 4, 0),
                ...fd(12, 0xF0, 0x0F, 0xAA, 0x55, 0xFF, 0x00, 0xCC, 0x33, 0x01, 0x80, 0x7F, 0xFE, 0x12, 0x34, 0x56, 0x78),
                ...fd(82),
                ...fd(11, 4, 0),
            ],
            false,
            (u8) => { u8.set(seedA, 0); u8.set(seedB, 16); },
            "fd:82 v128.bitselect",
        );
        verifiedOpcodes.add(82);
        verifyUnaryToI32(83, [new Uint8Array(16), seedA]);

        // 84..91: load/store lane; 92..93: load32_zero, load64_zero
        for (let i = 0; i < 4; i++) {
            const loadLaneOp = 84 + i;
            const storeLaneOp = 88 + i;
            runSimdOpModule(
                [...i32Const(64), ...i32Const(0), ...i32Const(16), ...fd(0, 4, 0), ...fd(loadLaneOp, 0, 0, 1), ...fd(11, 4, 0)],
                false,
                (u8) => { u8.set(seedA, 0); u8.set(seedB, 16); },
                `fd:${loadLaneOp}`,
            );
            runSimdOpModule(
                [...i32Const(64), ...i32Const(0), ...fd(0, 4, 0), ...fd(storeLaneOp, 0, 0, 1)],
                false,
                (u8) => u8.set(seedA, 0),
                `fd:${storeLaneOp}`,
            );
            verifiedOpcodes.add(loadLaneOp);
            verifiedOpcodes.add(storeLaneOp);
        }
        for (const s of [92, 93]) {
            runSimdOpModule(
                [...i32Const(64), ...i32Const(0), ...fd(s, 0, 0), ...fd(11, 4, 0)],
                false,
                (u8) => u8.set(seedA, 0),
                `fd:${s}`,
            );
            verifiedOpcodes.add(s);
        }
    });

    it("verifies all i8x16, i16x8, i32x4, i64x2, f32x4, f64x2 comparisons (35..76, 214..219)", () => {
        const i8A = vecI8([-128, -1, 0, 1, 127, -50, 50, 0, -128, 127, 42, -42, 0, 1, -1, 100]);
        const i8B = vecI8([-128, 1, 0, -1, -128, 50, -50, 1, 127, -128, 42, -42, -1, 0, 0, 99]);
        for (let s = 35; s <= 44; s++) verifyBinary(s, [[i8A, i8B]]);

        const i16A = vecI16([-32768, -1, 0, 1, 32767, -1000, 1000, 42]);
        const i16B = vecI16([-32768, 1, 0, -1, -32768, 1000, -1000, 42]);
        for (let s = 45; s <= 54; s++) verifyBinary(s, [[i16A, i16B]]);

        const i32A = vecI32([-2147483648, -1, 0, 2147483647]);
        const i32B = vecI32([-2147483648, 1, 0, -2147483648]);
        const i32C = vecI32([0, -1, 100, -100]);
        for (let s = 55; s <= 64; s++) verifyBinary(s, [[i32A, i32B], [i32B, i32C]]);

        const f32A = vecF32([-0.0, Number.NaN, -Infinity, 3.5]);
        const f32B = vecF32([0.0, 1.0, Infinity, 3.5]);
        const f32C = vecF32([1.0, Number.NaN, 2.0, -4.0]);
        for (let s = 65; s <= 70; s++) verifyBinary(s, [[f32A, f32B], [f32B, f32C]]);

        const f64A = vecF64([-0.0, Number.NaN]);
        const f64B = vecF64([0.0, 1.0]);
        const f64C = vecF64([-Infinity, Infinity]);
        const f64D = vecF64([3.25, 3.25]);
        for (let s = 71; s <= 76; s++) verifyBinary(s, [[f64A, f64B], [f64C, f64D], [f64D, f64D]]);

        const i64A = vecI64([-9223372036854775808n, 9223372036854775807n]);
        const i64B = vecI64([-1n, 9223372036854775807n]);
        const i64C = vecI64([0n, -9223372036854775808n]);
        for (let s = 214; s <= 219; s++) verifyBinary(s, [[i64A, i64B], [i64B, i64C]]);
    });

    it("verifies all i8x16 arithmetic, saturating, narrow, popcnt, shifts, avgr_u (96..102, 107..115, 118..121, 123)", () => {
        const a = vecI8([-128, -127, -1, 0, 1, 64, 127, -64, 0xFF, 0xAA, 0x55, 0x80, 0x7F, 0x01, 0x00, 0xF0]);
        const b = vecI8([-128, -10, 1, 0, 127, 100, 127, -100, 0x01, 0xFF, 0x55, 0x80, 0x80, 0xFE, 0x01, 0x20]);
        const nonzero = vecI8([1, 2, 3, 4, 5, 6, 7, 8, -1, -2, -3, -4, -5, -6, -7, -128]);

        for (const s of [96, 97, 98]) verifyUnary(s, [a, b]);
        verifyUnaryToI32(99, [a, nonzero]);
        verifyUnaryToI32(100, [a, b, new Uint8Array(16)]);

        // narrow_i16x8_s/u with signed negative, boundary, and overflow values
        const narrowA = vecI16([-32768, -129, -128, -1, 0, 127, 128, 255]);
        const narrowB = vecI16([256, 300, 32767, -50, 42, 200, -1000, 1000]);
        verifyBinary(101, [[narrowA, narrowB]]);
        verifyBinary(102, [[narrowA, narrowB]]);

        for (const s of [107, 108, 109]) verifyShift(s, [a], [0, 1, 3, 7, 8, 25]);
        for (const s of [110, 111, 112, 113, 114, 115, 118, 119, 120, 121, 123]) {
            verifyBinary(s, [[a, b], [b, a]]);
        }
    });

    it("verifies all i16x8 ops including extend, extadd_pairwise, extmul, q15mulr_sat_s, narrow, shifts, sat (124..159)", () => {
        const bytesA = vecI8([-128, -1, 0, 1, 127, -64, 64, 100, -100, 50, -50, 127, -128, 0, 255, 128]);
        const bytesB = vecI8([-128, 2, -1, 127, 127, -64, 64, -100, 100, -50, 50, -128, 127, 0, 255, 128]);

        // extadd_pairwise_i8x16_{s,u}
        verifyUnary(124, [bytesA, bytesB]);
        verifyUnary(125, [bytesA, bytesB]);

        // extend_{low,high}_i8x16_{s,u} (including Finding #7b's i16x8.extend_low_i8x16_u = 137!)
        for (const s of [135, 136, 137, 138]) verifyUnary(s, [bytesA, bytesB]);

        // extmul_{low,high}_i8x16_{s,u}
        for (const s of [156, 157, 158, 159]) verifyBinary(s, [[bytesA, bytesB]]);

        const a = vecI16([-32768, -32767, -1, 0, 1, 16384, 32767, -1000]);
        const b = vecI16([-32768, 32767, -1, 0, 32767, 16384, 32767, 20000]);
        const nonzero = vecI16([-32768, -1, 1, 2, 3, 4, 5, 32767]);

        verifyUnary(128, [a]);
        verifyUnary(129, [a]);
        verifyBinary(130, [[a, b]]); // q15mulr_sat_s (includes -32768 * -32768 saturation!)
        verifyUnaryToI32(131, [a, nonzero]);
        verifyUnaryToI32(132, [a, b, new Uint8Array(16)]);

        // narrow_i32x4_{s,u}
        const n32A = vecI32([-2147483648, -32769, -1, 0]);
        const n32B = vecI32([32767, 32768, 65535, 70000]);
        verifyBinary(133, [[n32A, n32B]]);
        verifyBinary(134, [[n32A, n32B]]);

        for (const s of [139, 140, 141]) verifyShift(s, [a], [0, 1, 7, 15, 16, 35]);
        for (const s of [142, 143, 144, 145, 146, 147, 149, 150, 151, 152, 153, 155]) {
            verifyBinary(s, [[a, b], [b, a]]);
        }
    });

    it("verifies all i32x4 ops including extadd_pairwise, extend, extmul, dot_i16x8_s, shifts, trunc_sat (126..127, 160..191, 248..249, 252..253)", () => {
        const wA = vecI16([-32768, -32768, -1, 32767, 1000, -2000, 0, 32767]);
        const wB = vecI16([-32768, -32768, 32767, -1, 3000, 4000, 0, 32767]);

        verifyUnary(126, [wA, wB]); // extadd_pairwise_i16x8_s
        verifyUnary(127, [wA, wB]); // extadd_pairwise_i16x8_u
        for (const s of [167, 168, 169, 170]) verifyUnary(s, [wA, wB]);
        for (const s of [188, 189, 190, 191]) verifyBinary(s, [[wA, wB]]);
        verifyBinary(186, [[wA, wB]]); // dot_i16x8_s (includes -32768*-32768*2 wrap!)

        const a = vecI32([-2147483648, -1, 0, 2147483647]);
        const b = vecI32([-2147483648, 100, -100, 2147483647]);
        const nonzero = vecI32([-2147483648, -1, 1, 2147483647]);

        verifyUnary(160, [a]);
        verifyUnary(161, [a]);
        verifyUnaryToI32(163, [a, nonzero]);
        verifyUnaryToI32(164, [a, b, new Uint8Array(16)]);

        for (const s of [171, 172, 173]) verifyShift(s, [a], [0, 1, 15, 31, 32, 67]);
        for (const s of [174, 177, 181, 182, 183, 184, 185]) verifyBinary(s, [[a, b]]);

        // trunc_sat_f32x4_{s,u}
        const f32Cases = [
            vecF32([Number.NaN, -Infinity, Infinity, -0.0]),
            vecF32([-2147483648.0, 2147483648.0, 4294967296.0, -0.9]),
            vecF32([-1.9, 1.9, 2147483520.0, 4294967040.0]),
        ];
        verifyUnary(248, f32Cases);
        verifyUnary(249, f32Cases);

        // trunc_sat_f64x2_{s,u}_zero
        const f64Cases = [
            vecF64([Number.NaN, -Infinity]),
            vecF64([Infinity, -0.0]),
            vecF64([-2147483649.0, 2147483647.9]),
            vecF64([4294967295.9, -0.9]),
            vecF64([123456.78, -98765.43]),
        ];
        verifyUnary(252, f64Cases);
        verifyUnary(253, f64Cases);
    });

    it("verifies all i64x2 ops including abs, neg, all_true, bitmask, extend, extmul, shifts, add/sub/mul (192..223)", () => {
        const dA = vecI32([-2147483648, -1, 0, 2147483647]);
        const dB = vecI32([-2147483648, 2147483647, -1, 0x7FFFFFFF]);

        for (const s of [199, 200, 201, 202]) verifyUnary(s, [dA, dB]);
        for (const s of [220, 221, 222, 223]) verifyBinary(s, [[dA, dB]]);

        const a = vecI64([-9223372036854775808n, 9223372036854775807n]);
        const b = vecI64([-1n, 0x0000000100000003n]);
        const withZero = vecI64([0n, -5n]);

        verifyUnary(192, [a, b]);
        verifyUnary(193, [a, b]);
        verifyUnaryToI32(195, [a, withZero, new Uint8Array(16)]);
        verifyUnaryToI32(196, [a, b, withZero, new Uint8Array(16)]);

        for (const s of [203, 204, 205]) verifyShift(s, [a, b], [0, 1, 31, 32, 63, 64, 129]);
        for (const s of [206, 209, 213]) verifyBinary(s, [[a, b], [b, a]]);
    });

    it("verifies all f32x4 and f64x2 rounding, abs/neg (including -NaN/-0.0), sqrt, binary, min/max/pmin/pmax, convert/demote/promote", () => {
        // Rounding ties-to-even + -0.0 + NaN + Inf
        const f32RoundCases = [
            vecF32([-2.5, -1.5, -0.5, -0.0]),
            vecF32([0.5, 1.5, 2.5, 0.0]),
            vecF32([Number.NaN, -Infinity, Infinity, -0.1]),
            vecF32([3.25, -3.75, 16777216.0, -16777216.0]),
        ];
        for (const s of [103, 104, 105, 106, 227]) verifyUnary(s, f32RoundCases, 4);

        const f64RoundCases = [
            vecF64([-2.5, -1.5]),
            vecF64([-0.5, -0.0]),
            vecF64([0.5, 1.5]),
            vecF64([2.5, 0.0]),
            vecF64([Number.NaN, -Infinity]),
            vecF64([Infinity, -0.1]),
        ];
        for (const s of [116, 117, 122, 148, 239]) verifyUnary(s, f64RoundCases, 8);

        // abs & neg tested with EXACT bit parity (even on -NaN and -0.0!)
        const f32SignBits = new Uint8Array(16);
        const dv32 = new DataView(f32SignBits.buffer);
        dv32.setUint32(0, 0x80000000, true); // -0.0
        dv32.setUint32(4, 0xFFC00001, true); // -qNaN with payload 1
        dv32.setUint32(8, 0x7FC00002, true); // +qNaN with payload 2
        dv32.setFloat32(12, -3.5, true);
        verifyUnary(224, [f32SignBits]); // exact byte equality!
        verifyUnary(225, [f32SignBits]); // exact byte equality!

        const f64SignBits = new Uint8Array(16);
        const dv64 = new DataView(f64SignBits.buffer);
        dv64.setBigUint64(0, 0x8000000000000000n, true); // -0.0
        dv64.setBigUint64(8, 0xFFF8000000000007n, true); // -qNaN with payload 7
        verifyUnary(236, [f64SignBits]); // exact byte equality!
        verifyUnary(237, [f64SignBits]); // exact byte equality!

        // f32x4 binary ops (228..235) including -0.0/+0.0 & NaN combinations for min/max/pmin/pmax
        const f32Pairs: Array<[Uint8Array, Uint8Array]> = [
            [vecF32([3.5, -2.25, -0.0, 0.0]), vecF32([1.5, 4.0, 0.0, -0.0])],
            [vecF32([Number.NaN, 1.0, -Infinity, Infinity]), vecF32([2.0, Number.NaN, Infinity, -Infinity])],
        ];
        for (const s of [228, 229, 230, 231, 232, 233, 234, 235]) verifyBinary(s, f32Pairs, 4);

        // f64x2 binary ops (240..247) including -0.0/+0.0 & NaN combinations for min/max/pmin/pmax
        const f64Pairs: Array<[Uint8Array, Uint8Array]> = [
            [vecF64([3.5, -2.25]), vecF64([1.5, 4.0])],
            [vecF64([-0.0, 0.0]), vecF64([0.0, -0.0])],
            [vecF64([Number.NaN, 1.0]), vecF64([2.0, Number.NaN])],
            [vecF64([-Infinity, Infinity]), vecF64([Infinity, -Infinity])],
        ];
        for (const s of [240, 241, 242, 243, 244, 245, 246, 247]) verifyBinary(s, f64Pairs, 8);

        // demote_f64x2_zero (94) & promote_low_f32x4 (95)
        verifyUnary(94, [vecF64([1.25, -0.0]), vecF64([1e40, Number.NaN])], 4);
        verifyUnary(95, [vecF32([1.25, -0.0, 99.0, -99.0]), vecF32([Number.NaN, -Infinity, 0, 0])], 8);

        // convert_i32x4_{s,u} (250..251) & convert_low_i32x4_{s,u} (254..255)
        const intVecs = [vecI32([-2147483648, -1, 0, 2147483647]), vecI32([123456789, -123456789, 1, -1])];
        verifyUnary(250, intVecs, 4);
        verifyUnary(251, intVecs, 4);
        verifyUnary(254, intVecs, 8);
        verifyUnary(255, intVecs, 8);
    });

    it("confirms all 236 standard WASM 1.0 SIMD 0xFD opcodes were verified bit-for-bit against V8", () => {
        const expectedOpcodes: number[] = [];
        for (let op = 0; op <= 255; op++) {
            if (!UNASSIGNED_SIMD_OPCODES.has(op)) expectedOpcodes.push(op);
        }
        expect(expectedOpcodes.length).toBe(236);
        const missing = expectedOpcodes.filter((op) => !verifiedOpcodes.has(op));
        expect(missing, `unverified SIMD opcodes: ${missing.join(", ")}`).toEqual([]);
        expect(verifiedOpcodes.size).toBe(236);
    });
});

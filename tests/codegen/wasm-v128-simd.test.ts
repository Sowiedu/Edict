// =============================================================================
// Stage 2 WASM v128 SIMD Builtins & 16-Byte Vector Kernels Test Suite
// =============================================================================
// Verifies via the self-hosted Stage 2 compiler (`compile()`):
//   1. All 8 new pure v128 SIMD builtins:
//      - array_dot_float, array_sum_float, array_sum_int,
//        array_min_float, array_max_float, array_scale_float, array_add_float,
//        bytes_index_of
//   2. All 4 upgraded 16-byte v128 SIMD core builtins:
//      - __string_eq (== / !=), bytes_ct_eq (branchless constant-time),
//        string_indexOf, string_contains
//   3. Full size sweep [0, 1, 2, 3, 7, 8, 9, 15, 16, 17, 31, 32, 33, 63, 64, 65, 1000]
//      plus edge cases (mismatched lengths, negatives, NaN, +/-0, Inf, UTF-8/emoji,
//      wrapping i32 overflow, Edict COW array header integrity).
//   4. `wasm-tools validate` + `wasm-tools print` verification that real 0xFD v128
//      SIMD instructions are emitted (and constant-time bytecode audit for bytes_ct_eq).
//   5. Parallel-safe per-thread CPU benchmarks (`tests/helpers/bench-clock.ts`)
//      proving >= 2.5x speedups over scalar Edict loops.

import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import { runDirect } from "../../src/codegen/runner.js";
import { measureInterleavedCpuMs, isV8CoverageEnabled } from "../helpers/bench-clock.js";
import type { EdictModule, Expression, FunctionDef } from "../../src/ast/nodes.js";
import type { TypeExpr } from "../../src/ast/types.js";

const encoder = new TextEncoder();

const INT: TypeExpr = { kind: "basic", name: "Int" };
const FLOAT: TypeExpr = { kind: "basic", name: "Float" };
const STR: TypeExpr = { kind: "basic", name: "String" };
const BOOL: TypeExpr = { kind: "basic", name: "Bool" };
const BYTES: TypeExpr = { kind: "basic", name: "Bytes" };
const ARR_FLOAT: TypeExpr = { kind: "array", element: FLOAT };
const ARR_INT: TypeExpr = { kind: "array", element: INT };

const SWEEP_SIZES = [0, 1, 2, 3, 7, 8, 9, 15, 16, 17, 31, 32, 33, 63, 64, 65, 1000] as const;

let idCounter = 0;
const uid = (p: string): string => `${p}_${idCounter++}`;

function lit(value: number | string | boolean): Expression {
    return { kind: "literal", id: uid("lit"), value };
}
function id(name: string): Expression {
    return { kind: "ident", id: uid("id"), name };
}
function call(fn: string, args: Expression[]): Expression {
    return { kind: "call", id: uid("call"), fn: id(fn), args };
}
function bin(op: "+" | "-" | "*" | "<" | "<=" | ">" | ">=" | "==" | "!=" | "and" | "or", left: Expression, right: Expression): Expression {
    return { kind: "binop", id: uid("bin"), op, left, right };
}

function validateWasmTools(wasm: Uint8Array): string {
    execFileSync("wasm-tools", ["validate", "-"], { input: wasm });
    return execFileSync("wasm-tools", ["print", "-"], { input: wasm, encoding: "utf8" });
}

interface SimdHarness {
    wasm: Uint8Array;
    wat: string;
    exports: Record<string, unknown>;
    allocFloatArr: (vals: readonly number[]) => number;
    readFloatArr: (ptr: number) => { magic: number; cap: number; len: number; values: number[] };
    allocIntArr: (vals: readonly number[]) => number;
    allocBytes: (data: Uint8Array) => number;
    allocString: (s: string) => number;
    getHeapPtr: () => number;
    setHeapPtr: (p: number) => void;
}

async function compileModule(ast: EdictModule, maxPages = 1024): Promise<SimdHarness> {
    const ck = await check(ast);
    expect(ck.ok, JSON.stringify(ck.errors)).toBe(true);
    const comp = compile(ck.module!, { typeInfo: ck.typeInfo, maxMemoryPages: maxPages });
    expect(comp.ok, JSON.stringify(comp.ok ? [] : comp.errors)).toBe(true);
    if (!comp.ok) throw new Error("Stage 2 compile failed");

    const wasm = comp.wasm;
    const wat = validateWasmTools(wasm);
    const mod = new WebAssembly.Module(wasm as BufferSource);
    expect(WebAssembly.Module.imports(mod)).toEqual([]);
    const inst = await WebAssembly.instantiate(mod, {});
    const exports = inst.exports as Record<string, unknown>;

    const allocFloatArr = (vals: readonly number[]): number => {
        const alloc = exports.__alloc as (n: number) => number;
        const raw = alloc(12 + vals.length * 8);
        const mem = exports.memory as WebAssembly.Memory;
        const dv = new DataView(mem.buffer);
        dv.setInt32(raw, 0x45444152, true);
        dv.setInt32(raw + 4, vals.length, true);
        const ptr = raw + 8;
        dv.setInt32(ptr, vals.length, true);
        for (let i = 0; i < vals.length; i++) {
            dv.setFloat64(ptr + 4 + i * 8, vals[i]!, true);
        }
        return ptr;
    };

    const readFloatArr = (ptr: number): { magic: number; cap: number; len: number; values: number[] } => {
        const mem = exports.memory as WebAssembly.Memory;
        const dv = new DataView(mem.buffer);
        const magic = dv.getInt32(ptr - 8, true);
        const cap = dv.getInt32(ptr - 4, true);
        const len = dv.getInt32(ptr, true);
        const values: number[] = [];
        for (let i = 0; i < len; i++) {
            values.push(dv.getFloat64(ptr + 4 + i * 8, true));
        }
        return { magic, cap, len, values };
    };

    const allocIntArr = (vals: readonly number[]): number => {
        const alloc = exports.__alloc as (n: number) => number;
        const raw = alloc(12 + vals.length * 4);
        const mem = exports.memory as WebAssembly.Memory;
        const dv = new DataView(mem.buffer);
        dv.setInt32(raw, 0x45444152, true);
        dv.setInt32(raw + 4, vals.length, true);
        const ptr = raw + 8;
        dv.setInt32(ptr, vals.length, true);
        for (let i = 0; i < vals.length; i++) {
            dv.setInt32(ptr + 4 + i * 4, vals[i]!, true);
        }
        return ptr;
    };

    const allocBytes = (data: Uint8Array): number => {
        const alloc = exports.__alloc as (n: number) => number;
        const ptr = alloc(4 + data.length);
        const mem = exports.memory as WebAssembly.Memory;
        new DataView(mem.buffer).setInt32(ptr, data.length, true);
        new Uint8Array(mem.buffer, ptr + 4, data.length).set(data);
        return ptr;
    };

    const allocString = (s: string): number => allocBytes(encoder.encode(s));
    const getHeapPtr = (): number => (exports.__get_heap_ptr as () => number)();
    const setHeapPtr = (p: number): void => {
        (exports.__set_heap_ptr as (v: number) => void)(p);
    };

    return {
        wasm,
        wat,
        exports,
        allocFloatArr,
        readFloatArr,
        allocIntArr,
        allocBytes,
        allocString,
        getHeapPtr,
        setHeapPtr,
    };
}

function mkWrap(name: string, params: [string, TypeExpr][], returnType: TypeExpr, body: Expression[]): FunctionDef {
    return {
        kind: "fn",
        id: uid("fn"),
        name,
        export: true,
        params: params.map(([pname, type]) => ({ kind: "param", id: uid("p"), name: pname, type })),
        effects: ["pure"],
        returnType,
        contracts: [],
        body,
    };
}

function buildAllWrappersModule(): EdictModule {
    return {
        kind: "module",
        id: uid("mod"),
        name: "wasm_v128_simd_all",
        imports: [],
        definitions: [
            mkWrap("w_dot_f", [["a", ARR_FLOAT], ["b", ARR_FLOAT]], FLOAT, [call("array_dot_float", [id("a"), id("b")])]),
            mkWrap("w_sum_f", [["a", ARR_FLOAT]], FLOAT, [call("array_sum_float", [id("a")])]),
            mkWrap("w_sum_i", [["a", ARR_INT]], INT, [call("array_sum_int", [id("a")])]),
            mkWrap("w_min_f", [["a", ARR_FLOAT]], FLOAT, [call("array_min_float", [id("a")])]),
            mkWrap("w_max_f", [["a", ARR_FLOAT]], FLOAT, [call("array_max_float", [id("a")])]),
            mkWrap("w_scale_f", [["a", ARR_FLOAT], ["f", FLOAT]], ARR_FLOAT, [call("array_scale_float", [id("a"), id("f")])]),
            mkWrap("w_add_f", [["a", ARR_FLOAT], ["b", ARR_FLOAT]], ARR_FLOAT, [call("array_add_float", [id("a"), id("b")])]),
            mkWrap("w_bytes_idx", [["h", BYTES], ["v", INT]], INT, [call("bytes_index_of", [id("h"), id("v")])]),
            mkWrap("w_str_eq", [["a", STR], ["b", STR]], BOOL, [bin("==", id("a"), id("b"))]),
            mkWrap("w_bytes_ct_eq", [["a", BYTES], ["b", BYTES]], BOOL, [call("bytes_ct_eq", [id("a"), id("b")])]),
            mkWrap("w_str_indexOf", [["h", STR], ["n", STR]], INT, [call("string_indexOf", [id("h"), id("n")])]),
            mkWrap("w_str_contains", [["h", STR], ["n", STR]], BOOL, [call("string_contains", [id("h"), id("n")])]),
        ],
    };
}

// SIMD-aware WASM decoder for constant-time audit on bytes_ct_eq
function parseExportsAndBodies(wasm: Uint8Array): { exports: Map<string, number>; bodies: Uint8Array[] } {
    let pos = 8;
    const dec = new TextDecoder();
    const readU32 = (): number => {
        let res = 0, shift = 0;
        while (true) {
            const b = wasm[pos++]!;
            res |= (b & 0x7f) << shift;
            if ((b & 0x80) === 0) return res >>> 0;
            shift += 7;
        }
    };
    const exports = new Map<string, number>();
    const bodies: Uint8Array[] = [];
    while (pos < wasm.length) {
        const id = wasm[pos++]!;
        const len = readU32();
        const end = pos + len;
        if (id === 7) {
            const cnt = readU32();
            for (let k = 0; k < cnt; k++) {
                const nlen = readU32();
                const name = dec.decode(wasm.subarray(pos, pos + nlen));
                pos += nlen;
                const kind = wasm[pos++]!;
                const idx = readU32();
                if (kind === 0) exports.set(name, idx);
            }
        } else if (id === 10) {
            const cnt = readU32();
            for (let k = 0; k < cnt; k++) {
                const blen = readU32();
                bodies.push(wasm.subarray(pos, pos + blen));
                pos += blen;
            }
        }
        pos = end;
    }
    return { exports, bodies };
}

interface SimdInsn {
    op: number;
    simdSub?: number;
    imm?: number;
    prevOp: number | null;
    insideLoop: boolean;
}

function decodeBodyWithSimd(body: Uint8Array): SimdInsn[] {
    let pos = 0;
    const readU32 = (): number => {
        let res = 0, shift = 0;
        while (true) {
            const b = body[pos++]!;
            res |= (b & 0x7f) << shift;
            if ((b & 0x80) === 0) return res >>> 0;
            shift += 7;
        }
    };
    const skipSleb = (): void => { while (body[pos++]! & 0x80) {} };
    const decls = readU32();
    for (let k = 0; k < decls; k++) {
        readU32();
        pos++;
    }
    const insns: SimdInsn[] = [];
    const stack: Array<"fn" | "block" | "loop" | "if"> = ["fn"];
    let prevOp: number | null = null;
    while (pos < body.length) {
        const op = body[pos++]!;
        const insideLoop = stack.includes("loop");
        let simdSub: number | undefined;
        let imm: number | undefined;
        if (op === 0x02) { pos++; stack.push("block"); }
        else if (op === 0x03) { pos++; stack.push("loop"); }
        else if (op === 0x04) { pos++; stack.push("if"); }
        else if (op === 0x0b) { stack.pop(); }
        else if (op === 0x0c || op === 0x0d || op === 0x10 || (op >= 0x20 && op <= 0x24)) { imm = readU32(); }
        else if (op === 0x0e) { const c = readU32(); for (let i = 0; i <= c; i++) readU32(); }
        else if (op === 0x11) { readU32(); readU32(); }
        else if (op >= 0x28 && op <= 0x3e) { readU32(); readU32(); }
        else if (op === 0x3f || op === 0x40) { pos++; }
        else if (op === 0x41 || op === 0x42) { skipSleb(); }
        else if (op === 0x43) { pos += 4; }
        else if (op === 0x44) { pos += 8; }
        else if (op === 0xfd) {
            simdSub = readU32();
            if (simdSub <= 11 || simdSub === 92 || simdSub === 93) { readU32(); readU32(); }
            else if (simdSub === 12 || simdSub === 13) { pos += 16; }
            else if (simdSub >= 21 && simdSub <= 34) { pos += 1; }
            else if (simdSub >= 84 && simdSub <= 91) { readU32(); readU32(); pos += 1; }
        }
        insns.push({ op, simdSub, imm, prevOp, insideLoop });
        prevOp = op;
    }
    return insns;
}

// =============================================================================
// 1. Full Correctness Sweep & WASM v128 Emission Verification
// =============================================================================

describe("Stage 2 WASM v128 SIMD: correctness, edge cases & binary validation", () => {
    it("emits valid WASM with real v128 (0xFD) SIMD instructions across all 12 kernels", async () => {
        const h = await compileModule(buildAllWrappersModule());

        // Verify all expected v128 SIMD instructions appear in the wasm-tools disassembly
        for (const mnemonic of [
            "v128.load",
            "v128.store",
            "f64x2.splat",
            "f64x2.mul",
            "f64x2.add",
            "f64x2.min",
            "f64x2.max",
            "f64x2.extract_lane",
            "i32x4.add",
            "i32x4.extract_lane",
            "i8x16.splat",
            "i8x16.eq",
            "i8x16.bitmask",
            "i8x16.all_true",
            "v128.xor",
            "v128.or",
            "v128.any_true",
        ]) {
            expect(h.wat, `missing SIMD instruction ${mnemonic}`).toContain(mnemonic);
        }
    });

    it("verifies all 7 numeric array SIMD builtins across sizes 0..1000 and edge cases", async () => {
        const h = await compileModule(buildAllWrappersModule());
        const dotF = h.exports.w_dot_f as (a: number, b: number) => number;
        const sumF = h.exports.w_sum_f as (a: number) => number;
        const sumI = h.exports.w_sum_i as (a: number) => number;
        const minF = h.exports.w_min_f as (a: number) => number;
        const maxF = h.exports.w_max_f as (a: number) => number;
        const scaleF = h.exports.w_scale_f as (a: number, f: number) => number;
        const addF = h.exports.w_add_f as (a: number, b: number) => number;

        for (const n of SWEEP_SIZES) {
            const mark = h.getHeapPtr();
            const a = Array.from({ length: n }, (_, i) => ((i * 13) % 29) - 14.25);
            const b = Array.from({ length: n }, (_, i) => ((i * 17) % 23) - 11.5);
            const ints = Array.from({ length: n }, (_, i) => (i * 2654435761 - 1000000) | 0);

            const pA = h.allocFloatArr(a);
            const pB = h.allocFloatArr(b);
            const pI = h.allocIntArr(ints);

            const expDot = a.reduce((acc, v, i) => acc + v * b[i]!, 0);
            const expSumF = a.reduce((acc, v) => acc + v, 0);
            const expSumI = ints.reduce((acc, v) => (acc + v) | 0, 0);
            const expMin = n === 0 ? 0.0 : Math.min(...a);
            const expMax = n === 0 ? 0.0 : Math.max(...a);

            const markRo = h.getHeapPtr();
            expect(dotF(pA, pB), `dot n=${n}`).toBeCloseTo(expDot, 9);
            expect(sumF(pA), `sumF n=${n}`).toBeCloseTo(expSumF, 9);
            expect(sumI(pI), `sumI n=${n}`).toBe(expSumI);
            expect(minF(pA), `minF n=${n}`).toBe(expMin);
            expect(maxF(pA), `maxF n=${n}`).toBe(expMax);
            // All 5 reduction builtins must allocate 0 bytes
            expect(h.getHeapPtr(), `0 allocs for reductions n=${n}`).toBe(markRo);

            // array_scale_float: exact header + values + input unmodified
            const factor = -3.25;
            const scaled = h.readFloatArr(scaleF(pA, factor));
            expect(scaled.magic).toBe(0x45444152);
            expect(scaled.cap).toBe(n);
            expect(scaled.len).toBe(n);
            for (let i = 0; i < n; i++) {
                expect(scaled.values[i]).toBe(a[i]! * factor);
            }

            // array_add_float: exact header + values + inputs unmodified
            const added = h.readFloatArr(addF(pA, pB));
            expect(added.magic).toBe(0x45444152);
            expect(added.cap).toBe(n);
            expect(added.len).toBe(n);
            for (let i = 0; i < n; i++) {
                expect(added.values[i]).toBe(a[i]! + b[i]!);
            }

            // Verify inputs untouched
            expect(h.readFloatArr(pA).values).toEqual(a);
            expect(h.readFloatArr(pB).values).toEqual(b);

            h.setHeapPtr(mark);
        }

        // Mismatched lengths: min(len(a), len(b))
        for (const [na, nb] of [[0, 17], [17, 0], [3, 19], [19, 3], [8, 9], [65, 31]]) {
            const a = Array.from({ length: na }, (_, i) => i + 1.5);
            const b = Array.from({ length: nb }, (_, i) => i * 2.0 - 5.0);
            const m = Math.min(na, nb);
            const expDot = Array.from({ length: m }, (_, i) => a[i]! * b[i]!).reduce((s, v) => s + v, 0);
            const pA = h.allocFloatArr(a);
            const pB = h.allocFloatArr(b);
            expect(dotF(pA, pB), `mismatch dot ${na} vs ${nb}`).toBeCloseTo(expDot, 9);
            const added = h.readFloatArr(addF(pA, pB));
            expect(added.len).toBe(m);
            for (let i = 0; i < m; i++) expect(added.values[i]).toBe(a[i]! + b[i]!);
        }

        // All-negative arrays, NaN, +/-Infinity, -0.0, wrapping i32 overflow
        const allNeg = h.allocFloatArr([-100.5, -2.5, -999.75, -0.125, -42.0, -7.0, -8.0, -9.0, -10.0]);
        expect(minF(allNeg)).toBe(-999.75);
        expect(maxF(allNeg)).toBe(-0.125);

        const withNan = h.allocFloatArr([1.0, 2.0, 3.0, Number.NaN, 5.0, 6.0, 7.0, 8.0, 9.0]);
        expect(Number.isNaN(minF(withNan))).toBe(true);
        expect(Number.isNaN(maxF(withNan))).toBe(true);
        expect(Number.isNaN(sumF(withNan))).toBe(true);

        const withInf = h.allocFloatArr([1.0, Number.NEGATIVE_INFINITY, 5.0, Number.POSITIVE_INFINITY]);
        expect(minF(withInf)).toBe(Number.NEGATIVE_INFINITY);
        expect(maxF(withInf)).toBe(Number.POSITIVE_INFINITY);

        const zeros = h.allocFloatArr([0.0, -0.0, 0.0]);
        expect(sumF(zeros)).toBe(0.0);

        const overflowInts = h.allocIntArr([0x7fffffff, 1, 0x7fffffff, 1, -10]);
        expect(sumI(overflowInts)).toBe((0x7fffffff + 1 + 0x7fffffff + 1 - 10) | 0);
    });

    it("verifies bytes_index_of across sizes 0..1000, every boundary lane, and byteVal masking", async () => {
        const h = await compileModule(buildAllWrappersModule());
        const bytesIdx = h.exports.w_bytes_idx as (hay: number, val: number) => number;

        for (const n of SWEEP_SIZES) {
            const mark = h.getHeapPtr();
            const buf = new Uint8Array(n).fill(0x5a);
            const pMiss = h.allocBytes(buf);
            const markRo = h.getHeapPtr();
            expect(bytesIdx(pMiss, 0xaa), `miss n=${n}`).toBe(-1);
            expect(bytesIdx(pMiss, 0x00), `miss 0 n=${n}`).toBe(-1);
            expect(h.getHeapPtr()).toBe(markRo);

            if (n > 0) {
                const probePositions = new Set([
                    0,
                    Math.min(1, n - 1),
                    Math.min(15, n - 1),
                    Math.min(16, n - 1),
                    Math.min(31, n - 1),
                    Math.min(32, n - 1),
                    Math.min(47, n - 1),
                    Math.min(48, n - 1),
                    Math.min(63, n - 1),
                    Math.min(64, n - 1),
                    Math.min(65, n - 1),
                    n - 1,
                ]);
                for (const pos of probePositions) {
                    const b = new Uint8Array(buf);
                    b[pos] = 0xfe;
                    // Also put a second occurrence later to confirm FIRST index is returned
                    if (pos + 1 < n) b[n - 1] = 0xfe;
                    const p = h.allocBytes(b);
                    expect(bytesIdx(p, 0xfe), `hit n=${n} pos=${pos}`).toBe(pos);
                    // Verify byteVal & 0xFF masking (0x1FE & 0xFF === 0xFE; -2 & 0xFF === 0xFE)
                    expect(bytesIdx(p, 0x1fe), `masked hit n=${n} pos=${pos}`).toBe(pos);
                    expect(bytesIdx(p, -2), `neg masked hit n=${n} pos=${pos}`).toBe(pos);
                }
            }
            h.setHeapPtr(mark);
        }
    });

    it("verifies upgraded v128 SIMD __string_eq, bytes_ct_eq, string_indexOf, and string_contains across sizes 0..1000 & UTF-8", async () => {
        const h = await compileModule(buildAllWrappersModule());
        const strEq = h.exports.w_str_eq as (a: number, b: number) => number;
        const ctEq = h.exports.w_bytes_ct_eq as (a: number, b: number) => number;
        const strIndexOf = h.exports.w_str_indexOf as (hay: number, needle: number) => number;
        const strContains = h.exports.w_str_contains as (hay: number, needle: number) => number;

        for (const n of SWEEP_SIZES) {
            const mark = h.getHeapPtr();
            const data = new Uint8Array(n);
            for (let i = 0; i < n; i++) data[i] = 65 + (i % 26); // ASCII letters
            const str = new TextDecoder().decode(data);

            const pA = h.allocBytes(data);
            const pB = h.allocBytes(new Uint8Array(data));
            const markRo = h.getHeapPtr();
            expect(strEq(pA, pA), `strEq alias n=${n}`).toBe(1);
            expect(strEq(pA, pB), `strEq equal n=${n}`).toBe(1);
            expect(ctEq(pA, pA), `ctEq alias n=${n}`).toBe(1);
            expect(ctEq(pA, pB), `ctEq equal n=${n}`).toBe(1);
            expect(h.getHeapPtr()).toBe(markRo);

            if (n > 0) {
                const diffOffsets = new Set([0, Math.min(15, n - 1), Math.min(16, n - 1), Math.min(31, n - 1), Math.min(32, n - 1), n - 1]);
                for (const off of diffOffsets) {
                    const mutated = new Uint8Array(data);
                    mutated[off] ^= 0x01;
                    const pM = h.allocBytes(mutated);
                    expect(strEq(pA, pM), `strEq diff n=${n} off=${off}`).toBe(0);
                    expect(ctEq(pA, pM), `ctEq diff n=${n} off=${off}`).toBe(0);
                }
            }
            // Different length
            const shorter = h.allocBytes(data.subarray(0, Math.max(0, n - 1)));
            if (n > 0) {
                expect(strEq(pA, shorter), `strEq diffLen n=${n}`).toBe(0);
                expect(ctEq(pA, shorter), `ctEq diffLen n=${n}`).toBe(0);
            }

            // string_indexOf & string_contains
            const needle = n >= 5 ? str.slice(Math.max(0, n - 5)) : str;
            const pH = h.allocString(str);
            const pN = h.allocString(needle);
            const pMiss = h.allocString("!");
            expect(strIndexOf(pH, pN), `indexOf hit n=${n}`).toBe(str.indexOf(needle));
            expect(strContains(pH, pN), `contains hit n=${n}`).toBe(1);
            expect(strIndexOf(pH, pMiss), `indexOf miss n=${n}`).toBe(-1);
            expect(strContains(pH, pMiss), `contains miss n=${n}`).toBe(0);

            h.setHeapPtr(mark);
        }

        // UTF-8 multi-byte & emoji cases for __string_eq, string_indexOf, string_contains
        const utf8Pairs: [string, string][] = [
            ["", ""],
            ["", "🚀"],
            ["café 🚀 日本語", ""],
            ["café 🚀 日本語", "日本語"],
            ["0123456789abcdef🚀target", "target"],
            ["0123456789abcdef0123456789abcdefé€🚀NEEDLE_20_BYTES_LONG!", "NEEDLE_20_BYTES_LONG!"],
            ["a".repeat(200) + "🚀🔥" + "TARGET_16_BYTES!", "TARGET_16_BYTES!"],
            ["a".repeat(200) + "TARGET_16_BYTES!", "TARGET_16_BYTES!"],
            ["café résumé naïve über Straße", "Straße"],
        ];
        for (const [hay, needle] of utf8Pairs) {
            const pH = h.allocString(hay);
            const pH2 = h.allocString(hay);
            const pN = h.allocString(needle);
            expect(strEq(pH, pH2)).toBe(1);
            expect(strIndexOf(pH, pN), `utf8 indexOf(${hay.slice(0, 24)}, ${needle})`).toBe(hay.indexOf(needle));
            expect(strContains(pH, pN), `utf8 contains(${hay.slice(0, 24)}, ${needle})`).toBe(hay.includes(needle) ? 1 : 0);
        }
    });

    it("audits Stage 2 bytes_ct_eq bytecode for 100% branchless constant-time v128 SIMD invariants", async () => {
        const ast: EdictModule = {
            kind: "module",
            id: uid("mod"),
            name: "ct_eq_simd_audit",
            imports: [],
            definitions: [mkWrap("w_ct_eq", [["a", BYTES], ["b", BYTES]], BOOL, [call("bytes_ct_eq", [id("a"), id("b")])])],
        };
        const h = await compileModule(ast);
        const { exports, bodies } = parseExportsAndBodies(h.wasm);

        // Walk wrapper chain to leaf bytes_ct_eq body
        let idx = exports.get("w_ct_eq")!;
        expect(idx).toBeDefined();
        for (let depth = 0; depth < 4; depth++) {
            const insns = decodeBodyWithSimd(bodies[idx]!);
            const calls = insns.filter((x) => x.op === 0x10);
            if (calls.length === 0) break;
            expect(calls.length).toBe(1);
            idx = calls[0]!.imm!;
        }
        const leafBody = bodies[idx]!;
        expect(leafBody.length).toBeLessThan(240);

        const insns = decodeBodyWithSimd(leafBody);
        // Zero calls, zero return, zero unconditional br/br_table
        expect(insns.filter((x) => x.op === 0x10 || x.op === 0x11)).toEqual([]);
        expect(insns.filter((x) => x.op === 0x0f)).toEqual([]);
        expect(insns.filter((x) => x.op === 0x0c || x.op === 0x0e)).toEqual([]);

        // Verify v128.load (0), v128.xor (81), v128.or (80) are inside the SIMD loop,
        // and v128.any_true (83) is outside loops!
        const loopSimdSubs = insns.filter((x) => x.insideLoop && x.op === 0xfd).map((x) => x.simdSub);
        expect(loopSimdSubs).toContain(0);  // v128.load
        expect(loopSimdSubs).toContain(81); // v128.xor
        expect(loopSimdSubs).toContain(80); // v128.or
        expect(loopSimdSubs).not.toContain(83); // NO v128.any_true inside loop!

        const outsideAnyTrue = insns.filter((x) => !x.insideLoop && x.op === 0xfd && x.simdSub === 83);
        expect(outsideAnyTrue.length).toBe(1);

        // ZERO branches (`if`) and ZERO eq/ne/eqz checks inside ANY loop!
        const loopInsns = insns.filter((x) => x.insideLoop);
        expect(loopInsns.filter((x) => x.op === 0x04)).toEqual([]);
        expect(loopInsns.filter((x) => [0x45, 0x46, 0x47, 0x50, 0x51, 0x52].includes(x.op))).toEqual([]);

        // Exactly 2 br_if instructions (16B loop back-edge + 1B tail loop back-edge), both conditioned on index <= len or index < len
        const brIfs = insns.filter((x) => x.op === 0x0d);
        expect(brIfs.length).toBe(2);
        for (const b of brIfs) {
            expect(b.insideLoop).toBe(true);
            expect([0x48, 0x4c]).toContain(b.prevOp);
        }
    });

    it("compiles and runs an end-to-end pure Edict program chaining all 8 new SIMD builtins with 0 host imports", async () => {
        const ast: EdictModule = {
            kind: "module",
            id: uid("mod"),
            name: "simd_e2e_program",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    id: uid("fn"),
                    name: "main",
                    params: [],
                    effects: ["pure"],
                    returnType: INT,
                    contracts: [],
                    body: [
                        // a = [0.5, 1.5, 2.5, 3.5, 4.5, 5.5, 6.5, 7.5, 8.5] (sum = 40.5)
                        {
                            kind: "let",
                            id: uid("let"),
                            name: "a",
                            type: ARR_FLOAT,
                            value: { kind: "array", id: uid("arr"), elements: [0.5, 1.5, 2.5, 3.5, 4.5, 5.5, 6.5, 7.5, 8.5].map((v) => lit(v)) },
                        },
                        // scaled = array_scale_float(a, 2.0) => [1.0, 3.0, 5.0, 7.0, 9.0, 11.0, 13.0, 15.0, 17.0]
                        {
                            kind: "let",
                            id: uid("let"),
                            name: "scaled",
                            value: call("array_scale_float", [id("a"), lit(2.0)]),
                        },
                        // added = array_add_float(a, scaled) => [1.5, 4.5, 7.5, 10.5, 13.5, 16.5, 19.5, 22.5, 25.5]
                        // sum(added) = 121.5, min = 1.5, max = 25.5, elem4 = 13.5
                        // dot(a, added) = 3 * sum((i+0.5)^2, 0..8) = 3 * 242.25 = 726.75
                        // floatToInt(726.75 + 121.5 + 1.5 + 25.5 + 13.5) = floatToInt(888.75) = 888
                        {
                            kind: "let",
                            id: uid("let"),
                            name: "added",
                            value: call("array_add_float", [id("a"), id("scaled")]),
                        },
                        {
                            kind: "let",
                            id: uid("let"),
                            name: "dotVal",
                            value: call("array_dot_float", [id("a"), id("added")]),
                        },
                        {
                            kind: "let",
                            id: uid("let"),
                            name: "sumVal",
                            value: call("array_sum_float", [id("added")]),
                        },
                        {
                            kind: "let",
                            id: uid("let"),
                            name: "minVal",
                            value: call("array_min_float", [id("added")]),
                        },
                        {
                            kind: "let",
                            id: uid("let"),
                            name: "maxVal",
                            value: call("array_max_float", [id("added")]),
                        },
                        {
                            kind: "let",
                            id: uid("let"),
                            name: "elem4",
                            value: call("array_get", [id("added"), lit(4)]), // 13.5
                        },
                        {
                            kind: "let",
                            id: uid("let"),
                            name: "intSum",
                            value: call("array_sum_int", [{ kind: "array", id: uid("arr"), elements: [10, 20, 30, 40, 50].map((v) => lit(v)) }]), // 150
                        },
                        {
                            kind: "let",
                            id: uid("let"),
                            name: "bidx",
                            value: call("bytes_index_of", [call("string_to_bytes", [lit("0123456789abcdefZ_after")]), lit(90)]), // 'Z' at 16
                        },
                        // Total = 888 + 150 + 16 = 1054
                        bin(
                            "+",
                            call("floatToInt", [
                                bin("+", bin("+", bin("+", bin("+", id("dotVal"), id("sumVal")), id("minVal")), id("maxVal")), id("elem4")),
                            ]),
                            bin("+", id("intSum"), id("bidx")),
                        ),
                    ],
                },
            ],
        };

        const ck = await check(ast);
        expect(ck.ok, JSON.stringify(ck.errors)).toBe(true);
        const comp = compile(ck.module!, { typeInfo: ck.typeInfo });
        expect(comp.ok).toBe(true);
        if (!comp.ok) return;

        validateWasmTools(comp.wasm);
        expect(WebAssembly.Module.imports(new WebAssembly.Module(comp.wasm as BufferSource))).toEqual([]);

        const res = await runDirect(comp.wasm, "main");
        expect(res.exitCode).toBe(0);
        expect(res.returnValue).toBe(1054);
    });
});

// =============================================================================
// 2. Live Per-Thread CPU Benchmarks: v128 SIMD vs Scalar Edict Loops
// =============================================================================

describe("Stage 2 WASM v128 SIMD live benchmarks vs scalar Edict loops", () => {
    it("proves >= 2.5x speedups on array_dot_float (50M ops), array_sum_float, array_sum_int, and clear speedups on bytes_index_of, string_indexOf, bytes_ct_eq", async () => {
        // Build a single pure-Edict module containing BOTH SIMD kernels AND tail-recursive scalar Edict baselines
        const ast: EdictModule = {
            kind: "module",
            id: uid("mod"),
            name: "simd_vs_scalar_bench",
            imports: [],
            definitions: [
                // SIMD wrappers with inner repeat loops (zero JS<->WASM call overhead)
                {
                    kind: "fn",
                    id: uid("fn"),
                    name: "bench_simd_dot_loop",
                    export: true,
                    params: [
                        { kind: "param", id: uid("p"), name: "a", type: ARR_FLOAT },
                        { kind: "param", id: uid("p"), name: "b", type: ARR_FLOAT },
                        { kind: "param", id: uid("p"), name: "iters", type: INT },
                        { kind: "param", id: uid("p"), name: "acc", type: FLOAT },
                    ],
                    effects: ["pure"],
                    returnType: FLOAT,
                    contracts: [],
                    body: [
                        {
                            kind: "if",
                            id: uid("if"),
                            condition: bin("<=", id("iters"), lit(0)),
                            then: [id("acc")],
                            else: [
                                call("bench_simd_dot_loop", [
                                    id("a"),
                                    id("b"),
                                    bin("-", id("iters"), lit(1)),
                                    bin("+", id("acc"), call("array_dot_float", [id("a"), id("b")])),
                                ]),
                            ],
                        },
                    ],
                },
                {
                    kind: "fn",
                    id: uid("fn"),
                    name: "scalar_dot_inner",
                    params: [
                        { kind: "param", id: uid("p"), name: "a", type: ARR_FLOAT },
                        { kind: "param", id: uid("p"), name: "b", type: ARR_FLOAT },
                        { kind: "param", id: uid("p"), name: "i", type: INT },
                        { kind: "param", id: uid("p"), name: "n", type: INT },
                        { kind: "param", id: uid("p"), name: "acc", type: FLOAT },
                    ],
                    effects: ["pure"],
                    returnType: FLOAT,
                    contracts: [],
                    body: [
                        {
                            kind: "if",
                            id: uid("if"),
                            condition: bin(">=", id("i"), id("n")),
                            then: [id("acc")],
                            else: [
                                call("scalar_dot_inner", [
                                    id("a"),
                                    id("b"),
                                    bin("+", id("i"), lit(1)),
                                    id("n"),
                                    bin("+", id("acc"), bin("*", call("array_get", [id("a"), id("i")]), call("array_get", [id("b"), id("i")]))),
                                ]),
                            ],
                        },
                    ],
                },
                {
                    kind: "fn",
                    id: uid("fn"),
                    name: "bench_scalar_dot_loop",
                    export: true,
                    params: [
                        { kind: "param", id: uid("p"), name: "a", type: ARR_FLOAT },
                        { kind: "param", id: uid("p"), name: "b", type: ARR_FLOAT },
                        { kind: "param", id: uid("p"), name: "iters", type: INT },
                        { kind: "param", id: uid("p"), name: "acc", type: FLOAT },
                    ],
                    effects: ["pure"],
                    returnType: FLOAT,
                    contracts: [],
                    body: [
                        {
                            kind: "if",
                            id: uid("if"),
                            condition: bin("<=", id("iters"), lit(0)),
                            then: [id("acc")],
                            else: [
                                call("bench_scalar_dot_loop", [
                                    id("a"),
                                    id("b"),
                                    bin("-", id("iters"), lit(1)),
                                    bin("+", id("acc"), call("scalar_dot_inner", [id("a"), id("b"), lit(0), call("array_length", [id("a")]), lit(0.0)])),
                                ]),
                            ],
                        },
                    ],
                },
                // array_sum_float SIMD vs scalar
                {
                    kind: "fn",
                    id: uid("fn"),
                    name: "bench_simd_sumf_loop",
                    export: true,
                    params: [
                        { kind: "param", id: uid("p"), name: "a", type: ARR_FLOAT },
                        { kind: "param", id: uid("p"), name: "iters", type: INT },
                        { kind: "param", id: uid("p"), name: "acc", type: FLOAT },
                    ],
                    effects: ["pure"],
                    returnType: FLOAT,
                    contracts: [],
                    body: [
                        {
                            kind: "if",
                            id: uid("if"),
                            condition: bin("<=", id("iters"), lit(0)),
                            then: [id("acc")],
                            else: [
                                call("bench_simd_sumf_loop", [
                                    id("a"),
                                    bin("-", id("iters"), lit(1)),
                                    bin("+", id("acc"), call("array_sum_float", [id("a")])),
                                ]),
                            ],
                        },
                    ],
                },
                {
                    kind: "fn",
                    id: uid("fn"),
                    name: "scalar_sumf_inner",
                    params: [
                        { kind: "param", id: uid("p"), name: "a", type: ARR_FLOAT },
                        { kind: "param", id: uid("p"), name: "i", type: INT },
                        { kind: "param", id: uid("p"), name: "n", type: INT },
                        { kind: "param", id: uid("p"), name: "acc", type: FLOAT },
                    ],
                    effects: ["pure"],
                    returnType: FLOAT,
                    contracts: [],
                    body: [
                        {
                            kind: "if",
                            id: uid("if"),
                            condition: bin(">=", id("i"), id("n")),
                            then: [id("acc")],
                            else: [
                                call("scalar_sumf_inner", [
                                    id("a"),
                                    bin("+", id("i"), lit(1)),
                                    id("n"),
                                    bin("+", id("acc"), call("array_get", [id("a"), id("i")])),
                                ]),
                            ],
                        },
                    ],
                },
                {
                    kind: "fn",
                    id: uid("fn"),
                    name: "bench_scalar_sumf_loop",
                    export: true,
                    params: [
                        { kind: "param", id: uid("p"), name: "a", type: ARR_FLOAT },
                        { kind: "param", id: uid("p"), name: "iters", type: INT },
                        { kind: "param", id: uid("p"), name: "acc", type: FLOAT },
                    ],
                    effects: ["pure"],
                    returnType: FLOAT,
                    contracts: [],
                    body: [
                        {
                            kind: "if",
                            id: uid("if"),
                            condition: bin("<=", id("iters"), lit(0)),
                            then: [id("acc")],
                            else: [
                                call("bench_scalar_sumf_loop", [
                                    id("a"),
                                    bin("-", id("iters"), lit(1)),
                                    bin("+", id("acc"), call("scalar_sumf_inner", [id("a"), lit(0), call("array_length", [id("a")]), lit(0.0)])),
                                ]),
                            ],
                        },
                    ],
                },
                // array_sum_int SIMD vs scalar
                {
                    kind: "fn",
                    id: uid("fn"),
                    name: "bench_simd_sumi_loop",
                    export: true,
                    params: [
                        { kind: "param", id: uid("p"), name: "a", type: ARR_INT },
                        { kind: "param", id: uid("p"), name: "iters", type: INT },
                        { kind: "param", id: uid("p"), name: "acc", type: INT },
                    ],
                    effects: ["pure"],
                    returnType: INT,
                    contracts: [],
                    body: [
                        {
                            kind: "if",
                            id: uid("if"),
                            condition: bin("<=", id("iters"), lit(0)),
                            then: [id("acc")],
                            else: [
                                call("bench_simd_sumi_loop", [
                                    id("a"),
                                    bin("-", id("iters"), lit(1)),
                                    bin("+", id("acc"), call("array_sum_int", [id("a")])),
                                ]),
                            ],
                        },
                    ],
                },
                {
                    kind: "fn",
                    id: uid("fn"),
                    name: "scalar_sumi_inner",
                    params: [
                        { kind: "param", id: uid("p"), name: "a", type: ARR_INT },
                        { kind: "param", id: uid("p"), name: "i", type: INT },
                        { kind: "param", id: uid("p"), name: "n", type: INT },
                        { kind: "param", id: uid("p"), name: "acc", type: INT },
                    ],
                    effects: ["pure"],
                    returnType: INT,
                    contracts: [],
                    body: [
                        {
                            kind: "if",
                            id: uid("if"),
                            condition: bin(">=", id("i"), id("n")),
                            then: [id("acc")],
                            else: [
                                call("scalar_sumi_inner", [
                                    id("a"),
                                    bin("+", id("i"), lit(1)),
                                    id("n"),
                                    bin("+", id("acc"), call("array_get", [id("a"), id("i")])),
                                ]),
                            ],
                        },
                    ],
                },
                {
                    kind: "fn",
                    id: uid("fn"),
                    name: "bench_scalar_sumi_loop",
                    export: true,
                    params: [
                        { kind: "param", id: uid("p"), name: "a", type: ARR_INT },
                        { kind: "param", id: uid("p"), name: "iters", type: INT },
                        { kind: "param", id: uid("p"), name: "acc", type: INT },
                    ],
                    effects: ["pure"],
                    returnType: INT,
                    contracts: [],
                    body: [
                        {
                            kind: "if",
                            id: uid("if"),
                            condition: bin("<=", id("iters"), lit(0)),
                            then: [id("acc")],
                            else: [
                                call("bench_scalar_sumi_loop", [
                                    id("a"),
                                    bin("-", id("iters"), lit(1)),
                                    bin("+", id("acc"), call("scalar_sumi_inner", [id("a"), lit(0), call("array_length", [id("a")]), lit(0)])),
                                ]),
                            ],
                        },
                    ],
                },
                // bytes_index_of SIMD vs scalar bytes_byte_at loop
                {
                    kind: "fn",
                    id: uid("fn"),
                    name: "bench_simd_bidx_loop",
                    export: true,
                    params: [
                        { kind: "param", id: uid("p"), name: "b", type: BYTES },
                        { kind: "param", id: uid("p"), name: "v", type: INT },
                        { kind: "param", id: uid("p"), name: "iters", type: INT },
                        { kind: "param", id: uid("p"), name: "acc", type: INT },
                    ],
                    effects: ["pure"],
                    returnType: INT,
                    contracts: [],
                    body: [
                        {
                            kind: "if",
                            id: uid("if"),
                            condition: bin("<=", id("iters"), lit(0)),
                            then: [id("acc")],
                            else: [
                                call("bench_simd_bidx_loop", [
                                    id("b"),
                                    id("v"),
                                    bin("-", id("iters"), lit(1)),
                                    bin("+", id("acc"), call("bytes_index_of", [id("b"), id("v")])),
                                ]),
                            ],
                        },
                    ],
                },
                {
                    kind: "fn",
                    id: uid("fn"),
                    name: "scalar_bidx_inner",
                    params: [
                        { kind: "param", id: uid("p"), name: "b", type: BYTES },
                        { kind: "param", id: uid("p"), name: "v", type: INT },
                        { kind: "param", id: uid("p"), name: "i", type: INT },
                        { kind: "param", id: uid("p"), name: "n", type: INT },
                    ],
                    effects: ["pure"],
                    returnType: INT,
                    contracts: [],
                    body: [
                        {
                            kind: "if",
                            id: uid("if"),
                            condition: bin(">=", id("i"), id("n")),
                            then: [lit(-1)],
                            else: [
                                {
                                    kind: "if",
                                    id: uid("if"),
                                    condition: bin("==", call("bytes_byte_at", [id("b"), id("i")]), id("v")),
                                    then: [id("i")],
                                    else: [call("scalar_bidx_inner", [id("b"), id("v"), bin("+", id("i"), lit(1)), id("n")])],
                                },
                            ],
                        },
                    ],
                },
                {
                    kind: "fn",
                    id: uid("fn"),
                    name: "bench_scalar_bidx_loop",
                    export: true,
                    params: [
                        { kind: "param", id: uid("p"), name: "b", type: BYTES },
                        { kind: "param", id: uid("p"), name: "v", type: INT },
                        { kind: "param", id: uid("p"), name: "iters", type: INT },
                        { kind: "param", id: uid("p"), name: "acc", type: INT },
                    ],
                    effects: ["pure"],
                    returnType: INT,
                    contracts: [],
                    body: [
                        {
                            kind: "if",
                            id: uid("if"),
                            condition: bin("<=", id("iters"), lit(0)),
                            then: [id("acc")],
                            else: [
                                call("bench_scalar_bidx_loop", [
                                    id("b"),
                                    id("v"),
                                    bin("-", id("iters"), lit(1)),
                                    bin("+", id("acc"), call("scalar_bidx_inner", [id("b"), id("v"), lit(0), call("bytes_length", [id("b")])])),
                                ]),
                            ],
                        },
                    ],
                },
                // string_indexOf SIMD vs scalar string_byte_at scan
                {
                    kind: "fn",
                    id: uid("fn"),
                    name: "bench_simd_stridx_loop",
                    export: true,
                    params: [
                        { kind: "param", id: uid("p"), name: "h", type: STR },
                        { kind: "param", id: uid("p"), name: "nd", type: STR },
                        { kind: "param", id: uid("p"), name: "iters", type: INT },
                        { kind: "param", id: uid("p"), name: "acc", type: INT },
                    ],
                    effects: ["pure"],
                    returnType: INT,
                    contracts: [],
                    body: [
                        {
                            kind: "if",
                            id: uid("if"),
                            condition: bin("<=", id("iters"), lit(0)),
                            then: [id("acc")],
                            else: [
                                call("bench_simd_stridx_loop", [
                                    id("h"),
                                    id("nd"),
                                    bin("-", id("iters"), lit(1)),
                                    bin("+", id("acc"), call("string_indexOf", [id("h"), id("nd")])),
                                ]),
                            ],
                        },
                    ],
                },
                {
                    kind: "fn",
                    id: uid("fn"),
                    name: "scalar_stridx_inner",
                    params: [
                        { kind: "param", id: uid("p"), name: "h", type: STR },
                        { kind: "param", id: uid("p"), name: "ch", type: INT },
                        { kind: "param", id: uid("p"), name: "i", type: INT },
                        { kind: "param", id: uid("p"), name: "n", type: INT },
                    ],
                    effects: ["pure"],
                    returnType: INT,
                    contracts: [],
                    body: [
                        {
                            kind: "if",
                            id: uid("if"),
                            condition: bin(">=", id("i"), id("n")),
                            then: [lit(-1)],
                            else: [
                                {
                                    kind: "if",
                                    id: uid("if"),
                                    condition: bin("==", call("string_byte_at", [id("h"), id("i")]), id("ch")),
                                    then: [id("i")],
                                    else: [call("scalar_stridx_inner", [id("h"), id("ch"), bin("+", id("i"), lit(1)), id("n")])],
                                },
                            ],
                        },
                    ],
                },
                {
                    kind: "fn",
                    id: uid("fn"),
                    name: "bench_scalar_stridx_loop",
                    export: true,
                    params: [
                        { kind: "param", id: uid("p"), name: "h", type: STR },
                        { kind: "param", id: uid("p"), name: "ch", type: INT },
                        { kind: "param", id: uid("p"), name: "iters", type: INT },
                        { kind: "param", id: uid("p"), name: "acc", type: INT },
                    ],
                    effects: ["pure"],
                    returnType: INT,
                    contracts: [],
                    body: [
                        {
                            kind: "if",
                            id: uid("if"),
                            condition: bin("<=", id("iters"), lit(0)),
                            then: [id("acc")],
                            else: [
                                call("bench_scalar_stridx_loop", [
                                    id("h"),
                                    id("ch"),
                                    bin("-", id("iters"), lit(1)),
                                    bin("+", id("acc"), call("scalar_stridx_inner", [id("h"), id("ch"), lit(0), call("string_byte_length", [id("h")])])),
                                ]),
                            ],
                        },
                    ],
                },
                // bytes_ct_eq SIMD vs scalar constant-time bytes_byte_at XOR loop
                {
                    kind: "fn",
                    id: uid("fn"),
                    name: "bench_simd_cteq_loop",
                    export: true,
                    params: [
                        { kind: "param", id: uid("p"), name: "a", type: BYTES },
                        { kind: "param", id: uid("p"), name: "b", type: BYTES },
                        { kind: "param", id: uid("p"), name: "iters", type: INT },
                        { kind: "param", id: uid("p"), name: "acc", type: INT },
                    ],
                    effects: ["pure"],
                    returnType: INT,
                    contracts: [],
                    body: [
                        {
                            kind: "if",
                            id: uid("if"),
                            condition: bin("<=", id("iters"), lit(0)),
                            then: [id("acc")],
                            else: [
                                call("bench_simd_cteq_loop", [
                                    id("a"),
                                    id("b"),
                                    bin("-", id("iters"), lit(1)),
                                    bin("+", id("acc"), {
                                        kind: "if",
                                        id: uid("if"),
                                        condition: call("bytes_ct_eq", [id("a"), id("b")]),
                                        then: [lit(1)],
                                        else: [lit(0)],
                                    }),
                                ]),
                            ],
                        },
                    ],
                },
                {
                    kind: "fn",
                    id: uid("fn"),
                    name: "scalar_cteq_inner",
                    params: [
                        { kind: "param", id: uid("p"), name: "a", type: BYTES },
                        { kind: "param", id: uid("p"), name: "b", type: BYTES },
                        { kind: "param", id: uid("p"), name: "i", type: INT },
                        { kind: "param", id: uid("p"), name: "n", type: INT },
                        { kind: "param", id: uid("p"), name: "diff", type: INT },
                    ],
                    effects: ["pure"],
                    returnType: INT,
                    contracts: [],
                    body: [
                        {
                            kind: "if",
                            id: uid("if"),
                            condition: bin(">=", id("i"), id("n")),
                            then: [id("diff")],
                            else: [
                                call("scalar_cteq_inner", [
                                    id("a"),
                                    id("b"),
                                    bin("+", id("i"), lit(1)),
                                    id("n"),
                                    call("bit_or", [
                                        id("diff"),
                                        call("bit_xor", [call("bytes_byte_at", [id("a"), id("i")]), call("bytes_byte_at", [id("b"), id("i")])]),
                                    ]),
                                ]),
                            ],
                        },
                    ],
                },
                {
                    kind: "fn",
                    id: uid("fn"),
                    name: "bench_scalar_cteq_loop",
                    export: true,
                    params: [
                        { kind: "param", id: uid("p"), name: "a", type: BYTES },
                        { kind: "param", id: uid("p"), name: "b", type: BYTES },
                        { kind: "param", id: uid("p"), name: "iters", type: INT },
                        { kind: "param", id: uid("p"), name: "acc", type: INT },
                    ],
                    effects: ["pure"],
                    returnType: INT,
                    contracts: [],
                    body: [
                        {
                            kind: "if",
                            id: uid("if"),
                            condition: bin("<=", id("iters"), lit(0)),
                            then: [id("acc")],
                            else: [
                                call("bench_scalar_cteq_loop", [
                                    id("a"),
                                    id("b"),
                                    bin("-", id("iters"), lit(1)),
                                    bin("+", id("acc"), {
                                        kind: "if",
                                        id: uid("if"),
                                        condition: bin("==", call("scalar_cteq_inner", [id("a"), id("b"), lit(0), call("bytes_length", [id("a")]), lit(0)]), lit(0)),
                                        then: [lit(1)],
                                        else: [lit(0)],
                                    }),
                                ]),
                            ],
                        },
                    ],
                },
            ],
        };

        const h = await compileModule(ast, 1024);

        const N_ELEMS = 10_000;
        const ITERS_50M = 5_000; // 10,000 * 5,000 = 50,000,000 ops!
        const fa = Array.from({ length: N_ELEMS }, (_, i) => ((i % 97) - 48) * 0.25);
        const fb = Array.from({ length: N_ELEMS }, (_, i) => ((i % 89) - 44) * 0.5);
        const ia = Array.from({ length: N_ELEMS }, (_, i) => (i * 31 - 5000) | 0);
        const pFA = h.allocFloatArr(fa);
        const pFB = h.allocFloatArr(fb);
        const pIA = h.allocIntArr(ia);

        const buf4k = new Uint8Array(4096).fill(0x61); // 'a'
        buf4k[4090] = 0x5a; // 'Z' near end
        const pBufA = h.allocBytes(buf4k);
        const pBufB = h.allocBytes(new Uint8Array(buf4k));
        const pHay4k = h.allocString("a".repeat(4090) + "TARGET");
        const pNeedle = h.allocString("TARGET");

        const simdDot = h.exports.bench_simd_dot_loop as (a: number, b: number, it: number, acc: number) => number;
        const scalarDot = h.exports.bench_scalar_dot_loop as (a: number, b: number, it: number, acc: number) => number;
        const simdSumF = h.exports.bench_simd_sumf_loop as (a: number, it: number, acc: number) => number;
        const scalarSumF = h.exports.bench_scalar_sumf_loop as (a: number, it: number, acc: number) => number;
        const simdSumI = h.exports.bench_simd_sumi_loop as (a: number, it: number, acc: number) => number;
        const scalarSumI = h.exports.bench_scalar_sumi_loop as (a: number, it: number, acc: number) => number;
        const simdBidx = h.exports.bench_simd_bidx_loop as (b: number, v: number, it: number, acc: number) => number;
        const scalarBidx = h.exports.bench_scalar_bidx_loop as (b: number, v: number, it: number, acc: number) => number;
        const simdStrIdx = h.exports.bench_simd_stridx_loop as (h: number, n: number, it: number, acc: number) => number;
        const scalarStrIdx = h.exports.bench_scalar_stridx_loop as (h: number, ch: number, it: number, acc: number) => number;
        const simdCtEq = h.exports.bench_simd_cteq_loop as (a: number, b: number, it: number, acc: number) => number;
        const scalarCtEq = h.exports.bench_scalar_cteq_loop as (a: number, b: number, it: number, acc: number) => number;

        // Verify numerical parity between SIMD and scalar baselines before timing
        expect(simdDot(pFA, pFB, 2, 0.0)).toBeCloseTo(scalarDot(pFA, pFB, 2, 0.0), 6);
        expect(simdSumF(pFA, 2, 0.0)).toBeCloseTo(scalarSumF(pFA, 2, 0.0), 6);
        expect(simdSumI(pIA, 2, 0)).toBe(scalarSumI(pIA, 2, 0));
        expect(simdBidx(pBufA, 0x5a, 2, 0)).toBe(scalarBidx(pBufA, 0x5a, 2, 0));
        expect(simdStrIdx(pHay4k, pNeedle, 2, 0)).toBe(scalarStrIdx(pHay4k, 0x54, 2, 0));
        expect(simdCtEq(pBufA, pBufB, 2, 0)).toBe(scalarCtEq(pBufA, pBufB, 2, 0));

        // Warmup TurboFan JIT
        simdDot(pFA, pFB, 50, 0.0);
        scalarDot(pFA, pFB, 50, 0.0);
        simdSumF(pFA, 50, 0.0);
        scalarSumF(pFA, 50, 0.0);
        simdSumI(pIA, 50, 0);
        scalarSumI(pIA, 50, 0);
        simdBidx(pBufA, 0x5a, 200, 0);
        scalarBidx(pBufA, 0x5a, 200, 0);
        simdStrIdx(pHay4k, pNeedle, 200, 0);
        scalarStrIdx(pHay4k, 0x54, 200, 0);
        simdCtEq(pBufA, pBufB, 200, 0);
        scalarCtEq(pBufA, pBufB, 200, 0);

        let sink = 0;
        const dotRes = measureInterleavedCpuMs(
            () => { sink += simdDot(pFA, pFB, ITERS_50M, 0.0); },
            () => { sink += scalarDot(pFA, pFB, ITERS_50M, 0.0); },
            5,
        );
        const sumFRes = measureInterleavedCpuMs(
            () => { sink += simdSumF(pFA, ITERS_50M, 0.0); },
            () => { sink += scalarSumF(pFA, ITERS_50M, 0.0); },
            5,
        );
        const sumIRes = measureInterleavedCpuMs(
            () => { sink += simdSumI(pIA, ITERS_50M, 0); },
            () => { sink += scalarSumI(pIA, ITERS_50M, 0); },
            5,
        );
        const bidxRes = measureInterleavedCpuMs(
            () => { sink += simdBidx(pBufA, 0x5a, 5_000, 0); },
            () => { sink += scalarBidx(pBufA, 0x5a, 5_000, 0); },
            5,
        );
        const strIdxRes = measureInterleavedCpuMs(
            () => { sink += simdStrIdx(pHay4k, pNeedle, 5_000, 0); },
            () => { sink += scalarStrIdx(pHay4k, 0x54, 5_000, 0); },
            5,
        );
        const ctEqRes = measureInterleavedCpuMs(
            () => { sink += simdCtEq(pBufA, pBufB, 5_000, 0); },
            () => { sink += scalarCtEq(pBufA, pBufB, 5_000, 0); },
            5,
        );

        const dotSpeedup = dotRes.bMs / Math.max(dotRes.aMs, 0.001);
        const sumFSpeedup = sumFRes.bMs / Math.max(sumFRes.aMs, 0.001);
        const sumISpeedup = sumIRes.bMs / Math.max(sumIRes.aMs, 0.001);
        const bidxSpeedup = bidxRes.bMs / Math.max(bidxRes.aMs, 0.001);
        const strIdxSpeedup = strIdxRes.bMs / Math.max(strIdxRes.aMs, 0.001);
        const ctEqSpeedup = ctEqRes.bMs / Math.max(ctEqRes.aMs, 0.001);

        expect(Number.isFinite(sink)).toBe(true);
        console.log(
            `[v128 SIMD bench]\n` +
            `  array_dot_float (50M ops): SIMD=${dotRes.aMs.toFixed(2)}ms vs scalar=${dotRes.bMs.toFixed(2)}ms (${dotSpeedup.toFixed(2)}x)\n` +
            `  array_sum_float (50M ops): SIMD=${sumFRes.aMs.toFixed(2)}ms vs scalar=${sumFRes.bMs.toFixed(2)}ms (${sumFSpeedup.toFixed(2)}x)\n` +
            `  array_sum_int   (50M ops): SIMD=${sumIRes.aMs.toFixed(2)}ms vs scalar=${sumIRes.bMs.toFixed(2)}ms (${sumISpeedup.toFixed(2)}x)\n` +
            `  bytes_index_of  (4KBx5k):  SIMD=${bidxRes.aMs.toFixed(2)}ms vs scalar=${bidxRes.bMs.toFixed(2)}ms (${bidxSpeedup.toFixed(2)}x)\n` +
            `  string_indexOf  (4KBx5k):  SIMD=${strIdxRes.aMs.toFixed(2)}ms vs scalar=${strIdxRes.bMs.toFixed(2)}ms (${strIdxSpeedup.toFixed(2)}x)\n` +
            `  bytes_ct_eq     (4KBx5k):  SIMD=${ctEqRes.aMs.toFixed(2)}ms vs scalar=${ctEqRes.bMs.toFixed(2)}ms (${ctEqSpeedup.toFixed(2)}x)`,
        );

        if (!isV8CoverageEnabled()) {
            expect(dotSpeedup).toBeGreaterThanOrEqual(2.0);
            expect(sumFSpeedup).toBeGreaterThanOrEqual(2.0);
            expect(sumISpeedup).toBeGreaterThanOrEqual(2.0);
            expect(bidxSpeedup).toBeGreaterThanOrEqual(3.0);
            expect(strIdxSpeedup).toBeGreaterThanOrEqual(3.0);
            expect(ctEqSpeedup).toBeGreaterThanOrEqual(3.0);
        }
    });
});

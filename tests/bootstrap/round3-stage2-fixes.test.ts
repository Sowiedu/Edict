// =============================================================================
// Round 3 Mission Control - Stage 2 Fixes (p3-1, p3-3, p3-4)
// =============================================================================
// Tests the freshly built Stage 2 self-hosted compiler (dist/compiler.wasm) on:
//   - p3-1 [P0]: Whole-number Float literal coercion in binop, let, if, call,
//                record_expr, and function return body
//   - p3-3 [P0]: 64-bit scalar arrays (Array<Float> & Array<Int64>) matching
//                Stage 0's exact [ARRAY_MAGIC][cap][len][elem0:8B]... ABI with
//                zero host imports
//   - p3-4 [P1]: Element type propagation from Array<T> through array_get /
//                array_pop without explicit `let` type annotations

import { describe, it, expect } from "vitest";
import {
    compileWithSelfHosted,
    checkAndCompileWithSelfHosted,
} from "../../src/codegen/self-hosted-compiler.js";
import { check } from "../../src/check.js";
import { ARRAY_MAGIC } from "../../src/codegen/wasm-runtime-builtins.js";
import type {
    EdictModule,
    Expression,
    FunctionDef,
    RecordDef,
    FieldInit,
    BinaryOperator,
    UnaryOperator,
} from "../../src/ast/nodes.js";
import type { TypeExpr } from "../../src/ast/types.js";

const INT: TypeExpr = { kind: "basic", name: "Int" };
const FLT: TypeExpr = { kind: "basic", name: "Float" };
const I64: TypeExpr = { kind: "basic", name: "Int64" };
const BOOL: TypeExpr = { kind: "basic", name: "Bool" };
const ARR = (element: TypeExpr): TypeExpr => ({ kind: "array", element });
const NAMED = (name: string): TypeExpr => ({ kind: "named", name });

function mkAst() {
    let seq = 0;
    const uid = () => `r3-${++seq}`;
    const lit = (value: number | string | boolean, type?: TypeExpr): Expression =>
        type ? { kind: "literal", id: uid(), value, type } : { kind: "literal", id: uid(), value };
    const id = (name: string): Expression => ({ kind: "ident", id: uid(), name });
    const bin = (op: BinaryOperator, left: Expression, right: Expression): Expression => ({
        kind: "binop",
        id: uid(),
        op,
        left,
        right,
    });
    const un = (op: UnaryOperator, operand: Expression): Expression => ({
        kind: "unop",
        id: uid(),
        op,
        operand,
    });
    const call = (fnName: string, ...args: Expression[]): Expression => ({
        kind: "call",
        id: uid(),
        fn: id(fnName),
        args,
    });
    const let_ = (name: string, value: Expression, type?: TypeExpr): Expression =>
        type
            ? { kind: "let", id: uid(), name, type, value }
            : { kind: "let", id: uid(), name, value };
    const if_ = (condition: Expression, thenBody: Expression[], elseBody: Expression[]): Expression => ({
        kind: "if",
        id: uid(),
        condition,
        then: thenBody,
        else: elseBody,
    });
    const arr = (...elements: Expression[]): Expression => ({
        kind: "array",
        id: uid(),
        elements,
    });
    const recDef = (name: string, fields: [string, TypeExpr][]): RecordDef => ({
        kind: "record",
        id: uid(),
        name,
        fields: fields.map(([fname, ftype]) => ({ kind: "field", id: uid(), name: fname, type: ftype })),
    });
    const recExpr = (name: string, fields: Record<string, Expression>): Expression => ({
        kind: "record_expr",
        id: uid(),
        name,
        fields: Object.entries(fields).map(([k, v]): FieldInit => ({ kind: "field_init", name: k, value: v })),
    });
    const acc = (target: Expression, field: string): Expression => ({
        kind: "access",
        id: uid(),
        target,
        field,
    });
    const lam = (params: [string, TypeExpr][], body: Expression[]): Expression => ({
        kind: "lambda",
        id: uid(),
        params: params.map(([p, type]) => ({ kind: "param", id: uid(), name: p, type })),
        body,
    });
    const fn = (
        name: string,
        params: [string, TypeExpr][],
        returnType: TypeExpr,
        body: Expression[],
        exportFn = false,
    ): FunctionDef => ({
        kind: "fn",
        id: `fn-${name}-${++seq}`,
        name,
        params: params.map(([p, type]) => ({ kind: "param", id: uid(), name: p, type })),
        effects: ["pure"],
        returnType,
        contracts: [],
        body,
        ...(exportFn ? { export: true } : {}),
    });
    const mod = (...definitions: EdictModule["definitions"]): EdictModule => ({
        kind: "module",
        id: `mod-${++seq}`,
        name: "round3_stage2",
        imports: [],
        definitions,
    });
    return { lit, id, bin, un, call, let_, if_, arr, recDef, recExpr, acc, lam, fn, mod };
}

function instantiateZeroImport(wasm: Uint8Array): WebAssembly.Instance {
    const mod = new WebAssembly.Module(wasm as BufferSource);
    expect(WebAssembly.Module.imports(mod)).toHaveLength(0);
    return new WebAssembly.Instance(mod, {});
}

// =============================================================================
// p3-1 [P0]: Stage 2 whole-number Float literal coercion
// =============================================================================

describe("p3-1 [P0]: Stage 2 whole-number Float literal coercion", () => {
    it("coerces unannotated integer literals in Float binops (including x + 1, 1 + x, x * 2, x + 0, x < 10)", async () => {
        const h = mkAst();
        const mod = h.mod(
            h.fn("add_one", [["x", FLT]], FLT, [h.bin("+", h.id("x"), h.lit(1))], true),
            h.fn("one_plus", [["x", FLT]], FLT, [h.bin("+", h.lit(1), h.id("x"))], true),
            h.fn("double_it", [["x", FLT]], FLT, [h.bin("*", h.id("x"), h.lit(2))], true),
            h.fn("add_zero", [["x", FLT]], FLT, [h.bin("+", h.id("x"), h.lit(0))], true),
            h.fn("lt_ten", [["x", FLT]], BOOL, [h.bin("<", h.id("x"), h.lit(10))], true),
            h.fn("main", [], INT, [h.lit(0)]),
        );

        const ck = await check(mod);
        expect(ck.ok).toBe(true);

        const compiled = compileWithSelfHosted(mod);
        expect(compiled).not.toBeNull();
        expect(compiled!.ok).toBe(true);
        if (!compiled!.ok) return;

        const inst = instantiateZeroImport(compiled!.wasm);
        expect((inst.exports.add_one as (x: number) => number)(2.5)).toBeCloseTo(3.5);
        expect((inst.exports.one_plus as (x: number) => number)(2.5)).toBeCloseTo(3.5);
        expect((inst.exports.double_it as (x: number) => number)(3.25)).toBeCloseTo(6.5);
        expect((inst.exports.add_zero as (x: number) => number)(4.5)).toBeCloseTo(4.5);
        expect((inst.exports.lt_ten as (x: number) => number)(9.5)).toBe(1);
        expect((inst.exports.lt_ten as (x: number) => number)(10.5)).toBe(0);

        // Also passes full Stage 2 checkAndCompileWithSelfHosted!
        const full = checkAndCompileWithSelfHosted(mod);
        expect(full).not.toBeNull();
        expect(full!.ok).toBe(true);
    });

    it("coerces unannotated integer literals in let, if, call, record_expr, and function return body", () => {
        const h = mkAst();
        const mod = h.mod(
            h.recDef("Reading", [["temp", FLT], ["bias", FLT]]),
            h.fn("scale", [["v", FLT], ["k", FLT]], FLT, [h.bin("*", h.id("v"), h.id("k"))]),
            h.fn("let_and_call", [], FLT, [
                h.let_("x", h.lit(1), FLT),
                h.let_("neg", h.un("-", h.lit(2)), FLT),
                h.bin("+", h.call("scale", h.id("x"), h.lit(10)), h.id("neg")),
            ], true),
            h.fn("if_float_then", [["c", BOOL]], FLT, [
                h.if_(h.id("c"), [h.lit(1.5)], [h.lit(0)]),
            ], true),
            h.fn("if_float_else", [["c", BOOL]], FLT, [
                h.if_(h.id("c"), [h.lit(0)], [h.let_("y", h.lit(2.5)), h.id("y")]),
            ], true),
            h.fn("record_float_fields", [], FLT, [
                h.let_("r", h.recExpr("Reading", { temp: h.lit(100), bias: h.lit(5) })),
                h.bin("+", h.acc(h.id("r"), "temp"), h.acc(h.id("r"), "bias")),
            ], true),
            h.fn("return_whole_float", [["c", BOOL]], FLT, [
                h.if_(h.id("c"), [h.lit(7)], [h.lit(0)]),
            ], true),
            h.fn("main", [], INT, [h.lit(0)]),
        );

        const res = checkAndCompileWithSelfHosted(mod);
        expect(res).not.toBeNull();
        expect(res!.ok).toBe(true);
        if (!res!.ok) return;

        const inst = instantiateZeroImport(res!.wasm);
        expect((inst.exports.let_and_call as () => number)()).toBeCloseTo(8.0);
        expect((inst.exports.if_float_then as (c: number) => number)(1)).toBeCloseTo(1.5);
        expect((inst.exports.if_float_then as (c: number) => number)(0)).toBeCloseTo(0.0);
        expect((inst.exports.if_float_else as (c: number) => number)(1)).toBeCloseTo(0.0);
        expect((inst.exports.if_float_else as (c: number) => number)(0)).toBeCloseTo(2.5);
        expect((inst.exports.record_float_fields as () => number)()).toBeCloseTo(105.0);
        expect((inst.exports.return_whole_float as (c: number) => number)(1)).toBeCloseTo(7.0);
        expect((inst.exports.return_whole_float as (c: number) => number)(0)).toBeCloseTo(0.0);
    });

    it("coerces whole-number literals inside annotated Array<Float> literals and array_push/set/contains", () => {
        const h = mkAst();
        const mod = h.mod(
            h.fn("whole_float_arr", [], FLT, [
                h.let_("a", h.arr(h.lit(1), h.lit(2), h.lit(3)), ARR(FLT)),
                h.let_("b", h.call("array_push", h.id("a"), h.lit(4))),
                h.let_("c", h.call("array_set", h.id("b"), h.lit(0), h.lit(10))),
                h.let_("ok", h.call("array_contains", h.id("c"), h.lit(10))),
                h.if_(h.id("ok"), [
                    h.bin("+", h.call("array_get", h.id("c"), h.lit(0)), h.call("array_get", h.id("c"), h.lit(3))),
                ], [h.lit(0)]),
            ], true),
            h.fn("main", [], INT, [h.lit(0)]),
        );

        const res = compileWithSelfHosted(mod);
        expect(res).not.toBeNull();
        expect(res!.ok).toBe(true);
        if (!res!.ok) return;

        const inst = instantiateZeroImport(res!.wasm);
        expect((inst.exports.whole_float_arr as () => number)()).toBeCloseTo(14.0);
    });
});

// =============================================================================
// p3-3 [P0]: Stage 2 64-bit scalar arrays (Array<Float> & Array<Int64>)
// =============================================================================

describe("p3-3 [P0]: Stage 2 64-bit scalar arrays (Array<Float> & Array<Int64>)", () => {
    it("supports all Array<Float> operations in pure WASM (0 imports) with exact 8-byte ABI layout", async () => {
        const h = mkAst();
        const mod = h.mod(
            // Self-TCO loop exercising __array_push_f64_cow!
            h.fn(
                "build_floats",
                [["acc", ARR(FLT)], ["n", INT], ["cur", FLT]],
                ARR(FLT),
                [
                    h.if_(
                        h.bin("<=", h.id("n"), h.lit(0)),
                        [h.id("acc")],
                        [h.call("build_floats", h.call("array_push", h.id("acc"), h.id("cur")), h.bin("-", h.id("n"), h.lit(1)), h.bin("+", h.id("cur"), h.lit(0.5)))],
                    ),
                ],
            ),
            h.fn("make_lit_arr", [], ARR(FLT), [
                h.arr(h.lit(3.5), h.lit(1.25), h.lit(2.75)),
            ], true),
            h.fn("test_float_ops", [], FLT, [
                h.let_("a", h.arr(h.lit(3.5), h.lit(1.25), h.lit(2.75))),
                h.let_("b", h.call("array_push", h.id("a"), h.lit(4.5))),
                h.let_("c", h.call("array_set", h.id("b"), h.lit(1), h.lit(9.5))),
                h.let_("d", h.call("array_pop", h.id("c"))), // [3.5, 9.5, 2.75]
                h.let_("e", h.call("array_reverse", h.id("d"))), // [2.75, 9.5, 3.5]
                h.let_("f", h.call("array_slice", h.id("e"), h.lit(0), h.lit(2))), // [2.75, 9.5]
                h.let_("g", h.call("array_concat", h.id("f"), h.arr(h.lit(1.5)))), // [2.75, 9.5, 1.5]
                h.let_("sorted", h.call("array_sortBy", h.id("g"), h.lam([["x", FLT], ["y", FLT]], [
                    h.if_(h.bin("<", h.id("x"), h.id("y")), [h.lit(-1)], [
                        h.if_(h.bin(">", h.id("x"), h.id("y")), [h.lit(1)], [h.lit(0)]),
                    ]),
                ]))), // [1.5, 2.75, 9.5]
                h.let_("has95", h.call("array_contains", h.id("sorted"), h.lit(9.5))),
                h.let_("has99", h.call("array_contains", h.id("sorted"), h.lit(99.5))),
                h.let_("built", h.call("build_floats", h.arr(), h.lit(4), h.lit(1, FLT)), ARR(FLT)), // [1.0, 1.5, 2.0, 2.5]
                h.let_("oob", h.call("array_get", h.id("sorted"), h.lit(99))),
                h.if_(
                    h.bin("and", h.id("has95"), h.bin("and", h.un("not", h.id("has99")), h.bin("==", h.call("array_length", h.id("built")), h.lit(4)))),
                    [
                        h.bin("+",
                            h.bin("+", h.call("array_get", h.id("sorted"), h.lit(0)), h.call("array_get", h.id("sorted"), h.lit(2))),
                            h.bin("+", h.call("array_get", h.id("built"), h.lit(3)), h.id("oob")),
                        ),
                    ],
                    [h.lit(-1.5)],
                ),
            ], true),
            h.fn("main", [], INT, [h.lit(0)]),
        );

        const ck = await check(mod);
        expect(ck.ok).toBe(true);

        const compiled = compileWithSelfHosted(mod);
        expect(compiled).not.toBeNull();
        expect(compiled!.ok).toBe(true);
        if (!compiled!.ok) return;

        const inst = instantiateZeroImport(compiled!.wasm);
        // sorted[0]=1.5 + sorted[2]=9.5 + built[3]=2.5 + oob=0.0 = 13.5
        expect((inst.exports.test_float_ops as () => number)()).toBeCloseTo(13.5);

        // Verify exact binary memory layout: [ptr-8: ARRAY_MAGIC][ptr-4: cap][ptr+0: len][ptr+4+i*8: f64]
        const ptr = (inst.exports.make_lit_arr as () => number)();
        const mem = inst.exports.memory as WebAssembly.Memory;
        const dv = new DataView(mem.buffer);
        expect(dv.getInt32(ptr - 8, true)).toBe(ARRAY_MAGIC);
        expect(dv.getInt32(ptr - 4, true)).toBe(3);
        expect(dv.getInt32(ptr, true)).toBe(3);
        expect(dv.getFloat64(ptr + 4, true)).toBeCloseTo(3.5);
        expect(dv.getFloat64(ptr + 12, true)).toBeCloseTo(1.25);
        expect(dv.getFloat64(ptr + 20, true)).toBeCloseTo(2.75);
    });

    it("supports all Array<Int64> operations in pure WASM (0 imports) preserving full 64-bit precision", async () => {
        const h = mkAst();
        const T1 = 1_700_000_000_100; // > 2^32
        const T2 = 1_700_000_000_200;
        const T3 = 1_700_000_000_300;
        const T4 = 1_700_000_000_400;
        const T9 = 1_700_000_000_999;

        const mod = h.mod(
            h.fn(
                "build_i64s",
                [["acc", ARR(I64)], ["n", INT], ["cur", I64]],
                ARR(I64),
                [
                    h.if_(
                        h.bin("<=", h.id("n"), h.lit(0)),
                        [h.id("acc")],
                        [h.call("build_i64s", h.call("array_push", h.id("acc"), h.id("cur")), h.bin("-", h.id("n"), h.lit(1)), h.bin("+", h.id("cur"), h.lit(10, I64)))],
                    ),
                ],
            ),
            h.fn("make_i64_arr", [], ARR(I64), [
                h.arr(h.lit(T1, I64), h.lit(T2, I64)),
            ], true),
            h.fn("test_i64_ops", [], I64, [
                h.let_("a", h.arr(h.lit(T3, I64), h.lit(T1, I64), h.lit(T2, I64))),
                h.let_("b", h.call("array_push", h.id("a"), h.lit(T4, I64))),
                h.let_("c", h.call("array_set", h.id("b"), h.lit(0), h.lit(T9, I64))), // [T9, T1, T2, T4]
                h.let_("d", h.call("array_pop", h.id("c"))), // [T9, T1, T2]
                h.let_("e", h.call("array_reverse", h.id("d"))), // [T2, T1, T9]
                h.let_("f", h.call("array_slice", h.id("e"), h.lit(0), h.lit(2))), // [T2, T1]
                h.let_("g", h.call("array_concat", h.id("f"), h.arr(h.lit(T9, I64)))), // [T2, T1, T9]
                h.let_("sorted", h.call("array_sortBy", h.id("g"), h.lam([["x", I64], ["y", I64]], [
                    h.if_(h.bin("<", h.id("x"), h.id("y")), [h.lit(-1)], [
                        h.if_(h.bin(">", h.id("x"), h.id("y")), [h.lit(1)], [h.lit(0)]),
                    ]),
                ]))), // [T1, T2, T9]
                h.let_("hasT9", h.call("array_contains", h.id("sorted"), h.lit(T9, I64))),
                h.let_("built", h.call("build_i64s", h.arr(), h.lit(3), h.lit(T1, I64)), ARR(I64)), // [T1, T1+10, T1+20]
                h.let_("oob", h.call("array_get", h.id("sorted"), h.lit(50))),
                h.if_(
                    h.bin("and", h.id("hasT9"), h.bin("==", h.call("array_length", h.id("built")), h.lit(3))),
                    [
                        h.bin("+",
                            h.bin("-", h.call("array_get", h.id("sorted"), h.lit(2)), h.call("array_get", h.id("sorted"), h.lit(0))),
                            h.bin("+", h.call("array_get", h.id("built"), h.lit(2)), h.id("oob")),
                        ),
                    ],
                    [h.lit(-1, I64)],
                ),
            ], true),
            h.fn("main", [], INT, [h.lit(0)]),
        );

        const ck = await check(mod);
        expect(ck.ok).toBe(true);

        const compiled = compileWithSelfHosted(mod);
        expect(compiled).not.toBeNull();
        expect(compiled!.ok).toBe(true);
        if (!compiled!.ok) return;

        const inst = instantiateZeroImport(compiled!.wasm);
        // (T9 - T1) + (T1 + 20) + 0 = 899 + 1700000000120 = 1700000001019n
        expect((inst.exports.test_i64_ops as () => bigint)()).toBe(BigInt(T9 - T1) + BigInt(T1 + 20));

        // Verify exact binary memory layout for Array<Int64>
        const ptr = (inst.exports.make_i64_arr as () => number)();
        const mem = inst.exports.memory as WebAssembly.Memory;
        const dv = new DataView(mem.buffer);
        expect(dv.getInt32(ptr - 8, true)).toBe(ARRAY_MAGIC);
        expect(dv.getInt32(ptr - 4, true)).toBe(2);
        expect(dv.getInt32(ptr, true)).toBe(2);
        expect(dv.getBigInt64(ptr + 4, true)).toBe(BigInt(T1));
        expect(dv.getBigInt64(ptr + 12, true)).toBe(BigInt(T2));
    });
});

// =============================================================================
// p3-4 [P1]: Stage 2 element type propagation from Array<T> through array_get / array_pop
// =============================================================================

describe("p3-4 [P1]: Stage 2 Array<T> element type propagation without explicit let annotations", () => {
    it("reads Int64 and Float fields from unannotated `let item = array_get(arr, idx)` and direct `array_get(arr, idx).ts_ms`", async () => {
        const h = mkAst();
        const TS0 = 1_765_432_109_876; // > 2^32, proves i64.load instead of i32.load!
        const TS1 = 1_765_432_222_333;

        const mod = h.mod(
            h.recDef("TelemetryEvent", [
                ["id", INT],
                ["ts_ms", I64],
                ["temp", FLT],
            ]),
            // Unannotated let from param Array<TelemetryEvent>
            h.fn("get_ts_unannotated", [["events", ARR(NAMED("TelemetryEvent"))], ["idx", INT]], I64, [
                h.let_("item", h.call("array_get", h.id("events"), h.id("idx"))),
                h.acc(h.id("item"), "ts_ms"),
            ]),
            // Direct array_get(events, idx).ts_ms without intermediate let
            h.fn("get_ts_direct", [["events", ARR(NAMED("TelemetryEvent"))], ["idx", INT]], I64, [
                h.acc(h.call("array_get", h.id("events"), h.id("idx")), "ts_ms"),
            ]),
            // Propagate element type through array_pop -> unannotated let -> array_get -> Float field
            h.fn("get_temp_after_pop", [["events", ARR(NAMED("TelemetryEvent"))]], FLT, [
                h.let_("rest", h.call("array_pop", h.id("events"))),
                h.let_("first", h.call("array_get", h.id("rest"), h.lit(0))),
                h.acc(h.id("first"), "temp"),
            ]),
            // Unannotated array literal of records -> unannotated array_get -> Int64 field
            h.fn("run_ts_unannotated", [], I64, [
                h.let_("ev0", h.recExpr("TelemetryEvent", { id: h.lit(1), ts_ms: h.lit(TS0, I64), temp: h.lit(42.5) })),
                h.let_("ev1", h.recExpr("TelemetryEvent", { id: h.lit(2), ts_ms: h.lit(TS1, I64), temp: h.lit(99.25) })),
                h.let_("arr", h.arr(h.id("ev0"), h.id("ev1"))),
                h.call("get_ts_unannotated", h.id("arr"), h.lit(1)),
            ], true),
            h.fn("run_ts_direct", [], I64, [
                h.let_("ev0", h.recExpr("TelemetryEvent", { id: h.lit(1), ts_ms: h.lit(TS0, I64), temp: h.lit(42.5) })),
                h.let_("arr", h.arr(h.id("ev0"))),
                h.call("get_ts_direct", h.id("arr"), h.lit(0)),
            ], true),
            h.fn("run_temp_after_pop", [], FLT, [
                h.let_("ev0", h.recExpr("TelemetryEvent", { id: h.lit(1), ts_ms: h.lit(TS0, I64), temp: h.lit(42.5) })),
                h.let_("ev1", h.recExpr("TelemetryEvent", { id: h.lit(2), ts_ms: h.lit(TS1, I64), temp: h.lit(99.25) })),
                h.let_("arr", h.arr(h.id("ev0"), h.id("ev1"))),
                h.call("get_temp_after_pop", h.id("arr")),
            ], true),
            h.fn("run_local_lit_direct", [], I64, [
                h.let_("arr", h.arr(
                    h.recExpr("TelemetryEvent", { id: h.lit(1), ts_ms: h.lit(TS0, I64), temp: h.lit(12.5) }),
                    h.recExpr("TelemetryEvent", { id: h.lit(2), ts_ms: h.lit(TS1, I64), temp: h.lit(34.5) }),
                )),
                h.let_("item", h.call("array_get", h.id("arr"), h.lit(0))),
                h.acc(h.id("item"), "ts_ms"),
            ], true),
            h.fn("main", [], INT, [h.lit(0)]),
        );

        const ck = await check(mod);
        expect(ck.ok).toBe(true);

        // Test both compileWithSelfHosted and full checkAndCompileWithSelfHosted!
        for (const res of [compileWithSelfHosted(mod), checkAndCompileWithSelfHosted(mod)]) {
            expect(res).not.toBeNull();
            expect(res!.ok).toBe(true);
            if (!res!.ok) continue;

            const inst = instantiateZeroImport(res!.wasm);
            expect((inst.exports.run_ts_unannotated as () => bigint)()).toBe(BigInt(TS1));
            expect((inst.exports.run_ts_direct as () => bigint)()).toBe(BigInt(TS0));
            expect((inst.exports.run_temp_after_pop as () => number)()).toBeCloseTo(42.5);
            expect((inst.exports.run_local_lit_direct as () => bigint)()).toBe(BigInt(TS0));
        }
    });
});

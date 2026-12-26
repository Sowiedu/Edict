// =============================================================================
// Round 5 - Stage 2 Fixes: Float Match Coercion, Malformed Guard, __string_cmp Tree-Shake (p5-2, p5-6a)
// =============================================================================

import { describe, it, expect } from "vitest";
import {
    checkAndCompileWithSelfHosted,
    compileWithSelfHosted,
} from "../../src/codegen/self-hosted-compiler.js";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import type {
    EdictModule,
    Expression,
    FunctionDef,
    RecordDef,
    EnumDef,
    MatchArm,
    Pattern,
    FieldInit,
    BinaryOperator,
} from "../../src/ast/nodes.js";
import type { TypeExpr } from "../../src/ast/types.js";

const INT: TypeExpr = { kind: "basic", name: "Int" };
const FLT: TypeExpr = { kind: "basic", name: "Float" };
const I64: TypeExpr = { kind: "basic", name: "Int64" };
const STR: TypeExpr = { kind: "basic", name: "String" };
const BOOL: TypeExpr = { kind: "basic", name: "Bool" };
const ARR = (element: TypeExpr): TypeExpr => ({ kind: "array", element });
const RES = (ok: TypeExpr, err: TypeExpr): TypeExpr => ({ kind: "result", ok, err });
const NAMED = (name: string): TypeExpr => ({ kind: "named", name });

function mkAst() {
    let seq = 0;
    const uid = () => `r5-${++seq}`;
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
    const call = (fnName: string, ...args: Expression[]): Expression => ({
        kind: "call",
        id: uid(),
        fn: id(fnName),
        args,
    });
    const let_ = (name: string, value: Expression, type?: TypeExpr): Expression =>
        type ? { kind: "let", id: uid(), name, type, value } : { kind: "let", id: uid(), name, value };
    const if_ = (condition: Expression, thenBody: Expression[], elseBody: Expression[]): Expression => ({
        kind: "if",
        id: uid(),
        condition,
        then: thenBody,
        else: elseBody,
    });
    const arm = (pattern: Pattern, ...body: Expression[]): MatchArm => ({
        kind: "arm",
        id: uid(),
        pattern,
        body,
    });
    const match_ = (target: Expression, ...arms: MatchArm[]): Expression => ({
        kind: "match",
        id: uid(),
        target,
        arms,
    });
    const arr = (...elements: Expression[]): Expression => ({ kind: "array", id: uid(), elements });
    const recDef = (name: string, fields: [string, TypeExpr][]): RecordDef => ({
        kind: "record",
        id: uid(),
        name,
        fields: fields.map(([fname, ftype]) => ({ kind: "field", id: uid(), name: fname, type: ftype })),
    });
    const enumDef = (name: string, variants: [string, [string, TypeExpr][]][]): EnumDef => ({
        kind: "enum",
        id: uid(),
        name,
        variants: variants.map(([vname, vfields]) => ({
            kind: "variant",
            id: uid(),
            name: vname,
            fields: vfields.map(([fname, ftype]) => ({ kind: "field", id: uid(), name: fname, type: ftype })),
        })),
    });
    const recExpr = (name: string, fields: Record<string, Expression>): Expression => ({
        kind: "record_expr",
        id: uid(),
        name,
        fields: Object.entries(fields).map(([k, v]): FieldInit => ({ kind: "field_init", name: k, value: v })),
    });
    const enumCtor = (enumName: string, variant: string, fields: Record<string, Expression> = {}): Expression => ({
        kind: "enum_constructor",
        id: uid(),
        enumName,
        variant,
        fields: Object.entries(fields).map(([k, v]): FieldInit => ({ kind: "field_init", name: k, value: v })),
    });
    const acc = (target: Expression, field: string): Expression => ({
        kind: "access",
        id: uid(),
        target,
        field,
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
        name: "round5_stage2",
        imports: [],
        definitions,
    });
    return { lit, id, bin, call, let_, if_, arm, match_, arr, recDef, enumDef, recExpr, enumCtor, acc, fn, mod };
}

function writeEdictString(inst: WebAssembly.Instance, text: string): number {
    const alloc = inst.exports.__alloc as (size: number) => number;
    const mem = inst.exports.memory as WebAssembly.Memory;
    const bytes = new TextEncoder().encode(text);
    const ptr = alloc(4 + bytes.length);
    new DataView(mem.buffer).setInt32(ptr, bytes.length, true);
    new Uint8Array(mem.buffer, ptr + 4, bytes.length).set(bytes);
    return ptr;
}

// =============================================================================
// p5-2a [P1]: Stage 2 bidirectional Float literal coercion in match / if / array / enum
// =============================================================================

describe("p5-2a [P1]: Stage 2 bidirectional Float coercion & Option/Result/Enum pattern unpacking", () => {
    it("passes checkAndCompileWithSelfHosted() on if/match with unannotated 0 coerced to Float (including stringToFloat)", () => {
        const h = mkAst();
        const mod = h.mod(
            h.enumDef("Sample", [
                ["Measured", [["val", FLT]]],
                ["Missing", []],
            ]),
            // Exact repro: let avail_val = if ok { match stringToFloat(s) { Some(v) => v, None => 0 } } else { 0 }
            h.fn("parse_avail", [["ok", BOOL], ["s", STR]], FLT, [
                h.let_("avail_val", h.if_(
                    h.id("ok"),
                    [
                        h.match_(
                            h.call("stringToFloat", h.id("s")),
                            h.arm({ kind: "constructor", name: "Some", fields: [{ kind: "binding", name: "v" }] }, h.id("v")),
                            h.arm({ kind: "constructor", name: "None", fields: [] }, h.lit(0)),
                        ),
                    ],
                    [h.lit(0)],
                )),
                h.id("avail_val"),
            ], true),
            // Reverse arm order: None => 0 comes BEFORE Some(v) => v
            h.fn("parse_reverse", [["s", STR]], FLT, [
                h.match_(
                    h.call("stringToFloat", h.id("s")),
                    h.arm({ kind: "constructor", name: "None", fields: [] }, h.lit(0)),
                    h.arm({ kind: "constructor", name: "Some", fields: [{ kind: "binding", name: "v" }] }, h.id("v")),
                ),
            ], true),
            // Result<Float, String> unpacking with unannotated 0
            h.fn("unwrap_res_flt", [["r", RES(FLT, STR)]], FLT, [
                h.match_(
                    h.id("r"),
                    h.arm({ kind: "constructor", name: "Err", fields: [{ kind: "wildcard" }] }, h.lit(0)),
                    h.arm({ kind: "constructor", name: "Ok", fields: [{ kind: "binding", name: "x" }] }, h.id("x")),
                ),
            ]),
            // User enum unpacking + enum_constructor Float field coercion
            h.fn("sample_val", [["use_val", BOOL]], FLT, [
                h.let_("s", h.if_(
                    h.id("use_val"),
                    [h.enumCtor("Sample", "Measured", { val: h.lit(7) })],
                    [h.enumCtor("Sample", "Missing")],
                )),
                h.match_(
                    h.id("s"),
                    h.arm({ kind: "constructor", name: "Missing", fields: [] }, h.lit(0)),
                    h.arm({ kind: "constructor", name: "Measured", fields: [{ kind: "binding", name: "x" }] }, h.id("x")),
                ),
            ], true),
            // Mixed Float array literal [0, 1.5, 2]
            h.fn("mixed_flt_arr", [], FLT, [
                h.let_("xs", h.arr(h.lit(0), h.lit(1.5), h.lit(2))),
                h.bin("+", h.call("array_get", h.id("xs"), h.lit(0)), h.call("array_get", h.id("xs"), h.lit(2))),
            ], true),
            // Compound match of whole-number literals coerced inside if branch against Float
            h.fn("if_match_whole", [["a", BOOL], ["b", BOOL]], FLT, [
                h.if_(
                    h.id("a"),
                    [
                        h.match_(
                            h.id("b"),
                            h.arm({ kind: "literal_pattern", value: true }, h.lit(1)),
                            h.arm({ kind: "wildcard" }, h.lit(0)),
                        ),
                    ],
                    [h.lit(2.5)],
                ),
            ], true),
            h.fn("main", [], INT, [h.lit(0)]),
        );

        const res = checkAndCompileWithSelfHosted(mod);
        expect(res).not.toBeNull();
        expect(res!.ok, !res?.ok ? JSON.stringify(res?.errors) : "").toBe(true);
        if (!res!.ok) return;

        const wasmMod = new WebAssembly.Module(res!.wasm as BufferSource);
        expect(WebAssembly.Module.imports(wasmMod)).toHaveLength(0);
        const inst = new WebAssembly.Instance(wasmMod, {});

        const parseAvail = inst.exports.parse_avail as (ok: number, sPtr: number) => number;
        const parseReverse = inst.exports.parse_reverse as (sPtr: number) => number;
        const sampleVal = inst.exports.sample_val as (useVal: number) => number;
        const mixedArr = inst.exports.mixed_flt_arr as () => number;
        const ifMatchWhole = inst.exports.if_match_whole as (a: number, b: number) => number;

        const sGood = writeEdictString(inst, "42.75");
        const sBad = writeEdictString(inst, "not-a-number");

        expect(parseAvail(1, sGood)).toBeCloseTo(42.75);
        expect(parseAvail(1, sBad)).toBeCloseTo(0.0);
        expect(parseAvail(0, sGood)).toBeCloseTo(0.0);
        expect(parseReverse(sGood)).toBeCloseTo(42.75);
        expect(parseReverse(sBad)).toBeCloseTo(0.0);
        expect(sampleVal(1)).toBeCloseTo(7.0);
        expect(sampleVal(0)).toBeCloseTo(0.0);
        expect(mixedArr()).toBeCloseTo(2.0);
        expect(ifMatchWhole(1, 1)).toBeCloseTo(1.0);
        expect(ifMatchWhole(1, 0)).toBeCloseTo(0.0);
        expect(ifMatchWhole(0, 0)).toBeCloseTo(2.5);
    });

    it("rejects non-coercible Int variable in Float match arm with type_mismatch", () => {
        const h = mkAst();
        const mod = h.mod(
            h.fn("bad_match", [["s", STR], ["n", INT]], FLT, [
                h.match_(
                    h.call("stringToFloat", h.id("s")),
                    h.arm({ kind: "constructor", name: "Some", fields: [{ kind: "binding", name: "v" }] }, h.id("v")),
                    h.arm({ kind: "constructor", name: "None", fields: [] }, h.id("n")),
                ),
            ]),
            h.fn("main", [], INT, [h.lit(0)]),
        );

        const res = checkAndCompileWithSelfHosted(mod);
        expect(res).not.toBeNull();
        expect(res!.ok).toBe(false);
        if (!res!.ok) {
            expect(res!.errors[0]!.error).toBe("type_mismatch");
        }
    });
});

// =============================================================================
// p5-2b [P1]: Malformed compact AST structural validation guard in checkAndCompileWithSelfHosted()
// =============================================================================

describe("p5-2b [P1]: checkAndCompileWithSelfHosted() returns structured validation errors on malformed compact ASTs", () => {
    it("returns structured error (no TypeError) on match arm with missing body (with and without contracts)", () => {
        const malformedArm = {
            k: "mod",
            n: "bad_arm",
            ds: [
                {
                    k: "fn",
                    n: "f",
                    ps: [{ k: "p", n: "x", t: { k: "b", n: "Int" } }],
                    fx: ["pure"],
                    rt: { k: "b", n: "Int" },
                    ct: [{ k: "post", cd: { k: "bin", op: ">=", l: { k: "id", n: "result" }, r: { k: "lit", v: 0 } } }],
                    b: [
                        {
                            k: "m",
                            tg: { k: "id", n: "x" },
                            am: [{ k: "a", pt: { k: "w" } }], // missing body!
                        },
                    ],
                },
            ],
        };

        const res = checkAndCompileWithSelfHosted(malformedArm as unknown as EdictModule);
        expect(res).not.toBeNull();
        expect(res!.ok).toBe(false);
        if (!res!.ok) {
            expect(res!.errors.length).toBeGreaterThan(0);
            expect(res!.errors[0]!.error).toBe("missing_field");
        }
    });

    it("returns structured error (no TypeError) on if with missing condition and binop with missing operand", () => {
        const missingCond = {
            k: "mod",
            n: "bad_if",
            ds: [
                {
                    k: "fn",
                    n: "main",
                    fx: ["pure"],
                    rt: { k: "b", n: "Int" },
                    total: true,
                    b: [{ k: "if", th: [{ k: "lit", v: 1 }], el: [{ k: "lit", v: 2 }] }], // missing condition!
                },
            ],
        };

        const r1 = checkAndCompileWithSelfHosted(missingCond as unknown as EdictModule);
        expect(r1).not.toBeNull();
        expect(r1!.ok).toBe(false);
        if (!r1!.ok) {
            expect(r1!.errors[0]!.error).toBe("missing_field");
        }

        const missingBinopRight = {
            k: "mod",
            n: "bad_binop",
            ds: [
                {
                    k: "fn",
                    n: "main",
                    fx: ["pure"],
                    rt: { k: "b", n: "Int" },
                    b: [{ k: "bin", op: "+", l: { k: "lit", v: 1 } }], // missing right!
                },
            ],
        };

        const r2 = checkAndCompileWithSelfHosted(missingBinopRight as unknown as EdictModule);
        expect(r2).not.toBeNull();
        expect(r2!.ok).toBe(false);
        if (!r2!.ok) {
            expect(r2!.errors[0]!.error).toBe("missing_field");
        }
    });
});

// =============================================================================
// p5-6a [P2]: Stage 2 eliminates +167 B unused __string_cmp helper on pure numeric modules
// =============================================================================

describe("p5-6a [P2]: Stage 2 tree-shakes __string_cmp on pure numeric modules while keeping real String comparisons", () => {
    it("emits ZERO bytes for __string_cmp on Int/Float/Int64 relational comparisons (including unannotated lets & record fields)", async () => {
        const h = mkAst();
        const makeNumMod = (useRelOp: boolean) =>
            h.mod(
                h.recDef("Bounds", [["lo", INT], ["hi", INT], ["rate", FLT]]),
                h.fn("cmp_all", [["a", INT], ["b", INT], ["x", FLT], ["y", FLT], ["t1", I64], ["t2", I64], ["xs", ARR(INT)]], INT, [
                    h.let_("u", h.bin("+", h.id("a"), h.lit(1))),
                    h.let_("v", h.bin("*", h.id("b"), h.lit(2))),
                    h.let_("rec", h.recExpr("Bounds", { lo: h.id("u"), hi: h.id("v"), rate: h.id("x") })),
                    h.let_("elem", h.call("array_get", h.id("xs"), h.lit(0))),
                    h.if_(
                        useRelOp
                            ? h.bin("and",
                                h.bin("<", h.id("u"), h.id("v")),
                                h.bin("and",
                                    h.bin("<=", h.acc(h.id("rec"), "lo"), h.acc(h.id("rec"), "hi")),
                                    h.bin("and",
                                        h.bin(">", h.acc(h.id("rec"), "rate"), h.id("y")),
                                        h.bin("and",
                                            h.bin(">=", h.id("t1"), h.id("t2")),
                                            h.bin("<", h.id("elem"), h.lit(100)),
                                        ),
                                    ),
                                ),
                            )
                            : h.bin("and",
                                h.bin("==", h.id("u"), h.id("v")),
                                h.bin("and",
                                    h.bin("==", h.acc(h.id("rec"), "lo"), h.acc(h.id("rec"), "hi")),
                                    h.bin("and",
                                        h.bin("==", h.acc(h.id("rec"), "rate"), h.id("y")),
                                        h.bin("and",
                                            h.bin("==", h.id("t1"), h.id("t2")),
                                            h.bin("==", h.id("elem"), h.lit(100)),
                                        ),
                                    ),
                                ),
                            ),
                        [h.lit(1)],
                        [h.lit(0)],
                    ),
                ], true),
                h.fn("main", [], INT, [h.lit(0)]),
            );

        const relMod = makeNumMod(true);
        const eqMod = makeNumMod(false);

        const relStage2 = checkAndCompileWithSelfHosted(relMod);
        const eqStage2 = checkAndCompileWithSelfHosted(eqMod);
        expect(relStage2?.ok).toBe(true);
        expect(eqStage2?.ok).toBe(true);
        if (!relStage2?.ok || !eqStage2?.ok) return;

        // If __string_cmp were emitted, relStage2 would be ~167 bytes larger than eqStage2!
        // With accurate tree-shaking, only opcode bytes differ (0 extra helper functions!).
        expect(Math.abs(relStage2.wasm.length - eqStage2.wasm.length)).toBeLessThan(16);

        // Close to Stage 0 TS backend (within 16 B; __string_cmp would add ~167 B,
        // while Stage 0's scalar `select` lowering can be a few bytes tighter than `if/else/end`)
        const ck = await check(relMod);
        expect(ck.ok).toBe(true);
        const stage0 = compile(ck.module!, { typeInfo: ck.typeInfo, backend: "typescript" });
        expect(stage0.ok).toBe(true);
        if (stage0.ok) {
            expect(relStage2.wasm.length).toBeLessThanOrEqual(stage0.wasm.length + 16);
        }

        // Verify pure Int/Float module executes cleanly
        const inst = new WebAssembly.Instance(new WebAssembly.Module(relStage2.wasm as BufferSource), {});
        const alloc = inst.exports.__alloc as (sz: number) => number;
        const mem = inst.exports.memory as WebAssembly.Memory;
        const arrPtr = alloc(8);
        const dv = new DataView(mem.buffer);
        dv.setInt32(arrPtr, 1, true);
        dv.setInt32(arrPtr + 4, 50, true);
        const cmpAll = inst.exports.cmp_all as (a: number, b: number, x: number, y: number, t1: bigint, t2: bigint, xs: number) => number;
        expect(cmpAll(1, 5, 3.5, 2.0, 100n, 50n, arrPtr)).toBe(1);
        expect(cmpAll(20, 5, 3.5, 2.0, 100n, 50n, arrPtr)).toBe(0);
    });

    it("still emits __string_cmp and executes accurately for real String <, <=, >, >= comparisons", () => {
        const h = mkAst();
        const mod = h.mod(
            h.fn("str_lt", [["a", STR], ["b", STR]], BOOL, [h.bin("<", h.id("a"), h.id("b"))], true),
            h.fn("str_ge", [["a", STR], ["b", STR]], BOOL, [h.bin(">=", h.id("a"), h.id("b"))], true),
            h.fn("main", [], INT, [h.lit(0)]),
        );

        const res = checkAndCompileWithSelfHosted(mod);
        expect(res?.ok).toBe(true);
        if (!res?.ok) return;

        // Also test compileWithSelfHosted
        const res2 = compileWithSelfHosted(mod);
        expect(res2?.ok).toBe(true);

        const wasmMod = new WebAssembly.Module(res.wasm as BufferSource);
        expect(WebAssembly.Module.imports(wasmMod)).toHaveLength(0);
        const inst = new WebAssembly.Instance(wasmMod, {});
        const strLt = inst.exports.str_lt as (a: number, b: number) => number;
        const strGe = inst.exports.str_ge as (a: number, b: number) => number;

        const sApple = writeEdictString(inst, "apple");
        const sBanana = writeEdictString(inst, "banana");
        expect(strLt(sApple, sBanana)).toBe(1);
        expect(strLt(sBanana, sApple)).toBe(0);
        expect(strLt(sApple, sApple)).toBe(0);
        expect(strGe(sBanana, sApple)).toBe(1);
        expect(strGe(sApple, sApple)).toBe(1);
        expect(strGe(sApple, sBanana)).toBe(0);
    });
});

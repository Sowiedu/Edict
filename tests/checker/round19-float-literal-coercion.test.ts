// =============================================================================
// Round 19 - Whole-Number Float Literal Coercion & Compact "ty" Synonym Tests
// =============================================================================
// Verifies:
// 1. Compact AST "ty" key synonym expands to "type" on literals/bindings while
//    compactAst() continues to emit canonical "t".
// 2. Compound whole-number arithmetic binops (+, -, *, /) coerce to Float when
//    Float is expected, lowering to f64 arithmetic (e.g. 5 / 2 === 2.5).
// 3. Element-wise tuple coercion: let t: (Float, Float) = (5, 10) compiles and
//    reads back f64 elements accurately in WASM.
// 4. Option<Float> = Some(5) and Result<Float, String> = Ok(5) / Result<String, Float> = Err(5)
//    type-check and record Float in inferredLiteralTypes.
// 5. Negative tests: Int variables, Int-variable binops, modulo (%), and
//    explicitly Int-annotated literals still fail with type_mismatch.

import { describe, it, expect } from "vitest";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import { lowerModule } from "../../src/ir/lower.js";
import {
    expandCompact,
    compactAst,
    KEY_MAP,
    compactSchemaReference,
} from "../../src/compact/expand.js";

const INT = { kind: "basic", name: "Int" } as const;
const FLT = { kind: "basic", name: "Float" } as const;
const STR = { kind: "basic", name: "String" } as const;
const BOOL = { kind: "basic", name: "Bool" } as const;

describe("compact AST 'ty' field synonym", () => {
    it("registers 'ty' -> 'type' in KEY_MAP without changing compactAst() primary 't'", () => {
        expect(KEY_MAP.t).toBe("type");
        expect(KEY_MAP.ty).toBe("type");
        expect(compactSchemaReference().keyMap.ty).toBe("type");

        const expanded = expandCompact({
            k: "lit",
            i: "lit-1",
            v: 5,
            ty: { k: "b", n: "Float" },
        });
        expect(expanded).toEqual({
            kind: "literal",
            id: "lit-1",
            value: 5,
            type: { kind: "basic", name: "Float" },
        });

        // Canonical compactAst() still emits "t" (not "ty")
        const reCompacted = compactAst(expanded, { stripIds: false }) as Record<string, unknown>;
        expect(reCompacted.t).toEqual({ k: "b", n: "Float" });
        expect("ty" in reCompacted).toBe(false);
    });

    it("accepts compact 't' and 'ty' annotations on Float literals in let, if, and binop", async () => {
        const compactModule = {
            k: "mod",
            n: "compact_float_ty",
            ds: [
                {
                    k: "fn",
                    n: "compute",
                    ex: true,
                    ps: [{ k: "p", n: "flag", t: { k: "b", n: "Bool" } }],
                    fx: ["pure"],
                    rt: { k: "b", n: "Float" },
                    b: [
                        // Standard compact "t" on let with bare whole-number literal
                        {
                            k: "let",
                            n: "a",
                            t: { k: "b", n: "Float" },
                            v: { k: "lit", v: 5 },
                        },
                        // "ty" on literal inside let (inferred Float)
                        {
                            k: "let",
                            n: "b",
                            v: { k: "lit", v: 5, ty: { k: "b", n: "Float" } },
                        },
                        // "ty" on let itself
                        {
                            k: "let",
                            n: "c",
                            ty: { k: "b", n: "Float" },
                            v: { k: "lit", v: 2 },
                        },
                        // "ty" on literal inside if branch
                        {
                            k: "let",
                            n: "d",
                            v: {
                                k: "if",
                                cd: { k: "id", n: "flag" },
                                th: [{ k: "lit", v: 10, ty: { k: "b", n: "Float" } }],
                                el: [{ k: "lit", v: 4 }],
                            },
                        },
                        // "ty" on literal inside binop: (5.0 / 2) = 2.5
                        {
                            k: "let",
                            n: "e",
                            v: {
                                k: "bin",
                                op: "/",
                                l: { k: "lit", v: 5, ty: { k: "b", n: "Float" } },
                                r: { k: "lit", v: 2 },
                            },
                        },
                        // a + b + c + d + e
                        {
                            k: "bin",
                            op: "+",
                            l: {
                                k: "bin",
                                op: "+",
                                l: {
                                    k: "bin",
                                    op: "+",
                                    l: { k: "id", n: "a" },
                                    r: { k: "id", n: "b" },
                                },
                                r: {
                                    k: "bin",
                                    op: "+",
                                    l: { k: "id", n: "c" },
                                    r: { k: "id", n: "d" },
                                },
                            },
                            r: { k: "id", n: "e" },
                        },
                    ],
                },
                {
                    k: "fn",
                    n: "main",
                    fx: ["pure"],
                    rt: { k: "b", n: "Int" },
                    b: [{ k: "lit", v: 0 }],
                },
            ],
        };

        const checked = await check(compactModule);
        expect(checked.errors).toEqual([]);
        expect(checked.ok).toBe(true);

        const compiled = compile(checked.module!, {
            backend: "typescript",
            typeInfo: checked.typeInfo,
        });
        expect(compiled.ok).toBe(true);
        if (!compiled.ok) throw new Error(`compile failed: ${JSON.stringify(compiled.errors)}`);

        const inst = new WebAssembly.Instance(new WebAssembly.Module(compiled.wasm as BufferSource), {});
        const compute = inst.exports.compute as (flag: number) => number;
        // flag=1: 5 + 5 + 2 + 10 + 2.5 = 24.5
        expect(compute(1)).toBeCloseTo(24.5, 10);
        // flag=0: 5 + 5 + 2 + 4 + 2.5 = 18.5
        expect(compute(0)).toBeCloseTo(18.5, 10);
    });
});

describe("compound whole-number Float literal coercion", () => {
    it("coerces arithmetic binops (+, -, *, /), nested if+binop, and tuple elements to Float in WASM", async () => {
        const mod = {
            kind: "module",
            name: "compound_float_coercion",
            imports: [],
            definitions: [
                // let x: Float = 5 + 1
                {
                    kind: "fn",
                    name: "add_whole",
                    export: true,
                    params: [],
                    effects: ["pure"],
                    returnType: FLT,
                    contracts: [],
                    body: [
                        {
                            kind: "let",
                            name: "x",
                            type: FLT,
                            value: {
                                kind: "binop",
                                op: "+",
                                left: { kind: "literal", value: 5 },
                                right: { kind: "literal", value: 1 },
                            },
                        },
                        { kind: "ident", name: "x" },
                    ],
                },
                // let x: Float = 5 / 2 -> 2.5 (f64.div, NOT i32.div_s -> 2!)
                {
                    kind: "fn",
                    name: "div_whole",
                    export: true,
                    params: [],
                    effects: ["pure"],
                    returnType: FLT,
                    contracts: [],
                    body: [
                        {
                            kind: "let",
                            name: "x",
                            type: FLT,
                            value: {
                                kind: "binop",
                                op: "/",
                                left: { kind: "literal", value: 5 },
                                right: { kind: "literal", value: 2 },
                            },
                        },
                        { kind: "ident", name: "x" },
                    ],
                },
                // let x: Float = 1000 * 60 + (-5 + 10) -> 60005.0
                {
                    kind: "fn",
                    name: "mul_and_neg",
                    export: true,
                    params: [],
                    effects: ["pure"],
                    returnType: FLT,
                    contracts: [],
                    body: [
                        {
                            kind: "let",
                            name: "ms",
                            type: FLT,
                            value: {
                                kind: "binop",
                                op: "*",
                                left: { kind: "literal", value: 1000 },
                                right: { kind: "literal", value: 60 },
                            },
                        },
                        {
                            kind: "let",
                            name: "delta",
                            type: FLT,
                            value: {
                                kind: "binop",
                                op: "+",
                                left: { kind: "unop", op: "-", operand: { kind: "literal", value: 5 } },
                                right: { kind: "literal", value: 10 },
                            },
                        },
                        {
                            kind: "binop",
                            op: "+",
                            left: { kind: "ident", name: "ms" },
                            right: { kind: "ident", name: "delta" },
                        },
                    ],
                },
                // let x: Float = if cond { 5 } else { 10 * 2 }
                {
                    kind: "fn",
                    name: "if_with_binop",
                    export: true,
                    params: [{ kind: "param", name: "cond", type: BOOL }],
                    effects: ["pure"],
                    returnType: FLT,
                    contracts: [],
                    body: [
                        {
                            kind: "let",
                            name: "x",
                            type: FLT,
                            value: {
                                kind: "if",
                                condition: { kind: "ident", name: "cond" },
                                then: [{ kind: "literal", value: 5 }],
                                else: [
                                    {
                                        kind: "binop",
                                        op: "*",
                                        left: { kind: "literal", value: 10 },
                                        right: { kind: "literal", value: 2 },
                                    },
                                ],
                            },
                        },
                        { kind: "ident", name: "x" },
                    ],
                },
                // let t: (Float, Float) = (5, 10) -> t.0 + t.1 / 4 = 7.5
                {
                    kind: "fn",
                    name: "tuple_float",
                    export: true,
                    params: [],
                    effects: ["pure"],
                    returnType: FLT,
                    contracts: [],
                    body: [
                        {
                            kind: "let",
                            name: "t",
                            type: { kind: "tuple", elements: [FLT, FLT] },
                            value: {
                                kind: "tuple_expr",
                                elements: [
                                    { kind: "literal", value: 5 },
                                    { kind: "literal", value: 10 },
                                ],
                            },
                        },
                        {
                            kind: "binop",
                            op: "+",
                            left: { kind: "access", target: { kind: "ident", name: "t" }, field: "0" },
                            right: {
                                kind: "binop",
                                op: "/",
                                left: { kind: "access", target: { kind: "ident", name: "t" }, field: "1" },
                                right: { kind: "literal", value: 4 },
                            },
                        },
                    ],
                },
                {
                    kind: "fn",
                    name: "main",
                    params: [],
                    effects: ["pure"],
                    returnType: INT,
                    contracts: [],
                    body: [{ kind: "literal", value: 0 }],
                },
            ],
        };

        const checked = await check(mod);
        expect(checked.errors).toEqual([]);
        expect(checked.ok).toBe(true);

        // Verify IR lowering produces Float resolvedType on 5 / 2 binop
        const ir = lowerModule(checked.module!, checked.typeInfo!);
        const divFn = ir.functions.find((f) => f.name === "div_whole")!;
        const letExpr = divFn.body[0]!;
        expect(letExpr.kind).toBe("ir_let");
        if (letExpr.kind === "ir_let" && letExpr.value.kind === "ir_binop") {
            expect(letExpr.value.resolvedType).toEqual(FLT);
            expect(letExpr.value.resolvedOperandType).toEqual(FLT);
            expect(letExpr.value.left.resolvedType).toEqual(FLT);
            expect(letExpr.value.right.resolvedType).toEqual(FLT);
        }

        const compiled = compile(checked.module!, {
            backend: "typescript",
            typeInfo: checked.typeInfo,
        });
        expect(compiled.ok).toBe(true);
        if (!compiled.ok) throw new Error(`compile failed: ${JSON.stringify(compiled.errors)}`);

        const inst = new WebAssembly.Instance(new WebAssembly.Module(compiled.wasm as BufferSource), {});
        const ex = inst.exports as Record<string, (...args: number[]) => number>;
        expect(ex.add_whole!()).toBeCloseTo(6.0, 10);
        expect(ex.div_whole!()).toBeCloseTo(2.5, 10);
        expect(ex.mul_and_neg!()).toBeCloseTo(60005.0, 10);
        expect(ex.if_with_binop!(1)).toBeCloseTo(5.0, 10);
        expect(ex.if_with_binop!(0)).toBeCloseTo(20.0, 10);
        expect(ex.tuple_float!()).toBeCloseTo(7.5, 10);
    });

    it("coerces whole-number literals inside Option<Float> = Some(...) and Result<Float, String> = Ok(...) / Err(...)", async () => {
        const mod = {
            kind: "module",
            id: "mod-opt-res",
            name: "option_result_float_coercion",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    id: "fn-main",
                    name: "main",
                    params: [],
                    effects: ["pure"],
                    returnType: INT,
                    contracts: [],
                    body: [
                        {
                            kind: "let",
                            id: "let-opt",
                            name: "o",
                            type: { kind: "option", inner: FLT },
                            value: {
                                kind: "enum_constructor",
                                id: "ec-some",
                                enumName: "Option",
                                variant: "Some",
                                fields: [
                                    { kind: "field_init", name: "value", value: { kind: "literal", id: "lit-some-5", value: 5 } },
                                ],
                            },
                        },
                        {
                            kind: "let",
                            id: "let-opt-bin",
                            name: "o2",
                            type: { kind: "option", inner: FLT },
                            value: {
                                kind: "enum_constructor",
                                id: "ec-some-bin",
                                enumName: "Option",
                                variant: "Some",
                                fields: [
                                    {
                                        kind: "field_init",
                                        name: "value",
                                        value: {
                                            kind: "binop",
                                            id: "bin-some",
                                            op: "+",
                                            left: { kind: "literal", id: "lit-some-a", value: 2 },
                                            right: { kind: "literal", id: "lit-some-b", value: 3 },
                                        },
                                    },
                                ],
                            },
                        },
                        {
                            kind: "let",
                            id: "let-ok",
                            name: "r",
                            type: { kind: "result", ok: FLT, err: STR },
                            value: {
                                kind: "enum_constructor",
                                id: "ec-ok",
                                enumName: "Result",
                                variant: "Ok",
                                fields: [
                                    { kind: "field_init", name: "value", value: { kind: "literal", id: "lit-ok-5", value: 5 } },
                                ],
                            },
                        },
                        {
                            kind: "let",
                            id: "let-err",
                            name: "r2",
                            type: { kind: "result", ok: STR, err: FLT },
                            value: {
                                kind: "enum_constructor",
                                id: "ec-err",
                                enumName: "Result",
                                variant: "Err",
                                fields: [
                                    { kind: "field_init", name: "error", value: { kind: "literal", id: "lit-err-7", value: 7 } },
                                ],
                            },
                        },
                        { kind: "literal", id: "lit-ret", value: 0 },
                    ],
                },
            ],
        };

        const checked = await check(mod);
        expect(checked.errors).toEqual([]);
        expect(checked.ok).toBe(true);
        expect(checked.typeInfo?.inferredLiteralTypes?.get("lit-some-5")).toEqual(FLT);
        expect(checked.typeInfo?.inferredLiteralTypes?.get("lit-some-a")).toEqual(FLT);
        expect(checked.typeInfo?.inferredLiteralTypes?.get("lit-some-b")).toEqual(FLT);
        expect(checked.typeInfo?.inferredLiteralTypes?.get("lit-ok-5")).toEqual(FLT);
        expect(checked.typeInfo?.inferredLiteralTypes?.get("lit-err-7")).toEqual(FLT);
    });
});

describe("negative tests - strict rejection of Int variables and explicit Int literals", () => {
    function mkSingleFnModule(body: unknown[], params: unknown[] = []) {
        return {
            kind: "module",
            name: "neg_float_coercion",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    name: "f",
                    params,
                    effects: ["pure"],
                    returnType: INT,
                    contracts: [],
                    body: [...body, { kind: "literal", value: 0 }],
                },
            ],
        };
    }

    it("rejects let i: Int = 5; let x: Float = i", async () => {
        const res = await check(mkSingleFnModule([
            { kind: "let", name: "i", type: INT, value: { kind: "literal", value: 5 } },
            { kind: "let", name: "x", type: FLT, value: { kind: "ident", name: "i" } },
        ]));
        expect(res.ok).toBe(false);
        expect(res.errors.some((e) => e.error === "type_mismatch")).toBe(true);
    });

    it("rejects let x: Float = i + 5 (Int variable inside arithmetic binop)", async () => {
        const res = await check(mkSingleFnModule([
            { kind: "let", name: "i", type: INT, value: { kind: "literal", value: 5 } },
            {
                kind: "let",
                name: "x",
                type: FLT,
                value: {
                    kind: "binop",
                    op: "+",
                    left: { kind: "ident", name: "i" },
                    right: { kind: "literal", value: 5 },
                },
            },
        ]));
        expect(res.ok).toBe(false);
        expect(res.errors.some((e) => e.error === "type_mismatch")).toBe(true);
    });

    it("rejects explicitly Int-annotated literals when Float is expected", async () => {
        const explicitIntFive = { kind: "literal", value: 5, type: INT };

        const cases: { label: string; body: unknown[] }[] = [
            {
                label: "bare let: Float",
                body: [{ kind: "let", name: "x", type: FLT, value: explicitIntFive }],
            },
            {
                label: "binop with explicit Int literal",
                body: [{
                    kind: "let",
                    name: "x",
                    type: FLT,
                    value: { kind: "binop", op: "+", left: explicitIntFive, right: { kind: "literal", value: 1 } },
                }],
            },
            {
                label: "modulo (%) of whole-number literals",
                body: [{
                    kind: "let",
                    name: "x",
                    type: FLT,
                    value: { kind: "binop", op: "%", left: { kind: "literal", value: 5 }, right: { kind: "literal", value: 2 } },
                }],
            },
            {
                label: "tuple with explicit Int literal",
                body: [{
                    kind: "let",
                    name: "t",
                    type: { kind: "tuple", elements: [FLT, FLT] },
                    value: { kind: "tuple_expr", elements: [explicitIntFive, { kind: "literal", value: 10 }] },
                }],
            },
            {
                label: "Option<Float> with explicit Int literal",
                body: [{
                    kind: "let",
                    name: "o",
                    type: { kind: "option", inner: FLT },
                    value: {
                        kind: "enum_constructor",
                        enumName: "Option",
                        variant: "Some",
                        fields: [{ kind: "field_init", name: "value", value: explicitIntFive }],
                    },
                }],
            },
            {
                label: "Result<Float, String> with explicit Int literal",
                body: [{
                    kind: "let",
                    name: "r",
                    type: { kind: "result", ok: FLT, err: STR },
                    value: {
                        kind: "enum_constructor",
                        enumName: "Result",
                        variant: "Ok",
                        fields: [{ kind: "field_init", name: "value", value: explicitIntFive }],
                    },
                }],
            },
            {
                label: "Option<Float> with Int variable",
                body: [
                    { kind: "let", name: "i", type: INT, value: { kind: "literal", value: 5 } },
                    {
                        kind: "let",
                        name: "o",
                        type: { kind: "option", inner: FLT },
                        value: {
                            kind: "enum_constructor",
                            enumName: "Option",
                            variant: "Some",
                            fields: [{ kind: "field_init", name: "value", value: { kind: "ident", name: "i" } }],
                        },
                    },
                ],
            },
            {
                label: "Result<Float, String> with Int variable",
                body: [
                    { kind: "let", name: "i", type: INT, value: { kind: "literal", value: 5 } },
                    {
                        kind: "let",
                        name: "r",
                        type: { kind: "result", ok: FLT, err: STR },
                        value: {
                            kind: "enum_constructor",
                            enumName: "Result",
                            variant: "Ok",
                            fields: [{ kind: "field_init", name: "value", value: { kind: "ident", name: "i" } }],
                        },
                    },
                ],
            },
        ];

        for (const c of cases) {
            const res = await check(mkSingleFnModule(c.body));
            expect(res.ok, `${c.label} should fail type-checking`).toBe(false);
            expect(
                res.errors.some((e) => e.error === "type_mismatch"),
                `${c.label} should report type_mismatch`,
            ).toBe(true);
        }
    });
});

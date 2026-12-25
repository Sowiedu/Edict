// =============================================================================
// Match Constructor Pattern Soundness Tests (Stage 0 Type Checker)
// =============================================================================
// Verifies that the type checker rejects mismatched Option/Result/Enum
// constructors, arity mismatches, constructor patterns on non-enum concrete
// types, and mismatched nested sub-patterns in match arms.

import { describe, it, expect } from "vitest";
import { check } from "../../src/check.js";
import { typeCheck } from "../../src/checker/check.js";
import type { EdictModule, Expression, FunctionDef, MatchArm, Pattern, TypeExpr } from "../../src/ast/nodes.js";

const INT: TypeExpr = { kind: "basic", name: "Int" };
const STR: TypeExpr = { kind: "basic", name: "String" };
const OPT_INT: TypeExpr = { kind: "option", inner: INT };
const RES_INT_STR: TypeExpr = { kind: "result", ok: INT, err: STR };

let idSeq = 0;
function uid(prefix: string): string {
    return `${prefix}-${++idSeq}`;
}

function mkModule(definitions: EdictModule["definitions"]): EdictModule {
    return {
        kind: "module",
        id: uid("mod"),
        name: "match_ctor_soundness",
        imports: [],
        definitions,
    };
}

function mkFn(overrides: Partial<FunctionDef> & { name: string; body: Expression[] }): FunctionDef {
    return {
        kind: "fn",
        id: uid(`fn-${overrides.name}`),
        params: [],
        effects: ["pure"],
        returnType: INT,
        contracts: [],
        ...overrides,
    };
}

function arm(id: string, pattern: Pattern, body: Expression[]): MatchArm {
    return { kind: "arm", id, pattern, body };
}

describe("Match constructor pattern soundness (Option / Result / Enum / concrete targets)", () => {
    it("rejects Ok/Err patterns when matching on Option<Int> (e.g. stringToInt)", async () => {
        const fn = mkFn({
            name: "parse_or_zero",
            params: [{ kind: "param", id: "p-s", name: "s", type: STR }],
            returnType: INT,
            body: [{
                kind: "match",
                id: "m-parse",
                target: {
                    kind: "call",
                    id: "c-sti",
                    fn: { kind: "ident", id: "id-sti", name: "stringToInt" },
                    args: [{ kind: "ident", id: "id-s", name: "s" }],
                },
                arms: [
                    arm(
                        "arm-ok",
                        { kind: "constructor", name: "Ok", fields: [{ kind: "binding", name: "v" }] },
                        [{ kind: "ident", id: "id-v", name: "v" }],
                    ),
                    arm(
                        "arm-err",
                        { kind: "constructor", name: "Err", fields: [{ kind: "wildcard" }] },
                        [{ kind: "literal", id: "lit-0", value: 0 }],
                    ),
                ],
            }],
        });

        const res = await check(mkModule([fn]));
        expect(res.ok).toBe(false);
        const variantErrors = res.errors.filter(e => e.error === "unknown_variant");
        expect(variantErrors).toHaveLength(2);
        expect(variantErrors[0]).toMatchObject({
            error: "unknown_variant",
            nodeId: "arm-ok",
            enumName: "Option",
            variantName: "Ok",
            availableVariants: ["Some", "None"],
            suggestion: { nodeId: "arm-ok", value: "Some" },
        });
        expect(variantErrors[1]).toMatchObject({
            error: "unknown_variant",
            nodeId: "arm-err",
            enumName: "Option",
            variantName: "Err",
            availableVariants: ["Some", "None"],
        });
    });

    it("rejects arity mismatches on Option Some/None patterns", async () => {
        const fn = mkFn({
            name: "bad_option_arity",
            params: [{ kind: "param", id: "p-opt", name: "o", type: OPT_INT }],
            returnType: INT,
            body: [{
                kind: "match",
                id: "m-opt",
                target: { kind: "ident", id: "id-o", name: "o" },
                arms: [
                    arm(
                        "arm-some-0",
                        { kind: "constructor", name: "Some", fields: [] },
                        [{ kind: "literal", id: "l-1", value: 1 }],
                    ),
                    arm(
                        "arm-some-2",
                        { kind: "constructor", name: "Some", fields: [{ kind: "binding", name: "a" }, { kind: "binding", name: "b" }] },
                        [{ kind: "ident", id: "id-a", name: "a" }],
                    ),
                    arm(
                        "arm-none-1",
                        { kind: "constructor", name: "None", fields: [{ kind: "binding", name: "x" }] },
                        [{ kind: "literal", id: "l-0", value: 0 }],
                    ),
                ],
            }],
        });

        const res = await check(mkModule([fn]));
        expect(res.ok).toBe(false);
        const arityErrors = res.errors.filter(e => e.error === "arity_mismatch");
        expect(arityErrors).toEqual([
            { error: "arity_mismatch", nodeId: "arm-some-0", expected: 1, actual: 0 },
            { error: "arity_mismatch", nodeId: "arm-some-2", expected: 1, actual: 2 },
            { error: "arity_mismatch", nodeId: "arm-none-1", expected: 0, actual: 1 },
        ]);
    });

    it("accepts valid Some/None patterns on Option<Int>", async () => {
        const fn = mkFn({
            name: "parse_valid",
            params: [{ kind: "param", id: "p-s", name: "s", type: STR }],
            returnType: INT,
            body: [{
                kind: "match",
                id: "m-parse",
                target: {
                    kind: "call",
                    id: "c-sti",
                    fn: { kind: "ident", id: "id-sti", name: "stringToInt" },
                    args: [{ kind: "ident", id: "id-s", name: "s" }],
                },
                arms: [
                    arm(
                        "arm-some",
                        { kind: "constructor", name: "Some", fields: [{ kind: "binding", name: "v" }] },
                        [{ kind: "ident", id: "id-v", name: "v" }],
                    ),
                    arm(
                        "arm-none",
                        { kind: "constructor", name: "None", fields: [] },
                        [{ kind: "literal", id: "lit-0", value: 0 }],
                    ),
                ],
            }],
        });

        const res = await check(mkModule([fn]));
        expect(res.ok).toBe(true);
        expect(res.errors).toEqual([]);
    });

    it("rejects Some/None patterns when matching on Result<Int, String>", async () => {
        const fn = mkFn({
            name: "bad_result_ctors",
            params: [{ kind: "param", id: "p-r", name: "r", type: RES_INT_STR }],
            returnType: INT,
            body: [{
                kind: "match",
                id: "m-res",
                target: { kind: "ident", id: "id-r", name: "r" },
                arms: [
                    arm(
                        "arm-some",
                        { kind: "constructor", name: "Some", fields: [{ kind: "binding", name: "v" }] },
                        [{ kind: "literal", id: "l-1", value: 1 }],
                    ),
                    arm(
                        "arm-none",
                        { kind: "constructor", name: "None", fields: [] },
                        [{ kind: "literal", id: "l-0", value: 0 }],
                    ),
                ],
            }],
        });

        const res = await check(mkModule([fn]));
        expect(res.ok).toBe(false);
        const variantErrors = res.errors.filter(e => e.error === "unknown_variant");
        expect(variantErrors).toHaveLength(2);
        expect(variantErrors[0]).toMatchObject({
            error: "unknown_variant",
            nodeId: "arm-some",
            enumName: "Result",
            variantName: "Some",
            availableVariants: ["Ok", "Err"],
        });
        expect(variantErrors[1]).toMatchObject({
            error: "unknown_variant",
            nodeId: "arm-none",
            enumName: "Result",
            variantName: "None",
            availableVariants: ["Ok", "Err"],
        });
    });

    it("rejects arity mismatches on Result Ok/Err patterns", async () => {
        const fn = mkFn({
            name: "bad_result_arity",
            params: [{ kind: "param", id: "p-r", name: "r", type: RES_INT_STR }],
            returnType: INT,
            body: [{
                kind: "match",
                id: "m-res",
                target: { kind: "ident", id: "id-r", name: "r" },
                arms: [
                    arm(
                        "arm-ok-0",
                        { kind: "constructor", name: "Ok", fields: [] },
                        [{ kind: "literal", id: "l-1", value: 1 }],
                    ),
                    arm(
                        "arm-err-2",
                        { kind: "constructor", name: "Err", fields: [{ kind: "wildcard" }, { kind: "wildcard" }] },
                        [{ kind: "literal", id: "l-0", value: 0 }],
                    ),
                ],
            }],
        });

        const res = await check(mkModule([fn]));
        expect(res.ok).toBe(false);
        const arityErrors = res.errors.filter(e => e.error === "arity_mismatch");
        expect(arityErrors).toEqual([
            { error: "arity_mismatch", nodeId: "arm-ok-0", expected: 1, actual: 0 },
            { error: "arity_mismatch", nodeId: "arm-err-2", expected: 1, actual: 2 },
        ]);
    });

    it("rejects variants from another enum and built-in Ok/Some on a custom enum", async () => {
        const colorEnum = {
            kind: "enum" as const,
            id: "enum-color",
            name: "Color",
            variants: [
                { kind: "variant" as const, id: "v-red", name: "Red", fields: [] },
                { kind: "variant" as const, id: "v-blue", name: "Blue", fields: [] },
            ],
        };
        const sizeEnum = {
            kind: "enum" as const,
            id: "enum-size",
            name: "Size",
            variants: [
                { kind: "variant" as const, id: "v-small", name: "Small", fields: [] },
                { kind: "variant" as const, id: "v-large", name: "Large", fields: [] },
            ],
        };
        const fn = mkFn({
            name: "bad_color_match",
            params: [{ kind: "param", id: "p-c", name: "c", type: { kind: "named", name: "Color" } }],
            returnType: INT,
            body: [{
                kind: "match",
                id: "m-c",
                target: { kind: "ident", id: "id-c", name: "c" },
                arms: [
                    arm("arm-small", { kind: "constructor", name: "Small", fields: [] }, [{ kind: "literal", id: "l-1", value: 1 }]),
                    arm("arm-ok", { kind: "constructor", name: "Ok", fields: [{ kind: "wildcard" }] }, [{ kind: "literal", id: "l-2", value: 2 }]),
                    arm("arm-wild", { kind: "wildcard" }, [{ kind: "literal", id: "l-0", value: 0 }]),
                ],
            }],
        });

        const res = await check(mkModule([colorEnum, sizeEnum, fn]));
        expect(res.ok).toBe(false);
        const variantErrors = res.errors.filter(e => e.error === "unknown_variant");
        expect(variantErrors).toHaveLength(2);
        expect(variantErrors[0]).toMatchObject({
            error: "unknown_variant",
            nodeId: "arm-small",
            enumName: "Color",
            variantName: "Small",
            availableVariants: ["Red", "Blue"],
        });
        expect(variantErrors[1]).toMatchObject({
            error: "unknown_variant",
            nodeId: "arm-ok",
            enumName: "Color",
            variantName: "Ok",
            availableVariants: ["Red", "Blue"],
        });
    });

    it("rejects arity mismatches on payload enum variants", async () => {
        const shapeEnum = {
            kind: "enum" as const,
            id: "enum-shape",
            name: "Shape",
            variants: [
                {
                    kind: "variant" as const,
                    id: "v-circle",
                    name: "Circle",
                    fields: [{ kind: "field" as const, id: "f-r", name: "r", type: INT }],
                },
                {
                    kind: "variant" as const,
                    id: "v-rect",
                    name: "Rect",
                    fields: [
                        { kind: "field" as const, id: "f-w", name: "w", type: INT },
                        { kind: "field" as const, id: "f-h", name: "h", type: INT },
                    ],
                },
            ],
        };
        const fn = mkFn({
            name: "bad_shape_arity",
            params: [{ kind: "param", id: "p-sh", name: "sh", type: { kind: "named", name: "Shape" } }],
            returnType: INT,
            body: [{
                kind: "match",
                id: "m-sh",
                target: { kind: "ident", id: "id-sh", name: "sh" },
                arms: [
                    arm(
                        "arm-circle-2",
                        { kind: "constructor", name: "Circle", fields: [{ kind: "binding", name: "a" }, { kind: "binding", name: "b" }] },
                        [{ kind: "ident", id: "id-a", name: "a" }],
                    ),
                    arm(
                        "arm-rect-1",
                        { kind: "constructor", name: "Rect", fields: [{ kind: "binding", name: "w" }] },
                        [{ kind: "ident", id: "id-w", name: "w" }],
                    ),
                ],
            }],
        });

        const res = await check(mkModule([shapeEnum, fn]));
        expect(res.ok).toBe(false);
        const arityErrors = res.errors.filter(e => e.error === "arity_mismatch");
        expect(arityErrors).toEqual([
            { error: "arity_mismatch", nodeId: "arm-circle-2", expected: 1, actual: 2 },
            { error: "arity_mismatch", nodeId: "arm-rect-1", expected: 2, actual: 1 },
        ]);
    });

    it("rejects constructor patterns against Record, Int, Array, and Tuple targets", () => {
        const recDef = {
            kind: "record" as const,
            id: "rec-pair",
            name: "Pair",
            fields: [{ kind: "field" as const, id: "f-a", name: "a", type: INT }],
        };
        const makeTargetFn = (name: string, targetType: TypeExpr, armId: string) =>
            mkFn({
                name,
                params: [{ kind: "param", id: uid("p"), name: "x", type: targetType }],
                returnType: INT,
                body: [{
                    kind: "match",
                    id: uid("m"),
                    target: { kind: "ident", id: uid("id"), name: "x" },
                    arms: [
                        arm(armId, { kind: "constructor", name: "Some", fields: [{ kind: "wildcard" }] }, [{ kind: "literal", id: uid("l"), value: 0 }]),
                    ],
                }],
            });

        const { errors } = typeCheck(mkModule([
            recDef,
            makeTargetFn("m_rec", { kind: "named", name: "Pair" }, "arm-rec"),
            makeTargetFn("m_int", INT, "arm-int"),
            makeTargetFn("m_arr", { kind: "array", element: INT }, "arm-arr"),
            makeTargetFn("m_tup", { kind: "tuple", elements: [INT, INT] }, "arm-tup"),
        ]));

        expect(errors).toEqual([
            { error: "type_mismatch", nodeId: "arm-rec", expected: { kind: "named", name: "Pair" }, actual: { kind: "named", name: "Some" } },
            { error: "type_mismatch", nodeId: "arm-int", expected: INT, actual: { kind: "named", name: "Some" } },
            { error: "type_mismatch", nodeId: "arm-arr", expected: { kind: "array", element: INT }, actual: { kind: "named", name: "Some" } },
            { error: "type_mismatch", nodeId: "arm-tup", expected: { kind: "tuple", elements: [INT, INT] }, actual: { kind: "named", name: "Some" } },
        ]);
    });

    it("recursively rejects mismatched nested constructor sub-patterns (e.g. Some(Ok(x)) on Option<Option<Int>>)", async () => {
        const fn = mkFn({
            name: "nested_mismatch",
            params: [{ kind: "param", id: "p-oo", name: "oo", type: { kind: "option", inner: OPT_INT } }],
            returnType: INT,
            body: [{
                kind: "match",
                id: "m-oo",
                target: { kind: "ident", id: "id-oo", name: "oo" },
                arms: [
                    arm(
                        "arm-nested-bad",
                        {
                            kind: "constructor",
                            name: "Some",
                            fields: [{ kind: "constructor", name: "Ok", fields: [{ kind: "binding", name: "v" }] }],
                        },
                        [{ kind: "literal", id: "l-1", value: 1 }],
                    ),
                    arm("arm-none", { kind: "constructor", name: "None", fields: [] }, [{ kind: "literal", id: "l-0", value: 0 }]),
                ],
            }],
        });

        const res = await check(mkModule([fn]));
        expect(res.ok).toBe(false);
        const variantErrors = res.errors.filter(e => e.error === "unknown_variant");
        expect(variantErrors).toHaveLength(1);
        expect(variantErrors[0]).toMatchObject({
            error: "unknown_variant",
            nodeId: "arm-nested-bad",
            enumName: "Option",
            variantName: "Ok",
            availableVariants: ["Some", "None"],
        });
    });

    it("accepts valid nested Option<Result<Int, String>> patterns and rejects alias-wrapped mismatches", async () => {
        const aliasDef = {
            kind: "type" as const,
            id: "type-maybe",
            name: "MaybeInt",
            definition: OPT_INT,
        };
        const goodFn = mkFn({
            name: "nested_good",
            params: [{ kind: "param", id: "p-or", name: "x", type: { kind: "option", inner: RES_INT_STR } }],
            returnType: INT,
            body: [{
                kind: "match",
                id: "m-or",
                target: { kind: "ident", id: "id-x", name: "x" },
                arms: [
                    arm(
                        "arm-some-ok",
                        { kind: "constructor", name: "Some", fields: [{ kind: "constructor", name: "Ok", fields: [{ kind: "binding", name: "v" }] }] },
                        [{ kind: "ident", id: "id-v", name: "v" }],
                    ),
                    arm(
                        "arm-some-err",
                        { kind: "constructor", name: "Some", fields: [{ kind: "constructor", name: "Err", fields: [{ kind: "wildcard" }] }] },
                        [{ kind: "literal", id: "l-err", value: -1 }],
                    ),
                    arm("arm-none", { kind: "constructor", name: "None", fields: [] }, [{ kind: "literal", id: "l-none", value: 0 }]),
                ],
            }],
        });
        expect((await check(mkModule([goodFn]))).ok).toBe(true);

        const badAliasFn = mkFn({
            name: "bad_alias",
            params: [{ kind: "param", id: "p-m", name: "m", type: { kind: "named", name: "MaybeInt" } }],
            returnType: INT,
            body: [{
                kind: "match",
                id: "m-alias",
                target: { kind: "ident", id: "id-m", name: "m" },
                arms: [
                    arm("arm-alias-ok", { kind: "constructor", name: "Ok", fields: [{ kind: "binding", name: "v" }] }, [{ kind: "literal", id: "l-1", value: 1 }]),
                    arm("arm-alias-wild", { kind: "wildcard" }, [{ kind: "literal", id: "l-0", value: 0 }]),
                ],
            }],
        });
        const aliasRes = await check(mkModule([aliasDef, badAliasFn]));
        expect(aliasRes.ok).toBe(false);
        expect(aliasRes.errors).toContainEqual(expect.objectContaining({
            error: "unknown_variant",
            nodeId: "arm-alias-ok",
            enumName: "Option",
            variantName: "Ok",
        }));
    });
});

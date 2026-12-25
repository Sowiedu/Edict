// =============================================================================
// Round 4 - Bidirectional Whole-Number Float Literal Coercion Tests (p4-7)
// =============================================================================
// Verifies unannotated whole-number integer literal coercion to Float across:
// - if-branches (then Int + else Float, then Float + else Int, nested if -> Float)
// - match arms (mixed Float & whole-number literals, all-literal match -> Float)
// - function return position (-> Float returning 0)
// - let x: Float = 0 and const C: Float = 5
// - function & builtin call arguments (Float params + polymorphic array_push)
// - record & enum Float field initializers
// - mixed Float array literals ([0, 1.5, 2]) and Array<Float>-annotated whole-number arrays
// Tests check(), IR lowering, Stage 0 (backend: "typescript"), and Stage 2
// (when dist/compiler.wasm is present) execution, plus rejection of explicit
// Int-annotated literals and Float modulo (%).

import { describe, it, expect } from "vitest";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import { isSelfHostedCompilerAvailable, compileWithSelfHosted } from "../../src/codegen/self-hosted-compiler.js";
import { lowerModule } from "../../src/ir/lower.js";

const INT = { kind: "basic", name: "Int" } as const;
const FLT = { kind: "basic", name: "Float" } as const;

const comprehensiveFloatCoercionModule = {
    kind: "module",
    name: "float_coercion_comprehensive",
    imports: [],
    definitions: [
        {
            kind: "const",
            name: "ZERO_F",
            type: FLT,
            value: { kind: "literal", value: 0 },
        },
        {
            kind: "record",
            name: "Metric",
            fields: [
                { kind: "field", name: "score", type: FLT },
                { kind: "field", name: "bonus", type: FLT },
            ],
        },
        {
            kind: "enum",
            name: "Reading",
            variants: [
                { kind: "variant", name: "Empty", fields: [] },
                {
                    kind: "variant",
                    name: "Sample",
                    fields: [{ kind: "field", name: "val", type: FLT }],
                },
            ],
        },
        // 1. if-branch: then is whole-number literal 0, else is Float expr
        {
            kind: "fn",
            name: "if_then_zero",
            export: true,
            params: [
                { kind: "param", name: "n", type: INT },
                { kind: "param", name: "x", type: FLT },
            ],
            effects: ["pure"],
            returnType: FLT,
            contracts: [],
            body: [
                {
                    kind: "if",
                    condition: {
                        kind: "binop",
                        op: "==",
                        left: { kind: "ident", name: "n" },
                        right: { kind: "literal", value: 0 },
                    },
                    then: [{ kind: "literal", value: 0 }],
                    else: [{ kind: "ident", name: "x" }],
                },
            ],
        },
        // 2. if-branch: then is Float expr, else is whole-number literal 1
        {
            kind: "fn",
            name: "if_else_one",
            export: true,
            params: [
                { kind: "param", name: "n", type: INT },
                { kind: "param", name: "x", type: FLT },
            ],
            effects: ["pure"],
            returnType: FLT,
            contracts: [],
            body: [
                {
                    kind: "if",
                    condition: {
                        kind: "binop",
                        op: ">",
                        left: { kind: "ident", name: "n" },
                        right: { kind: "literal", value: 0 },
                    },
                    then: [{ kind: "ident", name: "x" }],
                    else: [{ kind: "literal", value: 1 }],
                },
            ],
        },
        // 3. nested if where ALL branches are whole-number literals, returning Float
        {
            kind: "fn",
            name: "if_all_ints_to_float",
            export: true,
            params: [{ kind: "param", name: "k", type: INT }],
            effects: ["pure"],
            returnType: FLT,
            contracts: [],
            body: [
                {
                    kind: "if",
                    condition: {
                        kind: "binop",
                        op: "<",
                        left: { kind: "ident", name: "k" },
                        right: { kind: "literal", value: 0 },
                    },
                    then: [{ kind: "literal", value: -1 }],
                    else: [
                        {
                            kind: "if",
                            condition: {
                                kind: "binop",
                                op: "==",
                                left: { kind: "ident", name: "k" },
                                right: { kind: "literal", value: 0 },
                            },
                            then: [{ kind: "literal", value: 0 }],
                            else: [{ kind: "literal", value: 2 }],
                        },
                    ],
                },
            ],
        },
        // 4. match arms mixing whole-number literals (first arm!) and Float
        {
            kind: "fn",
            name: "match_mixed_float",
            export: true,
            params: [{ kind: "param", name: "code", type: INT }],
            effects: ["pure"],
            returnType: FLT,
            contracts: [],
            body: [
                {
                    kind: "match",
                    target: { kind: "ident", name: "code" },
                    arms: [
                        { kind: "arm", pattern: { kind: "literal_pattern", value: 0 }, body: [{ kind: "literal", value: 0 }] },
                        { kind: "arm", pattern: { kind: "literal_pattern", value: 1 }, body: [{ kind: "literal", value: 1.5 }] },
                        { kind: "arm", pattern: { kind: "wildcard" }, body: [{ kind: "literal", value: 3 }] },
                    ],
                },
            ],
        },
        // 5. direct function return -> Float returning 0
        {
            kind: "fn",
            name: "fn_return_zero",
            export: true,
            params: [],
            effects: ["pure"],
            returnType: FLT,
            contracts: [],
            body: [{ kind: "literal", value: 0 }],
        },
        // 6. let x: Float = 0 + const ZERO_F + unary minus + call arg to Float param + builtin sqrt(4)
        {
            kind: "fn",
            name: "scale_float",
            params: [{ kind: "param", name: "v", type: FLT }],
            effects: ["pure"],
            returnType: FLT,
            contracts: [],
            body: [
                {
                    kind: "binop",
                    op: "*",
                    left: { kind: "ident", name: "v" },
                    right: { kind: "literal", value: 2.5 },
                },
            ],
        },
        {
            kind: "fn",
            name: "let_and_call_float",
            export: true,
            params: [],
            effects: ["pure"],
            returnType: FLT,
            contracts: [],
            body: [
                { kind: "let", name: "a", type: FLT, value: { kind: "literal", value: 0 } },
                {
                    kind: "let",
                    name: "neg",
                    type: FLT,
                    value: { kind: "unop", op: "-", operand: { kind: "literal", value: 2 } },
                },
                {
                    kind: "let",
                    name: "root",
                    value: {
                        kind: "call",
                        fn: { kind: "ident", name: "sqrt" },
                        args: [{ kind: "literal", value: 4 }],
                    },
                },
                {
                    kind: "let",
                    name: "b",
                    value: {
                        kind: "call",
                        fn: { kind: "ident", name: "scale_float" },
                        args: [{ kind: "literal", value: 4 }],
                    },
                },
                {
                    kind: "binop",
                    op: "+",
                    left: {
                        kind: "binop",
                        op: "+",
                        left: {
                            kind: "binop",
                            op: "+",
                            left: { kind: "ident", name: "a" },
                            right: { kind: "ident", name: "ZERO_F" },
                        },
                        right: {
                            kind: "binop",
                            op: "+",
                            left: { kind: "ident", name: "neg" },
                            right: { kind: "ident", name: "root" },
                        },
                    },
                    right: { kind: "ident", name: "b" },
                },
            ],
        },
        // 7. record & enum Float fields initialized with whole-number literals
        {
            kind: "fn",
            name: "record_and_enum_float",
            export: true,
            params: [{ kind: "param", name: "use_sample", type: INT }],
            effects: ["pure"],
            returnType: FLT,
            contracts: [],
            body: [
                {
                    kind: "let",
                    name: "m",
                    value: {
                        kind: "record_expr",
                        name: "Metric",
                        fields: [
                            { kind: "field_init", name: "score", value: { kind: "literal", value: 10 } },
                            { kind: "field_init", name: "bonus", value: { kind: "literal", value: 2.5 } },
                        ],
                    },
                },
                {
                    kind: "let",
                    name: "r",
                    value: {
                        kind: "if",
                        condition: {
                            kind: "binop",
                            op: "==",
                            left: { kind: "ident", name: "use_sample" },
                            right: { kind: "literal", value: 1 },
                        },
                        then: [
                            {
                                kind: "enum_constructor",
                                enumName: "Reading",
                                variant: "Sample",
                                fields: [{ kind: "field_init", name: "val", value: { kind: "literal", value: 5 } }],
                            },
                        ],
                        else: [
                            {
                                kind: "enum_constructor",
                                enumName: "Reading",
                                variant: "Empty",
                                fields: [],
                            },
                        ],
                    },
                },
                {
                    kind: "let",
                    name: "rv",
                    value: {
                        kind: "match",
                        target: { kind: "ident", name: "r" },
                        arms: [
                            {
                                kind: "arm",
                                pattern: { kind: "constructor", name: "Empty", fields: [] },
                                body: [{ kind: "literal", value: 0 }],
                            },
                            {
                                kind: "arm",
                                pattern: { kind: "constructor", name: "Sample", fields: [{ kind: "binding", name: "v" }] },
                                body: [{ kind: "ident", name: "v" }],
                            },
                        ],
                    },
                },
                {
                    kind: "binop",
                    op: "+",
                    left: {
                        kind: "binop",
                        op: "+",
                        left: { kind: "access", target: { kind: "ident", name: "m" }, field: "score" },
                        right: { kind: "access", target: { kind: "ident", name: "m" }, field: "bonus" },
                    },
                    right: { kind: "ident", name: "rv" },
                },
            ],
        },
        // 8. mixed Float array literals [0, 1.5, 2] and Array<Float> [10, 20]
        {
            kind: "fn",
            name: "mixed_float_array_sum",
            export: true,
            params: [],
            effects: ["pure"],
            returnType: FLT,
            contracts: [],
            body: [
                {
                    kind: "let",
                    name: "xs",
                    value: {
                        kind: "array",
                        elements: [
                            { kind: "literal", value: 0 },
                            { kind: "literal", value: 1.5 },
                            { kind: "literal", value: 2 },
                        ],
                    },
                },
                {
                    kind: "let",
                    name: "ys",
                    type: { kind: "array", element: FLT },
                    value: {
                        kind: "array",
                        elements: [
                            { kind: "literal", value: 10 },
                            { kind: "literal", value: 20 },
                        ],
                    },
                },
                {
                    kind: "let",
                    name: "ys2",
                    value: {
                        kind: "call",
                        fn: { kind: "ident", name: "array_push" },
                        args: [{ kind: "ident", name: "ys" }, { kind: "literal", value: 5 }],
                    },
                },
                {
                    kind: "binop",
                    op: "+",
                    left: {
                        kind: "binop",
                        op: "+",
                        left: {
                            kind: "call",
                            fn: { kind: "ident", name: "array_get" },
                            args: [{ kind: "ident", name: "xs" }, { kind: "literal", value: 0 }],
                        },
                        right: {
                            kind: "binop",
                            op: "+",
                            left: {
                                kind: "call",
                                fn: { kind: "ident", name: "array_get" },
                                args: [{ kind: "ident", name: "xs" }, { kind: "literal", value: 1 }],
                            },
                            right: {
                                kind: "call",
                                fn: { kind: "ident", name: "array_get" },
                                args: [{ kind: "ident", name: "xs" }, { kind: "literal", value: 2 }],
                            },
                        },
                    },
                    right: {
                        kind: "binop",
                        op: "+",
                        left: {
                            kind: "call",
                            fn: { kind: "ident", name: "array_get" },
                            args: [{ kind: "ident", name: "ys2" }, { kind: "literal", value: 1 }],
                        },
                        right: {
                            kind: "call",
                            fn: { kind: "ident", name: "array_get" },
                            args: [{ kind: "ident", name: "ys2" }, { kind: "literal", value: 2 }],
                        },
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

function verifyExecutedWasm(wasm: Uint8Array): void {
    const mod = new WebAssembly.Module(wasm as BufferSource);
    const inst = new WebAssembly.Instance(mod, {});
    const ex = inst.exports as Record<string, (...args: number[]) => number>;

    // 1. if_then_zero
    expect(ex.if_then_zero!(0, 7.25)).toBeCloseTo(0.0, 10);
    expect(ex.if_then_zero!(1, 7.25)).toBeCloseTo(7.25, 10);

    // 2. if_else_one
    expect(ex.if_else_one!(1, 4.5)).toBeCloseTo(4.5, 10);
    expect(ex.if_else_one!(0, 4.5)).toBeCloseTo(1.0, 10);

    // 3. if_all_ints_to_float
    expect(ex.if_all_ints_to_float!(-5)).toBeCloseTo(-1.0, 10);
    expect(ex.if_all_ints_to_float!(0)).toBeCloseTo(0.0, 10);
    expect(ex.if_all_ints_to_float!(9)).toBeCloseTo(2.0, 10);

    // 4. match_mixed_float
    expect(ex.match_mixed_float!(0)).toBeCloseTo(0.0, 10);
    expect(ex.match_mixed_float!(1)).toBeCloseTo(1.5, 10);
    expect(ex.match_mixed_float!(99)).toBeCloseTo(3.0, 10);

    // 5. fn_return_zero
    expect(ex.fn_return_zero!()).toBeCloseTo(0.0, 10);

    // 6. let_and_call_float: 0 + 0 + (4 * 2.5) = 10.0
    expect(ex.let_and_call_float!()).toBeCloseTo(10.0, 10);

    // 7. record_and_enum_float: 10 + 2.5 + (5 or 0)
    expect(ex.record_and_enum_float!(1)).toBeCloseTo(17.5, 10);
    expect(ex.record_and_enum_float!(0)).toBeCloseTo(12.5, 10);

    // 8. mixed_float_array_sum: (0 + 1.5 + 2) + (20 + 5) = 28.5
    expect(ex.mixed_float_array_sum!()).toBeCloseTo(28.5, 10);
}

describe("p4-7 [P2]: bidirectional whole-number Float literal coercion across all Float positions", () => {
    it("type-checks, lowers literals to Float IR, and compiles + runs accurately in Stage 0", async () => {
        const checked = await check(comprehensiveFloatCoercionModule);
        expect(checked.errors).toEqual([]);
        expect(checked.ok).toBe(true);
        expect(checked.typeInfo?.inferredLiteralTypes?.size).toBeGreaterThanOrEqual(10);

        // Verify IR lowering emits Float resolvedType for coerced literals in if/match/fn/array
        const ir = lowerModule(checked.module!, checked.typeInfo!);
        const ifFn = ir.functions.find(f => f.name === "if_then_zero")!;
        const ifNode = ifFn.body[0]!;
        expect(ifNode.kind).toBe("ir_if");
        if (ifNode.kind === "ir_if") {
            expect(ifNode.resolvedType).toEqual(FLT);
            expect(ifNode.then[0]!.resolvedType).toEqual(FLT);
        }

        const matchFn = ir.functions.find(f => f.name === "match_mixed_float")!;
        const matchNode = matchFn.body[0]!;
        expect(matchNode.kind).toBe("ir_match");
        if (matchNode.kind === "ir_match") {
            expect(matchNode.resolvedType).toEqual(FLT);
            expect(matchNode.arms[0]!.body[0]!.resolvedType).toEqual(FLT);
            expect(matchNode.arms[2]!.body[0]!.resolvedType).toEqual(FLT);
        }

        // Stage 0 compile + execution
        const stage0 = compile(checked.module!, {
            backend: "typescript",
            typeInfo: checked.typeInfo,
        });
        expect(stage0.ok).toBe(true);
        if (!stage0.ok) throw new Error(`Stage 0 compile failed: ${JSON.stringify(stage0.errors)}`);
        verifyExecutedWasm(stage0.wasm);
    });

    it("compiles and executes with Stage 2 parity on if, fn return, let, call, and record Float coercion", async () => {
        // Subset supported by Stage 2 codegen (if/fn/let/call/record/array)
        const stage2Module = {
            kind: "module",
            name: "float_coercion_stage2_parity",
            imports: [],
            definitions: [
                {
                    kind: "record",
                    name: "BoxF",
                    fields: [{ kind: "field", name: "v", type: FLT }],
                },
                {
                    kind: "fn",
                    name: "if_then_zero",
                    export: true,
                    params: [
                        { kind: "param", name: "n", type: INT },
                        { kind: "param", name: "x", type: FLT },
                    ],
                    effects: ["pure"],
                    returnType: FLT,
                    contracts: [],
                    body: [
                        {
                            kind: "if",
                            condition: {
                                kind: "binop",
                                op: "==",
                                left: { kind: "ident", name: "n" },
                                right: { kind: "literal", value: 0 },
                            },
                            then: [{ kind: "literal", value: 0 }],
                            else: [{ kind: "ident", name: "x" }],
                        },
                    ],
                },
                {
                    kind: "fn",
                    name: "if_else_one",
                    export: true,
                    params: [
                        { kind: "param", name: "n", type: INT },
                        { kind: "param", name: "x", type: FLT },
                    ],
                    effects: ["pure"],
                    returnType: FLT,
                    contracts: [],
                    body: [
                        {
                            kind: "if",
                            condition: {
                                kind: "binop",
                                op: ">",
                                left: { kind: "ident", name: "n" },
                                right: { kind: "literal", value: 0 },
                            },
                            then: [{ kind: "ident", name: "x" }],
                            else: [{ kind: "literal", value: 1 }],
                        },
                    ],
                },
                {
                    kind: "fn",
                    name: "fn_return_zero",
                    export: true,
                    params: [],
                    effects: ["pure"],
                    returnType: FLT,
                    contracts: [],
                    body: [{ kind: "literal", value: 0 }],
                },
                {
                    kind: "fn",
                    name: "let_and_record",
                    export: true,
                    params: [],
                    effects: ["pure"],
                    returnType: FLT,
                    contracts: [],
                    body: [
                        { kind: "let", name: "a", type: FLT, value: { kind: "literal", value: 3 } },
                        {
                            kind: "let",
                            name: "b",
                            value: {
                                kind: "record_expr",
                                name: "BoxF",
                                fields: [{ kind: "field_init", name: "v", value: { kind: "literal", value: 4 } }],
                            },
                        },
                        {
                            kind: "binop",
                            op: "+",
                            left: { kind: "ident", name: "a" },
                            right: { kind: "access", target: { kind: "ident", name: "b" }, field: "v" },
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

        const checked = await check(stage2Module);
        expect(checked.errors).toEqual([]);
        expect(checked.ok).toBe(true);

        const stage0 = compile(checked.module!, { backend: "typescript", typeInfo: checked.typeInfo });
        expect(stage0.ok).toBe(true);
        if (!stage0.ok) throw new Error("Stage 0 failed");

        const checkOutputs = (wasm: Uint8Array) => {
            const inst = new WebAssembly.Instance(new WebAssembly.Module(wasm as BufferSource), {});
            const ex = inst.exports as Record<string, (...args: number[]) => number>;
            expect(ex.if_then_zero!(0, 3.5)).toBeCloseTo(0.0, 10);
            expect(ex.if_then_zero!(1, 3.5)).toBeCloseTo(3.5, 10);
            expect(ex.if_else_one!(1, 3.5)).toBeCloseTo(3.5, 10);
            expect(ex.if_else_one!(0, 3.5)).toBeCloseTo(1.0, 10);
            expect(ex.fn_return_zero!()).toBeCloseTo(0.0, 10);
            expect(ex.let_and_record!()).toBeCloseTo(7.0, 10);
        };

        checkOutputs(stage0.wasm);

        if (isSelfHostedCompilerAvailable()) {
            const stage2 = compileWithSelfHosted(checked.module!);
            expect(stage2).not.toBeNull();
            expect(stage2!.ok).toBe(true);
            if (stage2!.ok) {
                checkOutputs(stage2!.wasm);
            }
        }
    });

    it("still rejects explicitly Int-annotated literals in every Float position and Float modulo (%)", async () => {
        const explicitIntZero = { kind: "literal", value: 0, type: INT };

        const rejectedCases: { label: string; module: unknown }[] = [
            {
                label: "if-branch with explicit Int literal",
                module: {
                    kind: "module",
                    name: "rej_if",
                    imports: [],
                    definitions: [
                        {
                            kind: "fn",
                            name: "f",
                            params: [{ kind: "param", name: "x", type: FLT }],
                            effects: ["pure"],
                            returnType: FLT,
                            contracts: [],
                            body: [
                                {
                                    kind: "if",
                                    condition: { kind: "literal", value: true },
                                    then: [explicitIntZero],
                                    else: [{ kind: "ident", name: "x" }],
                                },
                            ],
                        },
                    ],
                },
            },
            {
                label: "match arm with explicit Int literal",
                module: {
                    kind: "module",
                    name: "rej_match",
                    imports: [],
                    definitions: [
                        {
                            kind: "fn",
                            name: "f",
                            params: [{ kind: "param", name: "n", type: INT }],
                            effects: ["pure"],
                            returnType: FLT,
                            contracts: [],
                            body: [
                                {
                                    kind: "match",
                                    target: { kind: "ident", name: "n" },
                                    arms: [
                                        { kind: "arm", pattern: { kind: "literal_pattern", value: 0 }, body: [explicitIntZero] },
                                        { kind: "arm", pattern: { kind: "wildcard" }, body: [{ kind: "literal", value: 1.5 }] },
                                    ],
                                },
                            ],
                        },
                    ],
                },
            },
            {
                label: "fn return Float with explicit Int literal",
                module: {
                    kind: "module",
                    name: "rej_ret",
                    imports: [],
                    definitions: [
                        {
                            kind: "fn",
                            name: "f",
                            params: [],
                            effects: ["pure"],
                            returnType: FLT,
                            contracts: [],
                            body: [explicitIntZero],
                        },
                    ],
                },
            },
            {
                label: "let: Float with explicit Int literal",
                module: {
                    kind: "module",
                    name: "rej_let",
                    imports: [],
                    definitions: [
                        {
                            kind: "fn",
                            name: "f",
                            params: [],
                            effects: ["pure"],
                            returnType: FLT,
                            contracts: [],
                            body: [{ kind: "let", name: "x", type: FLT, value: explicitIntZero }],
                        },
                    ],
                },
            },
            {
                label: "call arg to Float param with explicit Int literal",
                module: {
                    kind: "module",
                    name: "rej_call",
                    imports: [],
                    definitions: [
                        {
                            kind: "fn",
                            name: "take_f",
                            params: [{ kind: "param", name: "v", type: FLT }],
                            effects: ["pure"],
                            returnType: FLT,
                            contracts: [],
                            body: [{ kind: "ident", name: "v" }],
                        },
                        {
                            kind: "fn",
                            name: "f",
                            params: [],
                            effects: ["pure"],
                            returnType: FLT,
                            contracts: [],
                            body: [
                                {
                                    kind: "call",
                                    fn: { kind: "ident", name: "take_f" },
                                    args: [explicitIntZero],
                                },
                            ],
                        },
                    ],
                },
            },
            {
                label: "record Float field with explicit Int literal",
                module: {
                    kind: "module",
                    name: "rej_rec",
                    imports: [],
                    definitions: [
                        {
                            kind: "record",
                            name: "R",
                            fields: [{ kind: "field", name: "v", type: FLT }],
                        },
                        {
                            kind: "fn",
                            name: "f",
                            params: [],
                            effects: ["pure"],
                            returnType: { kind: "named", name: "R" },
                            contracts: [],
                            body: [
                                {
                                    kind: "record_expr",
                                    name: "R",
                                    fields: [{ kind: "field_init", name: "v", value: explicitIntZero }],
                                },
                            ],
                        },
                    ],
                },
            },
            {
                label: "mixed Float array with explicit Int literal",
                module: {
                    kind: "module",
                    name: "rej_arr",
                    imports: [],
                    definitions: [
                        {
                            kind: "fn",
                            name: "f",
                            params: [],
                            effects: ["pure"],
                            returnType: { kind: "array", element: FLT },
                            contracts: [],
                            body: [
                                {
                                    kind: "array",
                                    elements: [explicitIntZero, { kind: "literal", value: 1.5 }],
                                },
                            ],
                        },
                    ],
                },
            },
            {
                label: "Float modulo (%) with unannotated integer literal",
                module: {
                    kind: "module",
                    name: "rej_mod",
                    imports: [],
                    definitions: [
                        {
                            kind: "fn",
                            name: "f",
                            params: [{ kind: "param", name: "x", type: FLT }],
                            effects: ["pure"],
                            returnType: FLT,
                            contracts: [],
                            body: [
                                {
                                    kind: "binop",
                                    op: "%",
                                    left: { kind: "ident", name: "x" },
                                    right: { kind: "literal", value: 2 },
                                },
                            ],
                        },
                    ],
                },
            },
        ];

        for (const tc of rejectedCases) {
            const res = await check(tc.module);
            expect(res.ok, `${tc.label} must fail type checking`).toBe(false);
            expect(
                res.errors.some(e => e.error === "type_mismatch"),
                `${tc.label} must emit type_mismatch`,
            ).toBe(true);
        }
    });
});

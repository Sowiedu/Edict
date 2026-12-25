// =============================================================================
// Bidirectional Whole-Number Float Literal Coercion Tests
// =============================================================================
// Verifies that unannotated integer literals (e.g. `85`, where JSON drops `.0`
// on `85.0`) coerce to Float in arithmetic and comparison binops when paired
// with a Float operand, while Int variables and explicitly Int-annotated
// literals are still rejected.

import { describe, it, expect } from "vitest";
import { check } from "../../src/check.js";
import { typeCheck } from "../../src/checker/check.js";
import { compile } from "../../src/codegen/codegen.js";
import { runDirect } from "../../src/codegen/runner.js";
import { lowerModule } from "../../src/ir/lower.js";
import type { EdictModule } from "../../src/ast/nodes.js";

function mkBinopModule(
    op: string,
    left: unknown,
    right: unknown,
    returnType: unknown,
    extraParams: unknown[] = [],
) {
    return {
        kind: "module",
        name: "float_coercion_test",
        imports: [],
        definitions: [
            {
                kind: "fn",
                name: "compute",
                export: true,
                params: [
                    { kind: "param", name: "x", type: { kind: "basic", name: "Float" } },
                    ...extraParams,
                ],
                effects: ["pure"],
                returnType,
                contracts: [],
                body: [
                    {
                        kind: "binop",
                        op,
                        left,
                        right,
                    },
                ],
            },
            {
                kind: "fn",
                name: "main",
                params: [],
                effects: ["pure"],
                returnType: { kind: "basic", name: "Int" },
                contracts: [],
                body: [{ kind: "literal", value: 0 }],
            },
        ],
    };
}

describe("bidirectional whole-number Float literal coercion", () => {
    it("coerces unannotated integer literals on the RHS across all comparison ops", async () => {
        const cmpOps = ["<", "<=", ">", ">=", "==", "!="] as const;
        for (const op of cmpOps) {
            const ast = mkBinopModule(
                op,
                { kind: "ident", name: "x" },
                { kind: "literal", value: 85 },
                { kind: "basic", name: "Bool" },
            );
            const checked = await check(ast);
            expect(checked.errors, `op ${op} should type-check`).toEqual([]);
            expect(checked.ok).toBe(true);

            // Verify IR lowering emits Float resolvedType for the literal
            const ir = lowerModule(checked.module!, checked.typeInfo!);
            const computeFn = ir.functions.find((f) => f.name === "compute")!;
            const binop = computeFn.body[0]!;
            expect(binop.kind).toBe("ir_binop");
            if (binop.kind === "ir_binop") {
                expect(binop.right.resolvedType).toEqual({ kind: "basic", name: "Float" });
                expect(binop.resolvedOperandType).toEqual({ kind: "basic", name: "Float" });
            }

            // Compile to WASM and verify runtime execution
            const compiled = compile(checked.module!, {
                backend: "typescript",
                typeInfo: checked.typeInfo,
            });
            expect(compiled.ok).toBe(true);
            if (!compiled.ok) throw new Error(`compile failed for ${op}`);
            const { instance } = await WebAssembly.instantiate(
                compiled.wasm as unknown as BufferSource,
                {},
            );
            const fn = instance.exports.compute as (x: number) => number;
            const expectedTrue =
                op === "<" ? fn(84.5) :
                op === "<=" ? fn(85.0) :
                op === ">" ? fn(85.5) :
                op === ">=" ? fn(85.0) :
                op === "==" ? fn(85.0) :
                fn(84.5);
            expect(expectedTrue).toBe(1);
        }
    });

    it("coerces unannotated integer literals on the LHS across all comparison ops", async () => {
        const cmpOps = ["<", "<=", ">", ">=", "==", "!="] as const;
        for (const op of cmpOps) {
            const ast = mkBinopModule(
                op,
                { kind: "literal", value: 85 },
                { kind: "ident", name: "x" },
                { kind: "basic", name: "Bool" },
            );
            const checked = await check(ast);
            expect(checked.errors, `LHS op ${op} should type-check`).toEqual([]);
            expect(checked.ok).toBe(true);

            const compiled = compile(checked.module!, {
                backend: "typescript",
                typeInfo: checked.typeInfo,
            });
            expect(compiled.ok).toBe(true);
            if (!compiled.ok) throw new Error(`compile failed for LHS ${op}`);
            const { instance } = await WebAssembly.instantiate(
                compiled.wasm as unknown as BufferSource,
                {},
            );
            const fn = instance.exports.compute as (x: number) => number;
            const expectedTrue =
                op === "<" ? fn(90.5) :
                op === "<=" ? fn(85.0) :
                op === ">" ? fn(80.5) :
                op === ">=" ? fn(85.0) :
                op === "==" ? fn(85.0) :
                fn(90.5);
            expect(expectedTrue).toBe(1);
        }
    });

    it("coerces unannotated integer literals bidirectionally for +, -, *, / and runs accurately in WASM", async () => {
        const ast = {
            kind: "module",
            name: "float_arith_e2e",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    name: "evalExpr",
                    export: true,
                    params: [
                        { kind: "param", name: "disk_used_pct", type: { kind: "basic", name: "Float" } },
                    ],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Float" },
                    contracts: [],
                    body: [
                        // ((100 - disk_used_pct) * 2 + 10) / 4
                        {
                            kind: "binop",
                            op: "/",
                            left: {
                                kind: "binop",
                                op: "+",
                                left: {
                                    kind: "binop",
                                    op: "*",
                                    left: {
                                        kind: "binop",
                                        op: "-",
                                        left: { kind: "literal", value: 100 },
                                        right: { kind: "ident", name: "disk_used_pct" },
                                    },
                                    right: { kind: "literal", value: 2 },
                                },
                                right: { kind: "literal", value: 10 },
                            },
                            right: { kind: "literal", value: 4 },
                        },
                    ],
                },
                {
                    kind: "fn",
                    name: "main",
                    params: [],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        {
                            kind: "if",
                            condition: {
                                kind: "binop",
                                op: ">",
                                left: {
                                    kind: "call",
                                    fn: { kind: "ident", name: "evalExpr" },
                                    args: [{ kind: "literal", value: 85.5 }],
                                },
                                right: { kind: "literal", value: 9 },
                            },
                            then: [{ kind: "literal", value: 1 }],
                            else: [{ kind: "literal", value: 0 }],
                        },
                    ],
                },
            ],
        };

        const checked = await check(ast);
        expect(checked.errors).toEqual([]);
        expect(checked.ok).toBe(true);

        const compiled = compile(checked.module!, {
            backend: "typescript",
            typeInfo: checked.typeInfo,
        });
        expect(compiled.ok).toBe(true);
        if (!compiled.ok) throw new Error("compile failed");

        const { instance } = await WebAssembly.instantiate(
            compiled.wasm as unknown as BufferSource,
            {},
        );
        const evalExpr = instance.exports.evalExpr as (pct: number) => number;
        // ((100 - 85.5) * 2 + 10) / 4 = (14.5 * 2 + 10) / 4 = 39 / 4 = 9.75
        expect(evalExpr(85.5)).toBeCloseTo(9.75, 10);

        const ran = await runDirect(compiled.wasm);
        expect(ran.exitCode).toBe(0);
        expect(ran.returnValue).toBe(1);
    });

    it("still rejects Int variables mixed with Float in both directions", async () => {
        const rhsVarAst = mkBinopModule(
            "+",
            { kind: "ident", name: "x" },
            { kind: "ident", name: "n" },
            { kind: "basic", name: "Float" },
            [{ kind: "param", name: "n", type: { kind: "basic", name: "Int" } }],
        );
        const res1 = await check(rhsVarAst);
        expect(res1.ok).toBe(false);
        expect(res1.errors.some((e) => e.error === "type_mismatch")).toBe(true);

        const lhsVarAst = mkBinopModule(
            ">",
            { kind: "ident", name: "n" },
            { kind: "ident", name: "x" },
            { kind: "basic", name: "Bool" },
            [{ kind: "param", name: "n", type: { kind: "basic", name: "Int" } }],
        );
        const res2 = await check(lhsVarAst);
        expect(res2.ok).toBe(false);
        expect(res2.errors.some((e) => e.error === "type_mismatch")).toBe(true);
    });

    it("still rejects explicitly Int-annotated literals mixed with Float and Float modulo (%)", async () => {
        const annotatedLitAst = mkBinopModule(
            ">",
            { kind: "ident", name: "x" },
            { kind: "literal", value: 85, type: { kind: "basic", name: "Int" } },
            { kind: "basic", name: "Bool" },
        );
        const res1 = await check(annotatedLitAst);
        expect(res1.ok).toBe(false);
        expect(res1.errors.some((e) => e.error === "type_mismatch")).toBe(true);

        const modAst = mkBinopModule(
            "%",
            { kind: "ident", name: "x" },
            { kind: "literal", value: 2 },
            { kind: "basic", name: "Float" },
        );
        const res2 = await check(modAst);
        expect(res2.ok).toBe(false);
        expect(res2.errors.some((e) => e.error === "type_mismatch")).toBe(true);
    });

    it("records inferredLiteralTypes in typeCheck() side-table for coerced literals", () => {
        const mod: EdictModule = {
            kind: "module",
            id: "m-1",
            name: "side_table",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    id: "fn-1",
                    name: "checkPct",
                    params: [{ kind: "param", id: "p-1", name: "pct", type: { kind: "basic", name: "Float" } }],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Bool" },
                    contracts: [],
                    body: [
                        {
                            kind: "binop",
                            id: "bin-1",
                            op: ">",
                            left: { kind: "ident", id: "id-1", name: "pct" },
                            right: { kind: "literal", id: "lit-85", value: 85 },
                        },
                    ],
                },
            ],
        };

        const tc = typeCheck(mod);
        expect(tc.errors).toEqual([]);
        expect(tc.typeInfo.inferredLiteralTypes?.get("lit-85")).toEqual({
            kind: "basic",
            name: "Float",
        });
    });
});

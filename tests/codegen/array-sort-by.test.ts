// =============================================================================
// WASM-Native array_sortBy HOF Builtin Tests (p2-8 #1)
// =============================================================================

import { describe, it, expect } from "vitest";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import { runDirect } from "../../src/codegen/runner.js";
import type { EdictModule, Expression, FunctionDef, RecordDef, FieldInit } from "../../src/ast/nodes.js";
import type { TypeExpr } from "../../src/ast/types.js";

const INT: TypeExpr = { kind: "basic", name: "Int" };
const NAMED = (name: string): TypeExpr => ({ kind: "named", name });
const ARR = (element: TypeExpr): TypeExpr => ({ kind: "array", element });

function mkHelpers(prefix = "sb") {
    let seq = 0;
    const uid = () => `${prefix}-${++seq}`;
    const lit = (value: number | string | boolean): Expression => ({ kind: "literal", id: uid(), value });
    const id = (name: string): Expression => ({ kind: "ident", id: uid(), name });
    const bin = (op: any, left: Expression, right: Expression): Expression => ({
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
    const let_ = (name: string, type: TypeExpr, value: Expression): Expression => ({
        kind: "let",
        id: uid(),
        name,
        type,
        value,
    });
    const acc = (target: Expression, field: string): Expression => ({
        kind: "access",
        id: uid(),
        target,
        field,
    });
    const arr = (elementType: TypeExpr, ...elements: Expression[]): Expression => ({
        kind: "array",
        id: uid(),
        elementType,
        elements,
    });
    const lam = (params: [string, TypeExpr][], body: Expression[]): Expression => ({
        kind: "lambda",
        id: uid(),
        params: params.map(([name, type]) => ({ kind: "param", id: uid(), name, type })),
        body,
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
    const fn = (
        name: string,
        params: [string, TypeExpr][],
        returnType: TypeExpr,
        body: Expression[],
    ): FunctionDef => ({
        kind: "fn",
        id: `fn-${name}-${++seq}`,
        name,
        params: params.map(([p, type]) => ({ kind: "param", id: uid(), name: p, type })),
        effects: ["pure"],
        returnType,
        contracts: [],
        body,
    });
    const mod = (...definitions: EdictModule["definitions"]): EdictModule => ({
        kind: "module",
        id: `mod-${++seq}`,
        name: "sort_by_test",
        imports: [],
        definitions,
    });
    return { lit, id, bin, call, let_, acc, arr, lam, recDef, recExpr, fn, mod };
}

async function compileZeroImportsAndRun(mod: EdictModule) {
    const ck = await check(mod);
    expect(ck.ok, JSON.stringify(ck.errors)).toBe(true);
    const comp = compile(ck.module!, { typeInfo: ck.typeInfo });
    expect(comp.ok, !comp.ok ? JSON.stringify(comp.errors) : "").toBe(true);
    if (!comp.ok) throw new Error("compile failed");

    // Verify 0 host imports!
    const wasmMod = new WebAssembly.Module(comp.wasm as BufferSource);
    expect(WebAssembly.Module.imports(wasmMod)).toEqual([]);

    return runDirect(comp.wasm, "main");
}

describe("WASM-native array_sortBy HOF builtin (0 host imports)", () => {
    it("sorts Array<Int> descending without mutating the original array", async () => {
        const h = mkHelpers("int_desc");
        const mod = h.mod(
            h.fn("main", [], INT, [
                h.let_("orig", ARR(INT), h.arr(INT, h.lit(3), h.lit(9), h.lit(1), h.lit(5), h.lit(7))),
                h.let_(
                    "sorted",
                    ARR(INT),
                    h.call(
                        "array_sortBy",
                        h.id("orig"),
                        h.lam([["a", INT], ["b", INT]], [h.bin("-", h.id("b"), h.id("a"))]),
                    ),
                ),
                // Pack sorted [9, 7, 5, 3, 1] and original[0] (= 3) into a single checksum:
                // 9*100000 + 7*10000 + 5*1000 + 3*100 + 1*10 + orig[0] = 975313
                h.bin(
                    "+",
                    h.bin(
                        "+",
                        h.bin(
                            "+",
                            h.bin("*", h.call("array_get", h.id("sorted"), h.lit(0)), h.lit(100000)),
                            h.bin("*", h.call("array_get", h.id("sorted"), h.lit(1)), h.lit(10000)),
                        ),
                        h.bin(
                            "+",
                            h.bin("*", h.call("array_get", h.id("sorted"), h.lit(2)), h.lit(1000)),
                            h.bin("*", h.call("array_get", h.id("sorted"), h.lit(3)), h.lit(100)),
                        ),
                    ),
                    h.bin(
                        "+",
                        h.bin("*", h.call("array_get", h.id("sorted"), h.lit(4)), h.lit(10)),
                        h.call("array_get", h.id("orig"), h.lit(0)),
                    ),
                ),
            ]),
        );

        const res = await compileZeroImportsAndRun(mod);
        expect(res.exitCode).toBe(0);
        expect(res.returnValue).toBe(975313);
    });

    it("sorts Array<Record> by numeric field with deterministic stability on ties and zero host imports", async () => {
        const h = mkHelpers("rec_sort");
        const TTask = NAMED("Task");
        const mod = h.mod(
            h.recDef("Task", [
                ["id", INT],
                ["priority", INT],
            ]),
            h.fn("task_id", [["t", TTask]], INT, [h.acc(h.id("t"), "id")]),
            h.fn("main", [], INT, [
                h.let_(
                    "tasks",
                    ARR(TTask),
                    h.arr(
                        TTask,
                        h.recExpr("Task", { id: h.lit(1), priority: h.lit(20) }),
                        h.recExpr("Task", { id: h.lit(2), priority: h.lit(10) }),
                        h.recExpr("Task", { id: h.lit(3), priority: h.lit(20) }),
                        h.recExpr("Task", { id: h.lit(4), priority: h.lit(5) }),
                        h.recExpr("Task", { id: h.lit(5), priority: h.lit(10) }),
                    ),
                ),
                h.let_(
                    "sorted",
                    ARR(TTask),
                    h.call(
                        "array_sortBy",
                        h.id("tasks"),
                        h.lam(
                            [["a", TTask], ["b", TTask]],
                            [h.bin("-", h.acc(h.id("a"), "priority"), h.acc(h.id("b"), "priority"))],
                        ),
                    ),
                ),
                // Expected stable ascending order of IDs:
                // priority 5 -> id 4
                // priority 10 -> id 2, then id 5 (stability!)
                // priority 20 -> id 1, then id 3 (stability!)
                // Plus original tasks[0].id (= 1) to verify original array is unmutated!
                // Encoded as: 4*100000 + 2*10000 + 5*1000 + 1*100 + 3*10 + 1 = 425131
                h.bin(
                    "+",
                    h.bin(
                        "+",
                        h.bin(
                            "+",
                            h.bin("*", h.call("task_id", h.call("array_get", h.id("sorted"), h.lit(0))), h.lit(100000)),
                            h.bin("*", h.call("task_id", h.call("array_get", h.id("sorted"), h.lit(1))), h.lit(10000)),
                        ),
                        h.bin(
                            "+",
                            h.bin("*", h.call("task_id", h.call("array_get", h.id("sorted"), h.lit(2))), h.lit(1000)),
                            h.bin("*", h.call("task_id", h.call("array_get", h.id("sorted"), h.lit(3))), h.lit(100)),
                        ),
                    ),
                    h.bin(
                        "+",
                        h.bin("*", h.call("task_id", h.call("array_get", h.id("sorted"), h.lit(4))), h.lit(10)),
                        h.call("task_id", h.call("array_get", h.id("tasks"), h.lit(0))),
                    ),
                ),
            ]),
        );

        const res = await compileZeroImportsAndRun(mod);
        expect(res.exitCode).toBe(0);
        expect(res.returnValue).toBe(425131);
    });

    it("supports closures capturing outer variables in array_sortBy comparator", async () => {
        const h = mkHelpers("closure");
        const mod = h.mod(
            h.fn("main", [], INT, [
                h.let_("dir", INT, h.lit(-1)), // descending via captured multiplier
                h.let_("nums", ARR(INT), h.arr(INT, h.lit(4), h.lit(1), h.lit(8), h.lit(2))),
                h.let_(
                    "sorted",
                    ARR(INT),
                    h.call(
                        "array_sortBy",
                        h.id("nums"),
                        h.lam(
                            [["a", INT], ["b", INT]],
                            [h.bin("*", h.bin("-", h.id("a"), h.id("b")), h.id("dir"))],
                        ),
                    ),
                ),
                // [8, 4, 2, 1] -> 8421
                h.bin(
                    "+",
                    h.bin(
                        "+",
                        h.bin("*", h.call("array_get", h.id("sorted"), h.lit(0)), h.lit(1000)),
                        h.bin("*", h.call("array_get", h.id("sorted"), h.lit(1)), h.lit(100)),
                    ),
                    h.bin(
                        "+",
                        h.bin("*", h.call("array_get", h.id("sorted"), h.lit(2)), h.lit(10)),
                        h.call("array_get", h.id("sorted"), h.lit(3)),
                    ),
                ),
            ]),
        );

        const res = await compileZeroImportsAndRun(mod);
        expect(res.exitCode).toBe(0);
        expect(res.returnValue).toBe(8421);
    });

    it("handles empty and single-element arrays cleanly with zero host imports", async () => {
        const h = mkHelpers("edge");
        const mod = h.mod(
            h.fn("main", [], INT, [
                h.let_(
                    "empty",
                    ARR(INT),
                    h.call(
                        "array_sortBy",
                        h.arr(INT),
                        h.lam([["a", INT], ["b", INT]], [h.bin("-", h.id("a"), h.id("b"))]),
                    ),
                ),
                h.let_(
                    "single",
                    ARR(INT),
                    h.call(
                        "array_sortBy",
                        h.arr(INT, h.lit(42)),
                        h.lam([["a", INT], ["b", INT]], [h.bin("-", h.id("b"), h.id("a"))]),
                    ),
                ),
                h.bin(
                    "+",
                    h.bin("*", h.call("array_length", h.id("empty")), h.lit(100)),
                    h.call("array_get", h.id("single"), h.lit(0)),
                ),
            ]),
        );

        const res = await compileZeroImportsAndRun(mod);
        expect(res.exitCode).toBe(0);
        expect(res.returnValue).toBe(42);
    });
});

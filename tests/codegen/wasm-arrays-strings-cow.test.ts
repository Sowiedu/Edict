// =============================================================================
// WASM-Native Arrays, Strings, COW Uniqueness Reuse, and 1M-Item Scale Tests
// =============================================================================

import { describe, it, expect } from "vitest";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import { findUniqueTcoParams } from "../../src/codegen/ownership.js";
import { lowerModule } from "../../src/ir/lower.js";
import { runDirect } from "../../src/codegen/runner.js";
import { wasmInstantiate } from "../../src/codegen/wasm-interpreter.js";
import { createHostImports } from "../../src/builtins/registry.js";
import { NodeHostAdapter } from "../../src/codegen/node-host-adapter.js";
import type { RuntimeState } from "../../src/builtins/host-helpers.js";

const I = { kind: "basic", name: "Int" } as const;
const S = { kind: "basic", name: "String" } as const;
const A = { kind: "array", element: I } as const;

function makeHelpers() {
    let n = 0;
    const nid = () => `c${n++}`;
    const id = (name: string) => ({ kind: "ident", id: nid(), name });
    const lit = (value: unknown) => ({ kind: "literal", id: nid(), value });
    const bin = (op: string, left: unknown, right: unknown) => ({ kind: "binop", id: nid(), op, left, right });
    const call = (f: string, ...args: unknown[]) => ({ kind: "call", id: nid(), fn: id(f), args });
    const iff = (condition: unknown, t: unknown[], e: unknown[]) => ({ kind: "if", id: nid(), condition, then: t, else: e });
    const let_ = (name: string, type: unknown, value: unknown) => ({ kind: "let", id: nid(), name, type, value });
    const arr = (...elements: unknown[]) => ({ kind: "array", id: nid(), elements });
    const fn = (name: string, params: [string, unknown][], returnType: unknown, body: unknown[]) => ({
        kind: "fn",
        id: nid(),
        name,
        params: params.map(([p, type]) => ({ kind: "param", id: nid(), name: p, type })),
        effects: ["pure"],
        returnType,
        contracts: [],
        body,
    });
    const mod = (...definitions: unknown[]) => ({
        kind: "module",
        id: nid(),
        name: "cow_test",
        imports: [],
        definitions,
    });
    return { id, lit, bin, call, iff, let_, arr, fn, mod };
}

async function compileAndExec(ast: unknown) {
    const ck = await check(ast);
    expect(ck.ok, JSON.stringify(ck.errors)).toBe(true);
    // Verify default (self-hosted Stage 2) backend
    const comp = compile(ck.module!, { typeInfo: ck.typeInfo });
    expect(comp.ok).toBe(true);
    if (!comp.ok) throw new Error("compile failed");
    const res = await runDirect(comp.wasm, "main");
    expect(res.exitCode, res.error).toBe(0);

    // Verify Stage 0 TypeScript backend produces identical runtime results
    const tsComp = compile(ck.module!, { typeInfo: ck.typeInfo, backend: "typescript" });
    expect(tsComp.ok).toBe(true);
    if (!tsComp.ok) throw new Error("ts compile failed");
    const tsRes = await runDirect(tsComp.wasm, "main");
    expect(tsRes.exitCode, tsRes.error).toBe(0);
    expect(tsRes.returnValue).toBe(res.returnValue);
    return { wasm: comp.wasm, res };
}

describe("WASM-Native Arrays & Strings with COW Linear Reuse", () => {
    it("preserves caller immutability when TCO loop pushes onto a caller-owned array", async () => {
        const h = makeHelpers();
        const ast = h.mod(
            h.fn("grow", [["i", I], ["a", A]], A, [
                h.iff(
                    h.bin("<=", h.id("i"), h.lit(0)),
                    [h.id("a")],
                    [h.call("grow", h.bin("-", h.id("i"), h.lit(1)), h.call("array_push", h.id("a"), h.id("i")))],
                ),
            ]),
            h.fn("main", [], I, [
                h.let_("orig", A, h.arr(h.lit(10), h.lit(20))),
                h.let_("grown", A, h.call("grow", h.lit(100), h.id("orig"))),
                // orig must still have length 2 and elements [10, 20]; grown has length 102 and last element 1
                h.bin("+",
                    h.bin("*", h.call("array_length", h.id("orig")), h.lit(10000)),
                    h.bin("+",
                        h.bin("*", h.call("array_length", h.id("grown")), h.lit(10)),
                        h.call("array_get", h.id("grown"), h.lit(101)),
                    ),
                ),
            ]),
        );

        const { res } = await compileAndExec(ast);
        // 2 * 10000 + 102 * 10 + 1 = 21021
        expect(res.returnValue).toBe(21021);
    });

    it("preserves branching immutability for array_push, array_set, and array_pop", async () => {
        const h = makeHelpers();
        const ast = h.mod(
            h.fn("main", [], I, [
                h.let_("a", A, h.arr(h.lit(1), h.lit(2), h.lit(3))),
                h.let_("b", A, h.call("array_push", h.id("a"), h.lit(4))),
                h.let_("c", A, h.call("array_push", h.id("a"), h.lit(5))),
                h.let_("d", A, h.call("array_set", h.id("b"), h.lit(1), h.lit(99))),
                h.let_("e", A, h.call("array_pop", h.id("c"))),
                // a[1]=2, b[3]=4, c[3]=5, d[1]=99, e.len=3, a.len=3
                h.bin("+",
                    h.call("array_get", h.id("a"), h.lit(1)),
                    h.bin("+",
                        h.call("array_get", h.id("b"), h.lit(3)),
                        h.bin("+",
                            h.call("array_get", h.id("c"), h.lit(3)),
                            h.bin("+",
                                h.call("array_get", h.id("d"), h.lit(1)),
                                h.bin("+", h.call("array_length", h.id("e")), h.call("array_length", h.id("a"))),
                            ),
                        ),
                    ),
                ),
            ]),
        );

        const { res } = await compileAndExec(ast);
        // 2 + 4 + 5 + 99 + 3 + 3 = 116
        expect(res.returnValue).toBe(116);
    });

    it("preserves caller immutability when TCO loop appends to a caller-owned string", async () => {
        const h = makeHelpers();
        const ast = h.mod(
            h.fn("rep", [["i", I], ["s", S]], S, [
                h.iff(
                    h.bin("<=", h.id("i"), h.lit(0)),
                    [h.id("s")],
                    [h.call("rep", h.bin("-", h.id("i"), h.lit(1)), h.bin("+", h.id("s"), h.lit("x")))],
                ),
            ]),
            h.fn("main", [], I, [
                h.let_("orig", S, h.bin("+", h.lit("a"), h.lit("b"))),
                h.let_("grown", S, h.call("rep", h.lit(500), h.id("orig"))),
                // orig must still have length 2, grown length 502
                h.bin("+",
                    h.bin("*", h.call("string_length", h.id("orig")), h.lit(1000)),
                    h.call("string_length", h.id("grown")),
                ),
            ]),
        );

        const { res } = await compileAndExec(ast);
        expect(res.returnValue).toBe(2502);
    });

    it("supports TCO array_set and array_pop COW loops without mutating caller array", async () => {
        const h = makeHelpers();
        const ast = h.mod(
            h.fn("fill", [["i", I], ["a", A]], A, [
                h.iff(
                    h.bin("<", h.id("i"), h.lit(0)),
                    [h.id("a")],
                    [h.call("fill", h.bin("-", h.id("i"), h.lit(1)), h.call("array_set", h.id("a"), h.id("i"), h.bin("*", h.id("i"), h.lit(10))))],
                ),
            ]),
            h.fn("popN", [["n", I], ["a", A]], A, [
                h.iff(
                    h.bin("<=", h.id("n"), h.lit(0)),
                    [h.id("a")],
                    [h.call("popN", h.bin("-", h.id("n"), h.lit(1)), h.call("array_pop", h.id("a")))],
                ),
            ]),
            h.fn("main", [], I, [
                h.let_("orig", A, h.arr(h.lit(1), h.lit(2), h.lit(3), h.lit(4))),
                h.let_("filled", A, h.call("fill", h.lit(3), h.id("orig"))),
                h.let_("popped", A, h.call("popN", h.lit(2), h.id("filled"))),
                // orig[3] = 4, filled[3] = 30, popped.len = 2, popped[1] = 10
                h.bin("+",
                    h.call("array_get", h.id("orig"), h.lit(3)),
                    h.bin("+",
                        h.call("array_get", h.id("filled"), h.lit(3)),
                        h.bin("+",
                            h.call("array_length", h.id("popped")),
                            h.call("array_get", h.id("popped"), h.lit(1)),
                        ),
                    ),
                ),
            ]),
        );

        const { res } = await compileAndExec(ast);
        // 4 + 30 + 2 + 10 = 46
        expect(res.returnValue).toBe(46);
    });

    it("builds a 1,000,000-element array without OOM inside the default 16 MB heap", async () => {
        const h = makeHelpers();
        const ast = h.mod(
            h.fn("build", [["i", I], ["a", A]], A, [
                h.iff(
                    h.bin("<=", h.id("i"), h.lit(0)),
                    [h.id("a")],
                    [h.call("build", h.bin("-", h.id("i"), h.lit(1)), h.call("array_push", h.id("a"), h.id("i")))],
                ),
            ]),
            h.fn("main", [], I, [
                h.let_("big", A, h.call("build", h.lit(1_000_000), h.arr())),
                h.bin("+",
                    h.call("array_length", h.id("big")),
                    h.call("array_get", h.id("big"), h.lit(999_999)),
                ),
            ]),
        );

        const { res } = await compileAndExec(ast);
        // length = 1_000_000, last pushed item = 1
        expect(res.returnValue).toBe(1_000_001);
    }, 15_000);

    it("builds a 1,000,000-char string without OOM inside the default 16 MB heap", async () => {
        const h = makeHelpers();
        const ast = h.mod(
            h.fn("buildStr", [["i", I], ["s", S]], S, [
                h.iff(
                    h.bin("<=", h.id("i"), h.lit(0)),
                    [h.id("s")],
                    [h.call("buildStr", h.bin("-", h.id("i"), h.lit(1)), h.bin("+", h.id("s"), h.lit("x")))],
                ),
            ]),
            h.fn("main", [], I, [
                h.call("string_length", h.call("buildStr", h.lit(1_000_000), h.lit(""))),
            ]),
        );

        const { res } = await compileAndExec(ast);
        expect(res.returnValue).toBe(1_000_000);
    }, 15_000);

    it("computes exact UTF-16 string_length for ASCII, 2-byte, 3-byte, and 4-byte emoji UTF-8", async () => {
        const h = makeHelpers();
        const ast = h.mod(
            h.fn("main", [], I, [
                // "" (0) + "hello" (5) + "café" (4) + "日本語" (3) + "🚀" (2) + "a🚀b" (4) = 18
                h.bin("+",
                    h.call("string_length", h.lit("")),
                    h.bin("+",
                        h.call("string_length", h.lit("hello")),
                        h.bin("+",
                            h.call("string_length", h.lit("café")),
                            h.bin("+",
                                h.call("string_length", h.lit("日本語")),
                                h.bin("+",
                                    h.call("string_length", h.lit("🚀")),
                                    h.call("string_length", h.lit("a🚀b")),
                                ),
                            ),
                        ),
                    ),
                ),
            ]),
        );

        const { res } = await compileAndExec(ast);
        expect(res.returnValue).toBe(18);
    });

    it("executes WASM-native array & string ops (including memory.copy) in pure-JS wasm-interpreter", async () => {
        const h = makeHelpers();
        const ast = h.mod(
            h.fn("main", [], I, [
                h.let_("a", A, h.call("array_concat", h.arr(h.lit(1), h.lit(2)), h.arr(h.lit(3), h.lit(4)))),
                h.let_("r", A, h.call("array_reverse", h.id("a"))),
                h.let_("sl", A, h.call("array_slice", h.id("r"), h.lit(1), h.lit(3))),
                h.let_("s", S, h.bin("+", h.lit("hi "), h.lit("there"))),
                // sl = [3, 2], sl[0]=3, s.len=8
                h.bin("+", h.call("array_get", h.id("sl"), h.lit(0)), h.call("string_length", h.id("s"))),
            ]),
        );

        const { wasm, res } = await compileAndExec(ast);
        expect(res.returnValue).toBe(11);

        // Also run the exact same WASM binary through the pure-JS interpreter
        const state: RuntimeState = { outputParts: [], instance: null };
        const interp = wasmInstantiate(wasm, createHostImports(state, new NodeHostAdapter()));
        state.instance = interp.instance;
        expect((interp.instance.exports.main as () => number)()).toBe(11);
    });

    it("ownership analysis soundly approves linear match/block/tuple/record/interp uses and rejects aliased or captured params", async () => {
        const h = makeHelpers();
        // Safe function using match, block, let, tuple, array, string_interp without aliasing `acc`
        const safeMod = {
            kind: "module",
            id: "own-mod",
            name: "own_test",
            imports: [],
            definitions: [
                {
                    kind: "record",
                    id: "own-rec",
                    name: "Box",
                    fields: [{ kind: "field", id: "own-rf", name: "v", type: I }],
                },
                {
                    kind: "fn",
                    id: "own-f1",
                    name: "safeLoop",
                    params: [
                        { kind: "param", id: "own-p1", name: "n", type: I },
                        { kind: "param", id: "own-p2", name: "acc", type: A },
                    ],
                    effects: ["pure"],
                    returnType: A,
                    contracts: [],
                    body: [
                        {
                            kind: "let",
                            id: "own-l1",
                            name: "tmp",
                            type: I,
                            value: {
                                kind: "block",
                                id: "own-b1",
                                body: [
                                    { kind: "let", id: "own-l2", name: "bx", type: { kind: "named", name: "Box" }, value: { kind: "record_expr", id: "own-re1", name: "Box", fields: [{ kind: "field_init", name: "v", value: h.call("array_length", h.id("acc")) }] } },
                                    { kind: "let", id: "own-l3", name: "tp", type: { kind: "tuple", elements: [I, S] }, value: { kind: "tuple_expr", id: "own-tp1", elements: [h.lit(1), { kind: "string_interp", id: "own-si1", parts: [h.lit("len="), h.id("n")] }] } },
                                    { kind: "access", id: "own-ac1", target: h.id("bx"), field: "v" },
                                ],
                            },
                        },
                        {
                            kind: "match",
                            id: "own-m1",
                            target: h.id("n"),
                            arms: [
                                { kind: "arm", id: "own-a1", pattern: { kind: "literal_pattern", value: 0 }, body: [h.id("acc")] },
                                {
                                    kind: "arm",
                                    id: "own-a2",
                                    pattern: { kind: "wildcard" },
                                    body: [
                                        h.call("safeLoop", h.bin("-", h.id("n"), h.lit(1)), h.call("array_push", h.id("acc"), h.id("tmp"))),
                                    ],
                                },
                            ],
                        },
                    ],
                },
                // Unsafe function: aliases `acc` in a let binding and in a later arg after mutation slot
                {
                    kind: "fn",
                    id: "own-f2",
                    name: "unsafeAlias",
                    params: [
                        { kind: "param", id: "own-p3", name: "acc", type: A },
                        { kind: "param", id: "own-p4", name: "n", type: I },
                    ],
                    effects: ["pure"],
                    returnType: A,
                    contracts: [],
                    body: [
                        h.iff(
                            h.bin("<=", h.id("n"), h.lit(0)),
                            [h.id("acc")],
                            [
                                h.call(
                                    "unsafeAlias",
                                    h.call("array_push", h.id("acc"), h.id("n")),
                                    h.call("array_length", h.id("acc")),
                                ),
                            ],
                        ),
                    ],
                },
                // Unsafe function: captures `acc` in a lambda
                {
                    kind: "fn",
                    id: "own-f3",
                    name: "unsafeCapture",
                    params: [
                        { kind: "param", id: "own-p5", name: "n", type: I },
                        { kind: "param", id: "own-p6", name: "acc", type: A },
                    ],
                    effects: ["pure"],
                    returnType: A,
                    contracts: [],
                    body: [
                        {
                            kind: "let",
                            id: "own-lcap",
                            name: "f",
                            type: { kind: "fn_type", params: [I], effects: ["pure"], returnType: I },
                            value: {
                                kind: "lambda",
                                id: "own-lam1",
                                params: [{ kind: "param", id: "own-lp1", name: "x", type: I }],
                                body: [h.bin("+", h.id("x"), h.call("array_length", h.id("acc")))],
                            },
                        },
                        h.iff(
                            h.bin("<=", h.id("n"), h.lit(0)),
                            [h.id("acc")],
                            [h.call("unsafeCapture", h.bin("-", h.id("n"), h.lit(1)), h.call("array_push", h.id("acc"), h.id("n")))],
                        ),
                    ],
                },
            ],
        };

        const ck = await check(safeMod);
        expect(ck.ok, JSON.stringify(ck.errors)).toBe(true);
        const ir = lowerModule(ck.module!, ck.typeInfo!);
        const safeFn = ir.functions.find(f => f.name === "safeLoop")!;
        const aliasFn = ir.functions.find(f => f.name === "unsafeAlias")!;
        const capFn = ir.functions.find(f => f.name === "unsafeCapture")!;

        expect(findUniqueTcoParams(safeFn).has(1)).toBe(true);
        expect(findUniqueTcoParams(aliasFn).has(0)).toBe(false);
        expect(findUniqueTcoParams(capFn).has(1)).toBe(false);
    });
});

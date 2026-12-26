// =============================================================================
// Proof-Guided Bounds-Check & Div-Zero Elimination Tests
// =============================================================================

import { describe, it, expect } from "vitest";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import { runDirect } from "../../src/codegen/runner.js";
import { analyzeProvenSafeChecks } from "../../src/contracts/proven-safe.js";

const I = { kind: "basic", name: "Int" } as const;
const B = { kind: "basic", name: "Bool" } as const;
const A = { kind: "array", element: I } as const;

function makeHelpers() {
    let n = 0;
    const nid = (prefix = "n") => `${prefix}_${n++}`;
    const id = (name: string) => ({ kind: "ident", id: nid("id"), name });
    const lit = (value: unknown) => ({ kind: "literal", id: nid("lit"), value });
    const bin = (op: string, left: unknown, right: unknown, customId?: string) => ({
        kind: "binop",
        id: customId ?? nid("bin"),
        op,
        left,
        right,
    });
    const un = (op: string, operand: unknown) => ({ kind: "unop", id: nid("un"), op, operand });
    const call = (f: string, args: unknown[], customId?: string) => ({
        kind: "call",
        id: customId ?? nid("call"),
        fn: id(f),
        args,
    });
    const iff = (condition: unknown, t: unknown[], e?: unknown[]) => ({
        kind: "if",
        id: nid("if"),
        condition,
        then: t,
        ...(e ? { else: e } : {}),
    });
    const let_ = (name: string, type: unknown, value: unknown) => ({
        kind: "let",
        id: nid("let"),
        name,
        type,
        value,
    });
    const arr = (...elements: unknown[]) => ({ kind: "array", id: nid("arr"), elements });
    const pre = (condition: unknown) => ({ kind: "pre", id: nid("pre"), condition });
    const fn = (
        name: string,
        params: [string, unknown][],
        returnType: unknown,
        body: unknown[],
        contracts: unknown[] = [],
        exported = false,
    ) => ({
        kind: "fn",
        id: nid("fn"),
        name,
        params: params.map(([p, type]) => ({ kind: "param", id: nid("p"), name: p, type })),
        effects: ["pure"],
        returnType,
        contracts,
        ...(exported ? { export: true } : {}),
        body,
    });
    const mod = (...definitions: unknown[]) => ({
        kind: "module",
        id: nid("mod"),
        name: "bce_test",
        imports: [],
        definitions,
    });
    return { id, lit, bin, un, call, iff, let_, arr, pre, fn, mod };
}

describe("Proof-Guided Bounds-Check & Div-Zero Elimination", () => {
    it("eliminates bounds check for array_get proven safe by precondition (0 <= idx && idx < array_length(arr))", async () => {
        const h = makeHelpers();
        const getId = "call_array_get_pre";

        const ast = h.mod(
            h.fn(
                "safeGet",
                [["arr", A], ["idx", I]],
                I,
                [h.call("array_get", [h.id("arr"), h.id("idx")], getId)],
                [
                    h.pre(
                        h.bin(
                            "and",
                            h.bin("<=", h.lit(0), h.id("idx")),
                            h.bin("<", h.id("idx"), h.call("array_length", [h.id("arr")])),
                        ),
                    ),
                ],
            ),
            h.fn("main", [], I, [
                h.let_("a", A, h.arr(h.lit(11), h.lit(22), h.lit(33), h.lit(44))),
                h.bin(
                    "+",
                    h.call("safeGet", [h.id("a"), h.lit(0)]),
                    h.bin(
                        "+",
                        h.call("safeGet", [h.id("a"), h.lit(2)]),
                        h.call("safeGet", [h.id("a"), h.lit(3)]),
                    ),
                ),
            ]),
        );

        const ck = await check(ast);
        expect(ck.ok, JSON.stringify(ck.errors)).toBe(true);

        const report = analyzeProvenSafeChecks(ck.module!);
        expect(report.provenArrayGetIds.has(getId)).toBe(true);
        expect(report.totalChecked).toBe(1);

        const comp = compile(ck.module!, {
            typeInfo: ck.typeInfo,
            emitWat: true,
            provenSafeNodes: report.provenArrayGetIds,
        });
        expect(comp.ok).toBe(true);
        if (!comp.ok) throw new Error("compile failed");

        // Zero calls to $array_get AND helper function completely tree-shaken!
        expect(comp.wat).not.toContain("call $array_get");
        expect(comp.wat).not.toContain("(func $array_get");
        expect(comp.wat).toContain("i32.load offset=4");

        const res = await runDirect(comp.wasm, "main");
        expect(res.exitCode, res.error).toBe(0);
        // 11 + 33 + 44 = 88
        expect(res.returnValue).toBe(88);
    });

    it("eliminates bounds check for array_get proven safe by if-guard", async () => {
        const h = makeHelpers();
        const getThenId = "call_array_get_if_then";
        const getElseId = "call_array_get_if_else";

        const ast = h.mod(
            h.fn("guardedGet", [["arr", A], ["idx", I]], I, [
                h.iff(
                    h.bin(
                        "and",
                        h.bin(">=", h.id("idx"), h.lit(0)),
                        h.bin("<", h.id("idx"), h.call("array_length", [h.id("arr")])),
                    ),
                    [h.call("array_get", [h.id("arr"), h.id("idx")], getThenId)],
                    [h.lit(-1)],
                ),
            ]),
            h.fn("earlyExitGet", [["arr", A], ["idx", I]], I, [
                h.iff(
                    h.bin(
                        "or",
                        h.bin("<", h.id("idx"), h.lit(0)),
                        h.bin(">=", h.id("idx"), h.call("array_length", [h.id("arr")])),
                    ),
                    [h.lit(-1)],
                    [h.call("array_get", [h.id("arr"), h.id("idx")], getElseId)],
                ),
            ]),
            h.fn("main", [], I, [
                h.let_("a", A, h.arr(h.lit(10), h.lit(20), h.lit(30))),
                // guardedGet(a, 1)=20, guardedGet(a, 5)=-1, guardedGet(a, -1)=-1
                // earlyExitGet(a, 2)=30, earlyExitGet(a, 3)=-1
                h.bin(
                    "+",
                    h.bin("+", h.call("guardedGet", [h.id("a"), h.lit(1)]), h.call("guardedGet", [h.id("a"), h.lit(5)])),
                    h.bin(
                        "+",
                        h.call("guardedGet", [h.id("a"), h.lit(-1)]),
                        h.bin("+", h.call("earlyExitGet", [h.id("a"), h.lit(2)]), h.call("earlyExitGet", [h.id("a"), h.lit(3)])),
                    ),
                ),
            ]),
        );

        const ck = await check(ast);
        expect(ck.ok, JSON.stringify(ck.errors)).toBe(true);

        const report = analyzeProvenSafeChecks(ck.module!);
        expect(report.provenArrayGetIds.has(getThenId)).toBe(true);
        expect(report.provenArrayGetIds.has(getElseId)).toBe(true);
        expect(report.totalChecked).toBe(2);

        const comp = compile(ck.module!, {
            typeInfo: ck.typeInfo,
            emitWat: true,
            provenSafeNodes: report.provenArrayGetIds,
        });
        expect(comp.ok).toBe(true);
        if (!comp.ok) throw new Error("compile failed");

        expect(comp.wat).not.toContain("call $array_get");
        expect(comp.wat).not.toContain("(func $array_get");
        expect(comp.wat).toContain("i32.load offset=4");

        const res = await runDirect(comp.wasm, "main");
        expect(res.exitCode, res.error).toBe(0);
        // 20 + (-1) + (-1) + 30 + (-1) = 47
        expect(res.returnValue).toBe(47);
    });

    it("eliminates bounds check on constant-size array literals with bounded indices", async () => {
        const h = makeHelpers();
        const getBoundId = "call_get_const_arr_bounded";
        const getInlineLitId = "call_get_inline_lit";
        const getOobLitId = "call_get_inline_oob";

        const ast = h.mod(
            h.fn("lookup", [["idx", I]], I, [
                h.let_("table", A, h.arr(h.lit(100), h.lit(200), h.lit(300))),
                h.iff(
                    h.bin("and", h.bin(">=", h.id("idx"), h.lit(0)), h.bin("<", h.id("idx"), h.lit(3))),
                    [h.call("array_get", [h.id("table"), h.id("idx")], getBoundId)],
                    [h.lit(-1)],
                ),
            ]),
            h.fn("main", [], I, [
                h.bin(
                    "+",
                    h.call("lookup", [h.lit(2)]),
                    h.bin(
                        "+",
                        h.call("array_get", [h.arr(h.lit(5), h.lit(6), h.lit(7)), h.lit(1)], getInlineLitId),
                        h.call("array_get", [h.arr(h.lit(5), h.lit(6), h.lit(7)), h.lit(3)], getOobLitId),
                    ),
                ),
            ]),
        );

        const ck = await check(ast);
        expect(ck.ok, JSON.stringify(ck.errors)).toBe(true);

        const report = analyzeProvenSafeChecks(ck.module!);
        expect(report.provenArrayGetIds.has(getBoundId)).toBe(true);
        expect(report.provenArrayGetIds.has(getInlineLitId)).toBe(true);
        // Out-of-bounds constant index (3 on length-3 literal) MUST NOT be proven safe!
        expect(report.provenArrayGetIds.has(getOobLitId)).toBe(false);
        expect(report.totalChecked).toBe(3);

        const comp = compile(ck.module!, {
            typeInfo: ck.typeInfo,
            emitWat: true,
            provenSafeNodes: report.provenArrayGetIds,
        });
        expect(comp.ok).toBe(true);
        if (!comp.ok) throw new Error("compile failed");

        // Inlined loads present for proven calls, while $array_get remains for the OOB call
        expect(comp.wat).toContain("i32.load offset=4");
        expect(comp.wat).toContain("call $array_get");

        const res = await runDirect(comp.wasm, "main");
        expect(res.exitCode, res.error).toBe(0);
        // 300 + 6 + 0 (safe OOB fallback) = 306
        expect(res.returnValue).toBe(306);
    });

    it("preserves bounds checks for unproven, off-by-one, shadowed, and negative-mod array_get calls", async () => {
        const h = makeHelpers();
        const unguardedId = "call_unguarded";
        const offByOneId = "call_off_by_one";
        const missingLowerId = "call_missing_lower";
        const shadowedId = "call_shadowed";
        const negModId = "call_neg_mod";
        const eagerAndId = "call_eager_and";

        const ast = h.mod(
            h.fn("unguarded", [["arr", A], ["idx", I]], I, [
                h.call("array_get", [h.id("arr"), h.id("idx")], unguardedId),
            ]),
            h.fn(
                "offByOne",
                [["arr", A], ["idx", I]],
                I,
                [h.call("array_get", [h.id("arr"), h.id("idx")], offByOneId)],
                [
                    h.pre(
                        h.bin(
                            "and",
                            h.bin("<=", h.lit(0), h.id("idx")),
                            // Bug: <= instead of < allows idx == array_length(arr)
                            h.bin("<=", h.id("idx"), h.call("array_length", [h.id("arr")])),
                        ),
                    ),
                ],
            ),
            h.fn(
                "missingLower",
                [["arr", A], ["idx", I]],
                I,
                [h.call("array_get", [h.id("arr"), h.id("idx")], missingLowerId)],
                [h.pre(h.bin("<", h.id("idx"), h.call("array_length", [h.id("arr")])))],
            ),
            h.fn(
                "shadowed",
                [["arr", A], ["idx", I]],
                I,
                [
                    // Shadows safe param `idx` with -1 — SSA must prevent unsound proof!
                    h.let_("idx", I, h.lit(-1)),
                    h.call("array_get", [h.id("arr"), h.id("idx")], shadowedId),
                ],
                [
                    h.pre(
                        h.bin(
                            "and",
                            h.bin("<=", h.lit(0), h.id("idx")),
                            h.bin("<", h.id("idx"), h.call("array_length", [h.id("arr")])),
                        ),
                    ),
                ],
            ),
            h.fn("negMod", [["idx", I]], I, [
                h.let_("a", A, h.arr(h.lit(1), h.lit(2), h.lit(3))),
                // Soundness: -1 % 3 == -1 in WASM i32.rem_s, so idx % 3 is NOT proven >= 0!
                h.call("array_get", [h.id("a"), h.bin("%", h.id("idx"), h.lit(3))], negModId),
            ]),
            h.fn("wrongOr", [["arr", A], ["idx", I]], B, [
                // Soundness: `or` evaluates RHS when LHS is FALSE (i.e. when idx is OUT of bounds!),
                // so `idx >= 0 && idx < len || array_get(arr, idx) == 10` MUST NOT erase the bounds check!
                h.bin(
                    "or",
                    h.bin(
                        "and",
                        h.bin(">=", h.id("idx"), h.lit(0)),
                        h.bin("<", h.id("idx"), h.call("array_length", [h.id("arr")])),
                    ),
                    h.bin("==", h.call("array_get", [h.id("arr"), h.id("idx")], eagerAndId), h.lit(10)),
                ),
            ]),
            h.fn("main", [], I, [
                h.let_("a", A, h.arr(h.lit(10), h.lit(20))),
                // All OOB reads must safely return 0
                h.bin(
                    "+",
                    h.call("unguarded", [h.id("a"), h.lit(99)]),
                    h.bin(
                        "+",
                        h.call("offByOne", [h.id("a"), h.lit(2)]),
                        h.bin(
                            "+",
                            h.call("missingLower", [h.id("a"), h.lit(-1)]),
                            h.bin(
                                "+",
                                h.call("shadowed", [h.id("a"), h.lit(0)]),
                                h.call("negMod", [h.lit(-1)]),
                            ),
                        ),
                    ),
                ),
            ]),
        );

        const ck = await check(ast);
        expect(ck.ok, JSON.stringify(ck.errors)).toBe(true);

        const report = analyzeProvenSafeChecks(ck.module!);
        expect(report.provenArrayGetIds.has(unguardedId)).toBe(false);
        expect(report.provenArrayGetIds.has(offByOneId)).toBe(false);
        expect(report.provenArrayGetIds.has(missingLowerId)).toBe(false);
        expect(report.provenArrayGetIds.has(shadowedId)).toBe(false);
        expect(report.provenArrayGetIds.has(negModId)).toBe(false);
        expect(report.provenArrayGetIds.has(eagerAndId)).toBe(false);
        expect(report.provenArrayGetIds.size).toBe(0);

        const comp = compile(ck.module!, {
            typeInfo: ck.typeInfo,
            emitWat: true,
            provenSafeNodes: report.provenArrayGetIds,
        });
        expect(comp.ok).toBe(true);
        if (!comp.ok) throw new Error("compile failed");
        expect(comp.wat).toContain("call $array_get");

        const res = await runDirect(comp.wasm, "main");
        expect(res.exitCode, res.error).toBe(0);
        expect(res.returnValue).toBe(0);
    });

    it("detects proven-safe vs unproven division and modulo operations", async () => {
        const h = makeHelpers();
        const divNeqId = "div_pre_neq";
        const modNeqId = "mod_pre_neq";
        const divGtId = "div_pre_gt";
        const divGuardId = "div_if_guard";
        const divConstId = "div_const_2";
        const divUnprovenId = "div_unproven";
        const divGeZeroId = "div_ge_zero_unproven";
        const divZeroLitId = "div_zero_lit";

        const ast = h.mod(
            h.fn(
                "safeDivNeq",
                [["a", I], ["b", I]],
                I,
                [
                    h.bin(
                        "+",
                        h.bin("/", h.id("a"), h.id("b"), divNeqId),
                        h.bin("%", h.id("a"), h.id("b"), modNeqId),
                    ),
                ],
                [h.pre(h.bin("!=", h.id("b"), h.lit(0)))],
            ),
            h.fn(
                "safeDivPos",
                [["a", I], ["b", I]],
                I,
                [h.bin("/", h.id("a"), h.id("b"), divGtId)],
                [h.pre(h.bin(">", h.id("b"), h.lit(0)))],
            ),
            h.fn("guardedDiv", [["a", I], ["b", I]], I, [
                h.iff(
                    h.bin("!=", h.id("b"), h.lit(0)),
                    [h.bin("/", h.id("a"), h.id("b"), divGuardId)],
                    [h.lit(0)],
                ),
            ]),
            h.fn("constDiv", [["a", I]], I, [
                h.bin("/", h.id("a"), h.lit(2), divConstId),
            ]),
            h.fn("unprovenDiv", [["a", I], ["b", I]], I, [
                h.bin("/", h.id("a"), h.id("b"), divUnprovenId),
            ]),
            h.fn(
                "geZeroDiv",
                [["a", I], ["b", I]],
                I,
                [h.bin("/", h.id("a"), h.id("b"), divGeZeroId)],
                [h.pre(h.bin(">=", h.id("b"), h.lit(0)))],
            ),
            h.fn("zeroLitDiv", [["a", I]], I, [
                h.bin("/", h.id("a"), h.lit(0), divZeroLitId),
            ]),
            h.fn("main", [], I, [
                h.bin(
                    "+",
                    h.call("safeDivNeq", [h.lit(10), h.lit(3)]),
                    h.bin(
                        "+",
                        h.call("safeDivPos", [h.lit(20), h.lit(4)]),
                        h.bin("+", h.call("guardedDiv", [h.lit(9), h.lit(0)]), h.call("constDiv", [h.lit(8)])),
                    ),
                ),
            ]),
        );

        const ck = await check(ast);
        expect(ck.ok, JSON.stringify(ck.errors)).toBe(true);

        const report = analyzeProvenSafeChecks(ck.module!);
        expect(report.provenDivIds.has(divNeqId)).toBe(true);
        expect(report.provenDivIds.has(modNeqId)).toBe(true);
        expect(report.provenDivIds.has(divGtId)).toBe(true);
        expect(report.provenDivIds.has(divGuardId)).toBe(true);
        expect(report.provenDivIds.has(divConstId)).toBe(true);

        expect(report.provenDivIds.has(divUnprovenId)).toBe(false);
        expect(report.provenDivIds.has(divGeZeroId)).toBe(false);
        expect(report.provenDivIds.has(divZeroLitId)).toBe(false);
        expect(report.totalChecked).toBe(8);
    });

    it("runs a 100k-read unchecked TCO loop cleanly with zero $array_get calls", async () => {
        const h = makeHelpers();
        const loopGetId = "call_hot_loop_array_get";
        const N = 100_000;

        const ast = h.mod(
            // Build an array of N elements: [0, 1, 2, 3, 4, 5, 6, 0, 1, ...]
            h.fn("buildArr", [["i", I], ["n", I], ["acc", A]], A, [
                h.iff(
                    h.bin(">=", h.id("i"), h.id("n")),
                    [h.id("acc")],
                    [
                        h.call("buildArr", [
                            h.bin("+", h.id("i"), h.lit(1)),
                            h.id("n"),
                            h.call("array_push", [h.id("acc"), h.bin("%", h.id("i"), h.lit(7))]),
                        ]),
                    ],
                ),
            ]),
            // Sum all elements via TCO loop with pre: 0 <= i and guard: i < array_length(arr)
            h.fn(
                "sumArr",
                [["arr", A], ["i", I], ["acc", I]],
                I,
                [
                    h.iff(
                        h.bin("<", h.id("i"), h.call("array_length", [h.id("arr")])),
                        [
                            h.call("sumArr", [
                                h.id("arr"),
                                h.bin("+", h.id("i"), h.lit(1)),
                                h.bin("+", h.id("acc"), h.call("array_get", [h.id("arr"), h.id("i")], loopGetId)),
                            ]),
                        ],
                        [h.id("acc")],
                    ),
                ],
                [h.pre(h.bin("<=", h.lit(0), h.id("i")))],
            ),
            h.fn("main", [], I, [
                h.let_("a", A, h.call("buildArr", [h.lit(0), h.lit(N), h.arr()])),
                h.call("sumArr", [h.id("a"), h.lit(0), h.lit(0)]),
            ]),
        );

        const ck = await check(ast);
        expect(ck.ok, JSON.stringify(ck.errors)).toBe(true);

        const report = analyzeProvenSafeChecks(ck.module!);
        expect(report.provenArrayGetIds.has(loopGetId)).toBe(true);

        // Compile WITH bounds-check elimination (no explicit backend needed — provenSafeNodes routes to Stage 0)
        const uncheckedWatComp = compile(ck.module!, {
            typeInfo: ck.typeInfo,
            emitWat: true,
            provenSafeNodes: report.provenArrayGetIds,
        });
        expect(uncheckedWatComp.ok).toBe(true);
        if (!uncheckedWatComp.ok) throw new Error("unchecked compile failed");
        expect(uncheckedWatComp.wat).not.toContain("call $array_get");
        expect(uncheckedWatComp.wat).not.toContain("(func $array_get");
        expect(uncheckedWatComp.wat).toContain("i32.load offset=4");

        // Also verify default compile() call with provenSafeNodes (without emitWat/backend)
        const uncheckedComp = compile(ck.module!, {
            typeInfo: ck.typeInfo,
            provenSafeNodes: report.provenArrayGetIds,
        });
        expect(uncheckedComp.ok).toBe(true);
        if (!uncheckedComp.ok) throw new Error("default unchecked compile failed");

        // Compile WITHOUT bounds-check elimination for parity comparison
        const checkedComp = compile(ck.module!, {
            typeInfo: ck.typeInfo,
            backend: "typescript",
        });
        expect(checkedComp.ok).toBe(true);
        if (!checkedComp.ok) throw new Error("checked compile failed");

        // Expected sum of (i % 7) for i in 0..99999:
        // 100000 = 14285 * 7 + 5; sum(0..6) = 21; sum(0..4) = 10 -> 14285 * 21 + 10 = 299995
        const expectedSum = Math.floor(N / 7) * 21 + ((N % 7) * ((N % 7) - 1)) / 2;

        const t0 = performance.now();
        const uncheckedRes = await runDirect(uncheckedComp.wasm, "main");
        const uncheckedMs = performance.now() - t0;

        const t1 = performance.now();
        const checkedRes = await runDirect(checkedComp.wasm, "main");
        const checkedMs = performance.now() - t1;

        expect(uncheckedRes.exitCode, uncheckedRes.error).toBe(0);
        expect(checkedRes.exitCode, checkedRes.error).toBe(0);
        expect(uncheckedRes.returnValue).toBe(expectedSum);
        expect(checkedRes.returnValue).toBe(expectedSum);

        // Micro-benchmark sanity: both complete quickly on 100k reads
        expect(uncheckedMs).toBeLessThan(5000);
        expect(checkedMs).toBeLessThan(5000);
    });

    it("proves advanced patterns: let-aliased length, !array_isEmpty, clamped index, binary-search midpoint, and array_push length", async () => {
        const h = makeHelpers();
        const aliasLenId = "call_alias_len";
        const firstNonEmptyId = "call_first_non_empty";
        const lastNonEmptyId = "call_last_non_empty";
        const clampedId = "call_clamped";
        const midId = "call_bsearch_mid";
        const pushedLastId = "call_pushed_last";
        const nonNegModId = "call_nonneg_mod";

        const ast = h.mod(
            h.fn("aliasLen", [["arr", A], ["i", I]], I, [
                h.let_("n", I, h.call("array_length", [h.id("arr")])),
                h.iff(
                    h.bin("and", h.bin(">=", h.id("i"), h.lit(0)), h.bin("<", h.id("i"), h.id("n"))),
                    [h.call("array_get", [h.id("arr"), h.id("i")], aliasLenId)],
                    [h.lit(-1)],
                ),
            ]),
            h.fn("firstAndLast", [["arr", A]], I, [
                h.iff(
                    h.un("not", h.call("array_isEmpty", [h.id("arr")])),
                    [
                        h.bin(
                            "+",
                            h.call("array_get", [h.id("arr"), h.lit(0)], firstNonEmptyId),
                            h.call(
                                "array_get",
                                [h.id("arr"), h.bin("-", h.call("array_length", [h.id("arr")]), h.lit(1))],
                                lastNonEmptyId,
                            ),
                        ),
                    ],
                    [h.lit(0)],
                ),
            ]),
            h.fn("clampedGet", [["arr", A], ["i", I]], I, [
                h.iff(
                    h.bin(">", h.call("array_length", [h.id("arr")]), h.lit(0)),
                    [
                        h.let_(
                            "c",
                            I,
                            h.iff(
                                h.bin("<", h.id("i"), h.lit(0)),
                                [h.lit(0)],
                                [
                                    h.iff(
                                        h.bin(">=", h.id("i"), h.call("array_length", [h.id("arr")])),
                                        [h.bin("-", h.call("array_length", [h.id("arr")]), h.lit(1))],
                                        [h.id("i")],
                                    ),
                                ],
                            ),
                        ),
                        h.call("array_get", [h.id("arr"), h.id("c")], clampedId),
                    ],
                    [h.lit(0)],
                ),
            ]),
            h.fn(
                "bsearchMid",
                [["arr", A], ["lo", I], ["hi", I]],
                I,
                [
                    h.let_("mid", I, h.bin("/", h.bin("+", h.id("lo"), h.id("hi")), h.lit(2))),
                    h.call("array_get", [h.id("arr"), h.id("mid")], midId),
                ],
                [
                    h.pre(
                        h.bin(
                            "and",
                            h.bin("<=", h.lit(0), h.id("lo")),
                            h.bin(
                                "and",
                                h.bin("<=", h.id("lo"), h.id("hi")),
                                h.bin("<", h.id("hi"), h.call("array_length", [h.id("arr")])),
                            ),
                        ),
                    ),
                ],
            ),
            h.fn("pushThenRead", [["arr", A]], I, [
                h.let_("n", I, h.call("array_length", [h.id("arr")])),
                h.let_("grown", A, h.call("array_push", [h.id("arr"), h.lit(77)])),
                h.call("array_get", [h.id("grown"), h.id("n")], pushedLastId),
            ]),
            h.fn(
                "nonNegMod",
                [["idx", I]],
                I,
                [
                    h.let_("a", A, h.arr(h.lit(10), h.lit(20), h.lit(30))),
                    h.call("array_get", [h.id("a"), h.bin("%", h.id("idx"), h.lit(3))], nonNegModId),
                ],
                [h.pre(h.bin(">=", h.id("idx"), h.lit(0)))],
            ),
            h.fn("main", [], I, [
                h.let_("a", A, h.arr(h.lit(10), h.lit(20), h.lit(30), h.lit(40))),
                // aliasLen=30, firstAndLast=10+40=50, clampedGet(-5)=10, clampedGet(99)=40,
                // bsearchMid(1,3)=a[2]=30, pushThenRead=77, nonNegMod(5)=a[2]=30 -> total=267
                h.bin(
                    "+",
                    h.bin("+", h.call("aliasLen", [h.id("a"), h.lit(2)]), h.call("firstAndLast", [h.id("a")])),
                    h.bin(
                        "+",
                        h.bin("+", h.call("clampedGet", [h.id("a"), h.lit(-5)]), h.call("clampedGet", [h.id("a"), h.lit(99)])),
                        h.bin(
                            "+",
                            h.call("bsearchMid", [h.id("a"), h.lit(1), h.lit(3)]),
                            h.bin("+", h.call("pushThenRead", [h.id("a")]), h.call("nonNegMod", [h.lit(5)])),
                        ),
                    ),
                ),
            ]),
        );

        const ck = await check(ast);
        expect(ck.ok, JSON.stringify(ck.errors)).toBe(true);

        const report = analyzeProvenSafeChecks(ck.module!);
        expect(report.provenArrayGetIds.has(aliasLenId)).toBe(true);
        expect(report.provenArrayGetIds.has(firstNonEmptyId)).toBe(true);
        expect(report.provenArrayGetIds.has(lastNonEmptyId)).toBe(true);
        expect(report.provenArrayGetIds.has(clampedId)).toBe(true);
        expect(report.provenArrayGetIds.has(midId)).toBe(true);
        expect(report.provenArrayGetIds.has(pushedLastId)).toBe(true);
        expect(report.provenArrayGetIds.has(nonNegModId)).toBe(true);

        const comp = compile(ck.module!, {
            typeInfo: ck.typeInfo,
            emitWat: true,
            provenSafeNodes: report.provenArrayGetIds,
        });
        expect(comp.ok).toBe(true);
        if (!comp.ok) throw new Error("compile failed");

        expect(comp.wat).not.toContain("call $array_get");
        expect(comp.wat).not.toContain("(func $array_get");

        const res = await runDirect(comp.wasm, "main");
        expect(res.exitCode, res.error).toBe(0);
        expect(res.returnValue).toBe(267);
    });
});

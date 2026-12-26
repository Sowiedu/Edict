// =============================================================================
// Contract Modeling & Static Termination Verification Tests (Round 6)
// =============================================================================
// Covers:
//   1. `array_length(result)` postconditions across slice/sort/push/pop/concat/
//      reverse/map/filter/if/match/let/helper-calls (Tier 1 sync & Tier 2 Z3)
//   2. Inductive modular postcondition verification for recursive Record-returning
//      functions (both tail-recursive and non-tail-recursive, plus broken base/step
//      soundness checks)
//   3. Inline uncontracted scalar helper calls inside builtins like
//      `max(0, helper(arr))` without spurious `contract_skipped_unsupported_params`
//   4. Sound compound-guard decomposition (conjunction + De Morgan negation) and
//      `json_len` non-negative / decreasing-measure modeling in `verifyTermination`

import { describe, it, expect, beforeEach } from "vitest";
import { check } from "../../src/check.js";
import {
    clearVerificationCache,
    contractVerify,
    contractVerifySync,
    verifyFunction,
} from "../../src/contracts/verify.js";
import { getZ3 } from "../../src/contracts/z3-context.js";
import { createSoundBuiltinSolver } from "../../src/contracts/solver/sound-solver.js";
import { verifyTermination } from "../../src/contracts/termination.js";
import type {
    Contract,
    EdictModule,
    Expression,
    FunctionDef,
    MatchArm,
    Param,
    RecordDef,
    TypeExpr,
} from "../../src/ast/nodes.js";

let seq = 0;
function id(prefix: string): string {
    return `${prefix}-${++seq}`;
}

const INT: TypeExpr = { kind: "basic", name: "Int" };
const BOOL: TypeExpr = { kind: "basic", name: "Bool" };
const STR: TypeExpr = { kind: "basic", name: "String" };
const NAMED = (name: string): TypeExpr => ({ kind: "named", name });
const ARR = (element: TypeExpr): TypeExpr => ({ kind: "array", element });

const lit = (value: number | string | boolean): Expression => ({ kind: "literal", id: id("lit"), value });
const ident = (name: string): Expression => ({ kind: "ident", id: id("id"), name });
const binop = (
    op: "+" | "-" | "*" | "/" | "%" | "==" | "!=" | "<" | ">" | "<=" | ">=" | "and" | "or" | "implies",
    left: Expression,
    right: Expression,
): Expression => ({ kind: "binop", id: id("bin"), op, left, right });
const unop = (op: "not" | "-", operand: Expression): Expression => ({ kind: "unop", id: id("un"), op, operand });
const call = (fnName: string, args: Expression[]): Expression => ({
    kind: "call",
    id: id("call"),
    fn: ident(fnName),
    args,
});
const access = (target: Expression, field: string): Expression => ({ kind: "access", id: id("acc"), target, field });
const letExpr = (name: string, value: Expression, type?: TypeExpr): Expression => ({
    kind: "let",
    id: id("let"),
    name,
    value,
    ...(type ? { type } : {}),
});
const ifExpr = (condition: Expression, thenBranch: Expression[], elseBranch: Expression[]): Expression => ({
    kind: "if",
    id: id("if"),
    condition,
    then: thenBranch,
    else: elseBranch,
});
const matchExpr = (target: Expression, arms: MatchArm[]): Expression => ({
    kind: "match",
    id: id("match"),
    target,
    arms,
});
const recExpr = (name: string, fields: { name: string; value: Expression }[]): Expression => ({
    kind: "record_expr",
    id: id("rec"),
    name,
    fields: fields.map(f => ({ kind: "field_init", name: f.name, value: f.value })),
});
const arrExpr = (elements: Expression[]): Expression => ({ kind: "array", id: id("arr"), elements });
const param = (name: string, type: TypeExpr): Param => ({ kind: "param", id: id("p"), name, type });
const pre = (condition: Expression): Contract => ({ kind: "pre", id: id("pre"), condition });
const post = (condition: Expression): Contract => ({ kind: "post", id: id("post"), condition });

function fnDef(overrides: Partial<FunctionDef> & { name: string; body: Expression[] }): FunctionDef {
    return {
        kind: "fn",
        id: id(`fn-${overrides.name}`),
        params: [],
        effects: ["pure"],
        returnType: INT,
        contracts: [],
        export: true,
        ...overrides,
    };
}

function recordDef(
    name: string,
    fields: { name: string; type: TypeExpr }[],
    invariants?: Contract[],
): RecordDef {
    return {
        kind: "record",
        id: id(`recdef-${name}`),
        name,
        fields: fields.map(f => ({ kind: "field", id: id(`f-${f.name}`), name: f.name, type: f.type })),
        ...(invariants ? { invariants } : {}),
    };
}

function mkModule(definitions: EdictModule["definitions"]): EdictModule {
    return {
        kind: "module",
        id: id("mod"),
        name: "round6_contracts",
        imports: [],
        definitions,
    };
}

const ITEM_REC = () =>
    recordDef(
        "Item",
        [
            { name: "weight", type: INT },
            { name: "score", type: INT },
        ],
        [post(binop(">=", ident("weight"), lit(0)))],
    );

const SUMMARY_REC = () =>
    recordDef("Summary", [
        { name: "total", type: INT },
        { name: "count", type: INT },
    ]);

beforeEach(() => {
    clearVerificationCache();
});

// =============================================================================
// 1. array_length(result) postconditions (Tier 1 sync + Tier 2 Z3)
// =============================================================================

describe("array_length(result) postconditions", () => {
    it("proves array_length(result) <= cap and <= array_length(xs) after array_sortBy + array_slice", async () => {
        const cmpFn = fnDef({
            name: "cmp_item",
            params: [param("a", NAMED("Item")), param("b", NAMED("Item"))],
            returnType: INT,
            body: [binop("-", access(ident("b"), "score"), access(ident("a"), "score"))],
        });
        const topItems = fnDef({
            name: "top_items",
            params: [param("xs", ARR(NAMED("Item"))), param("cap", INT)],
            returnType: ARR(NAMED("Item")),
            contracts: [
                pre(binop(">=", ident("cap"), lit(0))),
                post(binop("<=", call("array_length", [ident("result")]), ident("cap"))),
                post(binop("<=", call("array_length", [ident("result")]), call("array_length", [ident("xs")]))),
            ],
            body: [
                letExpr("sorted", call("array_sortBy", [ident("xs"), ident("cmp_item")])),
                letExpr("capped", call("array_slice", [ident("sorted"), lit(0), ident("cap")])),
                ident("capped"),
            ],
        });

        const mod = mkModule([ITEM_REC(), cmpFn, topItems]);

        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors).toEqual([]);
        expect(syncRes.diagnostics).toEqual([]);

        const z3Res = await contractVerify(mod, { useWorker: false });
        expect(z3Res.errors).toEqual([]);
        expect(z3Res.diagnostics).toEqual([]);

        const ck = await check(mod);
        expect(ck.ok).toBe(true);
        expect(ck.diagnostics).toEqual([]);
        expect(ck.verdict?.status).toBe("verified");
    });

    it("rejects broken array_slice postcondition (cap + 1 exceeds cap)", async () => {
        const buggyCap = fnDef({
            name: "buggy_cap",
            params: [param("xs", ARR(INT)), param("cap", INT)],
            returnType: ARR(INT),
            contracts: [
                pre(binop(">=", ident("cap"), lit(0))),
                post(binop("<=", call("array_length", [ident("result")]), ident("cap"))),
            ],
            body: [call("array_slice", [ident("xs"), lit(0), binop("+", ident("cap"), lit(1))])],
        });

        const mod = mkModule([buggyCap]);
        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors.some(e => e.error === "contract_failure")).toBe(true);

        const z3Res = await contractVerify(mod, { useWorker: false });
        expect(z3Res.errors.some(e => e.error === "contract_failure")).toBe(true);
    });

    it("models array_push, array_pop, array_concat, array_reverse, array_map, array_filter, and array literals", async () => {
        const dbl = fnDef({
            name: "dbl",
            params: [param("x", INT)],
            returnType: INT,
            body: [binop("*", ident("x"), lit(2))],
        });
        const isPos = fnDef({
            name: "is_pos",
            params: [param("x", INT)],
            returnType: BOOL,
            body: [binop(">", ident("x"), lit(0))],
        });

        const pushFn = fnDef({
            name: "push_one",
            params: [param("xs", ARR(INT)), param("v", INT)],
            returnType: ARR(INT),
            contracts: [post(binop("==", call("array_length", [ident("result")]), binop("+", call("array_length", [ident("xs")]), lit(1))))],
            body: [call("array_push", [ident("xs"), ident("v")])],
        });
        const popFn = fnDef({
            name: "pop_nonempty",
            params: [param("xs", ARR(INT))],
            returnType: ARR(INT),
            contracts: [
                pre(binop(">", call("array_length", [ident("xs")]), lit(0))),
                post(binop("==", call("array_length", [ident("result")]), binop("-", call("array_length", [ident("xs")]), lit(1)))),
            ],
            body: [call("array_pop", [ident("xs")])],
        });
        const concatFn = fnDef({
            name: "join_two",
            params: [param("a", ARR(INT)), param("b", ARR(INT))],
            returnType: ARR(INT),
            contracts: [
                post(binop("==", call("array_length", [ident("result")]), binop("+", call("array_length", [ident("a")]), call("array_length", [ident("b")])))),
            ],
            body: [call("array_concat", [ident("a"), ident("b")])],
        });
        const revMapFn = fnDef({
            name: "rev_and_map",
            params: [param("xs", ARR(INT))],
            returnType: ARR(INT),
            contracts: [post(binop("==", call("array_length", [ident("result")]), call("array_length", [ident("xs")])))],
            body: [
                letExpr("rev", call("array_reverse", [ident("xs")])),
                call("array_map", [ident("rev"), ident("dbl")]),
            ],
        });
        const filterFn = fnDef({
            name: "filter_pos",
            params: [param("xs", ARR(INT))],
            returnType: ARR(INT),
            contracts: [
                post(binop("and",
                    binop(">=", call("array_length", [ident("result")]), lit(0)),
                    binop("<=", call("array_length", [ident("result")]), call("array_length", [ident("xs")])),
                )),
            ],
            body: [call("array_filter", [ident("xs"), ident("is_pos")])],
        });
        const litFn = fnDef({
            name: "fixed_three",
            params: [],
            returnType: ARR(INT),
            contracts: [post(binop("==", call("array_length", [ident("result")]), lit(3)))],
            body: [arrExpr([lit(10), lit(20), lit(30)])],
        });

        const mod = mkModule([dbl, isPos, pushFn, popFn, concatFn, revMapFn, filterFn, litFn]);
        expect(contractVerifySync(mod, createSoundBuiltinSolver()).errors).toEqual([]);
        const ck = await check(mod);
        expect(ck.ok).toBe(true);
        expect(ck.diagnostics).toEqual([]);
        expect(ck.verdict?.status).toBe("verified");

        // Soundness check: filter does NOT preserve exact length
        const badFilter = fnDef({
            name: "bad_filter",
            params: [param("xs", ARR(INT))],
            returnType: ARR(INT),
            contracts: [post(binop("==", call("array_length", [ident("result")]), call("array_length", [ident("xs")])))],
            body: [call("array_filter", [ident("xs"), ident("is_pos")])],
        });
        expect(contractVerifySync(mkModule([isPos, badFilter]), createSoundBuiltinSolver()).errors.some(e => e.error === "contract_failure")).toBe(true);
    });

    it("proves general array_slice(xs, start, end), if/match branches, and helper calls", async () => {
        const subslice = fnDef({
            name: "subslice",
            params: [param("xs", ARR(INT)), param("start", INT), param("end", INT)],
            returnType: ARR(INT),
            contracts: [
                pre(binop("and",
                    binop(">=", ident("start"), lit(0)),
                    binop("and",
                        binop("<=", ident("start"), ident("end")),
                        binop("<=", ident("end"), call("array_length", [ident("xs")])),
                    ),
                )),
                post(binop("==", call("array_length", [ident("result")]), binop("-", ident("end"), ident("start")))),
            ],
            body: [call("array_slice", [ident("xs"), ident("start"), ident("end")])],
        });

        const helperCap = fnDef({
            name: "helper_cap",
            params: [param("xs", ARR(INT)), param("cap", INT)],
            returnType: ARR(INT),
            contracts: [
                pre(binop(">=", ident("cap"), lit(0))),
                post(binop("<=", call("array_length", [ident("result")]), ident("cap"))),
            ],
            body: [
                ifExpr(
                    binop("<=", call("array_length", [ident("xs")]), ident("cap")),
                    [ident("xs")],
                    [call("array_slice", [ident("xs"), lit(0), ident("cap")])],
                ),
            ],
        });

        const callerCap = fnDef({
            name: "caller_cap",
            params: [param("xs", ARR(INT)), param("mode", INT), param("cap", INT)],
            returnType: ARR(INT),
            contracts: [
                pre(binop(">=", ident("cap"), lit(0))),
                post(binop("<=", call("array_length", [ident("result")]), ident("cap"))),
            ],
            body: [
                matchExpr(ident("mode"), [
                    {
                        kind: "arm",
                        id: "arm-0",
                        pattern: { kind: "literal_pattern", value: 0 },
                        body: [arrExpr([])],
                    },
                    {
                        kind: "arm",
                        id: "arm-other",
                        pattern: { kind: "wildcard" },
                        body: [call("helper_cap", [ident("xs"), ident("cap")])],
                    },
                ]),
            ],
        });

        const mod = mkModule([subslice, helperCap, callerCap]);
        expect(contractVerifySync(mod, createSoundBuiltinSolver()).errors).toEqual([]);
        const ck = await check(mod);
        expect(ck.ok).toBe(true);
        expect(ck.diagnostics).toEqual([]);
    });
});

// =============================================================================
// 2. Recursive Record-returning functions with post(result.<field> ...)
// =============================================================================

describe("Recursive Record-returning functions with post(result.<field> ...)", () => {
    it("verifies tail-recursive Array<Item> accumulator returning Summary via inductive hypothesis", async () => {
        const accumulate = fnDef({
            name: "accumulate",
            params: [param("xs", ARR(NAMED("Item"))), param("idx", INT), param("acc", NAMED("Summary"))],
            returnType: NAMED("Summary"),
            contracts: [
                pre(binop("and", binop(">=", ident("idx"), lit(0)), binop(">=", access(ident("acc"), "total"), lit(0)))),
                post(binop(">=", access(ident("result"), "total"), lit(0))),
                post(binop(">=", access(ident("result"), "total"), access(ident("acc"), "total"))),
            ],
            body: [
                ifExpr(
                    binop(">=", ident("idx"), call("array_length", [ident("xs")])),
                    [ident("acc")],
                    [
                        letExpr("item", call("array_get", [ident("xs"), ident("idx")])),
                        letExpr(
                            "next",
                            recExpr("Summary", [
                                { name: "total", value: binop("+", access(ident("acc"), "total"), access(ident("item"), "weight")) },
                                { name: "count", value: binop("+", access(ident("acc"), "count"), lit(1)) },
                            ]),
                        ),
                        call("accumulate", [ident("xs"), binop("+", ident("idx"), lit(1)), ident("next")]),
                    ],
                ),
            ],
        });

        const mod = mkModule([ITEM_REC(), SUMMARY_REC(), accumulate]);
        expect(contractVerifySync(mod, createSoundBuiltinSolver()).errors).toEqual([]);
        const z3Res = await contractVerify(mod, { useWorker: false });
        expect(z3Res.errors).toEqual([]);
        expect(z3Res.diagnostics).toEqual([]);

        const ck = await check(mod);
        expect(ck.ok).toBe(true);
        expect(ck.diagnostics).toEqual([]);
        expect(ck.verdict?.status).toBe("verified");
    });

    it("verifies non-tail recursive Record-returning function via inductive hypothesis", async () => {
        const tally = fnDef({
            name: "tally_steps",
            params: [param("n", INT)],
            returnType: NAMED("Summary"),
            contracts: [
                pre(binop(">=", ident("n"), lit(0))),
                post(binop("==", access(ident("result"), "count"), ident("n"))),
                post(binop(">=", access(ident("result"), "total"), lit(0))),
            ],
            body: [
                ifExpr(
                    binop("<=", ident("n"), lit(0)),
                    [recExpr("Summary", [{ name: "total", value: lit(0) }, { name: "count", value: lit(0) }])],
                    [
                        letExpr("sub", call("tally_steps", [binop("-", ident("n"), lit(1))])),
                        recExpr("Summary", [
                            { name: "total", value: binop("+", access(ident("sub"), "total"), ident("n")) },
                            { name: "count", value: binop("+", access(ident("sub"), "count"), lit(1)) },
                        ]),
                    ],
                ),
            ],
        });

        const mod = mkModule([SUMMARY_REC(), tally]);
        expect(contractVerifySync(mod, createSoundBuiltinSolver()).errors).toEqual([]);
        const ck = await check(mod);
        expect(ck.ok).toBe(true);
        expect(ck.diagnostics).toEqual([]);
    });

    it("rejects recursive Record-returning functions with broken base case or broken inductive step", async () => {
        const brokenBase = fnDef({
            name: "broken_base",
            params: [param("n", INT)],
            returnType: NAMED("Summary"),
            contracts: [
                pre(binop(">=", ident("n"), lit(0))),
                post(binop(">=", access(ident("result"), "count"), lit(0))),
            ],
            body: [
                ifExpr(
                    binop("<=", ident("n"), lit(0)),
                    [recExpr("Summary", [{ name: "total", value: lit(0) }, { name: "count", value: lit(-1) }])],
                    [
                        letExpr("sub", call("broken_base", [binop("-", ident("n"), lit(1))])),
                        recExpr("Summary", [
                            { name: "total", value: access(ident("sub"), "total") },
                            { name: "count", value: binop("+", access(ident("sub"), "count"), lit(1)) },
                        ]),
                    ],
                ),
            ],
        });

        const brokenStep = fnDef({
            name: "broken_step",
            params: [param("n", INT)],
            returnType: NAMED("Summary"),
            contracts: [
                pre(binop(">=", ident("n"), lit(0))),
                post(binop(">=", access(ident("result"), "count"), lit(0))),
            ],
            body: [
                ifExpr(
                    binop("<=", ident("n"), lit(0)),
                    [recExpr("Summary", [{ name: "total", value: lit(0) }, { name: "count", value: lit(0) }])],
                    [
                        letExpr("sub", call("broken_step", [binop("-", ident("n"), lit(1))])),
                        recExpr("Summary", [
                            { name: "total", value: access(ident("sub"), "total") },
                            { name: "count", value: binop("-", access(ident("sub"), "count"), lit(1)) },
                        ]),
                    ],
                ),
            ],
        });

        const modBase = mkModule([SUMMARY_REC(), brokenBase]);
        expect(contractVerifySync(modBase, createSoundBuiltinSolver()).errors.some(e => e.error === "contract_failure")).toBe(true);
        expect((await contractVerify(modBase, { useWorker: false })).errors.some(e => e.error === "contract_failure")).toBe(true);

        const modStep = mkModule([SUMMARY_REC(), brokenStep]);
        expect(contractVerifySync(modStep, createSoundBuiltinSolver()).errors.some(e => e.error === "contract_failure")).toBe(true);
        expect((await contractVerify(modStep, { useWorker: false })).errors.some(e => e.error === "contract_failure")).toBe(true);
    });
});

// =============================================================================
// 3. Inline uncontracted scalar helper inside builtins (`max(0, helper(arr))`)
// =============================================================================

describe("Inline uncontracted scalar helper inside builtins", () => {
    const sumStep = fnDef({
        name: "sum_step",
        params: [param("acc", INT), param("item", NAMED("Item"))],
        returnType: INT,
        body: [binop("+", ident("acc"), access(ident("item"), "score"))],
    });
    const opaqueHelper = fnDef({
        name: "opaque_score",
        params: [param("xs", ARR(NAMED("Item")))],
        returnType: INT,
        body: [call("array_reduce", [ident("xs"), lit(0), ident("sum_step")])],
    });

    it("proves max(0, helper(arr)) and min(100, max(0, helper(arr))) with 0 diagnostics", async () => {
        const clamped = fnDef({
            name: "clamped_score",
            params: [param("xs", ARR(NAMED("Item")))],
            returnType: INT,
            contracts: [
                post(binop("and", binop(">=", ident("result"), lit(0)), binop("<=", ident("result"), lit(100)))),
            ],
            body: [call("min", [lit(100), call("max", [lit(0), call("opaque_score", [ident("xs")])])])],
        });

        const mod = mkModule([ITEM_REC(), sumStep, opaqueHelper, clamped]);
        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors).toEqual([]);
        expect(syncRes.diagnostics).toEqual([]);

        const z3Res = await contractVerify(mod, { useWorker: false });
        expect(z3Res.errors).toEqual([]);
        expect(z3Res.diagnostics).toEqual([]);

        const ck = await check(mod);
        expect(ck.ok).toBe(true);
        expect(ck.diagnostics).toEqual([]);
        expect(ck.verdict?.status).toBe("verified");
    });

    it("still rejects unsound postcondition on max(0, helper(arr)) and keeps contract predicates strict", async () => {
        const tooTight = fnDef({
            name: "too_tight",
            params: [param("xs", ARR(NAMED("Item")))],
            returnType: INT,
            contracts: [post(binop(">=", ident("result"), lit(10)))],
            body: [call("max", [lit(0), call("opaque_score", [ident("xs")])])],
        });

        const modBad = mkModule([ITEM_REC(), sumStep, opaqueHelper, tooTight]);
        expect(contractVerifySync(modBad, createSoundBuiltinSolver()).errors.some(e => e.error === "contract_failure")).toBe(true);
        expect((await contractVerify(modBad, { useWorker: false })).errors.some(e => e.error === "contract_failure")).toBe(true);

        // Inside a contract predicate itself (`inContractPredicate === true`), unmodeled call is NOT silently abstracted
        const callInPost = fnDef({
            name: "call_in_post",
            params: [param("xs", ARR(NAMED("Item")))],
            returnType: INT,
            contracts: [post(binop("==", ident("result"), call("opaque_score", [ident("xs")])))],
            body: [lit(0)],
        });
        const predRes = await contractVerify(mkModule([ITEM_REC(), sumStep, opaqueHelper, callInPost]), { useWorker: false });
        expect(
            predRes.errors.some(e => e.error === "undecidable_predicate") ||
            predRes.diagnostics.some(d => d.diagnostic === "contract_skipped_unsupported_params"),
        ).toBe(true);
    });
});

// =============================================================================
// 4. Static termination: compound-guard decomposition & json_len modeling
// =============================================================================

describe("Static termination compound-guard decomposition & json_len modeling", () => {
    it("proves termination when else-branch guard is not(rem <= 0 || opaque(s)) via De Morgan decomposition", () => {
        const opaquePred = fnDef({
            name: "opaque_pred",
            params: [param("s", STR)],
            returnType: BOOL,
            body: [call("string_contains", [ident("s"), lit("stop")])],
        });
        const walkFuel = fnDef({
            name: "walk_fuel",
            total: true,
            params: [param("s", STR), param("rem", INT)],
            returnType: INT,
            contracts: [pre(binop(">=", ident("rem"), lit(0)))],
            body: [
                ifExpr(
                    binop("or", binop("<=", ident("rem"), lit(0)), call("opaque_pred", [ident("s")])),
                    [lit(0)],
                    [binop("+", lit(1), call("walk_fuel", [ident("s"), binop("-", ident("rem"), lit(1))]))],
                ),
            ],
        });

        const term = verifyTermination(mkModule([opaquePred, walkFuel]));
        expect(term.errors).toEqual([]);
        expect(term.totalFunctions).toContain("walk_fuel");
    });

    it("proves termination when then-branch guard is (rem > 0 && opaque(s)) via conjunction splitting", () => {
        const opaquePred = fnDef({
            name: "opaque_continue",
            params: [param("s", STR)],
            returnType: BOOL,
            body: [call("string_contains", [ident("s"), lit("go")])],
        });
        const walkAnd = fnDef({
            name: "walk_and",
            total: true,
            params: [param("s", STR), param("rem", INT)],
            returnType: INT,
            contracts: [pre(binop(">=", ident("rem"), lit(0)))],
            body: [
                ifExpr(
                    binop("and", binop(">", ident("rem"), lit(0)), call("opaque_continue", [ident("s")])),
                    [binop("+", lit(1), call("walk_and", [ident("s"), binop("-", ident("rem"), lit(1))]))],
                    [lit(0)],
                ),
            ],
        });

        const term = verifyTermination(mkModule([opaquePred, walkAnd]));
        expect(term.errors).toEqual([]);
        expect(term.totalFunctions).toContain("walk_and");
    });

    it("proves termination for compound json_len guard and for json_len(arr) - idx / array_length(xs) - idx measures", async () => {
        const walkJsonFuel = fnDef({
            name: "walk_json_fuel",
            total: true,
            params: [param("arr", INT), param("rem", INT), param("idx", INT)],
            returnType: INT,
            contracts: [pre(binop(">=", ident("rem"), lit(0)))],
            body: [
                ifExpr(
                    binop("or", binop("<=", ident("rem"), lit(0)), binop(">=", ident("idx"), call("json_len", [ident("arr")]))),
                    [lit(0)],
                    [binop("+", lit(1), call("walk_json_fuel", [ident("arr"), binop("-", ident("rem"), lit(1)), binop("+", ident("idx"), lit(1))]))],
                ),
            ],
        });

        const walkJsonIdx = fnDef({
            name: "walk_json_idx",
            total: true,
            params: [param("arr", INT), param("idx", INT)],
            returnType: INT,
            contracts: [pre(binop(">=", ident("idx"), lit(0)))],
            body: [
                ifExpr(
                    binop(">=", ident("idx"), call("json_len", [ident("arr")])),
                    [lit(0)],
                    [binop("+", lit(1), call("walk_json_idx", [ident("arr"), binop("+", ident("idx"), lit(1))]))],
                ),
            ],
        });

        const walkArrIdx = fnDef({
            name: "walk_arr_idx",
            total: true,
            params: [param("xs", ARR(INT)), param("idx", INT)],
            returnType: INT,
            contracts: [pre(binop(">=", ident("idx"), lit(0)))],
            body: [
                ifExpr(
                    binop(">=", ident("idx"), call("array_length", [ident("xs")])),
                    [lit(0)],
                    [binop("+", lit(1), call("walk_arr_idx", [ident("xs"), binop("+", ident("idx"), lit(1))]))],
                ),
            ],
        });

        const jsonLenNonNeg = fnDef({
            name: "json_len_nonneg",
            params: [param("h", INT)],
            returnType: INT,
            contracts: [post(binop(">=", ident("result"), lit(0)))],
            body: [call("json_len", [ident("h")])],
        });

        const mod = mkModule([walkJsonFuel, walkJsonIdx, walkArrIdx, jsonLenNonNeg]);
        const term = verifyTermination(mod);
        expect(term.errors).toEqual([]);
        expect(term.totalFunctions).toContain("walk_json_fuel");
        expect(term.totalFunctions).toContain("walk_json_idx");
        expect(term.totalFunctions).toContain("walk_arr_idx");

        const ck = await check(mod);
        expect(ck.ok).toBe(true);
        expect(ck.diagnostics).toEqual([]);

        // Soundness check: json_len(h) > 0 is NOT guaranteed (empty arrays/objects/primitives return 0)
        const jsonLenPos = fnDef({
            name: "json_len_pos",
            params: [param("h", INT)],
            returnType: INT,
            contracts: [post(binop(">", ident("result"), lit(0)))],
            body: [call("json_len", [ident("h")])],
        });
        expect(contractVerifySync(mkModule([jsonLenPos]), createSoundBuiltinSolver()).errors.some(e => e.error === "contract_failure")).toBe(true);
    });

    it("rejects unsound non-terminating guards (wrong && guard, non-decreasing arg, wrong direction)", () => {
        const opaquePred = fnDef({
            name: "opaque_stop",
            params: [param("s", STR)],
            returnType: BOOL,
            body: [call("string_contains", [ident("s"), lit("stop")])],
        });
        // Bug: `rem <= 0 && opaque_stop(s)` means else-branch can run when `rem <= 0` and `!opaque_stop(s)`!
        const badAndGuard = fnDef({
            name: "bad_and_guard",
            total: true,
            params: [param("s", STR), param("rem", INT)],
            returnType: INT,
            contracts: [pre(binop(">=", ident("rem"), lit(0)))],
            body: [
                ifExpr(
                    binop("and", binop("<=", ident("rem"), lit(0)), call("opaque_stop", [ident("s")])),
                    [lit(0)],
                    [binop("+", lit(1), call("bad_and_guard", [ident("s"), binop("-", ident("rem"), lit(1))]))],
                ),
            ],
        });

        const badDirection = fnDef({
            name: "bad_json_dir",
            total: true,
            params: [param("arr", INT), param("idx", INT)],
            returnType: INT,
            contracts: [pre(binop(">=", ident("idx"), lit(0)))],
            body: [
                ifExpr(
                    binop(">=", ident("idx"), call("json_len", [ident("arr")])),
                    [lit(0)],
                    [binop("+", lit(1), call("bad_json_dir", [ident("arr"), binop("-", ident("idx"), lit(1))]))],
                ),
            ],
        });

        const term1 = verifyTermination(mkModule([opaquePred, badAndGuard]));
        expect(term1.errors).toHaveLength(1);
        expect(term1.errors[0]!.error).toBe("termination_not_proven");

        const term2 = verifyTermination(mkModule([badDirection]));
        expect(term2.errors).toHaveLength(1);
        expect(term2.errors[0]!.error).toBe("termination_not_proven");
    });
});

// =============================================================================
// 5. Direct Tier-2 Z3 parity verification (bypasses Tier-1 fast path)
// =============================================================================

describe("Direct Tier-2 Z3 parity for Round 6 contract modeling", () => {
    it("verifies array_length(result), recursive Record postconditions, inline scalar helpers, and json_len directly in Z3", async () => {
        const z3 = await getZ3();

        // 1. array_length(result) after sort + slice (pass & fail)
        const cmpFn = fnDef({
            name: "cmp_item_z3",
            params: [param("a", NAMED("Item")), param("b", NAMED("Item"))],
            returnType: INT,
            body: [binop("-", access(ident("b"), "score"), access(ident("a"), "score"))],
        });
        const topZ3 = fnDef({
            name: "top_z3",
            params: [param("xs", ARR(NAMED("Item"))), param("cap", INT)],
            returnType: ARR(NAMED("Item")),
            contracts: [
                pre(binop(">=", ident("cap"), lit(0))),
                post(binop("<=", call("array_length", [ident("result")]), ident("cap"))),
                post(binop("<=", call("array_length", [ident("result")]), call("array_length", [ident("xs")]))),
            ],
            body: [
                letExpr("sorted", call("array_sortBy", [ident("xs"), ident("cmp_item_z3")])),
                call("array_slice", [ident("sorted"), lit(0), ident("cap")]),
            ],
        });
        const badTopZ3 = fnDef({
            name: "bad_top_z3",
            params: [param("xs", ARR(INT)), param("cap", INT)],
            returnType: ARR(INT),
            contracts: [
                pre(binop(">=", ident("cap"), lit(0))),
                post(binop("<=", call("array_length", [ident("result")]), ident("cap"))),
            ],
            body: [call("array_slice", [ident("xs"), lit(0), binop("+", ident("cap"), lit(1))])],
        });
        const modArr = mkModule([ITEM_REC(), cmpFn, topZ3, badTopZ3]);
        const resTop = await verifyFunction(z3, topZ3, modArr);
        expect(resTop.errors).toEqual([]);
        expect(resTop.diagnostics).toEqual([]);
        const resBadTop = await verifyFunction(z3, badTopZ3, modArr);
        expect(resBadTop.errors.some(e => e.error === "contract_failure")).toBe(true);

        // 2. Recursive Record-returning function (pass & fail)
        const recOk = fnDef({
            name: "rec_ok_z3",
            params: [param("xs", ARR(NAMED("Item"))), param("idx", INT), param("acc", NAMED("Summary"))],
            returnType: NAMED("Summary"),
            contracts: [
                pre(binop("and", binop(">=", ident("idx"), lit(0)), binop(">=", access(ident("acc"), "total"), lit(0)))),
                post(binop(">=", access(ident("result"), "total"), access(ident("acc"), "total"))),
            ],
            body: [
                ifExpr(
                    binop(">=", ident("idx"), call("array_length", [ident("xs")])),
                    [ident("acc")],
                    [
                        letExpr("item", call("array_get", [ident("xs"), ident("idx")])),
                        letExpr("next", recExpr("Summary", [
                            { name: "total", value: binop("+", access(ident("acc"), "total"), access(ident("item"), "weight")) },
                            { name: "count", value: binop("+", access(ident("acc"), "count"), lit(1)) },
                        ])),
                        call("rec_ok_z3", [ident("xs"), binop("+", ident("idx"), lit(1)), ident("next")]),
                    ],
                ),
            ],
        });
        const recBad = fnDef({
            name: "rec_bad_z3",
            params: [param("n", INT)],
            returnType: NAMED("Summary"),
            contracts: [
                pre(binop(">=", ident("n"), lit(0))),
                post(binop(">=", access(ident("result"), "count"), lit(0))),
            ],
            body: [
                ifExpr(
                    binop("<=", ident("n"), lit(0)),
                    [recExpr("Summary", [{ name: "total", value: lit(0) }, { name: "count", value: lit(0) }])],
                    [
                        letExpr("sub", call("rec_bad_z3", [binop("-", ident("n"), lit(1))])),
                        recExpr("Summary", [
                            { name: "total", value: access(ident("sub"), "total") },
                            { name: "count", value: binop("-", access(ident("sub"), "count"), lit(1)) },
                        ]),
                    ],
                ),
            ],
        });
        const modRec = mkModule([ITEM_REC(), SUMMARY_REC(), recOk, recBad]);
        const resRecOk = await verifyFunction(z3, recOk, modRec);
        expect(resRecOk.errors).toEqual([]);
        expect(resRecOk.diagnostics).toEqual([]);
        const resRecBad = await verifyFunction(z3, recBad, modRec);
        expect(resRecBad.errors.some(e => e.error === "contract_failure")).toBe(true);

        // 3. Inline uncontracted scalar helper in max(0, helper(arr))
        const sumStep = fnDef({
            name: "sum_step_z3",
            params: [param("acc", INT), param("item", NAMED("Item"))],
            returnType: INT,
            body: [binop("+", ident("acc"), access(ident("item"), "score"))],
        });
        const opaque = fnDef({
            name: "opaque_z3",
            params: [param("xs", ARR(NAMED("Item")))],
            returnType: INT,
            body: [call("array_reduce", [ident("xs"), lit(0), ident("sum_step_z3")])],
        });
        const clamped = fnDef({
            name: "clamped_z3",
            params: [param("xs", ARR(NAMED("Item")))],
            returnType: INT,
            contracts: [post(binop(">=", ident("result"), lit(0)))],
            body: [call("max", [lit(0), call("opaque_z3", [ident("xs")])])],
        });
        const modInline = mkModule([ITEM_REC(), sumStep, opaque, clamped]);
        const resInline = await verifyFunction(z3, clamped, modInline);
        expect(resInline.errors).toEqual([]);
        expect(resInline.diagnostics).toEqual([]);

        // 4. json_len(h) >= 0 (pass) and > 0 (fail)
        const jOk = fnDef({
            name: "j_ok_z3",
            params: [param("h", INT)],
            returnType: INT,
            contracts: [post(binop(">=", ident("result"), lit(0)))],
            body: [call("json_len", [ident("h")])],
        });
        const jBad = fnDef({
            name: "j_bad_z3",
            params: [param("h", INT)],
            returnType: INT,
            contracts: [post(binop(">", ident("result"), lit(0)))],
            body: [call("json_len", [ident("h")])],
        });
        const modJ = mkModule([jOk, jBad]);
        expect((await verifyFunction(z3, jOk, modJ)).errors).toEqual([]);
        expect((await verifyFunction(z3, jBad, modJ)).errors.some(e => e.error === "contract_failure")).toBe(true);
    });
});

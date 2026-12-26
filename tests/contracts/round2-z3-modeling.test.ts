// =============================================================================
// Round 2 P1 Z3/SMT Modeling Tests (p2-1, p2-2, p2-3)
// =============================================================================
// Covers Mission Control Pilot 2 contract verification fixes:
//   p2-1: Int64 parameters and literals (numeric + string-encoded, including >53-bit)
//   p2-2: Array<T> parameter length (__arr_len_<name> >= 0) & array_length(...)
//   p2-3: Abstracting unmodeled let-bound scalars/enums + modular callee postconditions

import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { check } from "../../src/check.js";
import {
    contractVerify,
    verifyFunction,
    verifyCallSitePreconditions,
    clearVerificationCache,
} from "../../src/contracts/verify.js";
import { verifyRecordInvariants } from "../../src/contracts/record-invariants.js";
import { getZ3, resetZ3 } from "../../src/contracts/z3-context.js";
import { createSoundBuiltinSolver } from "../../src/contracts/solver/sound-solver.js";
import type { SolverContext } from "../../src/contracts/solver-context.js";
import type {
    Contract,
    Definition,
    EdictModule,
    EnumDef,
    Expression,
    FunctionDef,
    Param,
    RecordDef,
    TypeExpr,
} from "../../src/ast/nodes.js";

// ---------------------------------------------------------------------------
// AST Builders
// ---------------------------------------------------------------------------

let seq = 0;
const uid = (prefix = "r2") => `${prefix}-${++seq}`;

const INT: TypeExpr = { kind: "basic", name: "Int" };
const INT64: TypeExpr = { kind: "basic", name: "Int64" };
const FLOAT: TypeExpr = { kind: "basic", name: "Float" };
const BOOL: TypeExpr = { kind: "basic", name: "Bool" };
const STRING: TypeExpr = { kind: "basic", name: "String" };
const ARR_INT: TypeExpr = { kind: "array", element: INT };
const NAMED = (name: string): TypeExpr => ({ kind: "named", name });

function lit(value: number | boolean | string, type?: TypeExpr): Expression {
    return { kind: "literal", id: uid("lit"), value, ...(type ? { type } : {}) };
}

function lit64(value: number | string): Expression {
    return { kind: "literal", id: uid("lit64"), value, type: INT64 };
}

function ident(name: string): Expression {
    return { kind: "ident", id: uid("id"), name };
}

function binop(op: string, left: Expression, right: Expression): Expression {
    return { kind: "binop", id: uid("bin"), op: op as any, left, right };
}

function unop(op: "not" | "-", operand: Expression): Expression {
    return { kind: "unop", id: uid("un"), op, operand };
}

function call(fnName: string, args: Expression[]): Expression {
    return { kind: "call", id: uid("call"), fn: ident(fnName), args };
}

function arrExpr(elements: Expression[]): Expression {
    return { kind: "array", id: uid("arr"), elements };
}

function ifExpr(condition: Expression, thenBranch: Expression[], elseBranch: Expression[]): Expression {
    return { kind: "if", id: uid("if"), condition, then: thenBranch, else: elseBranch };
}

function letExpr(name: string, value: Expression, type?: TypeExpr): Expression {
    return { kind: "let", id: uid("let"), name, ...(type ? { type } : {}), value };
}

function recExpr(name: string, fields: { name: string; value: Expression }[], id?: string): Expression {
    return {
        kind: "record_expr",
        id: id ?? uid("rexp"),
        name,
        fields: fields.map(f => ({ kind: "field_init" as const, name: f.name, value: f.value })),
    };
}

function enumCtor(enumName: string, variant: string): Expression {
    return { kind: "enum_constructor", id: uid("ec"), enumName, variant, fields: [] };
}

function matchExpr(
    target: Expression,
    arms: { pattern: any; body: Expression[] }[],
): Expression {
    return {
        kind: "match",
        id: uid("match"),
        target,
        arms: arms.map(a => ({ kind: "arm", id: uid("arm"), pattern: a.pattern, body: a.body })),
    };
}

function param(name: string, type: TypeExpr): Param {
    return { kind: "param", id: uid("p"), name, type };
}

function pre(condition: Expression, id?: string): Contract {
    return { kind: "pre", id: id ?? uid("pre"), condition };
}

function post(condition: Expression, id?: string): Contract {
    return { kind: "post", id: id ?? uid("post"), condition };
}

function fnDef(opts: {
    name: string;
    params?: Param[];
    returnType?: TypeExpr;
    contracts?: Contract[];
    body: Expression[];
    effects?: FunctionDef["effects"];
}): FunctionDef {
    return {
        kind: "fn",
        id: uid(`fn-${opts.name}`),
        name: opts.name,
        export: true,
        params: opts.params ?? [],
        effects: opts.effects ?? ["pure"],
        returnType: opts.returnType ?? INT,
        contracts: opts.contracts ?? [],
        body: opts.body,
    };
}

function recordDef(
    name: string,
    fields: { name: string; type: TypeExpr }[],
    invariants?: Contract[],
): RecordDef {
    return {
        kind: "record",
        id: uid(`rec-${name}`),
        name,
        fields: fields.map(f => ({ kind: "field", id: uid(`fld-${f.name}`), name: f.name, type: f.type })),
        ...(invariants ? { invariants } : {}),
    };
}

function enumDef(name: string, variants: string[]): EnumDef {
    return {
        kind: "enum",
        id: uid(`enum-${name}`),
        name,
        variants: variants.map(v => ({ kind: "variant", id: uid(`var-${v}`), name: v, fields: [] })),
    };
}

function mkModule(definitions: Definition[], name = "round2_z3_modeling"): EdictModule {
    return {
        kind: "module",
        id: uid("mod"),
        name,
        imports: [],
        definitions,
    };
}

beforeEach(() => {
    clearVerificationCache();
});

afterAll(() => resetZ3());

// =============================================================================
// p2-1: Int64 params and literals in Z3/SMT
// =============================================================================

describe("p2-1: Int64 parameters and literals in Z3/SMT", () => {
    it("verifies sum_i64(a: Int64, b: Int64) -> Int64 with post: result == a + b with 0 diagnostics and status 'verified'", async () => {
        const sumI64 = fnDef({
            name: "sum_i64",
            params: [param("a", INT64), param("b", INT64)],
            returnType: INT64,
            contracts: [post(binop("==", ident("result"), binop("+", ident("a"), ident("b"))))],
            body: [binop("+", ident("a"), ident("b"))],
        });

        const res = await check(mkModule([sumI64]));
        expect(res.ok).toBe(true);
        expect(res.errors).toEqual([]);
        expect(res.diagnostics).toEqual([]);
        expect(res.verdict?.status).toBe("verified");
        expect(res.coverage?.contracts).toEqual({ proven: 1, skipped: 0, total: 1 });
    });

    it("catches mutated sum_i64 postcondition (result == a + b + 1i64) with counterexample", async () => {
        const badSumI64 = fnDef({
            name: "sum_i64_bad",
            params: [param("a", INT64), param("b", INT64)],
            returnType: INT64,
            contracts: [
                post(binop("==", ident("result"), binop("+", binop("+", ident("a"), ident("b")), lit64(1)))),
            ],
            body: [binop("+", ident("a"), ident("b"))],
        });

        const res = await check(mkModule([badSumI64]));
        expect(res.ok).toBe(false);
        expect(res.errors).toHaveLength(1);
        expect(res.errors[0]!.error).toBe("contract_failure");
    });

    it("verifies 41-bit epoch ms timestamp Int64 arithmetic and rejects broken timestamp postcondition", async () => {
        const EPOCH_MS = 1700000000000;
        const advanceTs = fnDef({
            name: "advance_ts",
            params: [param("ts", INT64), param("delta", INT64)],
            returnType: INT64,
            contracts: [
                pre(binop("and", binop(">=", ident("ts"), lit64(EPOCH_MS)), binop(">=", ident("delta"), lit64(0)))),
                post(binop(">=", ident("result"), lit64(EPOCH_MS))),
            ],
            body: [binop("+", ident("ts"), ident("delta"))],
        });

        const okRes = await check(mkModule([advanceTs]));
        expect(okRes.ok).toBe(true);
        expect(okRes.diagnostics).toEqual([]);
        expect(okRes.verdict?.status).toBe("verified");

        const brokenAdvance = fnDef({
            name: "broken_advance_ts",
            params: [param("ts", INT64), param("delta", INT64)],
            returnType: INT64,
            contracts: [
                pre(binop(">=", ident("ts"), lit64(EPOCH_MS))),
                post(binop(">=", ident("result"), lit64(EPOCH_MS))),
            ],
            body: [binop("+", ident("ts"), ident("delta"))],
        });

        const failRes = await check(mkModule([brokenAdvance]));
        expect(failRes.ok).toBe(false);
        expect(failRes.errors[0]!.error).toBe("contract_failure");
    });

    it("supports string-encoded Int64 literals (safe and >53-bit via Z3 fallback) and catches violations", async () => {
        const safeStrFn = fnDef({
            name: "above_5b",
            params: [param("x", INT64)],
            returnType: INT64,
            contracts: [
                pre(binop(">=", ident("x"), lit64("5000000000"))),
                post(binop(">", ident("result"), lit64("5000000000"))),
            ],
            body: [binop("+", ident("x"), lit64(1))],
        });
        const safeRes = await check(mkModule([safeStrFn]));
        expect(safeRes.ok).toBe(true);
        expect(safeRes.diagnostics).toEqual([]);
        expect(safeRes.verdict?.status).toBe("verified");

        // > 2^53 - 1 string-encoded Int64 literal exercises Tier 2 Z3 exact integer fallback
        const hugeStrFn = fnDef({
            name: "huge_i64",
            params: [param("x", INT64)],
            returnType: INT64,
            contracts: [
                pre(binop(">=", ident("x"), lit64("9223372036854770000"))),
                post(binop(">", ident("result"), lit64("9223372036854770000"))),
            ],
            body: [binop("+", ident("x"), lit64("100"))],
        });
        const hugeRes = await check(mkModule([hugeStrFn]));
        expect(hugeRes.ok).toBe(true);
        expect(hugeRes.diagnostics).toEqual([]);
        expect(hugeRes.verdict?.status).toBe("verified");

        const hugeBadFn = fnDef({
            name: "huge_i64_bad",
            params: [param("x", INT64)],
            returnType: INT64,
            contracts: [
                pre(binop(">=", ident("x"), lit64("9223372036854770000"))),
                post(binop(">", ident("result"), lit64("9223372036854770500"))),
            ],
            body: [binop("+", ident("x"), lit64("100"))],
        });
        const hugeBadRes = await check(mkModule([hugeBadFn]));
        expect(hugeBadRes.ok).toBe(false);
        expect(hugeBadRes.errors[0]!.error).toBe("contract_failure");
    });

    it("models intToInt64 widening and verifies Int64 call-site preconditions & record invariants", async () => {
        const spanRec = recordDef(
            "TimeSpan",
            [
                { name: "start_ms", type: INT64 },
                { name: "end_ms", type: INT64 },
            ],
            [post(binop("<=", ident("start_ms"), ident("end_ms")), "inv-span")],
        );

        const mkSpan = fnDef({
            name: "mk_span",
            params: [param("start", INT64), param("dur", INT64)],
            returnType: NAMED("TimeSpan"),
            contracts: [pre(binop(">=", ident("dur"), lit64(0)))],
            body: [
                recExpr("TimeSpan", [
                    { name: "start_ms", value: ident("start") },
                    { name: "end_ms", value: binop("+", ident("start"), ident("dur")) },
                ]),
            ],
        });

        const goodCaller = fnDef({
            name: "good_span_caller",
            params: [param("now_ms", INT64)],
            returnType: NAMED("TimeSpan"),
            body: [call("mk_span", [ident("now_ms"), lit64(500)])],
        });

        const okRes = await check(mkModule([spanRec, mkSpan, goodCaller]));
        expect(okRes.ok).toBe(true);
        expect(okRes.diagnostics).toEqual([]);
        expect(okRes.verdict?.status).toBe("verified");

        const badCaller = fnDef({
            name: "bad_span_caller",
            params: [param("now_ms", INT64)],
            returnType: NAMED("TimeSpan"),
            body: [call("mk_span", [ident("now_ms"), lit64(-10)])],
        });
        const badRes = await check(mkModule([spanRec, mkSpan, badCaller]));
        expect(badRes.ok).toBe(false);
        expect(badRes.errors.some(e => e.error === "precondition_not_met")).toBe(true);

        // Also verify lossless intToInt64 widening in SMT contracts (0 skipped contracts)
        const widenSpan = fnDef({
            name: "mk_span_widen",
            params: [param("start", INT64), param("dur", INT)],
            returnType: NAMED("TimeSpan"),
            contracts: [pre(binop(">=", ident("dur"), lit(0)))],
            body: [
                recExpr("TimeSpan", [
                    { name: "start_ms", value: ident("start") },
                    { name: "end_ms", value: binop("+", ident("start"), call("intToInt64", [ident("dur")])) },
                ]),
            ],
        });
        const widenRes = await check(mkModule([spanRec, widenSpan]));
        expect(widenRes.ok).toBe(true);
        expect(widenRes.diagnostics).toEqual([]);
        expect(widenRes.verdict?.skippedContracts).toEqual([]);
    });

    it("maintains Tier 1 (sound-solver) and Tier 2 (Z3) parity on Int64 contracts", async () => {
        const z3 = (await getZ3()) as unknown as SolverContext;
        const sound = createSoundBuiltinSolver();

        const fnOk = fnDef({
            name: "sum_i64",
            params: [param("a", INT64), param("b", INT64)],
            returnType: INT64,
            contracts: [post(binop("==", ident("result"), binop("+", ident("a"), ident("b"))))],
            body: [binop("+", ident("a"), ident("b"))],
        });
        const modOk = mkModule([fnOk]);
        expect((await verifyFunction(z3, fnOk, modOk)).errors).toHaveLength(0);
        expect((await verifyFunction(sound, fnOk, modOk)).errors).toHaveLength(0);

        const fnBad = fnDef({
            name: "sum_i64_bad",
            params: [param("a", INT64), param("b", INT64)],
            returnType: INT64,
            contracts: [post(binop(">", ident("result"), binop("+", ident("a"), ident("b"))))],
            body: [binop("+", ident("a"), ident("b"))],
        });
        const modBad = mkModule([fnBad]);
        expect((await verifyFunction(z3, fnBad, modBad)).errors[0]!.error).toBe("contract_failure");
        expect((await verifyFunction(sound, fnBad, modBad)).errors[0]!.error).toBe("contract_failure");
    });
});

// =============================================================================
// p2-2: Array<T> parameter length (__arr_len_<name> >= 0) & array_length(...)
// =============================================================================

describe("p2-2: Array<T> parameter length modeling in Z3/SMT", () => {
    it("verifies scan_arr(xs, array_length(xs), 0) with pre: rem >= 0 cleanly with 0 diagnostics and status 'verified'", async () => {
        const scanArr = fnDef({
            name: "scan_arr",
            params: [param("arr", ARR_INT), param("rem", INT), param("acc", INT)],
            returnType: INT,
            contracts: [
                pre(binop(">=", ident("rem"), lit(0))),
                pre(binop("<=", ident("rem"), call("array_length", [ident("arr")]))),
            ],
            body: [
                ifExpr(
                    binop("==", ident("rem"), lit(0)),
                    [ident("acc")],
                    [call("scan_arr", [ident("arr"), binop("-", ident("rem"), lit(1)), binop("+", ident("acc"), lit(1))])],
                ),
            ],
        });

        const runScan = fnDef({
            name: "run_scan",
            params: [param("xs", ARR_INT)],
            returnType: INT,
            body: [call("scan_arr", [ident("xs"), call("array_length", [ident("xs")]), lit(0)])],
        });

        const res = await check(mkModule([scanArr, runScan]));
        expect(res.ok).toBe(true);
        expect(res.errors).toEqual([]);
        expect(res.diagnostics).toEqual([]);
        expect(res.verdict?.status).toBe("verified");
    });

    it("rejects unguarded scan_arr(xs, array_length(xs) - 1, 0) with precondition_not_met and array_length(xs)=0 counterexample", async () => {
        const scanArr = fnDef({
            name: "scan_arr",
            params: [param("arr", ARR_INT), param("rem", INT), param("acc", INT)],
            returnType: INT,
            contracts: [pre(binop(">=", ident("rem"), lit(0)))],
            body: [ident("acc")],
        });

        const badCaller = fnDef({
            name: "bad_scan",
            params: [param("xs", ARR_INT)],
            returnType: INT,
            body: [call("scan_arr", [ident("xs"), binop("-", call("array_length", [ident("xs")]), lit(1)), lit(0)])],
        });

        const res = await check(mkModule([scanArr, badCaller]));
        expect(res.ok).toBe(false);
        expect(res.errors).toHaveLength(1);
        expect(res.errors[0]!.error).toBe("precondition_not_met");
        expect((res.errors[0] as any).counterexample["array_length(xs)"]).toBe("0");
    });

    it("verifies guarded scan_arr(xs, array_length(xs) - 1, 0) when array_length(xs) > 0", async () => {
        const scanArr = fnDef({
            name: "scan_arr",
            params: [param("arr", ARR_INT), param("rem", INT), param("acc", INT)],
            returnType: INT,
            contracts: [pre(binop(">=", ident("rem"), lit(0)))],
            body: [ident("acc")],
        });

        const guardedCaller = fnDef({
            name: "guarded_scan",
            params: [param("xs", ARR_INT)],
            returnType: INT,
            body: [
                ifExpr(
                    binop(">", call("array_length", [ident("xs")]), lit(0)),
                    [call("scan_arr", [ident("xs"), binop("-", call("array_length", [ident("xs")]), lit(1)), lit(0)])],
                    [lit(0)],
                ),
            ],
        });

        const res = await check(mkModule([scanArr, guardedCaller]));
        expect(res.ok).toBe(true);
        expect(res.diagnostics).toEqual([]);
        expect(res.verdict?.status).toBe("verified");
    });

    it("translates array_length on array literals and let-bound arrays accurately", async () => {
        const needInBounds = fnDef({
            name: "need_in_bounds",
            params: [param("arr", ARR_INT), param("n", INT)],
            returnType: INT,
            contracts: [
                pre(binop(">=", ident("n"), lit(0))),
                pre(binop("<=", ident("n"), call("array_length", [ident("arr")]))),
            ],
            body: [ident("n")],
        });

        const okLitCaller = fnDef({
            name: "ok_lit",
            params: [],
            returnType: INT,
            contracts: [post(binop("==", ident("result"), lit(3)))],
            body: [
                letExpr("nums", arrExpr([lit(10), lit(20), lit(30)]), ARR_INT),
                call("need_in_bounds", [ident("nums"), call("array_length", [arrExpr([lit(1), lit(2), lit(3)])])]),
            ],
        });

        const okRes = await check(mkModule([needInBounds, okLitCaller]));
        expect(okRes.ok).toBe(true);
        expect(okRes.diagnostics).toEqual([]);
        expect(okRes.verdict?.status).toBe("verified");

        const badLitCaller = fnDef({
            name: "bad_lit",
            params: [],
            returnType: INT,
            body: [call("need_in_bounds", [arrExpr([lit(10), lit(20)]), lit(3)])],
        });
        const badRes = await check(mkModule([needInBounds, badLitCaller]));
        expect(badRes.ok).toBe(false);
        expect(badRes.errors.some(e => e.error === "precondition_not_met")).toBe(true);
    });

    it("proves array_length(xs) >= 0 postcondition and catches array_length(xs) > 0 without precondition", async () => {
        const lenNonNeg = fnDef({
            name: "len_nonneg",
            params: [param("xs", ARR_INT)],
            returnType: INT,
            contracts: [post(binop(">=", ident("result"), lit(0)))],
            body: [call("array_length", [ident("xs")])],
        });
        const okRes = await check(mkModule([lenNonNeg]));
        expect(okRes.ok).toBe(true);
        expect(okRes.diagnostics).toEqual([]);
        expect(okRes.verdict?.status).toBe("verified");

        const lenPosBad = fnDef({
            name: "len_pos_bad",
            params: [param("xs", ARR_INT)],
            returnType: INT,
            contracts: [post(binop(">", ident("result"), lit(0)))],
            body: [call("array_length", [ident("xs")])],
        });
        const badRes = await contractVerify(mkModule([lenPosBad]));
        expect(badRes.errors).toHaveLength(1);
        expect(badRes.errors[0]!.error).toBe("contract_failure");
        expect((badRes.errors[0] as any).counterexample["array_length(xs)"]).toBe("0");
    });

    it("verifies record invariants referencing array_length(items) and checks Tier 1 vs Tier 2 Z3 parity", async () => {
        const nonEmptyBatch = recordDef(
            "Batch",
            [{ name: "items", type: ARR_INT }],
            [post(binop(">", call("array_length", [ident("items")]), lit(0)), "inv-batch-nonempty")],
        );

        const goodBatch = fnDef({
            name: "mk_batch",
            params: [param("xs", ARR_INT)],
            returnType: NAMED("Batch"),
            contracts: [pre(binop(">", call("array_length", [ident("xs")]), lit(0)))],
            body: [recExpr("Batch", [{ name: "items", value: ident("xs") }])],
        });
        const okRes = await check(mkModule([nonEmptyBatch, goodBatch]));
        expect(okRes.ok).toBe(true);
        expect(okRes.verdict?.status).toBe("verified");

        const badBatch = fnDef({
            name: "mk_empty_batch",
            params: [],
            returnType: NAMED("Batch"),
            body: [recExpr("Batch", [{ name: "items", value: arrExpr([]) }], "re-empty-batch")],
        });
        const badRes = await check(mkModule([nonEmptyBatch, badBatch]));
        expect(badRes.ok).toBe(false);
        expect(badRes.errors[0]).toMatchObject({
            error: "record_invariant_violation",
            nodeId: "re-empty-batch",
            recordName: "Batch",
        });

        // Tier 1 vs Tier 2 Z3 callsite parity
        const z3 = (await getZ3()) as unknown as SolverContext;
        const sound = createSoundBuiltinSolver();
        const callee = fnDef({
            name: "need_pos_len",
            params: [param("a", ARR_INT)],
            returnType: INT,
            contracts: [pre(binop(">", call("array_length", [ident("a")]), lit(0)))],
            body: [lit(1)],
        });
        const caller = fnDef({
            name: "call_need_pos_len",
            params: [param("xs", ARR_INT)],
            returnType: INT,
            body: [call("need_pos_len", [ident("xs")])],
        });
        const mod = mkModule([callee, caller]);
        const fnMap = new Map<string, FunctionDef>([
            ["need_pos_len", callee],
            ["call_need_pos_len", caller],
        ]);
        expect((await verifyCallSitePreconditions(z3, caller, fnMap, mod)).errors[0]!.error).toBe("precondition_not_met");
        expect((await verifyCallSitePreconditions(sound, caller, fnMap, mod)).errors[0]!.error).toBe("precondition_not_met");
    });
});

// =============================================================================
// p2-3: Abstract unmodeled let-bound scalars + modular callee postconditions
// =============================================================================

describe("p2-3: Abstract unmodeled let-bound scalars and modular postconditions", () => {
    /**
     * Build the exact Mission Control `ci` module repro:
     *   let live: Bool = is_live_status(status);
     *   let is_ok: Bool = is_ok_status(status);
     *   let is_bad: Bool = is_bad_status(status);
     *   let st: Int = classify_status_code(live, is_ok, is_bad);
     *   let conc: Int = classify_conclusion_code(c_ok, c_fail, c_cancel);
     *   RunClassification { status: st, conclusion: conc, is_live: live }
     */
    function buildMissionControlCiModule(opts: {
        omitLetTypes?: boolean;
        mutateStatusOffset?: number;
        invertIsLive?: boolean;
    } = {}): EdictModule {
        const runClassification = recordDef(
            "RunClassification",
            [
                { name: "status", type: INT },
                { name: "conclusion", type: INT },
                { name: "is_live", type: BOOL },
            ],
            [
                post(binop("and", binop(">=", ident("status"), lit(0)), binop("<=", ident("status"), lit(2))), "inv-status-range"),
                post(binop("and", binop(">=", ident("conclusion"), lit(0)), binop("<=", ident("conclusion"), lit(3))), "inv-conc-range"),
                post(binop("implies", ident("is_live"), binop("==", ident("status"), lit(0))), "inv-live-status"),
            ],
        );

        const isLiveStatus = fnDef({
            name: "is_live_status",
            params: [param("status", STRING)],
            returnType: BOOL,
            body: [
                binop("or", binop("==", ident("status"), lit("queued")), binop("==", ident("status"), lit("in_progress"))),
            ],
        });

        const isOkStatus = fnDef({
            name: "is_ok_status",
            params: [param("status", STRING)],
            returnType: BOOL,
            body: [binop("==", ident("status"), lit("completed"))],
        });

        const isBadStatus = fnDef({
            name: "is_bad_status",
            params: [param("status", STRING)],
            returnType: BOOL,
            body: [binop("==", ident("status"), lit("failed"))],
        });

        const classifyStatusCode = fnDef({
            name: "classify_status_code",
            params: [param("live", BOOL), param("is_ok", BOOL), param("is_bad", BOOL)],
            returnType: INT,
            contracts: [
                post(binop("and", binop(">=", ident("result"), lit(0)), binop("<=", ident("result"), lit(2)))),
                post(binop("implies", ident("live"), binop("==", ident("result"), lit(0)))),
            ],
            body: [
                ifExpr(
                    ident("live"),
                    [lit(0)],
                    [ifExpr(ident("is_bad"), [lit(2)], [ifExpr(ident("is_ok"), [lit(1)], [lit(1)])])],
                ),
            ],
        });

        const classifyConclusion = fnDef({
            name: "classify_conclusion_code",
            params: [param("is_succ", BOOL), param("is_fail", BOOL), param("is_cancel", BOOL)],
            returnType: INT,
            contracts: [
                post(binop("and", binop(">=", ident("result"), lit(0)), binop("<=", ident("result"), lit(3)))),
            ],
            body: [
                ifExpr(
                    ident("is_succ"),
                    [lit(1)],
                    [ifExpr(ident("is_fail"), [lit(2)], [ifExpr(ident("is_cancel"), [lit(3)], [lit(0)])])],
                ),
            ],
        });

        const statusExpr = opts.mutateStatusOffset
            ? binop("+", ident("st"), lit(opts.mutateStatusOffset))
            : ident("st");
        const isLiveExpr = opts.invertIsLive ? unop("not", ident("live")) : ident("live");
        const T = (t: TypeExpr): TypeExpr | undefined => (opts.omitLetTypes ? undefined : t);

        const classifyRun = fnDef({
            name: "classify_run",
            params: [param("status", STRING), param("conclusion", STRING)],
            returnType: NAMED("RunClassification"),
            body: [
                letExpr("live", call("is_live_status", [ident("status")]), T(BOOL)),
                letExpr("is_ok", call("is_ok_status", [ident("status")]), T(BOOL)),
                letExpr("is_bad", call("is_bad_status", [ident("status")]), T(BOOL)),
                letExpr("c_ok", binop("==", ident("conclusion"), lit("success")), T(BOOL)),
                letExpr("c_fail", binop("==", ident("conclusion"), lit("failure")), T(BOOL)),
                letExpr("c_cancel", binop("==", ident("conclusion"), lit("cancelled")), T(BOOL)),
                letExpr("st", call("classify_status_code", [ident("live"), ident("is_ok"), ident("is_bad")]), T(INT)),
                letExpr("conc", call("classify_conclusion_code", [ident("c_ok"), ident("c_fail"), ident("c_cancel")]), T(INT)),
                recExpr(
                    "RunClassification",
                    [
                        { name: "status", value: statusExpr },
                        { name: "conclusion", value: ident("conc") },
                        { name: "is_live", value: isLiveExpr },
                    ],
                    "re-run-classification",
                ),
            ],
        });

        return mkModule(
            [runClassification, isLiveStatus, isOkStatus, isBadStatus, classifyStatusCode, classifyConclusion, classifyRun],
            "mission_control_ci",
        );
    }

    it("verifies exact Mission Control classify_run -> RunClassification repro with status 'verified'", async () => {
        const res = await check(buildMissionControlCiModule());
        expect(res.ok).toBe(true);
        expect(res.errors).toEqual([]);
        expect(res.diagnostics).toEqual([]);
        expect(res.verdict?.status).toBe("verified");
    });

    it("verifies Mission Control repro even when let type annotations are omitted (inferred from callee returnType)", async () => {
        const res = await check(buildMissionControlCiModule({ omitLetTypes: true }));
        expect(res.ok).toBe(true);
        expect(res.errors).toEqual([]);
        expect(res.diagnostics).toEqual([]);
        expect(res.verdict?.status).toBe("verified");
    });

    it("catches mutated RunClassification invariants (record_invariant_violation, not contract_verification_unsupported)", async () => {
        const badRange = await check(buildMissionControlCiModule({ mutateStatusOffset: 1 }));
        expect(badRange.ok).toBe(false);
        expect(badRange.errors.some(e => e.error === "record_invariant_violation")).toBe(true);
        expect(badRange.errors.some(e => e.error === "contract_verification_unsupported")).toBe(false);

        const badImplication = await check(buildMissionControlCiModule({ invertIsLive: true }));
        expect(badImplication.ok).toBe(false);
        expect(badImplication.errors.some(e => e.error === "record_invariant_violation")).toBe(true);
        expect(badImplication.errors.some(e => e.error === "contract_verification_unsupported")).toBe(false);
    });

    it("uses modular callee postconditions when callee body cannot be inlined (non-pure effect)", async () => {
        const runClassification = recordDef(
            "RunClassification",
            [
                { name: "status", type: INT },
                { name: "is_live", type: BOOL },
            ],
            [
                post(binop("and", binop(">=", ident("status"), lit(0)), binop("<=", ident("status"), lit(2))), "inv-mod-range"),
                post(binop("implies", ident("is_live"), binop("==", ident("status"), lit(0))), "inv-mod-live"),
            ],
        );

        // Marked effects: ["reads"] so translateCall CANNOT inline its body —
        // proving RunClassification relies purely on modular postcondition assertion!
        const opaqueClassify = fnDef({
            name: "opaque_classify",
            params: [param("live", BOOL), param("is_ok", BOOL)],
            effects: ["reads"],
            returnType: INT,
            contracts: [
                post(binop("and", binop(">=", ident("result"), lit(0)), binop("<=", ident("result"), lit(2)))),
                post(binop("implies", ident("live"), binop("==", ident("result"), lit(0)))),
            ],
            body: [ifExpr(ident("live"), [lit(0)], [ifExpr(ident("is_ok"), [lit(1)], [lit(2)])])],
        });

        const okCaller = fnDef({
            name: "build_ok",
            params: [param("status", STRING)],
            effects: ["reads"],
            returnType: NAMED("RunClassification"),
            body: [
                letExpr("live", binop("==", ident("status"), lit("in_progress")), BOOL),
                letExpr("is_ok", binop("==", ident("status"), lit("completed")), BOOL),
                letExpr("st", call("opaque_classify", [ident("live"), ident("is_ok")]), INT),
                recExpr("RunClassification", [
                    { name: "status", value: ident("st") },
                    { name: "is_live", value: ident("live") },
                ]),
            ],
        });

        const okRes = await check(mkModule([runClassification, opaqueClassify, okCaller]));
        expect(okRes.ok).toBe(true);
        expect(okRes.errors).toEqual([]);
        expect(okRes.diagnostics).toEqual([]);
        expect(okRes.verdict?.status).toBe("verified");

        // Mutated: status: st + 1 violates status <= 2 and live => status == 0
        const badCaller = fnDef({
            name: "build_bad",
            params: [param("status", STRING)],
            effects: ["reads"],
            returnType: NAMED("RunClassification"),
            body: [
                letExpr("live", binop("==", ident("status"), lit("in_progress")), BOOL),
                letExpr("is_ok", binop("==", ident("status"), lit("completed")), BOOL),
                letExpr("st", call("opaque_classify", [ident("live"), ident("is_ok")]), INT),
                recExpr(
                    "RunClassification",
                    [
                        { name: "status", value: binop("+", ident("st"), lit(1)) },
                        { name: "is_live", value: ident("live") },
                    ],
                    "re-mod-bad",
                ),
            ],
        });

        const badRes = await check(mkModule([runClassification, opaqueClassify, badCaller]));
        expect(badRes.ok).toBe(false);
        expect(badRes.errors.some(e => e.error === "record_invariant_violation")).toBe(true);
    });

    it("abstracts unmodeled unit Enum, Float, and Int64 let bindings cleanly with bounds and postconditions", async () => {
        const phaseEnum = enumDef("Phase", ["Queued", "Running", "Done"]);
        const parsePhase = fnDef({
            name: "parse_phase",
            params: [param("raw", STRING)],
            returnType: NAMED("Phase"),
            body: [
                ifExpr(
                    binop("==", ident("raw"), lit("queued")),
                    [enumCtor("Phase", "Queued")],
                    [
                        ifExpr(
                            binop("==", ident("raw"), lit("running")),
                            [enumCtor("Phase", "Running")],
                            [enumCtor("Phase", "Done")],
                        ),
                    ],
                ),
            ],
        });

        const phaseScore = fnDef({
            name: "phase_score",
            params: [param("raw", STRING)],
            returnType: INT,
            contracts: [
                post(binop("and", binop(">=", ident("result"), lit(1)), binop("<=", ident("result"), lit(3)))),
            ],
            body: [
                letExpr("ph", call("parse_phase", [ident("raw")])),
                matchExpr(ident("ph"), [
                    { pattern: { kind: "constructor", name: "Queued", fields: [] }, body: [lit(1)] },
                    { pattern: { kind: "constructor", name: "Running", fields: [] }, body: [lit(2)] },
                    { pattern: { kind: "constructor", name: "Done", fields: [] }, body: [lit(3)] },
                ]),
            ],
        });

        const enumRes = await check(mkModule([phaseEnum, parsePhase, phaseScore]));
        expect(enumRes.ok).toBe(true);
        expect(enumRes.diagnostics).toEqual([]);
        expect(enumRes.verdict?.status).toBe("verified");

        // Abstracted Float let binding with modular callee postcondition
        const readRate = fnDef({
            name: "read_rate",
            params: [param("k", INT)],
            effects: ["reads"],
            returnType: FLOAT,
            contracts: [
                post(binop("and", binop(">=", ident("result"), lit(0.0, FLOAT)), binop("<=", ident("result"), lit(1.0, FLOAT)))),
            ],
            body: [ifExpr(binop(">", ident("k"), lit(0)), [lit(0.5, FLOAT)], [lit(0.0, FLOAT)])],
        });
        const useRate = fnDef({
            name: "use_rate",
            params: [param("k", INT)],
            effects: ["reads"],
            returnType: FLOAT,
            contracts: [post(binop(">=", ident("result"), lit(0.0, FLOAT)))],
            body: [
                letExpr("r", call("read_rate", [ident("k")]), FLOAT),
                ident("r"),
            ],
        });
        const floatRes = await check(mkModule([readRate, useRate]));
        expect(floatRes.ok).toBe(true);
        expect(floatRes.verdict?.status).toBe("verified");
    });

    it("propagates abstracted let bindings and callee postconditions into call-site precondition checks", async () => {
        const needNonNeg = fnDef({
            name: "need_nonneg",
            params: [param("n", INT)],
            returnType: INT,
            contracts: [pre(binop(">=", ident("n"), lit(0)))],
            body: [ident("n")],
        });

        const opaqueNonNeg = fnDef({
            name: "opaque_nonneg",
            params: [param("x", INT)],
            effects: ["reads"],
            returnType: INT,
            contracts: [post(binop(">=", ident("result"), lit(0)))],
            body: [ifExpr(binop(">=", ident("x"), lit(0)), [ident("x")], [lit(0)])],
        });

        const opaqueUnconstrained = fnDef({
            name: "opaque_any",
            params: [param("x", INT)],
            effects: ["reads"],
            returnType: INT,
            body: [ident("x")],
        });

        const okCaller = fnDef({
            name: "call_with_post",
            params: [param("x", INT)],
            effects: ["reads"],
            returnType: INT,
            body: [
                letExpr("n", call("opaque_nonneg", [ident("x")]), INT),
                call("need_nonneg", [ident("n")]),
            ],
        });
        const okRes = await check(mkModule([needNonNeg, opaqueNonNeg, okCaller]));
        expect(okRes.ok).toBe(true);
        expect(okRes.verdict?.status).toBe("verified");

        const badCaller = fnDef({
            name: "call_without_post",
            params: [param("x", INT)],
            effects: ["reads"],
            returnType: INT,
            body: [
                letExpr("n", call("opaque_any", [ident("x")]), INT),
                call("need_nonneg", [ident("n")]),
            ],
        });
        const badRes = await check(mkModule([needNonNeg, opaqueUnconstrained, badCaller]));
        expect(badRes.ok).toBe(false);
        expect(badRes.errors.some(e => e.error === "precondition_not_met")).toBe(true);
    });

    it("remains sound: prevents circular self-proof on recursive postcondition and guards callee postcondition by callee precondition", async () => {
        // 1. Direct self-recursion MUST NOT circularly assume its own postcondition
        const bogusRec = fnDef({
            name: "bogus_rec",
            params: [param("n", INT)],
            returnType: INT,
            contracts: [post(binop("==", ident("result"), lit(999)))],
            body: [
                letExpr("r", call("bogus_rec", [ident("n")]), INT),
                ident("r"),
            ],
        });
        const bogusRes = await contractVerify(mkModule([bogusRec]));
        expect(bogusRes.errors).toHaveLength(1);
        expect(bogusRes.errors[0]!.error).toBe("contract_failure");

        // 2. Callee postcondition is guarded by callee precondition in standalone verifyRecordInvariants
        const posRec = recordDef("Pos", [{ name: "n", type: INT }], [post(binop(">", ident("n"), lit(0)), "inv-pos")]);
        const reqPosCallee = fnDef({
            name: "opaque_pos",
            params: [param("x", INT)],
            effects: ["reads"],
            returnType: INT,
            contracts: [
                pre(binop(">", ident("x"), lit(0))),
                post(binop(">", ident("result"), lit(0))),
            ],
            body: [ident("x")],
        });
        const unguardedMkPos = fnDef({
            name: "unguarded_mk_pos",
            params: [param("x", INT)],
            effects: ["reads"],
            returnType: NAMED("Pos"),
            body: [
                letExpr("y", call("opaque_pos", [ident("x")]), INT),
                recExpr("Pos", [{ name: "n", value: ident("y") }], "re-unguarded-pos"),
            ],
        });
        const invErrors = await verifyRecordInvariants(mkModule([posRec, reqPosCallee, unguardedMkPos]));
        expect(invErrors).toHaveLength(1);
        expect(invErrors[0]!.error).toBe("record_invariant_violation");

        // 3. Self-shadowing `let x = opaque_inc(x)` evaluates call arg with prior `x`
        const opaqueInc = fnDef({
            name: "opaque_inc",
            params: [param("a", INT)],
            effects: ["reads"],
            returnType: INT,
            contracts: [post(binop("==", ident("result"), binop("+", ident("a"), lit(1))))],
            body: [binop("+", ident("a"), lit(1))],
        });
        const shadowFn = fnDef({
            name: "shadow_inc",
            params: [param("x", INT)],
            effects: ["reads"],
            returnType: NAMED("Pos"),
            contracts: [pre(binop(">=", ident("x"), lit(0)))],
            body: [
                letExpr("x", call("opaque_inc", [ident("x")]), INT),
                recExpr("Pos", [{ name: "n", value: ident("x") }]),
            ],
        });
        const shadowRes = await check(mkModule([posRec, opaqueInc, shadowFn]));
        expect(shadowRes.ok).toBe(true);
        expect(shadowRes.verdict?.status).toBe("verified");
    });
});

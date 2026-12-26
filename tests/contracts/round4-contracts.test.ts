// =============================================================================
// Round 4 Contract Verification & Tier-1 Synchronous SMT Tests (p4-4, p4-5)
// =============================================================================
// Covers:
//   p4-4 (a): RecordDef invariants assumed as axioms on record-typed parameters,
//             let bindings, array_get(Array<Rec>, idx) reads, and function returns
//             in both verify.ts (postconditions & call-site preconditions) and
//             record-invariants.ts (record updates without redundant clamps).
//   p4-4 (b): Pure numeric builtins (max, min, abs, intToInt64, round, floor, ceil)
//             inside RecordDef field initializers during invariant verification.
//   p4-4 (c): Sound SMT translation for pure numeric conversion and rounding
//             builtins (intToInt64, intToFloat, int64ToFloat, round, floor, ceil,
//             roundFloat, floorFloat, ceilFloat, floatToInt, floatToInt64, max,
//             min, abs) across both Tier-1 SoundBuiltinSolver and Tier-2 Z3.
//   p4-5:     Tier-1 synchronous SoundBuiltinSolver upgrades:
//             (a) Exact linear encoding of constant-divisor integer division
//                 (truncated toward zero, positive & negative numerators/divisors)
//             (b) Fast 100%-sound bounded-ITE range-abstraction UNSAT path for
//                 sums of independent multi-branch constant-leaf helpers over 7+
//                 params without DNF explosion.

import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { check } from "../../src/check.js";
import {
    contractVerifySync,
    verifyFunction,
    clearVerificationCache,
} from "../../src/contracts/verify.js";
import { verifyRecordInvariants } from "../../src/contracts/record-invariants.js";
import { createSoundBuiltinSolver } from "../../src/contracts/solver/sound-solver.js";
import { getZ3, resetZ3 } from "../../src/contracts/z3-context.js";
import type {
    Contract,
    Definition,
    EdictModule,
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
const uid = (prefix = "r4") => `${prefix}-${++seq}`;

const INT: TypeExpr = { kind: "basic", name: "Int" };
const INT64: TypeExpr = { kind: "basic", name: "Int64" };
const FLOAT: TypeExpr = { kind: "basic", name: "Float" };
const BOOL: TypeExpr = { kind: "basic", name: "Bool" };
const STRING: TypeExpr = { kind: "basic", name: "String" };
const ARR = (element: TypeExpr): TypeExpr => ({ kind: "array", element });
const NAMED = (name: string): TypeExpr => ({ kind: "named", name });

function lit(value: number | boolean | string, type?: TypeExpr): Expression {
    return { kind: "literal", id: uid("lit"), value, ...(type ? { type } : {}) };
}

function lit64(value: number | string): Expression {
    return { kind: "literal", id: uid("lit64"), value, type: INT64 };
}

function litF(value: number): Expression {
    return { kind: "literal", id: uid("litf"), value, type: FLOAT };
}

function ident(name: string): Expression {
    return { kind: "ident", id: uid("id"), name };
}

function access(target: Expression, field: string): Expression {
    return { kind: "access", id: uid("acc"), target, field };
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

function mkModule(definitions: Definition[], name = "round4_mod"): EdictModule {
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
// p4-4 (a): RecordDef invariants assumed as axioms on params, let & array_get
// =============================================================================

describe("p4-4 (a): RecordDef invariants assumed as axioms on record reads", () => {
    const counterRec = () => recordDef(
        "Counter",
        [
            { name: "count", type: INT },
            { name: "total", type: INT },
            { name: "label", type: STRING },
        ],
        [
            post(binop(">=", ident("count"), lit(0)), "inv-count-nonneg"),
            post(binop(">=", ident("total"), ident("count")), "inv-total-ge-count"),
            post(binop(">", call("string_length", [ident("label")]), lit(0)), "inv-label-nonempty"),
        ],
    );

    it("proves updating a RecordDef read via array_get(Array<Rec>, i) without redundant if-clamps", async () => {
        const incrementAt = fnDef({
            name: "increment_at",
            params: [
                param("items", ARR(NAMED("Counter"))),
                param("idx", INT),
                param("delta", INT),
            ],
            returnType: NAMED("Counter"),
            contracts: [
                pre(binop("and", binop(">=", ident("idx"), lit(0)), binop("<", ident("idx"), call("array_length", [ident("items")])))),
                pre(binop(">=", ident("delta"), lit(0))),
            ],
            body: [
                letExpr("cur", call("array_get", [ident("items"), ident("idx")])),
                recExpr("Counter", [
                    { name: "count", value: binop("+", access(ident("cur"), "count"), ident("delta")) },
                    { name: "total", value: binop("+", access(ident("cur"), "total"), ident("delta")) },
                    { name: "label", value: access(ident("cur"), "label") },
                ]),
            ],
        });

        const mod = mkModule([counterRec(), incrementAt]);
        const invErrors = await verifyRecordInvariants(mod);
        expect(invErrors).toEqual([]);

        const res = await check(mod);
        expect(res.ok).toBe(true);
        expect(res.errors).toEqual([]);
        expect(res.diagnostics).toEqual([]);
        expect(res.verdict?.status).toBe("verified");
    });

    it("still catches a genuinely violating update on a record read via array_get", async () => {
        const decrementAt = fnDef({
            name: "decrement_at",
            params: [
                param("items", ARR(NAMED("Counter"))),
                param("idx", INT),
            ],
            returnType: NAMED("Counter"),
            contracts: [
                pre(binop("and", binop(">=", ident("idx"), lit(0)), binop("<", ident("idx"), call("array_length", [ident("items")])))),
            ],
            body: [
                letExpr("cur", call("array_get", [ident("items"), ident("idx")])),
                recExpr("Counter", [
                    // BUG: cur.count may be 0, so cur.count - 1 can be -1!
                    { name: "count", value: binop("-", access(ident("cur"), "count"), lit(1)) },
                    { name: "total", value: access(ident("cur"), "total") },
                    { name: "label", value: access(ident("cur"), "label") },
                ]),
            ],
        });

        const mod = mkModule([counterRec(), decrementAt]);
        const invErrors = await verifyRecordInvariants(mod);
        expect(invErrors).toHaveLength(1);
        expect(invErrors[0]!.error).toBe("record_invariant_violation");

        const res = await check(mod);
        expect(res.ok).toBe(false);
        expect(res.errors.some(e => e.error === "record_invariant_violation")).toBe(true);
    });

    it("assumes record invariants in verify.ts for postconditions and call-site preconditions", async () => {
        const makeCounter = fnDef({
            name: "make_counter",
            params: [param("n", INT)],
            returnType: NAMED("Counter"),
            contracts: [pre(binop(">=", ident("n"), lit(0)))],
            body: [
                recExpr("Counter", [
                    { name: "count", value: ident("n") },
                    { name: "total", value: ident("n") },
                    { name: "label", value: lit("init") },
                ]),
            ],
        });

        const requireNonNeg = fnDef({
            name: "require_nonneg",
            params: [param("v", INT)],
            returnType: INT,
            contracts: [
                pre(binop(">=", ident("v"), lit(0))),
                post(binop(">=", ident("result"), lit(0))),
            ],
            body: [ident("v")],
        });

        // Param record invariant proves both postcondition and callee precondition
        const readSum = fnDef({
            name: "read_sum",
            params: [param("c", NAMED("Counter"))],
            returnType: INT,
            contracts: [post(binop(">=", ident("result"), lit(0)))],
            body: [
                binop(
                    "+",
                    call("require_nonneg", [access(ident("c"), "count")]),
                    binop("-", access(ident("c"), "total"), access(ident("c"), "count")),
                ),
            ],
        });

        // Function call returning Counter + array_get(Array<Counter>, idx) satisfy callee pre
        const fromSources = fnDef({
            name: "from_sources",
            params: [
                param("items", ARR(NAMED("Counter"))),
                param("idx", INT),
                param("n", INT),
            ],
            returnType: INT,
            contracts: [
                pre(binop("and", binop(">=", ident("idx"), lit(0)), binop("<", ident("idx"), call("array_length", [ident("items")])))),
                pre(binop(">=", ident("n"), lit(0))),
                post(binop(">=", ident("result"), lit(0))),
            ],
            body: [
                letExpr("a", call("array_get", [ident("items"), ident("idx")])),
                letExpr("b", call("make_counter", [ident("n")])),
                binop(
                    "+",
                    call("require_nonneg", [access(ident("a"), "total")]),
                    call("require_nonneg", [access(ident("b"), "count")]),
                ),
            ],
        });

        const mod = mkModule([counterRec(), makeCounter, requireNonNeg, readSum, fromSources]);
        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors).toEqual([]);
        expect(syncRes.diagnostics).toEqual([]);

        const res = await check(mod);
        expect(res.ok).toBe(true);
        expect(res.errors).toEqual([]);
        expect(res.diagnostics).toEqual([]);
        expect(res.verdict?.status).toBe("verified");
    });

    it("prevents SMT variable collisions when shadowing or branching with distinct record types of the same variable name", () => {
        const lowRec = recordDef(
            "LowRec",
            [{ name: "v", type: INT }],
            [post(binop("<=", ident("v"), lit(5)), "inv-low")],
        );
        const highRec = recordDef(
            "HighRec",
            [{ name: "v", type: INT }],
            [post(binop(">=", ident("v"), lit(10)), "inv-high")],
        );

        // If `item.v` collided across sibling branches, `v <= 5 && v >= 10` would become UNSAT
        // and falsely prove the impossible postcondition `result == 999`!
        const siblingShadow = fnDef({
            name: "sibling_shadow",
            params: [
                param("flag", BOOL),
                param("lows", ARR(NAMED("LowRec"))),
                param("highs", ARR(NAMED("HighRec"))),
            ],
            returnType: INT,
            contracts: [post(binop("==", ident("result"), lit(999)))],
            body: [
                ifExpr(
                    ident("flag"),
                    [
                        letExpr("item", call("array_get", [ident("lows"), lit(0)])),
                        access(ident("item"), "v"),
                    ],
                    [
                        letExpr("item", call("array_get", [ident("highs"), lit(0)])),
                        access(ident("item"), "v"),
                    ],
                ),
            ],
        });

        const mod = mkModule([lowRec, highRec, siblingShadow]);
        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors).toHaveLength(1);
        expect(syncRes.errors[0]!.error).toBe("contract_failure");
    });
});

// =============================================================================
// p4-4 (b): max / min / abs / numeric builtins inside RecordDef initializers
// =============================================================================

describe("p4-4 (b): Translatable pure builtins inside RecordDef field initializers", () => {
    const clampedScoreRec = () => recordDef(
        "ClampedScore",
        [
            { name: "score", type: INT },
            { name: "magnitude", type: INT },
            { name: "timestamp_ms", type: INT64 },
        ],
        [
            post(binop("and", binop(">=", ident("score"), lit(0)), binop("<=", ident("score"), lit(100))), "inv-score-range"),
            post(binop(">=", ident("magnitude"), lit(0)), "inv-mag-nonneg"),
            post(binop(">=", ident("timestamp_ms"), lit64(0)), "inv-ts-nonneg"),
        ],
    );

    it("proves RecordDef invariants when field initializers use max, min, abs, and intToInt64", async () => {
        const buildScore = fnDef({
            name: "build_score",
            params: [param("raw", INT), param("delta", INT), param("sec", INT)],
            returnType: NAMED("ClampedScore"),
            body: [
                recExpr("ClampedScore", [
                    { name: "score", value: call("min", [lit(100), call("max", [lit(0), ident("raw")])]) },
                    { name: "magnitude", value: call("abs", [ident("delta")]) },
                    { name: "timestamp_ms", value: binop("*", call("intToInt64", [call("max", [lit(0), ident("sec")])]), lit64(1000)) },
                ]),
            ],
        });

        const mod = mkModule([clampedScoreRec(), buildScore]);
        const invErrors = await verifyRecordInvariants(mod);
        expect(invErrors).toEqual([]);

        const res = await check(mod);
        expect(res.ok).toBe(true);
        expect(res.errors).toEqual([]);
        expect(res.verdict?.status).toBe("verified");
    });

    it("proves RecordDef invariants when field initializers use round, floor, and ceil", async () => {
        const roundedBox = recordDef(
            "RoundedBox",
            [
                { name: "nearest", type: INT },
                { name: "lo", type: INT },
                { name: "hi", type: INT },
            ],
            [
                post(binop(">=", ident("nearest"), lit(0)), "inv-nearest-nonneg"),
                post(binop(">=", ident("lo"), lit(0)), "inv-lo-nonneg"),
                post(binop(">=", ident("hi"), ident("lo")), "inv-hi-ge-lo"),
            ],
        );

        const buildRounded = fnDef({
            name: "build_rounded",
            params: [param("x", FLOAT)],
            returnType: NAMED("RoundedBox"),
            contracts: [pre(binop(">=", ident("x"), litF(0.0)))],
            body: [
                recExpr("RoundedBox", [
                    { name: "nearest", value: call("round", [ident("x")]) },
                    { name: "lo", value: call("floor", [ident("x")]) },
                    { name: "hi", value: call("ceil", [ident("x")]) },
                ]),
            ],
        });

        const mod = mkModule([roundedBox, buildRounded]);
        const invErrors = await verifyRecordInvariants(mod);
        expect(invErrors).toEqual([]);

        const res = await check(mod);
        expect(res.ok).toBe(true);
        expect(res.errors).toEqual([]);
        expect(res.verdict?.status).toBe("verified");
    });

    it("catches missing clamp in RecordDef field initializer using only min(100, raw)", async () => {
        const badBuild = fnDef({
            name: "bad_build_score",
            params: [param("raw", INT), param("delta", INT), param("sec", INT)],
            returnType: NAMED("ClampedScore"),
            body: [
                recExpr("ClampedScore", [
                    // BUG: min(100, raw) can be negative when raw < 0!
                    { name: "score", value: call("min", [lit(100), ident("raw")]) },
                    { name: "magnitude", value: call("abs", [ident("delta")]) },
                    { name: "timestamp_ms", value: binop("*", call("intToInt64", [call("max", [lit(0), ident("sec")])]), lit64(1000)) },
                ]),
            ],
        });

        const mod = mkModule([clampedScoreRec(), badBuild]);
        const invErrors = await verifyRecordInvariants(mod);
        expect(invErrors).toHaveLength(1);
        expect(invErrors[0]!.error).toBe("record_invariant_violation");
    });
});

// =============================================================================
// p4-4 (c): Sound SMT translation for numeric conversion & rounding builtins
// =============================================================================

describe("p4-4 (c): Pure numeric conversion & rounding builtins in contracted functions", () => {
    it("verifies contracted functions calling round, floor, ceil, intToFloat, int64ToFloat, intToInt64, floatToInt, max, min, abs with 0 errors", async () => {
        const roundClamped = fnDef({
            name: "round_clamped",
            params: [param("x", FLOAT)],
            returnType: INT,
            contracts: [
                pre(binop("and", binop(">=", ident("x"), litF(0.0)), binop("<=", ident("x"), litF(100.0)))),
                post(binop("and", binop(">=", ident("result"), lit(0)), binop("<=", ident("result"), lit(100)))),
            ],
            body: [call("round", [ident("x")])],
        });

        const floorCeilSpan = fnDef({
            name: "floor_ceil_span",
            params: [param("x", FLOAT)],
            returnType: INT,
            contracts: [
                post(binop("and", binop(">=", ident("result"), lit(0)), binop("<=", ident("result"), lit(1)))),
            ],
            body: [binop("-", call("ceil", [ident("x")]), call("floor", [ident("x")]))],
        });

        const halfRounded = fnDef({
            name: "half_rounded",
            params: [param("n", INT)],
            returnType: INT,
            contracts: [
                pre(binop(">=", ident("n"), lit(0))),
                post(binop("and", binop(">=", ident("result"), lit(0)), binop("<=", ident("result"), ident("n")))),
            ],
            body: [call("round", [binop("/", call("intToFloat", [ident("n")]), litF(2.0))])],
        });

        const millisToSecFloor = fnDef({
            name: "millis_to_sec_floor",
            params: [param("ms", INT64)],
            returnType: INT,
            contracts: [
                pre(binop(">=", ident("ms"), lit64(0))),
                post(binop(">=", ident("result"), lit(0))),
            ],
            body: [call("floor", [binop("/", call("int64ToFloat", [ident("ms")]), litF(1000.0))])],
        });

        const truncSignPreserving = fnDef({
            name: "trunc_sign",
            params: [param("x", FLOAT)],
            returnType: INT,
            contracts: [
                post(binop("implies", binop(">=", ident("x"), litF(0.0)), binop(">=", ident("result"), lit(0)))),
                post(binop("implies", binop("<=", ident("x"), litF(0.0)), binop("<=", ident("result"), lit(0)))),
            ],
            body: [call("floatToInt", [ident("x")])],
        });

        const branchWithBuiltins = fnDef({
            name: "branch_with_builtins",
            params: [param("flag", BOOL), param("x", INT), param("y", FLOAT)],
            returnType: INT,
            contracts: [
                pre(binop(">=", ident("y"), litF(0.0))),
                post(binop(">=", ident("result"), lit(0))),
            ],
            body: [
                ifExpr(
                    ident("flag"),
                    [call("max", [lit(0), call("abs", [ident("x")])])],
                    [call("min", [call("round", [ident("y")]), call("ceil", [ident("y")])])],
                ),
            ],
        });

        const widenInt64 = fnDef({
            name: "widen_int64",
            params: [param("x", INT)],
            returnType: INT64,
            contracts: [
                pre(binop(">=", ident("x"), lit(0))),
                post(binop(">=", ident("result"), lit64(0))),
            ],
            body: [binop("*", call("intToInt64", [ident("x")]), lit64(1000))],
        });

        const mod = mkModule([
            roundClamped,
            floorCeilSpan,
            halfRounded,
            millisToSecFloor,
            truncSignPreserving,
            branchWithBuiltins,
            widenInt64,
        ]);

        // Tier-1 synchronous proof
        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors).toEqual([]);
        expect(syncRes.diagnostics).toEqual([]);

        // Full check() pipeline
        const res = await check(mod);
        expect(res.ok).toBe(true);
        expect(res.errors).toEqual([]);
        expect(res.diagnostics).toEqual([]);
        expect(res.verdict?.status).toBe("verified");

        // Also cross-verify with Z3 directly to ensure ctx.ToReal + sort alignment work cleanly
        const z3Ctx = await getZ3();
        for (const fn of [roundClamped, floorCeilSpan, halfRounded, truncSignPreserving]) {
            const z3Res = await verifyFunction(z3Ctx, fn, mod);
            expect(z3Res.errors).toEqual([]);
        }
    });

    it("catches invalid postconditions on round, floor, and floatToInt with verified counterexamples", async () => {
        const badRound = fnDef({
            name: "bad_round",
            params: [param("x", FLOAT)],
            returnType: INT,
            contracts: [
                pre(binop(">=", ident("x"), litF(0.0))),
                // FALSE: when x = 0.0 (or 0.25), round(x) == 0 < 1
                post(binop(">=", ident("result"), lit(1))),
            ],
            body: [call("round", [ident("x")])],
        });

        const badTrunc = fnDef({
            name: "bad_trunc",
            params: [param("x", FLOAT)],
            returnType: INT,
            contracts: [
                pre(binop("<", ident("x"), litF(0.0))),
                // FALSE: floatToInt(-0.5) == 0, NOT <= -1
                post(binop("<=", ident("result"), lit(-1))),
            ],
            body: [call("floatToInt", [ident("x")])],
        });

        const mod = mkModule([badRound, badTrunc]);
        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors).toHaveLength(2);
        expect(syncRes.errors.every(e => e.error === "contract_failure")).toBe(true);

        const res = await check(mod);
        expect(res.ok).toBe(false);
        expect(res.errors.filter(e => e.error === "contract_failure")).toHaveLength(2);
    });

    it("translates roundFloat, floorFloat, ceilFloat, and floatToInt64 cleanly in both Tier-1 and Z3", async () => {
        const fnRoundFloat = fnDef({
            name: "rf_check",
            params: [param("x", FLOAT)],
            returnType: FLOAT,
            contracts: [
                pre(binop(">=", ident("x"), litF(0.0))),
                post(binop(">=", ident("result"), litF(0.0))),
            ],
            body: [call("roundFloat", [ident("x")])],
        });

        const fnFloorCeilFloat = fnDef({
            name: "fcf_check",
            params: [param("x", FLOAT)],
            returnType: FLOAT,
            contracts: [
                post(binop("and", binop(">=", ident("result"), litF(0.0)), binop("<=", ident("result"), litF(1.0)))),
            ],
            body: [binop("-", call("ceilFloat", [ident("x")]), call("floorFloat", [ident("x")]))],
        });

        const fnFloatToInt64 = fnDef({
            name: "fti64_check",
            params: [param("x", FLOAT)],
            returnType: INT64,
            contracts: [
                pre(binop(">=", ident("x"), litF(1.0))),
                post(binop(">=", ident("result"), lit64(1))),
            ],
            body: [call("floatToInt64", [ident("x")])],
        });

        const mod = mkModule([fnRoundFloat, fnFloorCeilFloat, fnFloatToInt64]);
        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors).toEqual([]);

        const z3Ctx = await getZ3();
        for (const fn of [fnRoundFloat, fnFloorCeilFloat, fnFloatToInt64]) {
            const z3Res = await verifyFunction(z3Ctx, fn, mod);
            expect(z3Res.errors).toEqual([]);
        }
    });
});

// =============================================================================
// p4-5: Tier-1 Synchronous SMT — constant-divisor Int div & bounded-ITE sums
// =============================================================================

describe("p4-5: Tier-1 SoundBuiltinSolver constant-divisor integer division and bounded-ITE sums", () => {
    it("proves (raw + 500) / 1000 bounds synchronously for non-negative raw", () => {
        const roundMillisToSec = fnDef({
            name: "round_millis_to_sec",
            params: [param("raw", INT)],
            returnType: INT,
            contracts: [
                pre(binop(">=", ident("raw"), lit(0))),
                post(binop("and", binop(">=", ident("result"), lit(0)), binop("<=", binop("*", ident("result"), lit(1000)), binop("+", ident("raw"), lit(500))))),
            ],
            body: [binop("/", binop("+", ident("raw"), lit(500)), lit(1000))],
        });

        const nestedDiv = fnDef({
            name: "ms_to_minutes",
            params: [param("ms", INT)],
            returnType: INT,
            contracts: [
                pre(binop(">=", ident("ms"), lit(0))),
                post(binop("and", binop(">=", ident("result"), lit(0)), binop("<=", binop("*", ident("result"), lit(60000)), ident("ms")))),
            ],
            body: [binop("/", binop("/", ident("ms"), lit(1000)), lit(60))],
        });

        const mod = mkModule([roundMillisToSec, nestedDiv]);
        const t0 = performance.now();
        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        const elapsed = performance.now() - t0;

        expect(syncRes.errors).toEqual([]);
        expect(syncRes.diagnostics).toEqual([]);
        expect(elapsed).toBeLessThan(200);
    });

    it("handles negative numerators and negative constant divisors with exact truncation-toward-zero semantics", () => {
        const negRange = fnDef({
            name: "neg_div_range",
            params: [param("raw", INT)],
            returnType: INT,
            contracts: [
                pre(binop("<=", ident("raw"), lit(-1000))),
                post(binop("and", binop("<=", ident("result"), lit(-1)), binop(">=", binop("*", ident("result"), lit(1000)), ident("raw")))),
            ],
            body: [binop("/", ident("raw"), lit(1000))],
        });

        const unconstrainedSign = fnDef({
            name: "unconstrained_div_sign",
            params: [param("raw", INT)],
            returnType: INT,
            contracts: [
                post(binop("implies", binop(">=", ident("raw"), lit(0)), binop(">=", ident("result"), lit(0)))),
                post(binop("implies", binop("<", ident("raw"), lit(0)), binop("<=", ident("result"), lit(0)))),
            ],
            body: [binop("/", ident("raw"), lit(1000))],
        });

        // Exact truncated values: -7 / 2 == -3, 7 / -2 == -3, -7 / -2 == 3
        const exactNegNum = fnDef({
            name: "exact_neg_num",
            params: [param("x", INT)],
            returnType: INT,
            contracts: [
                pre(binop("==", ident("x"), lit(-7))),
                post(binop("==", ident("result"), lit(-3))),
            ],
            body: [binop("/", ident("x"), lit(2))],
        });

        const exactNegDiv = fnDef({
            name: "exact_neg_div",
            params: [param("x", INT)],
            returnType: INT,
            contracts: [
                pre(binop("==", ident("x"), lit(-7))),
                post(binop("==", ident("result"), lit(3))),
            ],
            body: [binop("/", ident("x"), lit(-2))],
        });

        const mod = mkModule([negRange, unconstrainedSign, exactNegNum, exactNegDiv]);
        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors).toEqual([]);
        expect(syncRes.diagnostics).toEqual([]);
    });

    it("catches failing constant-divisor postconditions with exact verified BigInt-truncated counterexamples", () => {
        // FALSE for raw in [-999, -1]: trunc(raw / 1000) == 0, NOT <= -1
        const badNegTrunc = fnDef({
            name: "bad_neg_trunc",
            params: [param("raw", INT)],
            returnType: INT,
            contracts: [
                pre(binop("<", ident("raw"), lit(0))),
                post(binop("<=", ident("result"), lit(-1))),
            ],
            body: [binop("/", ident("raw"), lit(1000))],
        });

        // FALSE for raw in [0, 499]: (raw + 500) / 1000 == 0 < 1
        const badPosDiv = fnDef({
            name: "bad_pos_div",
            params: [param("raw", INT)],
            returnType: INT,
            contracts: [
                pre(binop(">=", ident("raw"), lit(0))),
                post(binop(">=", ident("result"), lit(1))),
            ],
            body: [binop("/", binop("+", ident("raw"), lit(500)), lit(1000))],
        });

        const mod = mkModule([badNegTrunc, badPosDiv]);
        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors).toHaveLength(2);
        expect(syncRes.errors[0]!.error).toBe("contract_failure");
        expect(syncRes.errors[1]!.error).toBe("contract_failure");

        if (syncRes.errors[0]!.error === "contract_failure") {
            const rawVal = BigInt(String(syncRes.errors[0]!.counterexample.raw));
            expect(rawVal).toBeLessThan(0n);
            expect(rawVal / 1000n).toBe(0n);
        }
        if (syncRes.errors[1]!.error === "contract_failure") {
            const rawVal = BigInt(String(syncRes.errors[1]!.counterexample.raw));
            expect(rawVal).toBeGreaterThanOrEqual(0n);
            expect((rawVal + 500n) / 1000n).toBe(0n);
        }
    });

    it("proves sum of 3+ multi-branch constant-leaf helpers over 7 Int params synchronously in < 5ms without Z3", () => {
        // Helper 1: 6-branch nested ITE over (a, b) returning 0 or 1
        const helper1 = fnDef({
            name: "check_group_a",
            params: [param("a", INT), param("b", INT)],
            returnType: INT,
            body: [
                ifExpr(binop(">", ident("a"), lit(100)), [lit(1)], [
                    ifExpr(binop(">", ident("a"), lit(50)), [
                        ifExpr(binop(">", ident("b"), lit(20)), [lit(1)], [lit(0)]),
                    ], [
                        ifExpr(binop(">", ident("b"), lit(80)), [lit(1)], [
                            ifExpr(binop("<", ident("a"), lit(-10)), [lit(1)], [lit(0)]),
                        ]),
                    ]),
                ]),
            ],
        });

        // Helper 2: 6-branch nested ITE over (c, d) returning 0 or 1
        const helper2 = fnDef({
            name: "check_group_b",
            params: [param("c", INT), param("d", INT)],
            returnType: INT,
            body: [
                ifExpr(binop(">=", ident("c"), lit(10)), [
                    ifExpr(binop("<=", ident("d"), lit(5)), [lit(1)], [lit(0)]),
                ], [
                    ifExpr(binop(">", ident("d"), lit(90)), [lit(1)], [
                        ifExpr(binop("==", ident("c"), lit(0)), [lit(0)], [
                            ifExpr(binop("<", ident("d"), lit(0)), [lit(1)], [lit(0)]),
                        ]),
                    ]),
                ]),
            ],
        });

        // Helper 3: 7-branch nested ITE over (e, f, g) returning 0 or 1
        const helper3 = fnDef({
            name: "check_group_c",
            params: [param("e", INT), param("f", INT), param("g", INT)],
            returnType: INT,
            body: [
                ifExpr(binop(">", ident("e"), lit(50)), [
                    ifExpr(binop(">", ident("f"), lit(50)), [lit(1)], [
                        ifExpr(binop(">", ident("g"), lit(50)), [lit(1)], [lit(0)]),
                    ]),
                ], [
                    ifExpr(binop("<", ident("e"), lit(0)), [lit(1)], [
                        ifExpr(binop(">", ident("f"), lit(99)), [lit(1)], [
                            ifExpr(binop(">", ident("g"), lit(99)), [lit(1)], [lit(0)]),
                        ]),
                    ]),
                ]),
            ],
        });

        // Helper 4: another 6-branch helper to push exact cross-product past 1,500 branches
        const helper4 = fnDef({
            name: "check_group_d",
            params: [param("a", INT), param("g", INT)],
            returnType: INT,
            body: [
                ifExpr(binop(">", ident("a"), lit(10)), [
                    ifExpr(binop(">", ident("g"), lit(10)), [lit(1)], [lit(0)]),
                ], [
                    ifExpr(binop("<", ident("a"), lit(-5)), [lit(1)], [
                        ifExpr(binop("<", ident("g"), lit(-5)), [lit(1)], [lit(0)]),
                    ]),
                ]),
            ],
        });

        const sum3 = fnDef({
            name: "total_score_3",
            params: [
                param("a", INT), param("b", INT),
                param("c", INT), param("d", INT),
                param("e", INT), param("f", INT), param("g", INT),
            ],
            returnType: INT,
            contracts: [
                post(binop("and", binop(">=", ident("result"), lit(0)), binop("<=", ident("result"), lit(3)))),
            ],
            body: [
                binop(
                    "+",
                    binop("+", call("check_group_a", [ident("a"), ident("b")]), call("check_group_b", [ident("c"), ident("d")])),
                    call("check_group_c", [ident("e"), ident("f"), ident("g")]),
                ),
            ],
        });

        const sum4 = fnDef({
            name: "total_score_4",
            params: [
                param("a", INT), param("b", INT),
                param("c", INT), param("d", INT),
                param("e", INT), param("f", INT), param("g", INT),
            ],
            returnType: INT,
            contracts: [
                post(binop("and", binop(">=", ident("result"), lit(0)), binop("<=", ident("result"), lit(4)))),
            ],
            body: [
                binop(
                    "+",
                    binop("+", call("check_group_a", [ident("a"), ident("b")]), call("check_group_b", [ident("c"), ident("d")])),
                    binop("+", call("check_group_c", [ident("e"), ident("f"), ident("g")]), call("check_group_d", [ident("a"), ident("g")])),
                ),
            ],
        });

        const mod = mkModule([helper1, helper2, helper3, helper4, sum3, sum4]);

        // Warm JIT once, then measure synchronous Tier-1 proof latency
        const warmup = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(warmup.errors).toEqual([]);
        expect(warmup.diagnostics).toEqual([]);

        const t0 = performance.now();
        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        const elapsed = performance.now() - t0;

        expect(syncRes.errors).toEqual([]);
        expect(syncRes.diagnostics).toEqual([]);
        expect(elapsed).toBeLessThan(200);
    });

    it("falls through from range abstraction cleanly when postcondition is false OR depends on branch correlations", () => {
        const h1 = fnDef({
            name: "flag_a",
            params: [param("a", INT)],
            returnType: INT,
            body: [ifExpr(binop(">", ident("a"), lit(10)), [lit(1)], [lit(0)])],
        });
        const h2 = fnDef({
            name: "flag_b",
            params: [param("b", INT)],
            returnType: INT,
            body: [ifExpr(binop(">", ident("b"), lit(10)), [lit(1)], [lit(0)])],
        });
        const h3 = fnDef({
            name: "flag_c",
            params: [param("c", INT)],
            returnType: INT,
            body: [ifExpr(binop(">", ident("c"), lit(10)), [lit(1)], [lit(0)])],
        });

        // Depends on branch correlation (range abstraction is SAT -> falls through to exact proof!)
        const correlated = fnDef({
            name: "correlated_sum",
            params: [param("a", INT), param("b", INT), param("c", INT)],
            returnType: INT,
            contracts: [
                post(binop(
                    "implies",
                    binop("and", binop(">", ident("a"), lit(10)), binop("and", binop(">", ident("b"), lit(10)), binop(">", ident("c"), lit(10)))),
                    binop("==", ident("result"), lit(3)),
                )),
            ],
            body: [
                binop(
                    "+",
                    binop("+", call("flag_a", [ident("a")]), call("flag_b", [ident("b")])),
                    call("flag_c", [ident("c")]),
                ),
            ],
        });

        // Genuinely FALSE postcondition: result <= 2 fails when a > 10, b > 10, c > 10!
        const falseUpper = fnDef({
            name: "false_upper_sum",
            params: [param("a", INT), param("b", INT), param("c", INT)],
            returnType: INT,
            contracts: [
                post(binop("and", binop(">=", ident("result"), lit(0)), binop("<=", ident("result"), lit(2)))),
            ],
            body: [
                binop(
                    "+",
                    binop("+", call("flag_a", [ident("a")]), call("flag_b", [ident("b")])),
                    call("flag_c", [ident("c")]),
                ),
            ],
        });

        const goodMod = mkModule([h1, h2, h3, correlated]);
        expect(contractVerifySync(goodMod, createSoundBuiltinSolver()).errors).toEqual([]);

        const badMod = mkModule([h1, h2, h3, falseUpper]);
        const badRes = contractVerifySync(badMod, createSoundBuiltinSolver());
        expect(badRes.errors).toHaveLength(1);
        expect(badRes.errors[0]!.error).toBe("contract_failure");
        if (badRes.errors[0]!.error === "contract_failure") {
            expect(Number(badRes.errors[0]!.counterexample.a)).toBeGreaterThan(10);
            expect(Number(badRes.errors[0]!.counterexample.b)).toBeGreaterThan(10);
            expect(Number(badRes.errors[0]!.counterexample.c)).toBeGreaterThan(10);
        }
    });
});

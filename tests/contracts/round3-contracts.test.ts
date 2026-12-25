// =============================================================================
// Round 3 Mission Control Proving-Ground Contract Tests (p3-2, p3-6, p3-7)
// =============================================================================
// Covers:
//   p3-2 [P0]: Typed record field access (Bool/Float/Int/Int64/Enum/String/Array),
//              record variable tracking across params & let bindings (record_expr,
//              array_get, fn return), and Bool-sort safety in Not()/termination/verify.
//   p3-6 [P1]: Sound over-approximation for unmodeled branch conditions (if/match/and/or)
//              in mixed (Int, String) functions + accurate unsupported-param blame.
//   p3-7 [P2]: Tier-1 synchronous SoundBuiltinSolver proofs for Int64 epoch-ms thresholds,
//              Float threshold ladders, and multi-branch implies / nested if/else chains,
//              plus soundness negative tests with verified counterexamples.

import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { check } from "../../src/check.js";
import {
    contractVerify,
    contractVerifySync,
    clearVerificationCache,
} from "../../src/contracts/verify.js";
import { verifyTermination } from "../../src/contracts/termination.js";
import { verifyRecordInvariants } from "../../src/contracts/record-invariants.js";
import { createSoundBuiltinSolver } from "../../src/contracts/solver/sound-solver.js";
import { checkAndCompileWithSelfHosted } from "../../src/codegen/self-hosted-compiler.js";
import { resetZ3 } from "../../src/contracts/z3-context.js";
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
const uid = (prefix = "r3") => `${prefix}-${++seq}`;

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
    total?: boolean;
    export?: boolean;
}): FunctionDef {
    return {
        kind: "fn",
        id: uid(`fn-${opts.name}`),
        name: opts.name,
        params: opts.params ?? [],
        effects: opts.effects ?? ["pure"],
        returnType: opts.returnType ?? INT,
        contracts: opts.contracts ?? [],
        ...(opts.total !== undefined ? { total: opts.total } : {}),
        ...(opts.export !== undefined ? { export: opts.export } : {}),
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

function enumDef(name: string, variantNames: string[]): EnumDef {
    return {
        kind: "enum",
        id: uid(`enum-${name}`),
        name,
        variants: variantNames.map(v => ({ kind: "variant", id: uid(`var-${v}`), name: v, fields: [] })),
    };
}

function mkModule(definitions: Definition[], name = "round3_mod"): EdictModule {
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
// p3-2 [P0]: Record Bool/Float/Enum/String/Array fields & Bool-sort safety
// =============================================================================

describe("p3-2 [P0]: Typed record field access and Bool-sort safety", () => {
    const taskRecord = () => recordDef("Task", [
        { name: "active", type: BOOL },
        { name: "score", type: FLOAT },
        { name: "count", type: INT },
        { name: "label", type: STRING },
        { name: "items", type: ARR(INT) },
    ]);

    it("verifies a contracted function branching on a Record Bool field without Not() crash", async () => {
        const scoreTask = fnDef({
            name: "score_task",
            params: [param("t", NAMED("Task"))],
            returnType: INT,
            contracts: [
                post(binop("and", binop(">=", ident("result"), lit(0)), binop("<=", ident("result"), lit(2)))),
                post(binop("implies", access(ident("t"), "active"), binop("==", ident("result"), lit(2)))),
                post(binop("implies", unop("not", access(ident("t"), "active")), binop("==", ident("result"), lit(0)))),
            ],
            body: [
                ifExpr(access(ident("t"), "active"), [lit(2)], [lit(0)]),
            ],
        });

        const mod = mkModule([taskRecord(), scoreTask]);

        // Synchronous Tier-1 check
        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors).toEqual([]);
        expect(syncRes.diagnostics).toEqual([]);

        // Full check() pipeline
        const res = await check(mod);
        expect(res.ok).toBe(true);
        expect(res.errors).toEqual([]);
        expect(res.diagnostics).toEqual([]);
        expect(res.verdict?.status).toBe("verified");
    });

    it("handles Record Bool field in if/else during call-site precondition verification", async () => {
        const needPos = fnDef({
            name: "need_pos",
            params: [param("x", INT)],
            returnType: INT,
            contracts: [pre(binop(">", ident("x"), lit(0)))],
            body: [ident("x")],
        });

        const guardedCaller = fnDef({
            name: "guarded_caller",
            params: [param("t", NAMED("Task")), param("n", INT)],
            returnType: INT,
            contracts: [pre(binop(">", ident("n"), lit(0)))],
            body: [
                ifExpr(
                    access(ident("t"), "active"),
                    [call("need_pos", [ident("n")])],
                    [call("need_pos", [binop("+", ident("n"), lit(1))])],
                ),
            ],
        });

        const goodMod = mkModule([taskRecord(), needPos, guardedCaller]);
        const syncGood = contractVerifySync(goodMod, createSoundBuiltinSolver());
        expect(syncGood.errors).toEqual([]);
        expect((await check(goodMod)).ok).toBe(true);

        const unguardedCaller = fnDef({
            name: "unguarded_caller",
            params: [param("t", NAMED("Task")), param("n", INT)],
            returnType: INT,
            body: [
                ifExpr(
                    access(ident("t"), "active"),
                    [lit(1)],
                    [call("need_pos", [ident("n")])],
                ),
            ],
        });

        const badMod = mkModule([taskRecord(), needPos, unguardedCaller]);
        const syncBad = contractVerifySync(badMod, createSoundBuiltinSolver());
        expect(syncBad.errors.some(e => e.error === "precondition_not_met")).toBe(true);
    });

    it("proves total:true termination for direct self-recursion branching on a Record Bool field", async () => {
        const countDown = fnDef({
            name: "count_down_task",
            params: [param("t", NAMED("Task")), param("n", INT)],
            returnType: INT,
            total: true,
            contracts: [pre(binop(">=", ident("n"), lit(0)))],
            body: [
                ifExpr(
                    binop("<=", ident("n"), lit(0)),
                    [lit(0)],
                    [
                        ifExpr(
                            access(ident("t"), "active"),
                            [binop("+", lit(1), call("count_down_task", [ident("t"), binop("-", ident("n"), lit(1))]))],
                            [call("count_down_task", [ident("t"), binop("-", ident("n"), lit(1))])],
                        ),
                    ],
                ),
            ],
        });

        const mod = mkModule([taskRecord(), countDown]);
        const term = verifyTermination(mod);
        expect(term.errors).toEqual([]);
        expect(term.totalFunctions).toContain("count_down_task");

        const res = await check(mod);
        expect(res.ok).toBe(true);
        expect(res.errors).toEqual([]);
        expect(res.verdict?.status).toBe("verified");
    });

    it("tracks let-bound records from array_get, record_expr, and function return in total:true recursion", async () => {
        const makeTask = fnDef({
            name: "make_task",
            params: [param("flag", BOOL), param("c", INT)],
            returnType: NAMED("Task"),
            body: [
                recExpr("Task", [
                    { name: "active", value: ident("flag") },
                    { name: "score", value: litF(50.0) },
                    { name: "count", value: ident("c") },
                    { name: "label", value: lit("ok") },
                    { name: "items", value: { kind: "array", id: uid("arr"), elements: [] } },
                ]),
            ],
        });

        const sumActive = fnDef({
            name: "sum_active",
            params: [param("tasks", ARR(NAMED("Task"))), param("rem", INT)],
            returnType: INT,
            total: true,
            contracts: [pre(binop(">=", ident("rem"), lit(0)))],
            body: [
                ifExpr(
                    binop("<=", ident("rem"), lit(0)),
                    [lit(0)],
                    [
                        letExpr("item", call("array_get", [ident("tasks"), binop("-", ident("rem"), lit(1))])),
                        ifExpr(
                            access(ident("item"), "active"),
                            [binop("+", lit(1), call("sum_active", [ident("tasks"), binop("-", ident("rem"), lit(1))]))],
                            [call("sum_active", [ident("tasks"), binop("-", ident("rem"), lit(1))])],
                        ),
                    ],
                ),
            ],
        });

        const checkFromFn = fnDef({
            name: "check_from_fn",
            params: [param("flag", BOOL), param("c", INT)],
            returnType: INT,
            contracts: [
                post(binop("and", binop(">=", ident("result"), lit(0)), binop("<=", ident("result"), lit(1)))),
            ],
            body: [
                letExpr("t", call("make_task", [ident("flag"), ident("c")])),
                ifExpr(access(ident("t"), "active"), [lit(1)], [lit(0)]),
            ],
        });

        const checkFromLiteral = fnDef({
            name: "check_from_literal",
            params: [param("flag", BOOL)],
            returnType: INT,
            contracts: [
                post(binop("implies", ident("flag"), binop("==", ident("result"), lit(10)))),
                post(binop("implies", unop("not", ident("flag")), binop("==", ident("result"), lit(5)))),
            ],
            body: [
                letExpr("t", recExpr("Task", [
                    { name: "active", value: ident("flag") },
                    { name: "score", value: litF(80.0) },
                    { name: "count", value: lit(1) },
                    { name: "label", value: lit("x") },
                    { name: "items", value: { kind: "array", id: uid("arr"), elements: [] } },
                ])),
                ifExpr(access(ident("t"), "active"), [lit(10)], [lit(5)]),
            ],
        });

        const mod = mkModule([taskRecord(), makeTask, sumActive, checkFromFn, checkFromLiteral]);
        const term = verifyTermination(mod);
        expect(term.errors).toEqual([]);
        expect(term.totalFunctions).toContain("sum_active");

        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors).toEqual([]);
        expect(syncRes.diagnostics).toEqual([]);
    });

    it("handles Float, unit-Enum, String-length, and Array-length record fields cleanly", async () => {
        const statusEnum = enumDef("RunStatus", ["Ready", "Degraded", "Down"]);
        const healthRec = recordDef("Health", [
            { name: "pct", type: FLOAT },
            { name: "status", type: NAMED("RunStatus") },
            { name: "msg", type: STRING },
            { name: "checks", type: ARR(INT) },
        ]);

        const classifyHealth = fnDef({
            name: "classify_health",
            params: [param("h", NAMED("Health"))],
            returnType: INT,
            contracts: [
                post(binop("and", binop(">=", ident("result"), lit(0)), binop("<=", ident("result"), lit(3)))),
            ],
            body: [
                ifExpr(
                    binop(">=", access(ident("h"), "pct"), litF(90.0)),
                    [lit(3)],
                    [
                        matchExpr(access(ident("h"), "status"), [
                            { pattern: { kind: "constructor", name: "Ready", fields: [] }, body: [lit(2)] },
                            { pattern: { kind: "constructor", name: "Degraded", fields: [] }, body: [lit(1)] },
                            { pattern: { kind: "constructor", name: "Down", fields: [] }, body: [lit(0)] },
                        ]),
                    ],
                ),
            ],
        });

        const totalLengths = fnDef({
            name: "total_lengths",
            params: [param("h", NAMED("Health"))],
            returnType: INT,
            contracts: [post(binop(">=", ident("result"), lit(0)))],
            body: [
                binop(
                    "+",
                    call("string_length", [access(ident("h"), "msg")]),
                    call("array_length", [access(ident("h"), "checks")]),
                ),
            ],
        });

        const mod = mkModule([statusEnum, healthRec, classifyHealth, totalLengths]);
        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors).toEqual([]);
        expect(syncRes.diagnostics).toEqual([]);

        const res = await check(mod);
        expect(res.ok).toBe(true);
        expect(res.verdict?.status).toBe("verified");
    });

    it("verifies record invariants inside an if/else guarded by a Record Bool field without crashing", async () => {
        const checkedBox = recordDef(
            "CheckedBox",
            [{ name: "val", type: INT }],
            [post(binop(">=", ident("val"), lit(0)), "inv-nonneg")],
        );

        const buildBox = fnDef({
            name: "build_box",
            params: [param("t", NAMED("Task"))],
            returnType: NAMED("CheckedBox"),
            body: [
                ifExpr(
                    access(ident("t"), "active"),
                    [recExpr("CheckedBox", [{ name: "val", value: lit(1) }])],
                    [recExpr("CheckedBox", [{ name: "val", value: lit(0) }])],
                ),
            ],
        });

        const mod = mkModule([taskRecord(), checkedBox, buildBox]);
        const invErrors = await verifyRecordInvariants(mod);
        expect(invErrors).toEqual([]);
    });

    it("never throws Expected Bool sort in Not() even if an unknown record type field is negated", () => {
        // Deliberately omit RecordDef for UnknownRec so translateAccess falls back to Int
        const fn = fnDef({
            name: "unknown_rec_recurse",
            params: [param("u", NAMED("UnknownRec")), param("n", INT)],
            returnType: INT,
            total: true,
            contracts: [pre(binop(">=", ident("n"), lit(0)))],
            body: [
                ifExpr(
                    binop("<=", ident("n"), lit(0)),
                    [lit(0)],
                    [
                        ifExpr(
                            access(ident("u"), "flag"),
                            [call("unknown_rec_recurse", [ident("u"), binop("-", ident("n"), lit(1))])],
                            [call("unknown_rec_recurse", [ident("u"), binop("-", ident("n"), lit(1))])],
                        ),
                    ],
                ),
            ],
        });
        const mod = mkModule([fn]);
        // Must not throw! Termination still succeeds because n > 0 => 0 <= n-1 < n holds without u.flag!
        const term = verifyTermination(mod);
        expect(term.errors).toEqual([]);
        expect(term.totalFunctions).toContain("unknown_rec_recurse");
    });
});

// =============================================================================
// p3-6 [P1]: Mixed (Int, String) functions — sound over-approximation & blame
// =============================================================================

describe("p3-6 [P1]: Mixed (Int, String) functions verify without contract_skipped_unsupported_params", () => {
    it("verifies normalize_readiness_state(state_code: Int, detail: String) -> Int with 0 diagnostics and status 'verified'", async () => {
        const normalizeReadiness = fnDef({
            name: "normalize_readiness_state",
            params: [param("state_code", INT), param("detail", STRING)],
            returnType: INT,
            contracts: [
                post(binop("and", binop(">=", ident("result"), lit(0)), binop("<=", ident("result"), lit(4)))),
            ],
            body: [
                ifExpr(
                    binop("==", ident("detail"), lit("ready")),
                    [lit(1)],
                    [
                        ifExpr(
                            call("string_contains", [ident("detail"), lit("warn")]),
                            [lit(2)],
                            [
                                ifExpr(
                                    binop("and", binop(">=", ident("state_code"), lit(0)), binop("<=", ident("state_code"), lit(4))),
                                    [ident("state_code")],
                                    [lit(0)],
                                ),
                            ],
                        ),
                    ],
                ),
            ],
        });

        const mod = mkModule([normalizeReadiness]);
        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors).toEqual([]);
        expect(syncRes.diagnostics).toEqual([]);

        const res = await check(mod);
        expect(res.ok).toBe(true);
        expect(res.errors).toEqual([]);
        expect(res.diagnostics).toEqual([]);
        expect(res.verdict?.status).toBe("verified");
    });

    it("verifies String match returning Int with postcondition (no skipped diagnostic)", async () => {
        const mapLabel = fnDef({
            name: "map_label",
            params: [param("fallback", INT), param("label", STRING)],
            returnType: INT,
            contracts: [
                pre(binop("and", binop(">=", ident("fallback"), lit(0)), binop("<=", ident("fallback"), lit(3)))),
                post(binop("and", binop(">=", ident("result"), lit(0)), binop("<=", ident("result"), lit(3)))),
            ],
            body: [
                matchExpr(ident("label"), [
                    { pattern: { kind: "literal_pattern", value: "ok" }, body: [lit(1)] },
                    { pattern: { kind: "literal_pattern", value: "warn" }, body: [lit(2)] },
                    { pattern: { kind: "literal_pattern", value: "fail" }, body: [lit(3)] },
                    { pattern: { kind: "wildcard" }, body: [ident("fallback")] },
                ]),
            ],
        });

        const mod = mkModule([mapLabel]);
        const res = await check(mod);
        expect(res.ok).toBe(true);
        expect(res.errors).toEqual([]);
        expect(res.diagnostics).toEqual([]);
        expect(res.verdict?.status).toBe("verified");
    });

    it("preserves modeled Int conjunct in mixed (String && Int) condition", async () => {
        const guarded = fnDef({
            name: "guarded_positive",
            params: [param("state_code", INT), param("detail", STRING)],
            returnType: INT,
            contracts: [post(binop(">=", ident("result"), lit(0)))],
            body: [
                ifExpr(
                    binop("and", binop("==", ident("detail"), lit("ready")), binop(">", ident("state_code"), lit(0))),
                    [ident("state_code")],
                    [lit(0)],
                ),
            ],
        });

        const mod = mkModule([guarded]);
        const res = await check(mod);
        expect(res.ok).toBe(true);
        expect(res.errors).toEqual([]);
        expect(res.diagnostics).toEqual([]);
        expect(res.verdict?.status).toBe("verified");
    });

    it("still catches a failing postcondition on one branch of a mixed (Int, String) function with counterexample", async () => {
        const buggy = fnDef({
            name: "buggy_readiness",
            params: [param("state_code", INT), param("detail", STRING)],
            returnType: INT,
            contracts: [
                post(binop("and", binop(">=", ident("result"), lit(0)), binop("<=", ident("result"), lit(4)))),
            ],
            body: [
                ifExpr(
                    binop("==", ident("detail"), lit("ready")),
                    [lit(1)],
                    [
                        ifExpr(
                            binop("and", binop(">=", ident("state_code"), lit(0)), binop("<=", ident("state_code"), lit(4))),
                            [ident("state_code")],
                            [lit(9)], // BUG: exceeds 4!
                        ),
                    ],
                ),
            ],
        });

        const mod = mkModule([buggy]);
        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors).toHaveLength(1);
        expect(syncRes.errors[0]!.error).toBe("contract_failure");

        const res = await check(mod);
        expect(res.ok).toBe(false);
        expect(res.errors.some(e => e.error === "contract_failure")).toBe(true);
    });

    it("does not blame supported Int params when a mixed (Int, String) function skips due to unsupported body", async () => {
        // Postcondition references `result`, body returns a String (unmodeled return type)
        const fn = fnDef({
            name: "format_code",
            params: [param("state_code", INT), param("detail", STRING)],
            returnType: STRING,
            contracts: [post(binop("==", ident("result"), lit("ok")))],
            body: [ident("detail")],
        });

        const res = await contractVerify(mkModule([fn]), { useWorker: false });
        expect(res.errors).toEqual([]);
        const skipDiag = res.diagnostics.find(d => d.diagnostic === "contract_skipped_unsupported_params");
        expect(skipDiag).toBeDefined();
        expect(skipDiag!.detail).toContain("detail");
        expect(skipDiag!.detail).not.toContain("state_code");
    });
});

// =============================================================================
// p3-7 [P2]: Tier-1 Synchronous SMT (Int64 epoch ms, Float ladders, multi-branch implies)
// =============================================================================

describe("p3-7 [P2]: Tier-1 SoundBuiltinSolver proves Int64, Float ladders, and multi-branch implies synchronously", () => {
    it("proves Int64 epoch-ms threshold postconditions (is_within_day & session_need_decision) synchronously", () => {
        const isWithinDay = fnDef({
            name: "is_within_day",
            params: [param("now_ms", INT64), param("note_at_ms", INT64)],
            returnType: BOOL,
            contracts: [
                post(binop("implies", ident("result"), binop("<=", binop("-", ident("now_ms"), ident("note_at_ms")), lit64(86400000)))),
                post(binop("implies", binop(">", binop("-", ident("now_ms"), ident("note_at_ms")), lit64(86400000)), binop("==", ident("result"), lit(false)))),
                post(binop("==", ident("result"), binop("and", binop(">=", ident("now_ms"), ident("note_at_ms")), binop("<=", binop("-", ident("now_ms"), ident("note_at_ms")), lit64(86400000))))),
            ],
            body: [
                binop(
                    "and",
                    binop(">=", ident("now_ms"), ident("note_at_ms")),
                    binop("<=", binop("-", ident("now_ms"), ident("note_at_ms")), lit64(86400000)),
                ),
            ],
        });

        const sessionNeedDecision = fnDef({
            name: "session_need_decision",
            params: [
                param("now_ms", INT64),
                param("waiting_since_ms", INT64),
                param("has_blocker", BOOL),
                param("is_paused", BOOL),
            ],
            returnType: INT,
            contracts: [
                pre(binop(">=", ident("now_ms"), lit64(1766000000000))),
                post(binop("and", binop(">=", ident("result"), lit(0)), binop("<=", ident("result"), lit(2)))),
                post(binop("implies", ident("is_paused"), binop("==", ident("result"), lit(0)))),
                post(binop(
                    "implies",
                    binop("and", unop("not", ident("is_paused")), binop("and", ident("has_blocker"), binop(">", binop("-", ident("now_ms"), ident("waiting_since_ms")), lit64(120000)))),
                    binop("==", ident("result"), lit(2)),
                )),
            ],
            body: [
                ifExpr(
                    ident("is_paused"),
                    [lit(0)],
                    [
                        ifExpr(
                            binop("and", ident("has_blocker"), binop(">", binop("-", ident("now_ms"), ident("waiting_since_ms")), lit64(120000))),
                            [lit(2)],
                            [
                                ifExpr(
                                    binop(">", binop("-", ident("now_ms"), ident("waiting_since_ms")), lit64(120000)),
                                    [lit(1)],
                                    [lit(0)],
                                ),
                            ],
                        ),
                    ],
                ),
            ],
        });

        const mod = mkModule([isWithinDay, sessionNeedDecision]);
        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors).toEqual([]);
        expect(syncRes.diagnostics).toEqual([]);
    });

    it("proves Float (Real) linear threshold if/else ladders and scientific-notation constants synchronously", () => {
        const pctTier = fnDef({
            name: "pct_tier",
            params: [param("pct", FLOAT)],
            returnType: INT,
            contracts: [
                post(binop("and", binop(">=", ident("result"), lit(0)), binop("<=", ident("result"), lit(3)))),
                post(binop("implies", binop(">=", ident("pct"), litF(90.0)), binop("==", ident("result"), lit(3)))),
                post(binop("implies", binop("and", binop("<", ident("pct"), litF(90.0)), binop(">=", ident("pct"), litF(75.0))), binop("==", ident("result"), lit(2)))),
                post(binop("implies", binop("and", binop("<", ident("pct"), litF(75.0)), binop(">=", ident("pct"), litF(50.0))), binop("==", ident("result"), lit(1)))),
                post(binop("implies", binop("<", ident("pct"), litF(50.0)), binop("==", ident("result"), lit(0)))),
            ],
            body: [
                ifExpr(
                    binop(">=", ident("pct"), litF(90.0)),
                    [lit(3)],
                    [
                        ifExpr(
                            binop(">=", ident("pct"), litF(75.0)),
                            [lit(2)],
                            [
                                ifExpr(
                                    binop(">=", ident("pct"), litF(50.0)),
                                    [lit(1)],
                                    [lit(0)],
                                ),
                            ],
                        ),
                    ],
                ),
            ],
        });

        const tinyEps = fnDef({
            name: "above_eps",
            params: [param("x", FLOAT)],
            returnType: INT,
            contracts: [
                pre(binop(">=", ident("x"), litF(1e-7))),
                post(binop("==", ident("result"), lit(1))),
            ],
            body: [
                ifExpr(binop(">", ident("x"), litF(0.0)), [lit(1)], [lit(0)]),
            ],
        });

        const mod = mkModule([pctTier, tinyEps]);
        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors).toEqual([]);
        expect(syncRes.diagnostics).toEqual([]);
    });

    it("proves 8-branch nested if/else ladder + 8-clause implies postcondition and 6+ Bool flags synchronously", () => {
        // 8-branch numeric threshold ladder with single combined 8-implies postcondition
        const thresholds = [95, 90, 80, 70, 60, 50, 30];
        let ladderBody: Expression = lit(0);
        for (let i = thresholds.length - 1; i >= 0; i--) {
            ladderBody = ifExpr(
                binop(">=", ident("score"), lit(thresholds[i]!)),
                [lit(thresholds.length - i)],
                [ladderBody],
            );
        }

        // Combined conjunction of range + 8 branch implications
        let combinedPost: Expression = binop(
            "and",
            binop(">=", ident("result"), lit(0)),
            binop("<=", ident("result"), lit(7)),
        );
        combinedPost = binop(
            "and",
            combinedPost,
            binop("implies", binop(">=", ident("score"), lit(95)), binop("==", ident("result"), lit(7))),
        );
        for (let i = 1; i < thresholds.length; i++) {
            const hi = thresholds[i - 1]!;
            const lo = thresholds[i]!;
            const expected = thresholds.length - i;
            combinedPost = binop(
                "and",
                combinedPost,
                binop(
                    "implies",
                    binop("and", binop("<", ident("score"), lit(hi)), binop(">=", ident("score"), lit(lo))),
                    binop("==", ident("result"), lit(expected)),
                ),
            );
        }
        combinedPost = binop(
            "and",
            combinedPost,
            binop("implies", binop("<", ident("score"), lit(30)), binop("==", ident("result"), lit(0))),
        );

        const gradeLadder = fnDef({
            name: "grade_ladder",
            params: [param("score", INT)],
            returnType: INT,
            contracts: [post(combinedPost)],
            body: [ladderBody],
        });

        // 6-Bool flag priority router (sitrep / ci / prod / needs style)
        const sitrepRouter = fnDef({
            name: "sitrep_priority",
            params: [
                param("is_down", BOOL),
                param("ci_failed", BOOL),
                param("prod_warn", BOOL),
                param("needs_review", BOOL),
                param("has_unread", BOOL),
                param("is_idle", BOOL),
            ],
            returnType: INT,
            contracts: [
                post(binop("and", binop(">=", ident("result"), lit(0)), binop("<=", ident("result"), lit(6)))),
                post(binop("implies", ident("is_down"), binop("==", ident("result"), lit(6)))),
                post(binop("implies", binop("and", unop("not", ident("is_down")), ident("ci_failed")), binop("==", ident("result"), lit(5)))),
                post(binop("implies", binop("and", unop("not", ident("is_down")), binop("and", unop("not", ident("ci_failed")), ident("prod_warn"))), binop("==", ident("result"), lit(4)))),
                post(binop(
                    "implies",
                    binop(
                        "and",
                        unop("not", ident("is_down")),
                        binop(
                            "and",
                            unop("not", ident("ci_failed")),
                            binop(
                                "and",
                                unop("not", ident("prod_warn")),
                                binop(
                                    "and",
                                    unop("not", ident("needs_review")),
                                    binop("and", unop("not", ident("has_unread")), unop("not", ident("is_idle"))),
                                ),
                            ),
                        ),
                    ),
                    binop("==", ident("result"), lit(0)),
                )),
            ],
            body: [
                ifExpr(
                    ident("is_down"),
                    [lit(6)],
                    [
                        ifExpr(
                            ident("ci_failed"),
                            [lit(5)],
                            [
                                ifExpr(
                                    ident("prod_warn"),
                                    [lit(4)],
                                    [
                                        ifExpr(
                                            ident("needs_review"),
                                            [lit(3)],
                                            [
                                                ifExpr(
                                                    ident("has_unread"),
                                                    [lit(2)],
                                                    [ifExpr(ident("is_idle"), [lit(1)], [lit(0)])],
                                                ),
                                            ],
                                        ),
                                    ],
                                ),
                            ],
                        ),
                    ],
                ),
            ],
        });

        const mod = mkModule([gradeLadder, sitrepRouter]);
        const t0 = performance.now();
        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        const elapsed = performance.now() - t0;
        expect(syncRes.errors).toEqual([]);
        expect(syncRes.diagnostics).toEqual([]);
        expect(elapsed).toBeLessThan(100);
    });

    it("soundness negative tests: catches buggy Int64, Float, and multi-branch implies contracts with verified counterexamples", () => {
        // 1. Buggy Int64 threshold (claims result is always true even when now_ms - note_at_ms > 86400000)
        const buggyInt64 = fnDef({
            name: "buggy_within_day",
            params: [param("now_ms", INT64), param("note_at_ms", INT64)],
            returnType: BOOL,
            contracts: [
                pre(binop(">=", ident("now_ms"), lit64(1766000000000))),
                pre(binop(">=", ident("note_at_ms"), lit64(0))),
                post(binop("==", ident("result"), lit(true))),
            ],
            body: [binop("<=", binop("-", ident("now_ms"), ident("note_at_ms")), lit64(86400000))],
        });
        const res1 = contractVerifySync(mkModule([buggyInt64]), createSoundBuiltinSolver());
        expect(res1.errors).toHaveLength(1);
        expect(res1.errors[0]!.error).toBe("contract_failure");
        if (res1.errors[0]!.error === "contract_failure") {
            const nowMs = BigInt(String(res1.errors[0]!.counterexample.now_ms));
            const noteMs = BigInt(String(res1.errors[0]!.counterexample.note_at_ms));
            expect(nowMs).toBeGreaterThanOrEqual(1766000000000n);
            expect(noteMs).toBeGreaterThanOrEqual(0n);
            expect(nowMs - noteMs).toBeGreaterThan(86400000n);
        }

        // 2. Buggy Float threshold (pct >= 75.0 returns 9 instead of 1, violating result <= 2)
        const buggyFloat = fnDef({
            name: "buggy_pct_tier",
            params: [param("pct", FLOAT)],
            returnType: INT,
            contracts: [
                post(binop("and", binop(">=", ident("result"), lit(0)), binop("<=", ident("result"), lit(2)))),
            ],
            body: [
                ifExpr(
                    binop(">=", ident("pct"), litF(90.0)),
                    [lit(2)],
                    [ifExpr(binop(">=", ident("pct"), litF(75.0)), [lit(9)], [lit(0)])],
                ),
            ],
        });
        const res2 = contractVerifySync(mkModule([buggyFloat]), createSoundBuiltinSolver());
        expect(res2.errors).toHaveLength(1);
        expect(res2.errors[0]!.error).toBe("contract_failure");
        if (res2.errors[0]!.error === "contract_failure") {
            const pctVal = Number(res2.errors[0]!.counterexample.pct);
            expect(pctVal).toBeGreaterThanOrEqual(75.0);
            expect(pctVal).toBeLessThan(90.0);
        }

        // 3. Buggy multi-branch implies (middle branch returns wrong tier 0 instead of 2)
        const buggyImplies = fnDef({
            name: "buggy_implies_ladder",
            params: [param("x", INT)],
            returnType: INT,
            contracts: [
                post(binop(
                    "and",
                    binop("implies", binop(">=", ident("x"), lit(90)), binop("==", ident("result"), lit(3))),
                    binop(
                        "and",
                        binop("implies", binop("and", binop("<", ident("x"), lit(90)), binop(">=", ident("x"), lit(70))), binop("==", ident("result"), lit(2))),
                        binop("implies", binop("<", ident("x"), lit(70)), binop("==", ident("result"), lit(0))),
                    ),
                )),
            ],
            body: [
                ifExpr(
                    binop(">=", ident("x"), lit(90)),
                    [lit(3)],
                    [ifExpr(binop(">=", ident("x"), lit(70)), [lit(0)], [lit(0)])], // BUG: returns 0 instead of 2
                ),
            ],
        });
        const res3 = contractVerifySync(mkModule([buggyImplies]), createSoundBuiltinSolver());
        expect(res3.errors).toHaveLength(1);
        expect(res3.errors[0]!.error).toBe("contract_failure");
        if (res3.errors[0]!.error === "contract_failure") {
            const xVal = Number(res3.errors[0]!.counterexample.x);
            expect(xVal).toBeGreaterThanOrEqual(70);
            expect(xVal).toBeLessThan(90);
        }
    });

    it("checkAndCompileWithSelfHosted() compiles contracted Int64/Float/implies module synchronously when compiler.wasm is present", () => {
        const mod = mkModule([
            fnDef({
                name: "main",
                params: [param("now_ms", INT64), param("note_at_ms", INT64)],
                returnType: BOOL,
                export: true,
                contracts: [
                    post(binop("implies", ident("result"), binop("<=", binop("-", ident("now_ms"), ident("note_at_ms")), lit64(86400000)))),
                    post(binop("implies", binop(">", binop("-", ident("now_ms"), ident("note_at_ms")), lit64(86400000)), binop("==", ident("result"), lit(false)))),
                ],
                body: [
                    binop(
                        "and",
                        binop(">=", ident("now_ms"), ident("note_at_ms")),
                        binop("<=", binop("-", ident("now_ms"), ident("note_at_ms")), lit64(86400000)),
                    ),
                ],
            }),
        ], "self_hosted_r3");

        const res = checkAndCompileWithSelfHosted(mod);
        if (res !== null) {
            expect(res.ok).toBe(true);
        }
    });
});

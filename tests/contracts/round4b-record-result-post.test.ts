// =============================================================================
// Round 4b Contract Verification Tests — Record-Returning Postconditions (p4-9)
// =============================================================================
// Verifies that functions returning a RecordDef can state postconditions over
// `result.<field>` (Bool, Int, Int64, Float, unit Enum, String/Array lengths,
// nested records) across:
//   - Direct record_expr constructors (including default field values)
//   - Branched if/else expressions (modeled and unmodeled conditions)
//   - match expressions (unit enum, int + wildcard, and unmodeled string targets)
//   - block expressions, lexical let bindings, record ident passthroughs, and
//     pure record-returning helper calls
//   - Partial modeling: unmodeled String/Array field initializers leave only
//     those fields unconstrained while still proving modeled fields cleanly
//   - Negative soundness: buggy postconditions fail with contract_failure and
//     counterexamples across Tier-1 synchronous solver and Tier-2 Z3.

import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { check } from "../../src/check.js";
import {
    contractVerifySync,
    verifyFunction,
    clearVerificationCache,
} from "../../src/contracts/verify.js";
import { createSoundBuiltinSolver } from "../../src/contracts/solver/sound-solver.js";
import { getZ3, resetZ3 } from "../../src/contracts/z3-context.js";
import type {
    Contract,
    Definition,
    EdictModule,
    EnumDef,
    Expression,
    FunctionDef,
    MatchArm,
    Param,
    RecordDef,
    TypeExpr,
} from "../../src/ast/nodes.js";

// ---------------------------------------------------------------------------
// AST Builders
// ---------------------------------------------------------------------------

let seq = 0;
const uid = (prefix = "r4b") => `${prefix}-${++seq}`;

const INT: TypeExpr = { kind: "basic", name: "Int" };
const FLOAT: TypeExpr = { kind: "basic", name: "Float" };
const BOOL: TypeExpr = { kind: "basic", name: "Bool" };
const STRING: TypeExpr = { kind: "basic", name: "String" };
const ARR = (element: TypeExpr): TypeExpr => ({ kind: "array", element });
const NAMED = (name: string): TypeExpr => ({ kind: "named", name });

function lit(value: number | boolean | string, type?: TypeExpr): Expression {
    return { kind: "literal", id: uid("lit"), value, ...(type ? { type } : {}) };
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

function arrExpr(elements: Expression[]): Expression {
    return { kind: "array", id: uid("arr"), elements };
}

function ifExpr(condition: Expression, thenBranch: Expression[], elseBranch: Expression[]): Expression {
    return { kind: "if", id: uid("if"), condition, then: thenBranch, else: elseBranch };
}

function blockExpr(body: Expression[]): Expression {
    return { kind: "block", id: uid("blk"), body };
}

function letExpr(name: string, value: Expression, type?: TypeExpr): Expression {
    return { kind: "let", id: uid("let"), name, ...(type ? { type } : {}), value };
}

function matchExpr(target: Expression, arms: MatchArm[]): Expression {
    return { kind: "match", id: uid("match"), target, arms };
}

function arm(pattern: MatchArm["pattern"], body: Expression[]): MatchArm {
    return { kind: "arm", id: uid("arm"), pattern, body };
}

function recExpr(name: string, fields: { name: string; value: Expression }[]): Expression {
    return {
        kind: "record_expr",
        id: uid("rexp"),
        name,
        fields: fields.map(f => ({ kind: "field_init" as const, name: f.name, value: f.value })),
    };
}

function enumCtor(enumName: string, variant: string): Expression {
    return { kind: "enum_constructor", id: uid("ec"), enumName, variant, fields: [] };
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
    fields: { name: string; type: TypeExpr; defaultValue?: Expression }[],
    invariants?: Contract[],
): RecordDef {
    return {
        kind: "record",
        id: uid(`rec-${name}`),
        name,
        fields: fields.map(f => ({
            kind: "field",
            id: uid(`fld-${f.name}`),
            name: f.name,
            type: f.type,
            ...(f.defaultValue ? { defaultValue: f.defaultValue } : {}),
        })),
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

function mkModule(definitions: Definition[], name = "round4b_mod"): EdictModule {
    return {
        kind: "module",
        id: uid("mod"),
        name,
        imports: [],
        definitions,
    };
}

/** Assert a module verifies cleanly in check(), Tier-1 contractVerifySync(), and Tier-2 Z3. */
async function expectProvedAllTiers(mod: EdictModule, fnName: string): Promise<void> {
    clearVerificationCache();
    const res = await check(mod);
    expect(res.ok).toBe(true);
    expect(res.errors).toEqual([]);
    expect(res.diagnostics).toEqual([]);
    expect(res.verdict?.status).toBe("verified");

    const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
    expect(syncRes.errors).toEqual([]);
    expect(syncRes.diagnostics).toEqual([]);

    const z3 = await getZ3();
    const fn = mod.definitions.find((d): d is FunctionDef => d.kind === "fn" && d.name === fnName)!;
    const z3Res = await verifyFunction(z3, fn, mod);
    expect(z3Res.errors).toEqual([]);
    expect(z3Res.diagnostics).toEqual([]);
}

beforeEach(() => {
    clearVerificationCache();
});

afterAll(() => resetZ3());

// =============================================================================
// 1. Unconditional record constructor
// =============================================================================

describe("p4-9: Unconditional record constructor postconditions", () => {
    const metricsRec = () => recordDef("Metrics", [
        { name: "valid", type: BOOL },
        { name: "rate", type: INT },
        { name: "ratio", type: FLOAT },
    ]);

    it("proves result.rate == 0 && result.valid == false in check(), Tier-1 sync, and Z3", async () => {
        const emptyMetrics = fnDef({
            name: "empty_metrics",
            params: [],
            returnType: NAMED("Metrics"),
            contracts: [
                post(binop(
                    "and",
                    binop("==", access(ident("result"), "rate"), lit(0)),
                    binop("==", access(ident("result"), "valid"), lit(false)),
                )),
                post(binop("==", access(ident("result"), "ratio"), litF(0.0))),
            ],
            body: [
                recExpr("Metrics", [
                    { name: "valid", value: lit(false) },
                    { name: "rate", value: lit(0) },
                    { name: "ratio", value: litF(0.0) },
                ]),
            ],
        });

        await expectProvedAllTiers(mkModule([metricsRec(), emptyMetrics]), "empty_metrics");
    });

    it("proves postcondition using record field default values", async () => {
        const defaultRec = recordDef("Config", [
            { name: "enabled", type: BOOL, defaultValue: lit(false) },
            { name: "limit", type: INT, defaultValue: lit(10) },
        ]);
        const makeDefault = fnDef({
            name: "make_default",
            returnType: NAMED("Config"),
            contracts: [
                post(binop("and", unop("not", access(ident("result"), "enabled")), binop("==", access(ident("result"), "limit"), lit(10)))),
            ],
            body: [recExpr("Config", [])],
        });

        await expectProvedAllTiers(mkModule([defaultRec, makeDefault]), "make_default");
    });
});

// =============================================================================
// 2. Branched if/else returning RecordDef with Bool + Int + Float fields
// =============================================================================

describe("p4-9: Branched if/else returning RecordDef", () => {
    const metricsRec = () => recordDef("Metrics", [
        { name: "valid", type: BOOL },
        { name: "rate", type: INT },
        { name: "ratio", type: FLOAT },
    ]);

    it("proves Bool implication postconditions on if/else returning RecordDef with 0 errors and verified status", async () => {
        const compute = fnDef({
            name: "compute",
            params: [param("x", INT)],
            returnType: NAMED("Metrics"),
            contracts: [
                // not(result.valid) implies result.rate == 0
                post(binop(
                    "implies",
                    unop("not", access(ident("result"), "valid")),
                    binop("==", access(ident("result"), "rate"), lit(0)),
                )),
                // result.valid implies (result.rate >= 0 && result.rate <= 100)
                post(binop(
                    "implies",
                    access(ident("result"), "valid"),
                    binop(
                        "and",
                        binop(">=", access(ident("result"), "rate"), lit(0)),
                        binop("<=", access(ident("result"), "rate"), lit(100)),
                    ),
                )),
                // not(result.valid) implies result.ratio == 0.0
                post(binop(
                    "implies",
                    unop("not", access(ident("result"), "valid")),
                    binop("==", access(ident("result"), "ratio"), litF(0.0)),
                )),
                // result.ratio >= 0.0 && result.ratio <= 1.0
                post(binop(
                    "and",
                    binop(">=", access(ident("result"), "ratio"), litF(0.0)),
                    binop("<=", access(ident("result"), "ratio"), litF(1.0)),
                )),
            ],
            body: [
                ifExpr(
                    binop("and", binop(">=", ident("x"), lit(0)), binop("<=", ident("x"), lit(100))),
                    [
                        letExpr("scaled", binop("/", call("intToFloat", [ident("x")]), litF(100.0)), FLOAT),
                        recExpr("Metrics", [
                            { name: "valid", value: lit(true) },
                            { name: "rate", value: ident("x") },
                            { name: "ratio", value: ident("scaled") },
                        ]),
                    ],
                    [
                        recExpr("Metrics", [
                            { name: "valid", value: lit(false) },
                            { name: "rate", value: lit(0) },
                            { name: "ratio", value: litF(0.0) },
                        ]),
                    ],
                ),
            ],
        });

        await expectProvedAllTiers(mkModule([metricsRec(), compute]), "compute");
    });

    it("abstracts unmodeled if condition soundly when both branches satisfy record postcondition", async () => {
        const computeFromTag = fnDef({
            name: "compute_from_tag",
            params: [param("tag", STRING), param("n", INT)],
            returnType: NAMED("Metrics"),
            contracts: [
                pre(binop("and", binop(">=", ident("n"), lit(0)), binop("<=", ident("n"), lit(100)))),
                post(binop(
                    "implies",
                    unop("not", access(ident("result"), "valid")),
                    binop("==", access(ident("result"), "rate"), lit(0)),
                )),
                post(binop(
                    "implies",
                    access(ident("result"), "valid"),
                    binop("and", binop(">=", access(ident("result"), "rate"), lit(0)), binop("<=", access(ident("result"), "rate"), lit(100))),
                )),
            ],
            body: [
                ifExpr(
                    binop("==", ident("tag"), lit("active")),
                    [
                        recExpr("Metrics", [
                            { name: "valid", value: lit(true) },
                            { name: "rate", value: ident("n") },
                            { name: "ratio", value: litF(0.5) },
                        ]),
                    ],
                    [
                        recExpr("Metrics", [
                            { name: "valid", value: lit(false) },
                            { name: "rate", value: lit(0) },
                            { name: "ratio", value: litF(0.0) },
                        ]),
                    ],
                ),
            ],
        });

        await expectProvedAllTiers(mkModule([metricsRec(), computeFromTag]), "compute_from_tag");
    });
});

// =============================================================================
// 3. Match returning RecordDef across enum, int, and unmodeled string arms
// =============================================================================

describe("p4-9: Match returning RecordDef", () => {
    const modeEnum = () => enumDef("Mode", ["Fast", "Normal", "Disabled"]);
    const statusRec = () => recordDef("ModeResult", [
        { name: "active", type: BOOL },
        { name: "rate", type: INT },
        { name: "mode", type: NAMED("Mode") },
    ]);

    it("proves postconditions across exhaustive unit enum match arms", async () => {
        const evaluateMode = fnDef({
            name: "evaluate_mode",
            params: [param("m", NAMED("Mode"))],
            returnType: NAMED("ModeResult"),
            contracts: [
                post(binop(
                    "implies",
                    unop("not", access(ident("result"), "active")),
                    binop("==", access(ident("result"), "rate"), lit(0)),
                )),
                post(binop(
                    "implies",
                    access(ident("result"), "active"),
                    binop("and", binop(">=", access(ident("result"), "rate"), lit(50)), binop("<=", access(ident("result"), "rate"), lit(100))),
                )),
                post(binop("==", access(ident("result"), "mode"), ident("m"))),
            ],
            body: [
                matchExpr(ident("m"), [
                    arm({ kind: "constructor", name: "Fast", fields: [] }, [
                        recExpr("ModeResult", [
                            { name: "active", value: lit(true) },
                            { name: "rate", value: lit(100) },
                            { name: "mode", value: enumCtor("Mode", "Fast") },
                        ]),
                    ]),
                    arm({ kind: "constructor", name: "Normal", fields: [] }, [
                        recExpr("ModeResult", [
                            { name: "active", value: lit(true) },
                            { name: "rate", value: lit(50) },
                            { name: "mode", value: enumCtor("Mode", "Normal") },
                        ]),
                    ]),
                    arm({ kind: "constructor", name: "Disabled", fields: [] }, [
                        recExpr("ModeResult", [
                            { name: "active", value: lit(false) },
                            { name: "rate", value: lit(0) },
                            { name: "mode", value: enumCtor("Mode", "Disabled") },
                        ]),
                    ]),
                ]),
            ],
        });

        await expectProvedAllTiers(mkModule([modeEnum(), statusRec(), evaluateMode]), "evaluate_mode");
    });

    it("proves postconditions across int literal + wildcard match arms", async () => {
        const tierRec = recordDef("TierScore", [
            { name: "valid", type: BOOL },
            { name: "score", type: INT },
        ]);
        const classifyCode = fnDef({
            name: "classify_code",
            params: [param("code", INT)],
            returnType: NAMED("TierScore"),
            contracts: [
                post(binop(
                    "implies",
                    unop("not", access(ident("result"), "valid")),
                    binop("==", access(ident("result"), "score"), lit(0)),
                )),
                post(binop(
                    "implies",
                    access(ident("result"), "valid"),
                    binop("and", binop(">=", access(ident("result"), "score"), lit(10)), binop("<=", access(ident("result"), "score"), lit(100))),
                )),
            ],
            body: [
                matchExpr(ident("code"), [
                    arm({ kind: "literal_pattern", value: 1 }, [
                        recExpr("TierScore", [
                            { name: "valid", value: lit(true) },
                            { name: "score", value: lit(100) },
                        ]),
                    ]),
                    arm({ kind: "literal_pattern", value: 2 }, [
                        recExpr("TierScore", [
                            { name: "valid", value: lit(true) },
                            { name: "score", value: lit(10) },
                        ]),
                    ]),
                    arm({ kind: "wildcard" }, [
                        recExpr("TierScore", [
                            { name: "valid", value: lit(false) },
                            { name: "score", value: lit(0) },
                        ]),
                    ]),
                ]),
            ],
        });

        await expectProvedAllTiers(mkModule([tierRec, classifyCode]), "classify_code");
    });

    it("proves postconditions across unmodeled String match arms via exhaustive disjunction", async () => {
        const tierRec = recordDef("TierScore", [
            { name: "valid", type: BOOL },
            { name: "score", type: INT },
        ]);
        const parseTier = fnDef({
            name: "parse_tier",
            params: [param("label", STRING)],
            returnType: NAMED("TierScore"),
            contracts: [
                post(binop(
                    "implies",
                    unop("not", access(ident("result"), "valid")),
                    binop("==", access(ident("result"), "score"), lit(0)),
                )),
                post(binop(">=", access(ident("result"), "score"), lit(0))),
            ],
            body: [
                matchExpr(ident("label"), [
                    arm({ kind: "literal_pattern", value: "gold" }, [
                        recExpr("TierScore", [
                            { name: "valid", value: lit(true) },
                            { name: "score", value: lit(90) },
                        ]),
                    ]),
                    arm({ kind: "literal_pattern", value: "silver" }, [
                        recExpr("TierScore", [
                            { name: "valid", value: lit(true) },
                            { name: "score", value: lit(45) },
                        ]),
                    ]),
                    arm({ kind: "wildcard" }, [
                        recExpr("TierScore", [
                            { name: "valid", value: lit(false) },
                            { name: "score", value: lit(0) },
                        ]),
                    ]),
                ]),
            ],
        });

        await expectProvedAllTiers(mkModule([tierRec, parseTier]), "parse_tier");
    });
});

// =============================================================================
// 4. Unmodeled String/Array fields alongside modeled Bool/Int fields
// =============================================================================

describe("p4-9: Partial field modeling with String and Array fields", () => {
    const reportRec = () => recordDef("Report", [
        { name: "valid", type: BOOL },
        { name: "count", type: INT },
        { name: "summary", type: STRING },
        { name: "samples", type: ARR(INT) },
    ]);

    it("proves result.valid and result.count cleanly even when String field uses unmodeled string_concat", async () => {
        const buildReport = fnDef({
            name: "build_report",
            params: [param("prefix", STRING), param("n", INT)],
            returnType: NAMED("Report"),
            contracts: [
                post(binop(
                    "implies",
                    unop("not", access(ident("result"), "valid")),
                    binop("==", access(ident("result"), "count"), lit(0)),
                )),
                post(binop(">=", access(ident("result"), "count"), lit(0))),
                post(binop(">=", call("array_length", [access(ident("result"), "samples")]), lit(0))),
            ],
            body: [
                ifExpr(
                    binop(">", ident("n"), lit(0)),
                    [
                        recExpr("Report", [
                            { name: "valid", value: lit(true) },
                            { name: "count", value: ident("n") },
                            { name: "summary", value: call("string_concat", [ident("prefix"), lit(":ok")]) },
                            { name: "samples", value: arrExpr([ident("n")]) },
                        ]),
                    ],
                    [
                        recExpr("Report", [
                            { name: "valid", value: lit(false) },
                            { name: "count", value: lit(0) },
                            { name: "summary", value: lit("empty") },
                            { name: "samples", value: arrExpr([]) },
                        ]),
                    ],
                ),
            ],
        });

        await expectProvedAllTiers(mkModule([reportRec(), buildReport]), "build_report");
    });

    it("proves string_length(result.summary) and array_length(result.samples) when lengths are statically known", async () => {
        const makeFixed = fnDef({
            name: "make_fixed",
            params: [param("flag", BOOL)],
            returnType: NAMED("Report"),
            contracts: [
                post(binop(">", call("string_length", [access(ident("result"), "summary")]), lit(0))),
                post(binop(
                    "implies",
                    access(ident("result"), "valid"),
                    binop("==", call("array_length", [access(ident("result"), "samples")]), lit(2)),
                )),
            ],
            body: [
                ifExpr(
                    ident("flag"),
                    [
                        recExpr("Report", [
                            { name: "valid", value: lit(true) },
                            { name: "count", value: lit(2) },
                            { name: "summary", value: lit("ready") },
                            { name: "samples", value: arrExpr([lit(1), lit(2)]) },
                        ]),
                    ],
                    [
                        recExpr("Report", [
                            { name: "valid", value: lit(false) },
                            { name: "count", value: lit(0) },
                            { name: "summary", value: lit("none") },
                            { name: "samples", value: arrExpr([]) },
                        ]),
                    ],
                ),
            ],
        });

        await expectProvedAllTiers(mkModule([reportRec(), makeFixed]), "make_fixed");
    });

    it("skips cleanly (not undecidable_predicate) when a postcondition compares raw result.<stringField>", async () => {
        const fn = fnDef({
            name: "raw_string_post",
            params: [],
            returnType: NAMED("Report"),
            contracts: [
                post(binop("==", access(ident("result"), "summary"), lit("ok"))),
            ],
            body: [
                recExpr("Report", [
                    { name: "valid", value: lit(true) },
                    { name: "count", value: lit(1) },
                    { name: "summary", value: lit("ok") },
                    { name: "samples", value: arrExpr([lit(1)]) },
                ]),
            ],
        });

        const res = await check(mkModule([reportRec(), fn]));
        expect(res.ok).toBe(true);
        expect(res.errors).toEqual([]);
        expect(res.diagnostics?.some(d => d.diagnostic === "contract_skipped_unsupported_params")).toBe(true);
    });
});

// =============================================================================
// 5. Blocks, let bindings, ident passthroughs, helper calls, nested records
// =============================================================================

describe("p4-9: Blocks, let bindings, record passthroughs, helper calls, and nested records", () => {
    const pairRec = () => recordDef("Pair", [
        { name: "ok", type: BOOL },
        { name: "value", type: INT },
    ]);

    it("proves postconditions through block, let-bound record, and ident passthrough", async () => {
        const passthrough = fnDef({
            name: "passthrough",
            params: [param("src", NAMED("Pair")), param("override", BOOL)],
            returnType: NAMED("Pair"),
            contracts: [
                post(binop(
                    "implies",
                    unop("not", ident("override")),
                    binop(
                        "and",
                        binop("==", access(ident("result"), "ok"), access(ident("src"), "ok")),
                        binop("==", access(ident("result"), "value"), access(ident("src"), "value")),
                    ),
                )),
                post(binop(
                    "implies",
                    ident("override"),
                    binop(
                        "and",
                        unop("not", access(ident("result"), "ok")),
                        binop("==", access(ident("result"), "value"), lit(0)),
                    ),
                )),
            ],
            body: [
                blockExpr([
                    letExpr("fallback", recExpr("Pair", [
                        { name: "ok", value: lit(false) },
                        { name: "value", value: lit(0) },
                    ])),
                    ifExpr(ident("override"), [ident("fallback")], [ident("src")]),
                ]),
            ],
        });

        await expectProvedAllTiers(mkModule([pairRec(), passthrough]), "passthrough");
    });

    it("proves postconditions through let-bound branched record and pure helper call", async () => {
        const makeZero = fnDef({
            name: "make_zero",
            params: [],
            returnType: NAMED("Pair"),
            body: [recExpr("Pair", [{ name: "ok", value: lit(false) }, { name: "value", value: lit(0) }])],
        });

        const buildViaLet = fnDef({
            name: "build_via_let",
            params: [param("x", INT)],
            returnType: NAMED("Pair"),
            contracts: [
                post(binop(
                    "implies",
                    unop("not", access(ident("result"), "ok")),
                    binop("==", access(ident("result"), "value"), lit(0)),
                )),
                post(binop(">=", access(ident("result"), "value"), lit(0))),
            ],
            body: [
                letExpr(
                    "chosen",
                    ifExpr(
                        binop(">", ident("x"), lit(0)),
                        [recExpr("Pair", [{ name: "ok", value: lit(true) }, { name: "value", value: ident("x") }])],
                        [call("make_zero", [])],
                    ),
                    NAMED("Pair"),
                ),
                ident("chosen"),
            ],
        });

        await expectProvedAllTiers(mkModule([pairRec(), makeZero, buildViaLet]), "build_via_let");
    });

    it("proves postconditions on nested record fields (result.inner.score)", async () => {
        const innerRec = recordDef("Inner", [
            { name: "score", type: INT },
        ]);
        const outerRec = recordDef("Outer", [
            { name: "valid", type: BOOL },
            { name: "inner", type: NAMED("Inner") },
        ]);

        const buildNested = fnDef({
            name: "build_nested",
            params: [param("x", INT)],
            returnType: NAMED("Outer"),
            contracts: [
                post(binop(
                    "implies",
                    unop("not", access(ident("result"), "valid")),
                    binop("==", access(access(ident("result"), "inner"), "score"), lit(0)),
                )),
                post(binop(">=", access(access(ident("result"), "inner"), "score"), lit(0))),
            ],
            body: [
                ifExpr(
                    binop(">", ident("x"), lit(0)),
                    [
                        recExpr("Outer", [
                            { name: "valid", value: lit(true) },
                            { name: "inner", value: recExpr("Inner", [{ name: "score", value: ident("x") }]) },
                        ]),
                    ],
                    [
                        recExpr("Outer", [
                            { name: "valid", value: lit(false) },
                            { name: "inner", value: recExpr("Inner", [{ name: "score", value: lit(0) }]) },
                        ]),
                    ],
                ),
            ],
        });

        await expectProvedAllTiers(mkModule([innerRec, outerRec, buildNested]), "build_nested");
    });
});

// =============================================================================
// 6. Negative soundness tests (buggy postconditions MUST fail with counterexample)
// =============================================================================

describe("p4-9: Negative soundness tests (buggy record postconditions fail)", () => {
    const metricsRec = () => recordDef("Metrics", [
        { name: "valid", type: BOOL },
        { name: "rate", type: INT },
        { name: "ratio", type: FLOAT },
    ]);

    it("rejects buggy postcondition on branched if/else with contract_failure and counterexample", async () => {
        const buggy = fnDef({
            name: "buggy_branch",
            params: [param("x", INT)],
            returnType: NAMED("Metrics"),
            contracts: [
                post(binop(
                    "implies",
                    unop("not", access(ident("result"), "valid")),
                    binop("==", access(ident("result"), "rate"), lit(0)),
                )),
            ],
            body: [
                ifExpr(
                    binop(">", ident("x"), lit(0)),
                    [
                        recExpr("Metrics", [
                            { name: "valid", value: lit(true) },
                            { name: "rate", value: ident("x") },
                            { name: "ratio", value: litF(1.0) },
                        ]),
                    ],
                    [
                        // BUG: valid is false, yet rate is 5 instead of 0!
                        recExpr("Metrics", [
                            { name: "valid", value: lit(false) },
                            { name: "rate", value: lit(5) },
                            { name: "ratio", value: litF(0.0) },
                        ]),
                    ],
                ),
            ],
        });

        const mod = mkModule([metricsRec(), buggy]);
        const res = await check(mod);
        expect(res.ok).toBe(false);
        expect(res.errors).toHaveLength(1);
        expect(res.errors[0]!.error).toBe("contract_failure");
        if (res.errors[0]!.error === "contract_failure") {
            expect(Number(res.errors[0]!.counterexample.x)).toBeLessThanOrEqual(0);
        }

        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors).toHaveLength(1);
        expect(syncRes.errors[0]!.error).toBe("contract_failure");

        const z3 = await getZ3();
        const z3Res = await verifyFunction(z3, buggy, mod);
        expect(z3Res.errors).toHaveLength(1);
        expect(z3Res.errors[0]!.error).toBe("contract_failure");
    });

    it("rejects buggy postcondition on Float field in record return", async () => {
        const buggyFloat = fnDef({
            name: "buggy_float",
            params: [param("x", INT)],
            returnType: NAMED("Metrics"),
            contracts: [
                post(binop("<=", access(ident("result"), "ratio"), litF(1.0))),
            ],
            body: [
                ifExpr(
                    binop(">", ident("x"), lit(10)),
                    [
                        recExpr("Metrics", [
                            { name: "valid", value: lit(true) },
                            { name: "rate", value: lit(100) },
                            { name: "ratio", value: litF(1.5) }, // BUG: > 1.0
                        ]),
                    ],
                    [
                        recExpr("Metrics", [
                            { name: "valid", value: lit(true) },
                            { name: "rate", value: lit(50) },
                            { name: "ratio", value: litF(0.5) },
                        ]),
                    ],
                ),
            ],
        });

        const mod = mkModule([metricsRec(), buggyFloat]);
        const res = await check(mod);
        expect(res.ok).toBe(false);
        expect(res.errors[0]!.error).toBe("contract_failure");
        if (res.errors[0]!.error === "contract_failure") {
            expect(Number(res.errors[0]!.counterexample.x)).toBeGreaterThan(10);
        }

        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors).toHaveLength(1);
        expect(syncRes.errors[0]!.error).toBe("contract_failure");
    });

    it("rejects buggy postcondition on enum match and unmodeled string match", async () => {
        const modeEnum = enumDef("Mode", ["On", "Off"]);
        const outRec = recordDef("Out", [
            { name: "valid", type: BOOL },
            { name: "rate", type: INT },
        ]);

        const buggyEnumMatch = fnDef({
            name: "buggy_enum_match",
            params: [param("m", NAMED("Mode"))],
            returnType: NAMED("Out"),
            contracts: [
                post(binop(
                    "implies",
                    unop("not", access(ident("result"), "valid")),
                    binop("==", access(ident("result"), "rate"), lit(0)),
                )),
            ],
            body: [
                matchExpr(ident("m"), [
                    arm({ kind: "constructor", name: "On", fields: [] }, [
                        recExpr("Out", [{ name: "valid", value: lit(true) }, { name: "rate", value: lit(10) }]),
                    ]),
                    arm({ kind: "constructor", name: "Off", fields: [] }, [
                        // BUG: valid is false, rate is 7!
                        recExpr("Out", [{ name: "valid", value: lit(false) }, { name: "rate", value: lit(7) }]),
                    ]),
                ]),
            ],
        });

        const enumMod = mkModule([modeEnum, outRec, buggyEnumMatch]);
        const enumRes = await check(enumMod);
        expect(enumRes.ok).toBe(false);
        expect(enumRes.errors[0]!.error).toBe("contract_failure");
        expect(contractVerifySync(enumMod, createSoundBuiltinSolver()).errors[0]!.error).toBe("contract_failure");

        const buggyStrMatch = fnDef({
            name: "buggy_str_match",
            params: [param("tag", STRING)],
            returnType: NAMED("Out"),
            contracts: [
                post(binop(">=", access(ident("result"), "rate"), lit(10))),
            ],
            body: [
                matchExpr(ident("tag"), [
                    arm({ kind: "literal_pattern", value: "ok" }, [
                        recExpr("Out", [{ name: "valid", value: lit(true) }, { name: "rate", value: lit(20) }]),
                    ]),
                    arm({ kind: "wildcard" }, [
                        // BUG: rate is 0 < 10!
                        recExpr("Out", [{ name: "valid", value: lit(false) }, { name: "rate", value: lit(0) }]),
                    ]),
                ]),
            ],
        });

        const strMod = mkModule([outRec, buggyStrMatch]);
        const strRes = await check(strMod);
        expect(strRes.ok).toBe(false);
        expect(strRes.errors[0]!.error).toBe("contract_failure");
        expect(contractVerifySync(strMod, createSoundBuiltinSolver()).errors[0]!.error).toBe("contract_failure");
    });

    it("does NOT falsely prove length postcondition on an unmodeled string_concat field", async () => {
        const msgRec = recordDef("Msg", [
            { name: "ok", type: BOOL },
            { name: "text", type: STRING },
        ]);
        const fn = fnDef({
            name: "unmodeled_concat",
            params: [param("a", STRING), param("b", STRING)],
            returnType: NAMED("Msg"),
            contracts: [
                // Unsound to prove because a and b can both be ""!
                post(binop(">", call("string_length", [access(ident("result"), "text")]), lit(0))),
            ],
            body: [
                recExpr("Msg", [
                    { name: "ok", value: lit(true) },
                    { name: "text", value: call("string_concat", [ident("a"), ident("b")]) },
                ]),
            ],
        });

        const mod = mkModule([msgRec, fn]);
        const res = await check(mod);
        expect(res.ok).toBe(false);
        expect(res.errors[0]!.error).toBe("contract_failure");
        expect(contractVerifySync(mod, createSoundBuiltinSolver()).errors[0]!.error).toBe("contract_failure");
    });
});

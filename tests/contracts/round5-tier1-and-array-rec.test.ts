// =============================================================================
// Round 5 Contract Verification & Tier-1 Synchronous SMT Tests (p5-4, p5-5)
// =============================================================================
// Covers:
//   p5-4 (a): Sound nonlinear arithmetic over-approximation (variable-divisor `/`,
//             `%`, nonlinear `*`) in Tier-1 SoundBuiltinSolver. Proves clamped
//             percentage/ratio formulas synchronously without Z3 while still
//             catching buggy bounds with verified counterexamples.
//   p5-4 (b): Sound variable-partitioned additive separability for sums of
//             coupled ITEs in Tier-1 SoundBuiltinSolver. Groups mutually-exclusive
//             per-variable helpers via union-find (O(k) instead of O(b^k)) while
//             never returning false UNSAT on false tighter bounds.
//   p5-5:     Eliminate spurious `contract_skipped_unsupported_params` on
//             contracted functions whose parameter (even ONLY parameter) is
//             `Array<Record>` when contracts verify over `array_length`,
//             `array_get(xs, i).<field>`, record invariants, record returns,
//             unmodeled branch abstraction, and callsite preconditions.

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
const uid = (prefix = "r5") => `${prefix}-${++seq}`;

const INT: TypeExpr = { kind: "basic", name: "Int" };
const FLOAT: TypeExpr = { kind: "basic", name: "Float" };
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

function call(fnName: string, args: Expression[]): Expression {
    return { kind: "call", id: uid("call"), fn: ident(fnName), args };
}

function ifExpr(condition: Expression, thenBranch: Expression[], elseBranch: Expression[]): Expression {
    return { kind: "if", id: uid("if"), condition, then: thenBranch, else: elseBranch };
}

function letExpr(name: string, value: Expression, type?: TypeExpr): Expression {
    return { kind: "let", id: uid("let"), name, ...(type ? { type } : {}), value };
}

function recExpr(name: string, fields: { name: string; value: Expression }[]): Expression {
    return {
        kind: "record_expr",
        id: uid("rexp"),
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

function mkModule(definitions: Definition[], name = "round5_mod"): EdictModule {
    return {
        kind: "module",
        id: uid("mod"),
        name,
        imports: [],
        definitions,
    };
}

function sumExprs(exprs: Expression[]): Expression {
    return exprs.reduce((acc, next) => binop("+", acc, next));
}

beforeEach(() => {
    clearVerificationCache();
});

afterAll(() => resetZ3());

// =============================================================================
// p5-4 (a): Sound nonlinear division / modulo / multiplication over-approx
// =============================================================================

describe("p5-4 (a): Sound nonlinear div/mod/mul over-approximation in Tier-1 SoundBuiltinSolver", () => {
    function buildClampHelper(): FunctionDef {
        return fnDef({
            name: "clamp",
            params: [param("v", INT), param("lo", INT), param("hi", INT)],
            returnType: INT,
            body: [
                ifExpr(
                    binop("<", ident("v"), ident("lo")),
                    [ident("lo")],
                    [ifExpr(binop(">", ident("v"), ident("hi")), [ident("hi")], [ident("v")])],
                ),
            ],
        });
    }

    it("proves clamp((a * 100 + half) / denom, 0, 100) => 0 <= result <= 100 synchronously without Z3", () => {
        const clampFn = buildClampHelper();
        const clampedPct = fnDef({
            name: "clamped_pct",
            params: [param("a", INT), param("half", INT), param("denom", INT)],
            returnType: INT,
            contracts: [
                pre(binop(">", ident("denom"), lit(0))),
                post(binop("and", binop(">=", ident("result"), lit(0)), binop("<=", ident("result"), lit(100)))),
            ],
            body: [
                call("clamp", [
                    binop("/", binop("+", binop("*", ident("a"), lit(100)), ident("half")), ident("denom")),
                    lit(0),
                    lit(100),
                ]),
            ],
        });

        const mod = mkModule([clampFn, clampedPct]);
        const t0 = performance.now();
        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        const elapsed = performance.now() - t0;

        expect(syncRes.errors).toEqual([]);
        expect(syncRes.diagnostics).toEqual([]);
        expect(elapsed).toBeLessThan(500);
    });

    it("proves clamp with nested constant-divisor half = denom / 2 and variable divisor synchronously", () => {
        const clampFn = buildClampHelper();
        const roundedPct = fnDef({
            name: "rounded_pct",
            params: [param("a", INT), param("denom", INT)],
            returnType: INT,
            contracts: [
                pre(binop("and", binop(">=", ident("a"), lit(0)), binop(">", ident("denom"), lit(0)))),
                post(binop("and", binop(">=", ident("result"), lit(0)), binop("<=", ident("result"), lit(100)))),
            ],
            body: [
                letExpr("half", binop("/", ident("denom"), lit(2)), INT),
                call("clamp", [
                    binop("/", binop("+", binop("*", ident("a"), lit(100)), ident("half")), ident("denom")),
                    lit(0),
                    lit(100),
                ]),
            ],
        });

        const mod = mkModule([clampFn, roundedPct]);
        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors).toEqual([]);
        expect(syncRes.diagnostics).toEqual([]);
    });

    it("proves clamped nonlinear modulo and nonlinear multiplication synchronously without Z3", () => {
        const clampFn = buildClampHelper();
        const modClamped = fnDef({
            name: "clamped_mod",
            params: [param("x", INT), param("m", INT)],
            returnType: INT,
            contracts: [
                pre(binop(">", ident("m"), lit(0))),
                post(binop("and", binop(">=", ident("result"), lit(0)), binop("<=", ident("result"), lit(10)))),
            ],
            body: [call("clamp", [binop("%", ident("x"), ident("m")), lit(0), lit(10)])],
        });
        const mulClamped = fnDef({
            name: "clamped_mul",
            params: [param("x", INT), param("y", INT)],
            returnType: INT,
            contracts: [
                post(binop("and", binop(">=", ident("result"), lit(0)), binop("<=", ident("result"), lit(100)))),
            ],
            body: [call("clamp", [binop("*", ident("x"), ident("y")), lit(0), lit(100)])],
        });
        const floatClamped = fnDef({
            name: "clamped_ratio_float",
            params: [param("num", FLOAT), param("den", FLOAT)],
            returnType: FLOAT,
            contracts: [
                pre(binop(">", ident("den"), litF(0.0))),
                post(binop("and", binop(">=", ident("result"), litF(0.0)), binop("<=", ident("result"), litF(1.0)))),
            ],
            body: [
                letExpr("q", binop("/", ident("num"), ident("den")), FLOAT),
                ifExpr(
                    binop("<", ident("q"), litF(0.0)),
                    [litF(0.0)],
                    [ifExpr(binop(">", ident("q"), litF(1.0)), [litF(1.0)], [ident("q")])],
                ),
            ],
        });

        const mod = mkModule([clampFn, modClamped, mulClamped, floatClamped]);
        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors).toEqual([]);
        expect(syncRes.diagnostics).toEqual([]);
    });

    it("catches a buggy clamp postcondition (result <= 99) with a verified SAT counterexample", () => {
        const clampFn = buildClampHelper();
        const buggyPct = fnDef({
            name: "buggy_clamped_pct",
            params: [param("a", INT), param("half", INT), param("denom", INT)],
            returnType: INT,
            contracts: [
                pre(binop(">", ident("denom"), lit(0))),
                post(binop("and", binop(">=", ident("result"), lit(0)), binop("<=", ident("result"), lit(99)))),
            ],
            body: [
                call("clamp", [
                    binop("/", binop("+", binop("*", ident("a"), lit(100)), ident("half")), ident("denom")),
                    lit(0),
                    lit(100),
                ]),
            ],
        });

        const mod = mkModule([clampFn, buggyPct]);
        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors).toHaveLength(1);
        expect(syncRes.errors[0]!.error).toBe("contract_failure");

        // Verify the counterexample actually violates the postcondition under exact integer division
        const ce = (syncRes.errors[0] as { counterexample: Record<string, string> }).counterexample;
        const a = Number(ce.a);
        const half = Number(ce.half);
        const denom = Number(ce.denom);
        expect(denom).toBeGreaterThan(0);
        const q = Math.trunc((a * 100 + half) / denom);
        const clamped = q < 0 ? 0 : q > 100 ? 100 : q;
        expect(clamped).toBe(100);
    });
});

// =============================================================================
// p5-4 (b): Variable-partitioned additive separability for sums of coupled ITEs
// =============================================================================

describe("p5-4 (b): Variable-partitioned additive separability for sums of ITEs", () => {
    const paramNames = ["p1", "p2", "p3", "p4", "p5", "p6", "p7"];

    function buildCountHelper(name: string, targetCode: number): FunctionDef {
        return fnDef({
            name,
            params: paramNames.map(p => param(p, INT)),
            returnType: INT,
            body: [
                sumExprs(
                    paramNames.map(p =>
                        ifExpr(binop("==", ident(p), lit(targetCode)), [lit(1)], [lit(0)]),
                    ),
                ),
            ],
        });
    }

    it("proves sum of 3 mutually-exclusive 7-param helpers <= 7 synchronously without Z3", () => {
        const countRed = buildCountHelper("count_red", 2);
        const countWarn = buildCountHelper("count_warn", 1);
        const countStale = buildCountHelper("count_stale", 3);

        const totalFlagged = fnDef({
            name: "total_flagged",
            params: paramNames.map(p => param(p, INT)),
            returnType: INT,
            contracts: [
                post(binop("and", binop(">=", ident("result"), lit(0)), binop("<=", ident("result"), lit(7)))),
            ],
            body: [
                binop(
                    "+",
                    binop(
                        "+",
                        call("count_red", paramNames.map(ident)),
                        call("count_warn", paramNames.map(ident)),
                    ),
                    call("count_stale", paramNames.map(ident)),
                ),
            ],
        });

        const mod = mkModule([countRed, countWarn, countStale, totalFlagged]);
        const t0 = performance.now();
        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        const elapsed = performance.now() - t0;

        expect(syncRes.errors).toEqual([]);
        expect(syncRes.diagnostics).toEqual([]);
        expect(elapsed).toBeLessThan(500);
    });

    it("proves remaining = 7 - (count_red + count_warn + count_stale) >= 0 and domain-covered exact sum == 7", () => {
        const countRed = buildCountHelper("count_red", 2);
        const countWarn = buildCountHelper("count_warn", 1);
        const countStale = buildCountHelper("count_stale", 3);

        const remaining = fnDef({
            name: "remaining_slots",
            params: paramNames.map(p => param(p, INT)),
            returnType: INT,
            contracts: [
                post(binop("and", binop(">=", ident("result"), lit(0)), binop("<=", ident("result"), lit(7)))),
            ],
            body: [
                binop(
                    "-",
                    lit(7),
                    binop(
                        "+",
                        binop(
                            "+",
                            call("count_red", paramNames.map(ident)),
                            call("count_warn", paramNames.map(ident)),
                        ),
                        call("count_stale", paramNames.map(ident)),
                    ),
                ),
            ],
        });

        // When top-level preconditions restrict each p_i to {1, 2, 3}, the 3 helpers partition the domain: sum == 7
        const domainPres = paramNames.map(p =>
            pre(binop("and", binop(">=", ident(p), lit(1)), binop("<=", ident(p), lit(3)))),
        );
        const exactSeven = fnDef({
            name: "exact_partition",
            params: paramNames.map(p => param(p, INT)),
            returnType: INT,
            contracts: [
                ...domainPres,
                post(binop("==", ident("result"), lit(7))),
            ],
            body: [
                binop(
                    "+",
                    binop(
                        "+",
                        call("count_red", paramNames.map(ident)),
                        call("count_warn", paramNames.map(ident)),
                    ),
                    call("count_stale", paramNames.map(ident)),
                ),
            ],
        });

        const mod = mkModule([countRed, countWarn, countStale, remaining, exactSeven]);
        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors).toEqual([]);
        expect(syncRes.diagnostics).toEqual([]);
    });

    it("NEVER produces false UNSAT when claiming sum <= 6 (or sum >= 1 on unconstrained params)", () => {
        const countRed = buildCountHelper("count_red", 2);
        const countWarn = buildCountHelper("count_warn", 1);
        const countStale = buildCountHelper("count_stale", 3);

        const tooTightUpper = fnDef({
            name: "too_tight_upper",
            params: paramNames.map(p => param(p, INT)),
            returnType: INT,
            contracts: [
                post(binop("<=", ident("result"), lit(6))),
            ],
            body: [
                binop(
                    "+",
                    binop(
                        "+",
                        call("count_red", paramNames.map(ident)),
                        call("count_warn", paramNames.map(ident)),
                    ),
                    call("count_stale", paramNames.map(ident)),
                ),
            ],
        });

        const tooTightLower = fnDef({
            name: "too_tight_lower",
            params: paramNames.map(p => param(p, INT)),
            returnType: INT,
            contracts: [
                post(binop(">=", ident("result"), lit(1))),
            ],
            body: [
                binop(
                    "+",
                    binop(
                        "+",
                        call("count_red", paramNames.map(ident)),
                        call("count_warn", paramNames.map(ident)),
                    ),
                    call("count_stale", paramNames.map(ident)),
                ),
            ],
        });

        const upperRes = contractVerifySync(
            mkModule([countRed, countWarn, countStale, tooTightUpper]),
            createSoundBuiltinSolver(),
        );
        expect(upperRes.errors).toHaveLength(1);
        expect(["contract_failure", "verification_timeout"]).toContain(upperRes.errors[0]!.error);

        const lowerRes = contractVerifySync(
            mkModule([countRed, countWarn, countStale, tooTightLower]),
            createSoundBuiltinSolver(),
        );
        expect(lowerRes.errors).toHaveLength(1);
        expect(["contract_failure", "verification_timeout"]).toContain(lowerRes.errors[0]!.error);
    });

    it("proves 2-variable coupled components across 5 independent pairs synchronously", () => {
        const pairs = [
            ["a1", "b1"],
            ["a2", "b2"],
            ["a3", "b3"],
            ["a4", "b4"],
            ["a5", "b5"],
        ] as const;

        const fn = fnDef({
            name: "strict_order_pairs",
            params: pairs.flatMap(([a, b]) => [param(a, INT), param(b, INT)]),
            returnType: INT,
            contracts: [
                post(binop("and", binop(">=", ident("result"), lit(0)), binop("<=", ident("result"), lit(5)))),
            ],
            body: [
                sumExprs(
                    pairs.flatMap(([a, b]) => [
                        ifExpr(binop(">", ident(a), ident(b)), [lit(1)], [lit(0)]),
                        ifExpr(binop("<", ident(a), ident(b)), [lit(1)], [lit(0)]),
                    ]),
                ),
            ],
        });

        const syncRes = contractVerifySync(mkModule([fn]), createSoundBuiltinSolver());
        expect(syncRes.errors).toEqual([]);
        expect(syncRes.diagnostics).toEqual([]);
    });

    it("proves sum of 3 mutually-exclusive 7-param record fields <= 7 synchronously", () => {
        const countRed = buildCountHelper("count_red", 2);
        const countWarn = buildCountHelper("count_warn", 1);
        const countStale = buildCountHelper("count_stale", 3);
        const countsRec = recordDef("Counts", [
            { name: "red", type: INT },
            { name: "warn", type: INT },
            { name: "stale", type: INT },
        ]);

        const tally = fnDef({
            name: "tally_flags",
            params: paramNames.map(p => param(p, INT)),
            returnType: NAMED("Counts"),
            contracts: [
                post(
                    binop(
                        "<=",
                        binop(
                            "+",
                            binop("+", access(ident("result"), "red"), access(ident("result"), "warn")),
                            access(ident("result"), "stale"),
                        ),
                        lit(7),
                    ),
                ),
            ],
            body: [
                recExpr("Counts", [
                    { name: "red", value: call("count_red", paramNames.map(ident)) },
                    { name: "warn", value: call("count_warn", paramNames.map(ident)) },
                    { name: "stale", value: call("count_stale", paramNames.map(ident)) },
                ]),
            ],
        });

        const syncRes = contractVerifySync(
            mkModule([countsRec, countRed, countWarn, countStale, tally]),
            createSoundBuiltinSolver(),
        );
        expect(syncRes.errors).toEqual([]);
        expect(syncRes.diagnostics).toEqual([]);
    });
});

// =============================================================================
// p5-5: No spurious contract_skipped_unsupported_params on Array<Record> funcs
// =============================================================================

describe("p5-5: Contracted Array<Record>-only functions verify without contract_skipped_unsupported_params", () => {
    const itemRec = () => recordDef(
        "Item",
        [
            { name: "weight", type: INT },
            { name: "tag", type: STRING },
        ],
        [
            post(binop(">=", ident("weight"), lit(0)), "inv-item-weight-nonneg"),
            post(binop(">", call("string_length", [ident("tag")]), lit(0)), "inv-item-tag-nonempty"),
        ],
    );

    const summaryRec = () => recordDef("Summary", [
        { name: "count", type: INT },
        { name: "firstWeight", type: INT },
        { name: "note", type: STRING },
    ]);

    it("verifies scalar Array<Item>-only function using array_length(xs) and array_get(xs, 0).weight with verdict='verified'", async () => {
        const firstWeight = fnDef({
            name: "first_weight",
            params: [param("xs", ARR(NAMED("Item")))],
            returnType: INT,
            contracts: [
                post(binop(">=", ident("result"), lit(0))),
            ],
            body: [
                ifExpr(
                    binop("==", call("array_length", [ident("xs")]), lit(0)),
                    [lit(0)],
                    [access(call("array_get", [ident("xs"), lit(0)]), "weight")],
                ),
            ],
        });

        const mod = mkModule([itemRec(), firstWeight]);
        const res = await check(mod);
        expect(res.ok).toBe(true);
        expect(res.errors).toEqual([]);
        expect(res.diagnostics).toEqual([]);
        expect(res.verdict?.status).toBe("verified");
        expect(res.verdict?.skippedContracts).toEqual([]);

        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors).toEqual([]);
        expect(syncRes.diagnostics).toEqual([]);

        const z3Res = await verifyFunction(await getZ3(), firstWeight, mod);
        expect(z3Res.errors).toEqual([]);
        expect(z3Res.diagnostics).toEqual([]);
    });

    it("verifies record-returning Array<Item>-only function using array_length(xs) and array_get(xs, 0).weight", async () => {
        const summarize = fnDef({
            name: "summarize_items",
            params: [param("xs", ARR(NAMED("Item")))],
            returnType: NAMED("Summary"),
            contracts: [
                post(binop("and", binop(">=", access(ident("result"), "count"), lit(0)), binop(">=", access(ident("result"), "firstWeight"), lit(0)))),
                post(binop(">", call("string_length", [access(ident("result"), "note")]), lit(0))),
            ],
            body: [
                ifExpr(
                    binop("==", call("array_length", [ident("xs")]), lit(0)),
                    [
                        recExpr("Summary", [
                            { name: "count", value: lit(0) },
                            { name: "firstWeight", value: lit(0) },
                            { name: "note", value: lit("empty") },
                        ]),
                    ],
                    [
                        recExpr("Summary", [
                            { name: "count", value: call("array_length", [ident("xs")]) },
                            { name: "firstWeight", value: access(call("array_get", [ident("xs"), lit(0)]), "weight") },
                            { name: "note", value: access(call("array_get", [ident("xs"), lit(0)]), "tag") },
                        ]),
                    ],
                ),
            ],
        });

        const mod = mkModule([itemRec(), summaryRec(), summarize]);
        const res = await check(mod);
        expect(res.ok).toBe(true);
        expect(res.errors).toEqual([]);
        expect(res.diagnostics).toEqual([]);
        expect(res.verdict?.status).toBe("verified");
        expect(res.verdict?.skippedContracts).toEqual([]);

        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors).toEqual([]);
        expect(syncRes.diagnostics).toEqual([]);
    });

    it("verifies Array<Item>-only function returning Item directly via array_get and via unmodeled string branch", async () => {
        const firstOrDefault = fnDef({
            name: "first_or_default",
            params: [param("xs", ARR(NAMED("Item")))],
            returnType: NAMED("Item"),
            contracts: [
                post(binop(">=", access(ident("result"), "weight"), lit(0))),
                post(binop(">", call("string_length", [access(ident("result"), "tag")]), lit(0))),
            ],
            body: [
                ifExpr(
                    binop(">", call("array_length", [ident("xs")]), lit(0)),
                    [call("array_get", [ident("xs"), lit(0)])],
                    [
                        recExpr("Item", [
                            { name: "weight", value: lit(0) },
                            { name: "tag", value: lit("fallback") },
                        ]),
                    ],
                ),
            ],
        });

        const bonusWeight = fnDef({
            name: "bonus_weight",
            params: [param("xs", ARR(NAMED("Item")))],
            returnType: INT,
            contracts: [
                pre(binop(">", call("array_length", [ident("xs")]), lit(0))),
                post(binop(">=", ident("result"), lit(0))),
            ],
            body: [
                ifExpr(
                    binop("==", access(call("array_get", [ident("xs"), lit(0)]), "tag"), lit("priority")),
                    [binop("+", access(call("array_get", [ident("xs"), lit(0)]), "weight"), lit(10))],
                    [access(call("array_get", [ident("xs"), lit(0)]), "weight")],
                ),
            ],
        });

        const mod = mkModule([itemRec(), firstOrDefault, bonusWeight]);
        const res = await check(mod);
        expect(res.ok).toBe(true);
        expect(res.errors).toEqual([]);
        expect(res.diagnostics).toEqual([]);
        expect(res.verdict?.status).toBe("verified");
    });

    it("links let-bound array_get(xs, 0) with postcondition array_get(xs, 0).weight and callsite guards", async () => {
        const needPositiveWeight = fnDef({
            name: "need_positive_weight",
            params: [param("it", NAMED("Item"))],
            returnType: INT,
            contracts: [
                pre(binop(">", access(ident("it"), "weight"), lit(0))),
                post(binop(">", ident("result"), lit(0))),
            ],
            body: [access(ident("it"), "weight")],
        });

        const readAndGuard = fnDef({
            name: "read_and_guard",
            params: [param("xs", ARR(NAMED("Item")))],
            returnType: INT,
            contracts: [
                pre(binop(">", call("array_length", [ident("xs")]), lit(0))),
                post(binop("and", binop(">=", ident("result"), lit(0)), binop("==", ident("result"), access(call("array_get", [ident("xs"), lit(0)]), "weight")))),
            ],
            body: [
                letExpr("first", call("array_get", [ident("xs"), lit(0)]), NAMED("Item")),
                ifExpr(
                    binop(">", access(ident("first"), "weight"), lit(0)),
                    [call("need_positive_weight", [call("array_get", [ident("xs"), lit(0)])])],
                    [access(ident("first"), "weight")],
                ),
            ],
        });

        const mod = mkModule([itemRec(), needPositiveWeight, readAndGuard]);
        const res = await check(mod);
        expect(res.ok).toBe(true);
        expect(res.errors).toEqual([]);
        expect(res.diagnostics).toEqual([]);
        expect(res.verdict?.status).toBe("verified");
    });

    it("catches buggy postconditions on Array<Item>-only scalar and record functions with contract_failure", async () => {
        const buggyScalar = fnDef({
            name: "buggy_first_weight",
            params: [param("xs", ARR(NAMED("Item")))],
            returnType: INT,
            contracts: [
                post(binop(">=", ident("result"), lit(1))),
            ],
            body: [
                ifExpr(
                    binop("==", call("array_length", [ident("xs")]), lit(0)),
                    [lit(0)],
                    [access(call("array_get", [ident("xs"), lit(0)]), "weight")],
                ),
            ],
        });

        const buggyRecord = fnDef({
            name: "buggy_summarize",
            params: [param("xs", ARR(NAMED("Item")))],
            returnType: NAMED("Summary"),
            contracts: [
                pre(binop(">", call("array_length", [ident("xs")]), lit(0))),
                post(binop(">=", access(ident("result"), "firstWeight"), lit(5))),
            ],
            body: [
                recExpr("Summary", [
                    { name: "count", value: call("array_length", [ident("xs")]) },
                    { name: "firstWeight", value: access(call("array_get", [ident("xs"), lit(0)]), "weight") },
                    { name: "note", value: access(call("array_get", [ident("xs"), lit(0)]), "tag") },
                ]),
            ],
        });

        const scalarRes = await check(mkModule([itemRec(), buggyScalar]));
        expect(scalarRes.ok).toBe(false);
        expect(scalarRes.errors.some(e => e.error === "contract_failure")).toBe(true);
        expect(scalarRes.diagnostics).toEqual([]);

        const recordRes = await check(mkModule([itemRec(), summaryRec(), buggyRecord]));
        expect(recordRes.ok).toBe(false);
        expect(recordRes.errors.some(e => e.error === "contract_failure")).toBe(true);
        expect(recordRes.diagnostics).toEqual([]);
    });

    it("catches unguarded callsite precondition failure on Array<Item>-only caller", async () => {
        const needPositiveWeight = fnDef({
            name: "need_positive_weight",
            params: [param("it", NAMED("Item"))],
            returnType: INT,
            contracts: [
                pre(binop(">", access(ident("it"), "weight"), lit(0))),
                post(binop(">", ident("result"), lit(0))),
            ],
            body: [access(ident("it"), "weight")],
        });

        const unguardedCaller = fnDef({
            name: "unguarded_caller",
            params: [param("xs", ARR(NAMED("Item")))],
            returnType: INT,
            contracts: [
                pre(binop(">", call("array_length", [ident("xs")]), lit(0))),
            ],
            body: [
                call("need_positive_weight", [call("array_get", [ident("xs"), lit(0)])]),
            ],
        });

        const res = await check(mkModule([itemRec(), needPositiveWeight, unguardedCaller]));
        expect(res.ok).toBe(false);
        expect(res.errors.some(e => e.error === "precondition_not_met")).toBe(true);
    });
});

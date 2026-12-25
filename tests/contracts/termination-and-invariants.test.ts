// =============================================================================
// Termination Proofs (Rattle-Beater #3), Record Invariants (#4a),
// Vacuous Contract Lint (#4b), and Approval Gates Example Verification
// =============================================================================

import { describe, it, expect, afterAll } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type {
    Contract,
    Definition,
    EdictModule,
    Expression,
    FunctionDef,
    RecordDef,
} from "../../src/ast/nodes.js";
import { verifyTermination } from "../../src/contracts/termination.js";
import { verifyRecordInvariants } from "../../src/contracts/record-invariants.js";
import { resetZ3 } from "../../src/contracts/z3-context.js";
import { lint } from "../../src/lint/lint.js";
import { validate } from "../../src/validator/validate.js";
import { check } from "../../src/check.js";

afterAll(() => resetZ3());

// ---------------------------------------------------------------------------
// AST Builders
// ---------------------------------------------------------------------------

const INT = { kind: "basic", name: "Int" } as const;
const FLOAT = { kind: "basic", name: "Float" } as const;
const BOOL = { kind: "basic", name: "Bool" } as const;
const STR = { kind: "basic", name: "String" } as const;

let seq = 0;
const nid = (prefix = "n") => `${prefix}-${seq++}`;
const lit = (value: number | string | boolean): Expression => ({
    kind: "literal",
    id: nid("lit"),
    value,
});
const id = (name: string): Expression => ({
    kind: "ident",
    id: nid("id"),
    name,
});
const bin = (op: any, left: Expression, right: Expression): Expression => ({
    kind: "binop",
    id: nid("bin"),
    op,
    left,
    right,
});
const call = (fnName: string, args: Expression[]): Expression => ({
    kind: "call",
    id: nid("call"),
    fn: id(fnName),
    args,
});
const ifExpr = (condition: Expression, thenBranch: Expression[], elseBranch?: Expression[]): Expression => ({
    kind: "if",
    id: nid("if"),
    condition,
    then: thenBranch,
    ...(elseBranch ? { else: elseBranch } : {}),
});
const letExpr = (name: string, value: Expression): Expression => ({
    kind: "let",
    id: nid("let"),
    name,
    value,
});
const pre = (condition: Expression, customId?: string): Contract => ({
    kind: "pre",
    id: customId ?? nid("pre"),
    condition,
});
const inv = (condition: Expression, customId?: string): Contract => ({
    kind: "post",
    id: customId ?? nid("inv"),
    condition,
});

function mkFn(
    name: string,
    params: [string, any][],
    body: Expression[],
    opts: {
        effects?: FunctionDef["effects"];
        returnType?: any;
        contracts?: Contract[];
        total?: boolean;
    } = {},
): FunctionDef {
    return {
        kind: "fn",
        id: nid(`fn-${name}`),
        name,
        params: params.map(([pName, type]) => ({ kind: "param", id: nid(`p-${pName}`), name: pName, type })),
        effects: opts.effects ?? ["pure"],
        returnType: opts.returnType ?? INT,
        contracts: opts.contracts ?? [],
        ...(opts.total !== undefined ? { total: opts.total } : {}),
        body,
    };
}

function mkModule(definitions: Definition[], imports: EdictModule["imports"] = []): EdictModule {
    return {
        kind: "module",
        id: nid("mod"),
        name: "test_mod",
        imports,
        definitions,
    };
}

// =============================================================================
// 1. Static Termination Verification (Rattle-Beater #3)
// =============================================================================

describe("verifyTermination (Rattle-Beater #3)", () => {
    it("automatically proves acyclic pure functions total even without total: true", () => {
        const helper = mkFn("double", [["x", INT]], [bin("*", id("x"), lit(2))]);
        const caller = mkFn("quadruple", [["x", INT]], [call("double", [call("double", [id("x")])])]);
        const mod = mkModule([helper, caller]);

        const res = verifyTermination(mod);
        expect(res.errors).toEqual([]);
        expect(res.totalFunctions).toEqual(["double", "quadruple"]);
    });

    it("proves factorial with pre(n >= 0) and decreasing recursion total", () => {
        const fact = mkFn(
            "fact",
            [["n", INT]],
            [
                ifExpr(
                    bin("<=", id("n"), lit(0)),
                    [lit(1)],
                    [bin("*", id("n"), call("fact", [bin("-", id("n"), lit(1))]))],
                ),
            ],
            {
                total: true,
                contracts: [pre(bin(">=", id("n"), lit(0)))],
            },
        );
        const mod = mkModule([fact]);

        // Schema validation must accept total: true
        expect(validate(mod).ok).toBe(true);

        const res = verifyTermination(mod);
        expect(res.errors).toEqual([]);
        expect(res.totalFunctions).toContain("fact");
    });

    it("proves countdown without precondition total via enclosing if-branch guard", () => {
        const countdown = mkFn(
            "countdown",
            [["n", INT]],
            [
                ifExpr(
                    bin("<=", id("n"), lit(0)),
                    [lit(0)],
                    [call("countdown", [bin("-", id("n"), lit(1))])],
                ),
            ],
            { total: true },
        );
        const mod = mkModule([countdown]);

        const res = verifyTermination(mod);
        expect(res.errors).toEqual([]);
        expect(res.totalFunctions).toContain("countdown");
    });

    it("proves fibonacci with multiple decreasing recursive call sites total", () => {
        const fib = mkFn(
            "fib",
            [["n", INT]],
            [
                ifExpr(
                    bin("<=", id("n"), lit(1)),
                    [id("n")],
                    [
                        bin(
                            "+",
                            call("fib", [bin("-", id("n"), lit(1))]),
                            call("fib", [bin("-", id("n"), lit(2))]),
                        ),
                    ],
                ),
            ],
            { total: true },
        );
        const mod = mkModule([fib]);

        const res = verifyTermination(mod);
        expect(res.errors).toEqual([]);
        expect(res.totalFunctions).toContain("fib");
    });

    it("proves recursion through let binding and non-first Int parameter total", () => {
        const sumDown = mkFn(
            "sum_down",
            [["acc", INT], ["k", INT]],
            [
                ifExpr(
                    bin("<=", id("k"), lit(0)),
                    [id("acc")],
                    [
                        letExpr("next_k", bin("-", id("k"), lit(1))),
                        call("sum_down", [bin("+", id("acc"), id("k")), id("next_k")]),
                    ],
                ),
            ],
            { total: true },
        );
        const mod = mkModule([sumDown]);

        const res = verifyTermination(mod);
        expect(res.errors).toEqual([]);
        expect(res.totalFunctions).toContain("sum_down");
    });

    it("rejects total: true on non-pure functions", () => {
        const impure = mkFn("log_it", [["x", INT]], [id("x")], {
            effects: ["io"],
            total: true,
        });
        const mod = mkModule([impure]);

        const res = verifyTermination(mod);
        expect(res.totalFunctions).toEqual([]);
        expect(res.errors).toHaveLength(1);
        expect(res.errors[0]).toMatchObject({
            error: "termination_not_proven",
            nodeId: impure.id,
            functionName: "log_it",
            reason: "non_pure_effects",
        });
    });

    it("rejects total: true on unguarded n != 0 recursion (can loop on negative n)", () => {
        const badLoop = mkFn(
            "bad_loop",
            [["n", INT]],
            [
                ifExpr(
                    bin("==", id("n"), lit(0)),
                    [lit(0)],
                    [call("bad_loop", [bin("-", id("n"), lit(1))])],
                ),
            ],
            { total: true },
        );
        const mod = mkModule([badLoop]);

        const res = verifyTermination(mod);
        expect(res.totalFunctions).toEqual([]);
        expect(res.errors).toHaveLength(1);
        expect(res.errors[0]).toMatchObject({
            error: "termination_not_proven",
            nodeId: badLoop.id,
            functionName: "bad_loop",
            reason: "no_decreasing_measure",
        });
    });

    it("rejects total: true on non-decreasing recursion (n + 1)", () => {
        const diverge = mkFn(
            "diverge",
            [["n", INT]],
            [
                ifExpr(
                    bin(">", id("n"), lit(0)),
                    [call("diverge", [bin("+", id("n"), lit(1))])],
                    [lit(0)],
                ),
            ],
            { total: true },
        );
        const mod = mkModule([diverge]);

        const res = verifyTermination(mod);
        expect(res.totalFunctions).toEqual([]);
        expect(res.errors).toHaveLength(1);
        expect(res.errors[0]).toMatchObject({
            error: "termination_not_proven",
            functionName: "diverge",
            reason: "no_decreasing_measure",
        });
    });

    it("rejects total: true on mutual recursion cycles", () => {
        const isEven = mkFn(
            "is_even",
            [["n", INT]],
            [
                ifExpr(
                    bin("<=", id("n"), lit(0)),
                    [lit(true)],
                    [call("is_odd", [bin("-", id("n"), lit(1))])],
                ),
            ],
            { returnType: BOOL, total: true },
        );
        const isOdd = mkFn(
            "is_odd",
            [["n", INT]],
            [
                ifExpr(
                    bin("<=", id("n"), lit(0)),
                    [lit(false)],
                    [call("is_even", [bin("-", id("n"), lit(1))])],
                ),
            ],
            { returnType: BOOL, total: false },
        );
        const mod = mkModule([isEven, isOdd]);

        const res = verifyTermination(mod);
        expect(res.totalFunctions).toEqual([]);
        expect(res.errors).toHaveLength(1);
        expect(res.errors[0]).toMatchObject({
            error: "termination_not_proven",
            nodeId: isEven.id,
            functionName: "is_even",
            reason: "mutual_recursion_unproven",
        });
    });

    it("rejects total: true caller when callee is not proven total", () => {
        const loop = mkFn("loop", [["n", INT]], [call("loop", [id("n")])]);
        const wrapper = mkFn("wrapper", [["n", INT]], [call("loop", [id("n")])], { total: true });
        const mod = mkModule([loop, wrapper]);

        const res = verifyTermination(mod);
        expect(res.totalFunctions).toEqual([]);
        expect(res.errors).toHaveLength(1);
        expect(res.errors[0]).toMatchObject({
            error: "termination_not_proven",
            nodeId: wrapper.id,
            functionName: "wrapper",
            reason: "callee_not_proven_total:loop",
        });
    });

    it("rejects total: true when calling an opaque imported function", () => {
        const caller = mkFn("call_ext", [["x", INT]], [call("ext_fn", [id("x")])], { total: true });
        const mod = mkModule([caller], [
            { kind: "import", id: nid("imp"), module: "external", names: ["ext_fn"] },
        ]);

        const res = verifyTermination(mod);
        expect(res.totalFunctions).toEqual([]);
        expect(res.errors).toHaveLength(1);
        expect(res.errors[0]).toMatchObject({
            error: "termination_not_proven",
            functionName: "call_ext",
            reason: "unproven_callee",
        });
    });

    it("does not emit errors for unmarked non-terminating functions", () => {
        const loop = mkFn("loop", [["n", INT]], [call("loop", [id("n")])]);
        const mod = mkModule([loop]);

        const res = verifyTermination(mod);
        expect(res.errors).toEqual([]);
        expect(res.totalFunctions).toEqual([]);
    });
});

// =============================================================================
// 2. Record-Level Type Invariants (Rattle-Beater #4a)
// =============================================================================

describe("verifyRecordInvariants (Rattle-Beater #4a)", () => {
    function mkEvenRecord(): RecordDef {
        return {
            kind: "record",
            id: nid("rec-even"),
            name: "Even",
            fields: [{ kind: "field", id: nid("fld-n"), name: "n", type: INT }],
            invariants: [
                inv(bin("==", bin("%", id("n"), lit(2)), lit(0)), "inv-even-mod2"),
            ],
        };
    }

    function mkSitrepRecord(): RecordDef {
        return {
            kind: "record",
            id: nid("rec-sitrep"),
            name: "Sitrep",
            fields: [
                { kind: "field", id: nid("fld-red"), name: "red", type: INT },
                { kind: "field", id: nid("fld-warn"), name: "warn", type: INT },
                { kind: "field", id: nid("fld-stale"), name: "stale", type: INT },
            ],
            invariants: [
                inv(
                    bin("<=", bin("+", bin("+", id("red"), id("warn")), id("stale")), lit(7)),
                    "inv-sitrep-sum7",
                ),
            ],
        };
    }

    it("proves Even { n: 4 } and Even { n: 2 * k } (Z3 fallback) satisfy n % 2 == 0", async () => {
        const evenRec = mkEvenRecord();
        const mkConst = mkFn(
            "make_four",
            [],
            [{
                kind: "record_expr",
                id: nid("re-four"),
                name: "Even",
                fields: [{ kind: "field_init", name: "n", value: lit(4) }],
            }],
            { returnType: { kind: "named", name: "Even" } },
        );
        const mkDouble = mkFn(
            "make_double",
            [["k", INT]],
            [{
                kind: "record_expr",
                id: nid("re-double"),
                name: "Even",
                fields: [{ kind: "field_init", name: "n", value: bin("*", lit(2), id("k")) }],
            }],
            { returnType: { kind: "named", name: "Even" } },
        );
        const mod = mkModule([evenRec, mkConst, mkDouble]);

        // Schema validation must accept invariants on RecordDef
        expect(validate(mod).ok).toBe(true);

        const errors = await verifyRecordInvariants(mod);
        expect(errors).toEqual([]);
    });

    it("detects Even { n: 3 } invariant violation with counterexample", async () => {
        const evenRec = mkEvenRecord();
        const recId = "re-bad-odd";
        const mkBad = mkFn(
            "make_odd",
            [],
            [{
                kind: "record_expr",
                id: recId,
                name: "Even",
                fields: [{ kind: "field_init", name: "n", value: lit(3) }],
            }],
            { returnType: { kind: "named", name: "Even" } },
        );
        const mod = mkModule([evenRec, mkBad]);

        const errors = await verifyRecordInvariants(mod);
        expect(errors).toHaveLength(1);
        expect(errors[0]).toMatchObject({
            error: "record_invariant_violation",
            nodeId: recId,
            recordName: "Even",
            invariantId: "inv-even-mod2",
        });
        if (errors[0]!.error === "record_invariant_violation") {
            expect(Number(errors[0]!.counterexample.n)).toBe(3);
        }
    });

    it("uses enclosing if-branch guards to prove Even { n: x } vs Even { n: x + 1 }", async () => {
        const evenRec = mkEvenRecord();
        const mkGuarded = mkFn(
            "make_even_guarded",
            [["x", INT]],
            [
                ifExpr(
                    bin("==", bin("%", id("x"), lit(2)), lit(0)),
                    [{
                        kind: "record_expr",
                        id: nid("re-then"),
                        name: "Even",
                        fields: [{ kind: "field_init", name: "n", value: id("x") }],
                    }],
                    [{
                        kind: "record_expr",
                        id: nid("re-else"),
                        name: "Even",
                        fields: [{ kind: "field_init", name: "n", value: bin("+", id("x"), lit(1)) }],
                    }],
                ),
            ],
            { returnType: { kind: "named", name: "Even" } },
        );
        const mod = mkModule([evenRec, mkGuarded]);

        const errors = await verifyRecordInvariants(mod);
        expect(errors).toEqual([]);
    });

    it("proves Sitrep invariant under preconditions and rejects violating construction", async () => {
        const sitrepRec = mkSitrepRecord();
        const mkValid = mkFn(
            "make_valid_sitrep",
            [["r", INT], ["w", INT], ["s", INT]],
            [
                letExpr("bounded_r", id("r")),
                {
                    kind: "record_expr",
                    id: nid("re-sitrep-ok"),
                    name: "Sitrep",
                    fields: [
                        { kind: "field_init", name: "red", value: id("bounded_r") },
                        { kind: "field_init", name: "warn", value: id("w") },
                        { kind: "field_init", name: "stale", value: id("s") },
                    ],
                },
            ],
            {
                returnType: { kind: "named", name: "Sitrep" },
                contracts: [
                    pre(bin("<=", bin("+", bin("+", id("r"), id("w")), id("s")), lit(7))),
                ],
            },
        );
        const badRecId = "re-sitrep-bad";
        const mkInvalid = mkFn(
            "make_bad_sitrep",
            [],
            [{
                kind: "record_expr",
                id: badRecId,
                name: "Sitrep",
                fields: [
                    { kind: "field_init", name: "red", value: lit(3) },
                    { kind: "field_init", name: "warn", value: lit(3) },
                    { kind: "field_init", name: "stale", value: lit(2) },
                ],
            }],
            { returnType: { kind: "named", name: "Sitrep" } },
        );
        const mod = mkModule([sitrepRec, mkValid, mkInvalid]);

        const errors = await verifyRecordInvariants(mod);
        expect(errors).toHaveLength(1);
        expect(errors[0]).toMatchObject({
            error: "record_invariant_violation",
            nodeId: badRecId,
            recordName: "Sitrep",
            invariantId: "inv-sitrep-sum7",
        });
    });

    it("checks record invariants inside const definitions as well", async () => {
        const evenRec = mkEvenRecord();
        const goodConst: Definition = {
            kind: "const",
            id: nid("const-good"),
            name: "GOOD_EVEN",
            type: { kind: "named", name: "Even" },
            value: {
                kind: "record_expr",
                id: nid("re-const-good"),
                name: "Even",
                fields: [{ kind: "field_init", name: "n", value: lit(8) }],
            },
        };
        const badRecId = "re-const-bad";
        const badConst: Definition = {
            kind: "const",
            id: nid("const-bad"),
            name: "BAD_EVEN",
            type: { kind: "named", name: "Even" },
            value: {
                kind: "record_expr",
                id: badRecId,
                name: "Even",
                fields: [{ kind: "field_init", name: "n", value: lit(5) }],
            },
        };
        const mod = mkModule([evenRec, goodConst, badConst]);

        const errors = await verifyRecordInvariants(mod);
        expect(errors).toHaveLength(1);
        expect(errors[0]).toMatchObject({
            error: "record_invariant_violation",
            nodeId: badRecId,
            recordName: "Even",
            invariantId: "inv-even-mod2",
        });
    });

    it("supports records with extra non-numeric fields when invariant only uses numeric fields", async () => {
        const taggedRec: RecordDef = {
            kind: "record",
            id: nid("rec-tagged"),
            name: "TaggedCount",
            fields: [
                { kind: "field", id: nid("fld-label"), name: "label", type: STR },
                { kind: "field", id: nid("fld-count"), name: "count", type: INT },
            ],
            invariants: [inv(bin(">=", id("count"), lit(0)), "inv-nonneg")],
        };
        const badId = "re-tagged-neg";
        const fn = mkFn(
            "make_tagged",
            [],
            [{
                kind: "record_expr",
                id: badId,
                name: "TaggedCount",
                fields: [
                    { kind: "field_init", name: "label", value: lit("items") },
                    { kind: "field_init", name: "count", value: lit(-1) },
                ],
            }],
            { returnType: { kind: "named", name: "TaggedCount" } },
        );
        const mod = mkModule([taggedRec, fn]);

        const errors = await verifyRecordInvariants(mod);
        expect(errors).toHaveLength(1);
        expect(errors[0]).toMatchObject({
            error: "record_invariant_violation",
            nodeId: badId,
            recordName: "TaggedCount",
            invariantId: "inv-nonneg",
        });
    });
});

// =============================================================================
// 3. Vacuous Contract Lint Rule (Rattle-Beater #4b)
// =============================================================================

describe("vacuous_contract lint warning (Rattle-Beater #4b)", () => {
    it("warns when a precondition is trivially false", () => {
        const fn = mkFn("always_false", [["x", INT]], [id("x")], {
            contracts: [pre(lit(false), "pre-false")],
        });
        const warnings = lint(mkModule([fn]));
        const vacuous = warnings.filter(w => w.warning === "vacuous_contract");
        expect(vacuous).toHaveLength(1);
        expect(vacuous[0]).toMatchObject({
            warning: "vacuous_contract",
            severity: "warning",
            nodeId: fn.id,
            functionName: "always_false",
            contractIds: ["pre-false"],
        });
    });

    it("warns when multiple preconditions contradict each other (x > 10 && x < 5)", () => {
        const fn = mkFn("contradictory", [["x", INT]], [id("x")], {
            contracts: [
                pre(bin(">", id("x"), lit(10)), "pre-gt10"),
                pre(bin("<", id("x"), lit(5)), "pre-lt5"),
            ],
        });
        const warnings = lint(mkModule([fn]));
        const vacuous = warnings.filter(w => w.warning === "vacuous_contract");
        expect(vacuous).toHaveLength(1);
        expect(vacuous[0]).toMatchObject({
            warning: "vacuous_contract",
            functionName: "contradictory",
            contractIds: ["pre-gt10", "pre-lt5"],
        });
    });

    it("warns on impossible Int interval (0 < x < 1) but not on satisfiable Float interval", () => {
        const badInt = mkFn("bad_int_gap", [["x", INT]], [id("x")], {
            contracts: [
                pre(bin(">", id("x"), lit(0)), "pre-i1"),
                pre(bin("<", id("x"), lit(1)), "pre-i2"),
            ],
        });
        const okFloat = mkFn("ok_float_gap", [["x", FLOAT]], [id("x")], {
            returnType: FLOAT,
            contracts: [
                pre(bin(">", id("x"), lit(0.0)), "pre-f1"),
                pre(bin("<", id("x"), lit(1.0)), "pre-f2"),
            ],
        });
        const warnings = lint(mkModule([badInt, okFloat]));
        const vacuous = warnings.filter(w => w.warning === "vacuous_contract");
        expect(vacuous).toHaveLength(1);
        expect(vacuous[0]!.functionName).toBe("bad_int_gap");
    });

    it("does NOT warn when preconditions are satisfiable", () => {
        const fn = mkFn("valid_range", [["x", INT]], [id("x")], {
            contracts: [
                pre(bin(">=", id("x"), lit(0))),
                pre(bin("<=", id("x"), lit(100))),
            ],
        });
        const warnings = lint(mkModule([fn]));
        expect(warnings.filter(w => w.warning === "vacuous_contract")).toEqual([]);
    });
});

// =============================================================================
// 4. Fix Verification: examples/approval-gates.edict.json
// =============================================================================

describe("examples/approval-gates.edict.json", () => {
    it("passes full check() with process_payment precondition amt > 0", async () => {
        const examplePath = resolve(process.cwd(), "examples/approval-gates.edict.json");
        const ast = JSON.parse(readFileSync(examplePath, "utf-8"));
        const result = await check(ast);
        expect(result.errors).toEqual([]);
        expect(result.ok).toBe(true);
    });
});

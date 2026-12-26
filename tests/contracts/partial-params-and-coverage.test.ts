// =============================================================================
// Partial Parameter Modeling & Contract Coverage Tests
// =============================================================================
// Covers:
//   1. Non-negative check().coverage.contracts.proven across check, checkBrowserFull,
//      and incrementalCheck when contract-free callers are skipped.
//   2. Partial Z3/sound-solver verification for functions mixing scalar params
//      with String (string_length), Enum (bounded Int + constructors + match),
//      and unsupported params (Record, Array).
//   3. Tier 1 (sound-solver) vs Tier 2 (Z3) agreement on all new constructs.

import { describe, it, expect, beforeEach } from "vitest";
import { check } from "../../src/check.js";
import { checkBrowserFull } from "../../src/check-browser-full.js";
import { incrementalCheck } from "../../src/incremental/check.js";
import {
    contractVerify,
    verifyFunction,
    verifyCallSitePreconditions,
    clearVerificationCache,
} from "../../src/contracts/verify.js";
import { getZ3 } from "../../src/contracts/z3-context.js";
import { createSoundBuiltinSolver } from "../../src/contracts/solver/sound-solver.js";
import type { SolverContext } from "../../src/contracts/solver-context.js";
import type {
    EdictModule,
    Definition,
    FunctionDef,
    EnumDef,
    RecordDef,
    Expression,
    Contract,
    Param,
    TypeExpr,
} from "../../src/ast/nodes.js";

// ---------------------------------------------------------------------------
// AST Builders (valid full-pipeline Edict ASTs)
// ---------------------------------------------------------------------------

let counter = 0;
function uid(prefix = "n"): string {
    return `${prefix}-${++counter}`;
}

const INT: TypeExpr = { kind: "basic", name: "Int" };
const BOOL: TypeExpr = { kind: "basic", name: "Bool" };
const STRING: TypeExpr = { kind: "basic", name: "String" };
const ARR_INT: TypeExpr = { kind: "array", element: INT };
const NAMED = (name: string): TypeExpr => ({ kind: "named", name });

function lit(value: number | boolean | string): Expression {
    return { kind: "literal", id: uid("lit"), value };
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

function ifExpr(condition: Expression, thenBranch: Expression[], elseBranch: Expression[]): Expression {
    return { kind: "if", id: uid("if"), condition, then: thenBranch, else: elseBranch };
}

function letExpr(name: string, value: Expression, type?: TypeExpr): Expression {
    return { kind: "let", id: uid("let"), name, ...(type ? { type } : {}), value };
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

function pre(condition: Expression): Contract {
    return { kind: "pre", id: uid("pre"), condition };
}

function post(condition: Expression): Contract {
    return { kind: "post", id: uid("post"), condition };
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
        id: uid("fn"),
        name: opts.name,
        export: true,
        params: opts.params ?? [],
        effects: opts.effects ?? ["pure"],
        returnType: opts.returnType ?? INT,
        contracts: opts.contracts ?? [],
        body: opts.body,
    };
}

function enumDef(name: string, variantNames: string[]): EnumDef {
    return {
        kind: "enum",
        id: uid("enum"),
        name,
        variants: variantNames.map(v => ({
            kind: "variant",
            id: uid("var"),
            name: v,
            fields: [],
        })),
    };
}

function recordDef(name: string, fields: { name: string; type: TypeExpr }[]): RecordDef {
    return {
        kind: "record",
        id: uid("rec"),
        name,
        fields: fields.map(f => ({
            kind: "field",
            id: uid("fld"),
            name: f.name,
            type: f.type,
        })),
    };
}

function mkModule(definitions: Definition[]): EdictModule {
    return {
        kind: "module",
        id: uid("mod"),
        name: "test_partial_params",
        imports: [],
        definitions,
    };
}

beforeEach(() => {
    clearVerificationCache();
});

// =============================================================================
// 1. P1 Bug: coverage.contracts.proven never goes negative
// =============================================================================

describe("P1: coverage.contracts.proven with contract-free skipped callers", () => {
    /**
     * Build a module with:
     * - 1 contracted function `requirePositiveHead(a: Array<Int>)` whose precondition
     *   references `array_get(a, 0) > 0` (cannot translate because element access on Array<Int> is unmodeled)
     * - 1 contracted function `incPositive(x: Int)` that IS proven
     * - 5 contract-free callers that call `requirePositiveHead(a)` and therefore
     *   emit `contract_skipped_unsupported_params` diagnostics during callsite checking
     */
    function buildModuleWithFiveSkippedCallers(): EdictModule {
        const requireNonEmptyArr = fnDef({
            name: "requireNonEmptyArr",
            params: [param("a", ARR_INT)],
            returnType: INT,
            contracts: [pre(binop(">", call("array_get", [ident("a"), lit(0)]), lit(0)))],
            body: [lit(1)],
        });

        const incPositive = fnDef({
            name: "incPositive",
            params: [param("x", INT)],
            returnType: INT,
            contracts: [
                pre(binop(">", ident("x"), lit(0))),
                post(binop(">", ident("result"), lit(0))),
            ],
            body: [binop("+", ident("x"), lit(1))],
        });

        const callers: FunctionDef[] = [];
        for (let i = 1; i <= 5; i++) {
            callers.push(fnDef({
                name: `caller_${i}`,
                params: [param("xs", ARR_INT)],
                returnType: INT,
                contracts: [],
                body: [call("requireNonEmptyArr", [ident("xs")])],
            }));
        }

        const mainFn = fnDef({
            name: "main",
            params: [],
            returnType: INT,
            contracts: [],
            body: [call("incPositive", [lit(5)])],
        });

        return mkModule([requireNonEmptyArr, incPositive, ...callers, mainFn]);
    }

    it("check() keeps coverage.contracts.proven >= 0 and excludes contract-free callers", async () => {
        const mod = buildModuleWithFiveSkippedCallers();
        const res = await check(mod);
        expect(res.ok).toBe(true);
        expect(res.coverage).toBeDefined();

        // Confirm callers actually emitted skipped diagnostics (so this test exercises the bug!)
        const callerSkippedDiags = (res.diagnostics ?? []).filter(
            d => d.diagnostic === "contract_skipped_unsupported_params" && d.functionName.startsWith("caller_"),
        );
        expect(callerSkippedDiags.length).toBe(5);

        // Only functions WITH contracts (requireNonEmptyArr, incPositive) count in coverage.contracts
        expect(res.coverage!.contracts.total).toBe(2);
        expect(res.coverage!.contracts.skipped).toBe(0);
        expect(res.coverage!.contracts.proven).toBe(2);
        expect(res.coverage!.contracts.proven).toBeGreaterThanOrEqual(0);
    });

    it("checkBrowserFull() keeps coverage.contracts.proven >= 0 and excludes contract-free callers", () => {
        const mod = buildModuleWithFiveSkippedCallers();
        const res = checkBrowserFull(mod);
        expect(res.ok).toBe(true);
        if (!res.ok) return;

        expect(res.coverage.contracts.total).toBe(2);
        expect(res.coverage.contracts.skipped).toBe(0);
        expect(res.coverage.contracts.proven).toBe(2);
        expect(res.coverage.contracts.proven).toBeGreaterThanOrEqual(0);
    });

    it("incrementalCheck() keeps coverage.contracts.proven >= 0 when callers are skipped", async () => {
        const before = buildModuleWithFiveSkippedCallers();
        const checkedBefore = await check(before);
        expect(checkedBefore.ok).toBe(true);

        // Modify caller_1 body slightly to trigger incremental re-check
        const after: EdictModule = structuredClone(before);
        const c1 = after.definitions.find(
            (d): d is FunctionDef => d.kind === "fn" && d.name === "caller_1",
        )!;
        c1.body = [binop("+", call("requireNonEmptyArr", [ident("xs")]), lit(0))];

        const incRes = await incrementalCheck(before, after);
        expect(incRes.ok).toBe(true);
        expect(incRes.coverage).toBeDefined();
        expect(incRes.coverage!.contracts.proven).toBeGreaterThanOrEqual(0);
        expect(incRes.coverage!.contracts.skipped).toBeLessThanOrEqual(incRes.coverage!.contracts.total);
    });

    it("counts a contracted function as skipped when its own postcondition references an unsupported param", async () => {
        const fn = fnDef({
            name: "checkArr",
            params: [param("a", ARR_INT)],
            returnType: INT,
            contracts: [post(binop(">", call("array_get", [ident("a"), lit(0)]), lit(0)))],
            body: [lit(1)],
        });
        const mod = mkModule([fn]);
        const res = await check(mod);
        expect(res.ok).toBe(true);
        expect(res.coverage!.contracts).toEqual({ proven: 0, skipped: 1, total: 1 });
    });
});

// =============================================================================
// 2. P2 Partial Param Modeling: String + string_length
// =============================================================================

describe("P2: String params and string_length modeling", () => {
    it("verifies scalar contracts on a function that also takes a String param", async () => {
        const fn = fnDef({
            name: "tagPositive",
            params: [param("label", STRING), param("x", INT)],
            returnType: INT,
            contracts: [
                pre(binop(">", ident("x"), lit(0))),
                post(binop(">", ident("result"), lit(0))),
            ],
            body: [binop("+", ident("x"), lit(1))],
        });
        const res = await contractVerify(mkModule([fn]));
        expect(res.errors).toHaveLength(0);
        expect(res.diagnostics).toHaveLength(0);
    });

    it("catches broken scalar postcondition even when function has a String param", async () => {
        const fn = fnDef({
            name: "brokenWithString",
            params: [param("label", STRING), param("x", INT)],
            returnType: INT,
            contracts: [
                pre(binop(">", ident("x"), lit(0))),
                post(binop(">", ident("result"), lit(100))),
            ],
            body: [binop("+", ident("x"), lit(1))],
        });
        const res = await contractVerify(mkModule([fn]));
        expect(res.errors).toHaveLength(1);
        expect(res.errors[0]!.error).toBe("contract_failure");
    });

    it("proves string_length(s) >= 0 automatically via non-negative length variable", async () => {
        const fn = fnDef({
            name: "lenOf",
            params: [param("s", STRING)],
            returnType: INT,
            contracts: [post(binop(">=", ident("result"), lit(0)))],
            body: [call("string_length", [ident("s")])],
        });
        const res = await check(mkModule([fn]));
        expect(res.ok).toBe(true);
        expect(res.diagnostics).toHaveLength(0);
        expect(res.coverage!.contracts).toEqual({ proven: 1, skipped: 0, total: 1 });
    });

    it("proves precondition string_length(s) > 0 implies result >= 1", async () => {
        const fn = fnDef({
            name: "nonEmptyLen",
            params: [param("s", STRING)],
            returnType: INT,
            contracts: [
                pre(binop(">", call("string_length", [ident("s")]), lit(0))),
                post(binop(">=", ident("result"), lit(1))),
            ],
            body: [call("string_length", [ident("s")])],
        });
        const res = await check(mkModule([fn]));
        expect(res.ok).toBe(true);
        expect(res.diagnostics).toHaveLength(0);
    });

    it("catches contract_failure when post string_length(s) > 0 has no precondition", async () => {
        const fn = fnDef({
            name: "failNonEmpty",
            params: [param("s", STRING)],
            returnType: INT,
            contracts: [post(binop(">", ident("result"), lit(0)))],
            body: [call("string_length", [ident("s")])],
        });
        const res = await contractVerify(mkModule([fn]));
        expect(res.errors).toHaveLength(1);
        expect(res.errors[0]!.error).toBe("contract_failure");
        expect((res.errors[0] as any).counterexample["string_length(s)"]).toBe("0");
    });

    it("translates string_length on string literals accurately", async () => {
        const okFn = fnDef({
            name: "helloLen",
            params: [],
            returnType: INT,
            contracts: [post(binop("==", ident("result"), lit(5)))],
            body: [call("string_length", [lit("hello")])],
        });
        const badFn = fnDef({
            name: "helloLenBad",
            params: [],
            returnType: INT,
            contracts: [post(binop("==", ident("result"), lit(4)))],
            body: [call("string_length", [lit("hello")])],
        });
        expect((await contractVerify(mkModule([okFn]))).errors).toHaveLength(0);
        const badRes = await contractVerify(mkModule([badFn]));
        expect(badRes.errors).toHaveLength(1);
        expect(badRes.errors[0]!.error).toBe("contract_failure");
    });

    it("verifies call-site preconditions using string_length (literal, checked, guarded, and failing)", async () => {
        const requireNonEmpty = fnDef({
            name: "requireNonEmpty",
            params: [param("name", STRING)],
            returnType: INT,
            contracts: [pre(binop(">", call("string_length", [ident("name")]), lit(0)))],
            body: [call("string_length", [ident("name")])],
        });

        const goodLitCaller = fnDef({
            name: "goodLit",
            params: [],
            body: [call("requireNonEmpty", [lit("tacops")])],
        });
        expect((await check(mkModule([requireNonEmpty, goodLitCaller]))).ok).toBe(true);

        const badLitCaller = fnDef({
            name: "badLit",
            params: [],
            body: [call("requireNonEmpty", [lit("")])],
        });
        const badLitRes = await check(mkModule([requireNonEmpty, badLitCaller]));
        expect(badLitRes.ok).toBe(false);
        expect(badLitRes.errors.some(e => e.error === "precondition_not_met")).toBe(true);

        const guardedCaller = fnDef({
            name: "guarded",
            params: [param("s", STRING)],
            body: [
                ifExpr(
                    binop(">", call("string_length", [ident("s")]), lit(0)),
                    [call("requireNonEmpty", [ident("s")])],
                    [lit(0)],
                ),
            ],
        });
        expect((await check(mkModule([requireNonEmpty, guardedCaller]))).ok).toBe(true);

        const unguardedCaller = fnDef({
            name: "unguarded",
            params: [param("s", STRING)],
            body: [call("requireNonEmpty", [ident("s")])],
        });
        const unguardedRes = await check(mkModule([requireNonEmpty, unguardedCaller]));
        expect(unguardedRes.ok).toBe(false);
        expect(unguardedRes.errors.some(e => e.error === "precondition_not_met")).toBe(true);
    });

    it("skips cleanly (no undecidable_predicate) when contract compares raw String param", async () => {
        const fn = fnDef({
            name: "rawStringContract",
            params: [param("s", STRING)],
            returnType: INT,
            contracts: [post(binop("==", ident("s"), lit("ok")))],
            body: [lit(1)],
        });
        const res = await contractVerify(mkModule([fn]));
        expect(res.errors).toHaveLength(0);
        expect(res.diagnostics.some(d => d.diagnostic === "contract_skipped_unsupported_params")).toBe(true);
    });
});

// =============================================================================
// 3. P2 Partial Param Modeling: Enum params, constructors, and match arms
// =============================================================================

describe("P2: Enum param bounds, unit constructors, and match arms", () => {
    const statusEnum = () => enumDef("Status", ["Active", "Pending", "Closed"]);

    it("proves postcondition over exhaustive enum match using bounded variant tags", async () => {
        const fn = fnDef({
            name: "priority",
            params: [param("s", NAMED("Status"))],
            returnType: INT,
            contracts: [
                post(binop("and",
                    binop(">=", ident("result"), lit(1)),
                    binop("<=", ident("result"), lit(3)),
                )),
            ],
            body: [
                matchExpr(ident("s"), [
                    { pattern: { kind: "constructor", name: "Active", fields: [] }, body: [lit(3)] },
                    { pattern: { kind: "constructor", name: "Pending", fields: [] }, body: [lit(2)] },
                    { pattern: { kind: "constructor", name: "Closed", fields: [] }, body: [lit(1)] },
                ]),
            ],
        });

        const res = await check(mkModule([statusEnum(), fn]));
        expect(res.ok).toBe(true);
        expect(res.diagnostics).toHaveLength(0);
        expect(res.coverage!.contracts).toEqual({ proven: 1, skipped: 0, total: 1 });
    });

    it("proves precondition excluding a variant implies tighter postcondition", async () => {
        const fn = fnDef({
            name: "openPriority",
            params: [param("s", NAMED("Status"))],
            returnType: INT,
            contracts: [
                pre(binop("!=", ident("s"), enumCtor("Status", "Closed"))),
                post(binop(">=", ident("result"), lit(2))),
            ],
            body: [
                matchExpr(ident("s"), [
                    { pattern: { kind: "constructor", name: "Active", fields: [] }, body: [lit(3)] },
                    { pattern: { kind: "constructor", name: "Pending", fields: [] }, body: [lit(2)] },
                    { pattern: { kind: "constructor", name: "Closed", fields: [] }, body: [lit(1)] },
                ]),
            ],
        });

        const res = await check(mkModule([statusEnum(), fn]));
        expect(res.ok).toBe(true);
        expect(res.diagnostics).toHaveLength(0);
    });

    it("catches failing postcondition on enum param with counterexample tag index", async () => {
        const fn = fnDef({
            name: "brokenPriority",
            params: [param("s", NAMED("Status"))],
            returnType: INT,
            contracts: [post(binop(">=", ident("result"), lit(2)))],
            body: [
                matchExpr(ident("s"), [
                    { pattern: { kind: "constructor", name: "Active", fields: [] }, body: [lit(3)] },
                    { pattern: { kind: "constructor", name: "Pending", fields: [] }, body: [lit(2)] },
                    { pattern: { kind: "constructor", name: "Closed", fields: [] }, body: [lit(1)] },
                ]),
            ],
        });

        const res = await check(mkModule([statusEnum(), fn]));
        expect(res.ok).toBe(false);
        expect(res.errors).toHaveLength(1);
        expect(res.errors[0]!.error).toBe("contract_failure");
        expect((res.errors[0] as any).counterexample.s).toBe("2");
    });

    it("proves return value of unit enum constructors (result != Status::Active)", async () => {
        const fn = fnDef({
            name: "advance",
            params: [param("s", NAMED("Status"))],
            returnType: NAMED("Status"),
            contracts: [post(binop("!=", ident("result"), enumCtor("Status", "Active")))],
            body: [
                matchExpr(ident("s"), [
                    { pattern: { kind: "constructor", name: "Active", fields: [] }, body: [enumCtor("Status", "Pending")] },
                    { pattern: { kind: "constructor", name: "Pending", fields: [] }, body: [enumCtor("Status", "Closed")] },
                    { pattern: { kind: "constructor", name: "Closed", fields: [] }, body: [enumCtor("Status", "Closed")] },
                ]),
            ],
        });

        const res = await check(mkModule([statusEnum(), fn]));
        expect(res.ok).toBe(true);
        expect(res.diagnostics).toHaveLength(0);
    });

    it("proves and catches call-site preconditions on enum params (including match-guarded calls)", async () => {
        const onlyActive = fnDef({
            name: "onlyActive",
            params: [param("s", NAMED("Status"))],
            returnType: INT,
            contracts: [pre(binop("==", ident("s"), enumCtor("Status", "Active")))],
            body: [lit(1)],
        });

        const matchGuarded = fnDef({
            name: "dispatch",
            params: [param("s", NAMED("Status"))],
            returnType: INT,
            body: [
                matchExpr(ident("s"), [
                    { pattern: { kind: "constructor", name: "Active", fields: [] }, body: [call("onlyActive", [ident("s")])] },
                    { pattern: { kind: "wildcard" }, body: [lit(0)] },
                ]),
            ],
        });
        expect((await check(mkModule([statusEnum(), onlyActive, matchGuarded]))).ok).toBe(true);

        const badCaller = fnDef({
            name: "badDispatch",
            params: [],
            returnType: INT,
            body: [call("onlyActive", [enumCtor("Status", "Closed")])],
        });
        const badRes = await check(mkModule([statusEnum(), onlyActive, badCaller]));
        expect(badRes.ok).toBe(false);
        expect(badRes.errors.some(e => e.error === "precondition_not_met")).toBe(true);
    });

    it("leaves payload enums uninterpreted so contracts on result skip cleanly instead of failing undecidable", async () => {
        const shapeEnum: EnumDef = {
            kind: "enum",
            id: uid("enum"),
            name: "Shape",
            variants: [
                {
                    kind: "variant",
                    id: uid("var"),
                    name: "Circle",
                    fields: [{ kind: "field", id: uid("fld"), name: "r", type: INT }],
                },
            ],
        };
        const areaFn = fnDef({
            name: "area",
            params: [param("s", NAMED("Shape"))],
            returnType: INT,
            contracts: [post(binop(">=", ident("result"), lit(0)))],
            body: [
                matchExpr(ident("s"), [
                    {
                        pattern: { kind: "constructor", name: "Circle", fields: [{ kind: "binding", name: "r" }] },
                        body: [binop("*", ident("r"), ident("r"))],
                    },
                ]),
            ],
        });
        const res = await check(mkModule([shapeEnum, areaFn]));
        expect(res.ok).toBe(true);
        expect(res.diagnostics?.some(d => d.diagnostic === "contract_skipped_unsupported_params")).toBe(true);
        expect(res.coverage!.contracts).toEqual({ proven: 0, skipped: 1, total: 1 });
    });
});

// =============================================================================
// 4. P2 Partial Param Modeling: Uninterpreted Record / Array params
// =============================================================================

describe("P2: Uninterpreted Record/Array params do not disable Z3 for scalar contracts & calls", () => {
    const cfgRec = () => recordDef("Config", [{ name: "limit", type: INT }]);

    it("verifies scalar contracts on a function that also accepts a Record param", async () => {
        const fn = fnDef({
            name: "scale",
            params: [param("cfg", NAMED("Config")), param("x", INT)],
            returnType: INT,
            contracts: [
                pre(binop(">", ident("x"), lit(0))),
                post(binop(">", ident("result"), lit(0))),
            ],
            body: [binop("+", ident("x"), lit(1))],
        });
        const res = await check(mkModule([cfgRec(), fn]));
        expect(res.ok).toBe(true);
        expect(res.diagnostics).toHaveLength(0);
        expect(res.coverage!.contracts).toEqual({ proven: 1, skipped: 0, total: 1 });
    });

    it("verifies call-site preconditions from a caller that has a Record param", async () => {
        const callee = fnDef({
            name: "needPos",
            params: [param("x", INT)],
            returnType: INT,
            contracts: [pre(binop(">", ident("x"), lit(0)))],
            body: [ident("x")],
        });

        const badCaller = fnDef({
            name: "badCaller",
            params: [param("cfg", NAMED("Config")), param("n", INT)],
            returnType: INT,
            body: [call("needPos", [ident("n")])],
        });
        const badRes = await check(mkModule([cfgRec(), callee, badCaller]));
        expect(badRes.ok).toBe(false);
        expect(badRes.errors.some(e => e.error === "precondition_not_met")).toBe(true);

        const goodCaller = fnDef({
            name: "goodCaller",
            params: [param("cfg", NAMED("Config")), param("n", INT)],
            returnType: INT,
            body: [ifExpr(binop(">", ident("n"), lit(0)), [call("needPos", [ident("n")])], [lit(0)])],
        });
        const goodRes = await check(mkModule([cfgRec(), callee, goodCaller]));
        expect(goodRes.ok).toBe(true);
        expect(goodRes.diagnostics).toHaveLength(0);
    });

    it("still catches failing scalar postcondition when another postcondition references an unsupported Array param", async () => {
        const fn = fnDef({
            name: "mixedPosts",
            params: [param("arr", ARR_INT), param("x", INT)],
            returnType: INT,
            contracts: [
                post(binop(">", call("array_get", [ident("arr"), lit(0)]), lit(0))), // skipped (unsupported)
                post(binop(">", ident("result"), lit(100))),                   // fails!
            ],
            body: [ident("x")],
        });
        const res = await contractVerify(mkModule([fn]));
        expect(res.errors).toHaveLength(1);
        expect(res.errors[0]!.error).toBe("contract_failure");
        expect(res.diagnostics.some(d => d.diagnostic === "contract_skipped_unsupported_params")).toBe(true);
    });

    it("handles let-bound string_length at call sites cleanly", async () => {
        const needNonNeg = fnDef({
            name: "needNonNeg",
            params: [param("n", INT)],
            returnType: INT,
            contracts: [pre(binop(">=", ident("n"), lit(0)))],
            body: [ident("n")],
        });
        const caller = fnDef({
            name: "useLen",
            params: [param("s", STRING)],
            returnType: INT,
            body: [
                letExpr("n", call("string_length", [ident("s")]), INT),
                call("needNonNeg", [ident("n")]),
            ],
        });
        const res = await check(mkModule([needNonNeg, caller]));
        expect(res.ok).toBe(true);
        expect(res.diagnostics).toHaveLength(0);
    });
});

// =============================================================================
// 5. Tier 1 (SoundBuiltinSolver) vs Tier 2 (Z3) Soundness Parity
// =============================================================================

describe("Tier 1 sound-solver vs Tier 2 Z3 parity on Enum & String contracts", () => {
    it("agrees with Z3 on enum match proof, enum counterexample, and string_length proof", async () => {
        const z3 = (await getZ3()) as unknown as SolverContext;
        const sound = createSoundBuiltinSolver();
        const status = enumDef("Status", ["Active", "Pending", "Closed"]);

        const provenEnumFn = fnDef({
            name: "isOpen",
            params: [param("s", NAMED("Status"))],
            returnType: BOOL,
            contracts: [
                post(binop("implies",
                    binop("==", ident("s"), enumCtor("Status", "Closed")),
                    unop("not", ident("result")),
                )),
            ],
            body: [
                matchExpr(ident("s"), [
                    { pattern: { kind: "constructor", name: "Active", fields: [] }, body: [lit(true)] },
                    { pattern: { kind: "constructor", name: "Pending", fields: [] }, body: [lit(true)] },
                    { pattern: { kind: "constructor", name: "Closed", fields: [] }, body: [lit(false)] },
                ]),
            ],
        });

        const mod1 = mkModule([status, provenEnumFn]);
        const z3Res1 = await verifyFunction(z3, provenEnumFn, mod1);
        const soundRes1 = await verifyFunction(sound, provenEnumFn, mod1);
        expect(z3Res1.errors).toHaveLength(0);
        // Sound solver must either prove (0 errors) or return unknown (verification_timeout), NEVER false failure
        expect(soundRes1.errors.every(e => e.error === "verification_timeout")).toBe(true);

        const failingEnumFn = fnDef({
            name: "badIsOpen",
            params: [param("s", NAMED("Status"))],
            returnType: BOOL,
            contracts: [
                post(binop("implies",
                    binop("==", ident("s"), enumCtor("Status", "Active")),
                    unop("not", ident("result")),
                )),
            ],
            body: [
                matchExpr(ident("s"), [
                    { pattern: { kind: "constructor", name: "Active", fields: [] }, body: [lit(true)] },
                    { pattern: { kind: "constructor", name: "Pending", fields: [] }, body: [lit(true)] },
                    { pattern: { kind: "constructor", name: "Closed", fields: [] }, body: [lit(false)] },
                ]),
            ],
        });

        const mod2 = mkModule([status, failingEnumFn]);
        const z3Res2 = await verifyFunction(z3, failingEnumFn, mod2);
        const soundRes2 = await verifyFunction(sound, failingEnumFn, mod2);
        expect(z3Res2.errors.some(e => e.error === "contract_failure")).toBe(true);
        // Sound solver must either find contract_failure or fall back via timeout, NEVER silently prove
        expect(soundRes2.errors.length).toBeGreaterThan(0);

        // Callsite parity on string_length
        const callee = fnDef({
            name: "nonEmpty",
            params: [param("s", STRING)],
            returnType: INT,
            contracts: [pre(binop(">", call("string_length", [ident("s")]), lit(0)))],
            body: [lit(1)],
        });
        const caller = fnDef({
            name: "callNonEmpty",
            params: [param("s", STRING)],
            returnType: INT,
            body: [call("nonEmpty", [ident("s")])],
        });
        const mod3 = mkModule([callee, caller]);
        const fnMap = new Map<string, FunctionDef>([
            ["nonEmpty", callee],
            ["callNonEmpty", caller],
        ]);
        const z3Cs = await verifyCallSitePreconditions(z3, caller, fnMap, mod3);
        const soundCs = await verifyCallSitePreconditions(sound, caller, fnMap, mod3);
        expect(z3Cs.errors.some(e => e.error === "precondition_not_met")).toBe(true);
        expect(soundCs.errors.some(e => e.error === "precondition_not_met")).toBe(true);
    });
});

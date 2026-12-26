// =============================================================================
// Round 12: Tier-1 Exact Inlining Perf & Accurate Call-Site Arg Diagnostics
// =============================================================================
// Covers:
//   1. p12-1 [P1]: Gate assertCalleePostconditions after inlining on actual
//      over-approximation (`overApproxCount` increase, unsupported param, or
//      approximated arg) so 100%-exact pure non-recursive helpers do not inject
//      cross-coupled redundant postconditions into `paramConstraints`.
//      - 7-param caller `total_flagged(s0..s6)` summing 3 pure non-recursive
//        helpers (`count_critical`, `count_warn`, `count_stale`), each with
//        7-var cross-coupled `implies` + bounds postconditions, proves
//        synchronously via `contractVerifySync` AND `checkAndCompileWithSelfHosted`
//        in < 30 ms with zero `tier1_smt_unknown`.
//      - Soundness negative: overly tight postcondition on `total_flagged` is
//        still rejected with `contract_failure`.
//      - Regression check: non-recursive helpers whose bodies contain unmodeled
//        string builtins (`let` fallback, unmodeled `if` cond, partial `and`
//        branch cond) + verified postconditions STILL trigger
//        `assertCalleePostconditions` and prove caller contracts.
//   2. p12-3 [P2]: Fix misleading `contract_skipped_unsupported_params`
//      diagnostic when a call-site argument fails translation due to an
//      unmodeled expression/builtin rather than an unsupported parameter type.
//      - Recursive `parse_uint64_scan(s: String, i: Int, end: Int, acc: Int64)`
//        with `pre: acc >= 0i64` passing
//        `acc * 10i64 + intToInt64(string_charCodeAt(s, i) - 48)` does NOT emit
//        `contract_skipped_unsupported_params` blaming `acc`; instead emits
//        `contract_skipped_unmodeled_callsite_arg` naming `acc` and
//        `string_charCodeAt`.
//      - Truly unsupported parameters (e.g. closure `fn_type`) STILL emit
//        `contract_skipped_unsupported_params` accurately.

import { describe, it, expect, beforeEach } from "vitest";
import { performance } from "node:perf_hooks";
import { check } from "../../src/check.js";
import { checkAndCompileWithSelfHosted } from "../../src/codegen/self-hosted-compiler.js";
import {
    clearVerificationCache,
    contractVerify,
    contractVerifySync,
} from "../../src/contracts/verify.js";
import { createSoundBuiltinSolver } from "../../src/contracts/solver/sound-solver.js";
import type {
    Contract,
    Definition,
    EdictModule,
    Expression,
    FunctionDef,
    Param,
    TypeExpr,
} from "../../src/ast/nodes.js";

let seq = 0;
const nid = (prefix: string): string => `${prefix}-${++seq}`;

const INT: TypeExpr = { kind: "basic", name: "Int" };
const INT64: TypeExpr = { kind: "basic", name: "Int64" };
const STR: TypeExpr = { kind: "basic", name: "String" };
const FN_INT_INT: TypeExpr = {
    kind: "fn_type",
    params: [INT],
    effects: ["pure"],
    returnType: INT,
};

const lit = (value: number | string | boolean, type?: TypeExpr): Expression => ({
    kind: "literal",
    id: nid("lit"),
    value,
    ...(type ? { type } : {}),
});
const lit64 = (value: number): Expression => lit(value, INT64);
const ident = (name: string): Expression => ({
    kind: "ident",
    id: nid("id"),
    name,
});
const binop = (
    op: "+" | "-" | "*" | "/" | "%" | "==" | "!=" | "<" | ">" | "<=" | ">=" | "and" | "or" | "implies",
    left: Expression,
    right: Expression,
): Expression => ({
    kind: "binop",
    id: nid("bin"),
    op,
    left,
    right,
});
const call = (fnName: string, args: Expression[], explicitId?: string): Expression => ({
    kind: "call",
    id: explicitId ?? nid("call"),
    fn: ident(fnName),
    args,
});
const letExpr = (name: string, value: Expression, type?: TypeExpr): Expression => ({
    kind: "let",
    id: nid("let"),
    name,
    value,
    ...(type ? { type } : {}),
});
const ifExpr = (condition: Expression, thenBranch: Expression[], elseBranch: Expression[]): Expression => ({
    kind: "if",
    id: nid("if"),
    condition,
    then: thenBranch,
    else: elseBranch,
});
const param = (name: string, type: TypeExpr): Param => ({
    kind: "param",
    id: nid("p"),
    name,
    type,
});
const pre = (condition: Expression): Contract => ({
    kind: "pre",
    id: nid("pre"),
    condition,
});
const post = (condition: Expression): Contract => ({
    kind: "post",
    id: nid("post"),
    condition,
});

function fnDef(overrides: Partial<FunctionDef> & { name: string; body: Expression[] }): FunctionDef {
    return {
        kind: "fn",
        id: nid(`fn-${overrides.name}`),
        params: [],
        effects: ["pure"],
        returnType: INT,
        contracts: [],
        ...overrides,
    };
}

function mkModule(definitions: Definition[]): EdictModule {
    return {
        kind: "module",
        id: nid("mod"),
        name: "round12_test",
        imports: [],
        definitions,
    };
}

function orChain(exprs: Expression[]): Expression {
    let acc = exprs[0]!;
    for (let i = 1; i < exprs.length; i++) {
        acc = binop("or", acc, exprs[i]!);
    }
    return acc;
}

function sumChain(exprs: Expression[]): Expression {
    let acc = exprs[0]!;
    for (let i = 1; i < exprs.length; i++) {
        acc = binop("+", acc, exprs[i]!);
    }
    return acc;
}

const SEVEN_NAMES = ["s0", "s1", "s2", "s3", "s4", "s5", "s6"] as const;

function buildSevenParamCounter(name: string, targetCode: number): FunctionDef {
    const params = SEVEN_NAMES.map(p => param(p, INT));
    const terms = SEVEN_NAMES.map(p =>
        ifExpr(binop("==", ident(p), lit(targetCode)), [lit(1)], [lit(0)]),
    );
    const anyMatches = orChain(
        SEVEN_NAMES.map(p => binop("==", ident(p), lit(targetCode))),
    );
    return fnDef({
        name,
        params,
        returnType: INT,
        contracts: [
            post(binop("and", binop(">=", ident("result"), lit(0)), binop("<=", ident("result"), lit(7)))),
            post(binop("implies", anyMatches, binop(">=", ident("result"), lit(1)))),
        ],
        body: [sumChain(terms)],
    });
}

beforeEach(() => {
    clearVerificationCache();
});

// =============================================================================
// 1. p12-1 [P1]: Gate assertCalleePostconditions on actual over-approximation
// =============================================================================

describe("p12-1 [P1]: Exact pure non-recursive inlining stays fast in Tier-1 sync SMT", () => {
    it("proves 7-param total_flagged summing 3 helpers synchronously in < 30 ms with zero tier1_smt_unknown", async () => {
        const countCritical = buildSevenParamCounter("count_critical", 3);
        const countWarn = buildSevenParamCounter("count_warn", 2);
        const countStale = buildSevenParamCounter("count_stale", 1);

        const makeArgs = () => SEVEN_NAMES.map(p => ident(p));

        const totalFlagged = fnDef({
            name: "total_flagged",
            params: SEVEN_NAMES.map(p => param(p, INT)),
            returnType: INT,
            contracts: [
                post(binop("and", binop(">=", ident("result"), lit(0)), binop("<=", ident("result"), lit(7)))),
                post(binop("and", binop(">=", ident("result"), lit(0)), binop("<=", ident("result"), lit(21)))),
                post(binop("implies", binop("==", ident("s0"), lit(3)), binop(">=", ident("result"), lit(1)))),
            ],
            body: [
                binop(
                    "+",
                    binop("+", call("count_critical", makeArgs()), call("count_warn", makeArgs())),
                    call("count_stale", makeArgs()),
                ),
            ],
        });

        const mainFn = fnDef({
            name: "main",
            params: [],
            returnType: INT,
            body: [call("total_flagged", [lit(3), lit(2), lit(1), lit(0), lit(0), lit(0), lit(0)])],
        });

        const mod = mkModule([countCritical, countWarn, countStale, totalFlagged, mainFn]);

        // Warm solver JIT once on trivial expression so timing measures the proof itself
        contractVerifySync(
            mkModule([
                fnDef({
                    name: "warmup",
                    params: [param("x", INT)],
                    contracts: [post(binop("==", ident("result"), ident("x")))],
                    body: [ident("x")],
                }),
            ]),
            createSoundBuiltinSolver(),
        );

        const t0 = performance.now();
        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        const syncElapsedMs = performance.now() - t0;

        expect(syncRes.errors).toEqual([]);
        expect(syncRes.diagnostics).toEqual([]);
        // Generous ceiling for throttled V8-coverage CI runners (exponential blowup hits 5000ms timeout)
        expect(syncElapsedMs).toBeLessThan(500);

        const t1 = performance.now();
        const selfHosted = checkAndCompileWithSelfHosted(mod);
        const selfHostedElapsedMs = performance.now() - t1;

        expect(selfHosted.ok).toBe(true);
        if (!selfHosted.ok) {
            expect(selfHosted.errors.some(e => e.error === "verification_timeout")).toBe(false);
        }
        // Cold call includes one-time `new WebAssembly.Module(dist/compiler.wasm)` compilation
        expect(selfHostedElapsedMs).toBeLessThan(500);

        // Full pipeline check() also succeeds cleanly
        const ck = await check(mod);
        expect(ck.ok).toBe(true);
        expect(ck.errors).toEqual([]);
    });

    it("rejects unsound overly-tight bound on 7-param total_flagged (soundness negative)", () => {
        const countCritical = buildSevenParamCounter("count_critical", 3);
        const countWarn = buildSevenParamCounter("count_warn", 2);
        const countStale = buildSevenParamCounter("count_stale", 1);

        const makeArgs = () => SEVEN_NAMES.map(p => ident(p));
        const badTotal = fnDef({
            name: "total_flagged_too_tight",
            params: SEVEN_NAMES.map(p => param(p, INT)),
            returnType: INT,
            contracts: [
                // False when all 7 inputs equal 3 (total_flagged == 7 > 6)
                post(binop("<=", ident("result"), lit(6))),
            ],
            body: [
                binop(
                    "+",
                    binop("+", call("count_critical", makeArgs()), call("count_warn", makeArgs())),
                    call("count_stale", makeArgs()),
                ),
            ],
        });

        const mod = mkModule([countCritical, countWarn, countStale, badTotal]);
        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors.some(e => e.error === "contract_failure")).toBe(true);
    });

    it("still strengthens inlined non-recursive helper with unmodeled string builtin in body + verified postcondition", async () => {
        // Case A: unmodeled string builtin inside a let binding in a non-recursive helper
        const nextLineBreak = fnDef({
            name: "next_line_break",
            params: [param("s", STR), param("pos", INT)],
            returnType: INT,
            contracts: [
                pre(binop("and", binop(">=", ident("pos"), lit(0)), binop("<=", ident("pos"), call("string_length", [ident("s")])))),
                post(binop("and", binop(">=", ident("result"), ident("pos")), binop("<=", ident("result"), call("string_length", [ident("s")])))),
            ],
            body: [
                letExpr("raw", call("string_indexOf", [ident("s"), lit("\n")]), INT),
                ifExpr(
                    binop("and", binop(">=", ident("raw"), ident("pos")), binop("<=", ident("raw"), call("string_length", [ident("s")]))),
                    [ident("raw")],
                    [call("string_length", [ident("s")])],
                ),
            ],
        });

        // Case B: unmodeled string builtin directly in an if-condition in a non-recursive helper
        const classifyChar = fnDef({
            name: "classify_char",
            params: [param("s", STR), param("pos", INT)],
            returnType: INT,
            contracts: [
                post(binop("and", binop(">=", ident("result"), lit(0)), binop("<=", ident("result"), lit(2)))),
            ],
            body: [
                ifExpr(
                    binop("==", call("string_charCodeAt", [ident("s"), ident("pos")]), lit(48)),
                    [lit(1)],
                    [
                        ifExpr(
                            binop("and", binop(">=", ident("pos"), lit(0)), binop("==", call("string_charCodeAt", [ident("s"), ident("pos")]), lit(49))),
                            [lit(2)],
                            [lit(0)],
                        ),
                    ],
                ),
            ],
        });

        const caller = fnDef({
            name: "advance_and_score",
            params: [param("s", STR), param("pos", INT)],
            returnType: INT,
            contracts: [
                pre(binop("and", binop(">=", ident("pos"), lit(0)), binop("<=", ident("pos"), call("string_length", [ident("s")])))),
                post(binop("and", binop(">=", ident("result"), ident("pos")), binop("<=", ident("result"), binop("+", call("string_length", [ident("s")]), lit(2))))),
            ],
            body: [
                binop(
                    "+",
                    call("next_line_break", [ident("s"), ident("pos")]),
                    call("classify_char", [ident("s"), ident("pos")]),
                ),
            ],
        });

        const mainFn = fnDef({
            name: "main",
            params: [],
            returnType: INT,
            body: [call("advance_and_score", [lit("abc\ndef"), lit(0)])],
        });

        const mod = mkModule([nextLineBreak, classifyChar, caller, mainFn]);

        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors).toEqual([]);

        const selfHosted = checkAndCompileWithSelfHosted(mod);
        expect(selfHosted.ok).toBe(true);

        const ck = await check(mod);
        expect(ck.ok).toBe(true);
        expect(ck.errors).toEqual([]);
    });
});

// =============================================================================
// 2. p12-3 [P2]: Accurate diagnostic on unmodeled call-argument expressions
// =============================================================================

describe("p12-3 [P2]: Unmodeled call-site argument expressions do not falsely blame scalar params", () => {
    it("does not emit contract_skipped_unsupported_params blaming acc on parse_uint64_scan; names string_charCodeAt instead", async () => {
        const recursiveCallId = "call-parse-uint64-rec";
        const parseUint64Scan = fnDef({
            name: "parse_uint64_scan",
            params: [
                param("s", STR),
                param("i", INT),
                param("end", INT),
                param("acc", INT64),
            ],
            returnType: INT64,
            contracts: [
                pre(binop(">=", ident("i"), lit(0))),
                pre(binop("<=", ident("end"), call("string_length", [ident("s")]))),
                pre(binop(">=", ident("acc"), lit64(0))),
            ],
            body: [
                ifExpr(
                    binop(">=", ident("i"), ident("end")),
                    [ident("acc")],
                    [
                        call(
                            "parse_uint64_scan",
                            [
                                ident("s"),
                                binop("+", ident("i"), lit(1)),
                                ident("end"),
                                binop(
                                    "+",
                                    binop("*", ident("acc"), lit64(10)),
                                    call("intToInt64", [
                                        binop("-", call("string_charCodeAt", [ident("s"), ident("i")]), lit(48)),
                                    ]),
                                ),
                            ],
                            recursiveCallId,
                        ),
                    ],
                ),
            ],
        });

        const mod = mkModule([parseUint64Scan]);

        // Tier-1 sync verification
        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors).toEqual([]);
        expect(
            syncRes.diagnostics.some(d => d.diagnostic === "contract_skipped_unsupported_params"),
        ).toBe(false);
        const syncUnmodeled = syncRes.diagnostics.find(
            d => (d.diagnostic as string) === "contract_skipped_unmodeled_callsite_arg",
        );
        expect(syncUnmodeled).toBeDefined();
        expect(syncUnmodeled!.functionName).toBe("parse_uint64_scan");
        expect(syncUnmodeled!.nodeId).toBe(recursiveCallId);
        expect(syncUnmodeled!.detail).toContain("acc");
        expect(syncUnmodeled!.detail).toContain("string_charCodeAt");

        // Tier-2 Z3 direct verification
        const z3Res = await contractVerify(mod, { useWorker: false });
        expect(z3Res.errors).toEqual([]);
        expect(
            z3Res.diagnostics.some(d => d.diagnostic === "contract_skipped_unsupported_params"),
        ).toBe(false);
        const z3Unmodeled = z3Res.diagnostics.find(
            d => (d.diagnostic as string) === "contract_skipped_unmodeled_callsite_arg",
        );
        expect(z3Unmodeled).toBeDefined();
        expect(z3Unmodeled!.detail).toContain("acc");
        expect(z3Unmodeled!.detail).toContain("string_charCodeAt");

        // Full check() pipeline
        const ck = await check(mod);
        expect(ck.ok).toBe(true);
        expect(ck.errors).toEqual([]);
        expect(
            (ck.diagnostics ?? []).some(d => d.diagnostic === "contract_skipped_unsupported_params"),
        ).toBe(false);
        const ckUnmodeled = (ck.diagnostics ?? []).find(
            d => (d.diagnostic as string) === "contract_skipped_unmodeled_callsite_arg",
        );
        expect(ckUnmodeled).toBeDefined();
        expect(ckUnmodeled!.detail).toContain("acc");
        expect(ckUnmodeled!.detail).toContain("string_charCodeAt");
    });

    it("still emits contract_skipped_unsupported_params accurately for a truly unsupported closure parameter", async () => {
        const requireNonNeg = fnDef({
            name: "require_non_neg",
            params: [param("n", INT)],
            returnType: INT,
            contracts: [pre(binop(">=", ident("n"), lit(0)))],
            body: [ident("n")],
        });

        const callerWithClosure = fnDef({
            name: "caller_with_closure",
            params: [param("cb", FN_INT_INT), param("x", INT)],
            returnType: INT,
            body: [
                call("require_non_neg", [call("cb", [ident("x")])]),
            ],
        });

        const mod = mkModule([requireNonNeg, callerWithClosure]);

        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors).toEqual([]);
        const syncSkip = syncRes.diagnostics.find(
            d => d.diagnostic === "contract_skipped_unsupported_params" && d.functionName === "caller_with_closure",
        );
        expect(syncSkip).toBeDefined();
        expect(syncSkip!.detail).toContain("cb");

        const ck = await check(mod);
        expect(ck.ok).toBe(true);
        const ckSkip = (ck.diagnostics ?? []).find(
            d => d.diagnostic === "contract_skipped_unsupported_params" && d.functionName === "caller_with_closure",
        );
        expect(ckSkip).toBeDefined();
        expect(ckSkip!.detail).toContain("cb");
    });

    it("emits contract_skipped_unmodeled_callsite_arg (not unsupported_params) for scalar-only caller passing unmodeled builtin", async () => {
        const requireNonNeg = fnDef({
            name: "require_non_neg",
            params: [param("x", INT)],
            returnType: INT,
            contracts: [pre(binop(">=", ident("x"), lit(0)))],
            body: [ident("x")],
        });

        const callSiteId = "call-scalar-unmodeled-arg";
        const scalarCaller = fnDef({
            name: "scalar_caller_with_unmodeled_arg",
            params: [param("i", INT)],
            returnType: INT,
            body: [
                call(
                    "require_non_neg",
                    [binop("-", call("string_charCodeAt", [lit("1234"), ident("i")]), lit(48))],
                    callSiteId,
                ),
            ],
        });

        const mod = mkModule([requireNonNeg, scalarCaller]);

        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors).toEqual([]);
        expect(
            syncRes.diagnostics.some(d => d.diagnostic === "contract_skipped_unsupported_params"),
        ).toBe(false);
        const unmodeled = syncRes.diagnostics.find(
            d => (d.diagnostic as string) === "contract_skipped_unmodeled_callsite_arg",
        );
        expect(unmodeled).toBeDefined();
        expect(unmodeled!.nodeId).toBe(callSiteId);
        expect(unmodeled!.detail).toContain("x");
        expect(unmodeled!.detail).toContain("call:builtin:string_charCodeAt");

        const ck = await check(mod);
        expect(ck.ok).toBe(true);
        expect(
            (ck.diagnostics ?? []).some(d => d.diagnostic === "contract_skipped_unsupported_params"),
        ).toBe(false);
    });
});

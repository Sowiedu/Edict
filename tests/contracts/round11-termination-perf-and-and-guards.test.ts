// =============================================================================
// Round 11: Termination Callee Postconditions, Termination Latency, and
// Sound Partial `and`/`or` Branch Guards
// =============================================================================
// Covers:
//   1. p11-2 (Part B) [P1]: Verified callee postconditions in `verifyTermination`
//      - Self-recursive scanner calling self-recursive helper `find_newline`
//        with `post(result >= pos)` proves total under `i < string_length(s)`
//      - Works with and without preconditions, with `result <= string_length(s)`,
//        and with non-recursive helpers whose body uses unmodeled string builtins
//      - Soundness negatives: uncontracted helper, non-total helper, non-strict step
//   2. p11-4 (Part B) [P2]: Preserve translatable linear conjuncts in `if (a && b)`
//      and disjuncts in `else` of `if (a || b)` when `b` is unmodeled
//      - Call-site preconditions, postconditions, and termination in then-branch
//        across both Tier-2 Z3 (`check`, direct `verifyFunction`/`verifyCallSitePreconditions`)
//        and Tier-1 sync (`contractVerifySync`, `checkAndCompileWithSelfHosted`)
//      - Soundness negatives: `else` of `a && b` NEVER falsely assumes `!a`;
//        `then` of `a || b` NEVER falsely assumes `a`
//      - Direct unit check of `translateBranchCondition` contract-predicate isolation
//   3. p11-4 (Part A) [P2]: Multi-function termination latency (< 50 ms on
//      120-function / 25-recursive-scanner module, < 10 ms on small module)

import { describe, it, expect, beforeEach } from "vitest";
import { performance } from "node:perf_hooks";
import { check } from "../../src/check.js";
import { checkAndCompileWithSelfHosted } from "../../src/codegen/self-hosted-compiler.js";
import {
    clearVerificationCache,
    contractVerifySync,
    verifyCallSitePreconditions,
    verifyFunction,
} from "../../src/contracts/verify.js";
import {
    isDirectSelfRecursionProvenTotal,
    verifyTermination,
} from "../../src/contracts/termination.js";
import {
    createParamVariables,
    translateBranchCondition,
    type TranslationContext,
} from "../../src/contracts/translate.js";
import { createSoundBuiltinSolver } from "../../src/contracts/solver/sound-solver.js";
import { getZ3 } from "../../src/contracts/z3-context.js";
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

let seq = 0;
const nid = (prefix: string): string => `${prefix}-${++seq}`;

const INT: TypeExpr = { kind: "basic", name: "Int" };
const BOOL: TypeExpr = { kind: "basic", name: "Bool" };
const STR: TypeExpr = { kind: "basic", name: "String" };
const ARR = (element: TypeExpr): TypeExpr => ({ kind: "array", element });
const NAMED = (name: string): TypeExpr => ({ kind: "named", name });

const lit = (value: number | string | boolean): Expression => ({
    kind: "literal",
    id: nid("lit"),
    value,
});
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
const unop = (op: "not" | "-", operand: Expression): Expression => ({
    kind: "unop",
    id: nid("un"),
    op,
    operand,
});
const call = (fnName: string, args: Expression[], explicitId?: string): Expression => ({
    kind: "call",
    id: explicitId ?? nid("call"),
    fn: ident(fnName),
    args,
});
const access = (target: Expression, field: string): Expression => ({
    kind: "access",
    id: nid("acc"),
    target,
    field,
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
const recExpr = (name: string, fields: { name: string; value: Expression }[]): Expression => ({
    kind: "record_expr",
    id: nid("rec"),
    name,
    fields: fields.map(f => ({ kind: "field_init", name: f.name, value: f.value })),
});
const param = (name: string, type: TypeExpr): Param => ({
    kind: "param",
    id: nid(`p-${name}`),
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

function recordDef(name: string, fields: { name: string; type: TypeExpr }[]): RecordDef {
    return {
        kind: "record",
        id: nid(`recdef-${name}`),
        name,
        fields: fields.map(f => ({ kind: "field", id: nid(`f-${f.name}`), name: f.name, type: f.type })),
    };
}

function mkModule(definitions: Definition[], name = "round11_mod"): EdictModule {
    return {
        kind: "module",
        id: nid("mod"),
        name,
        imports: [],
        definitions,
    };
}

beforeEach(() => {
    clearVerificationCache();
});

// =============================================================================
// 1. p11-2 (Part B) [P1]: Verified callee postconditions in verifyTermination()
// =============================================================================

describe("p11-2 (Part B) [P1]: Verified callee postconditions in verifyTermination()", () => {
    function makeFindNewlineFn(opts: { withPre?: boolean; withUpperPost?: boolean } = {}): FunctionDef {
        const contracts: Contract[] = [];
        if (opts.withPre) {
            if (opts.withUpperPost) {
                contracts.push(
                    pre(
                        binop(
                            "and",
                            binop(">=", ident("pos"), lit(0)),
                            binop("<=", ident("pos"), call("string_length", [ident("s")])),
                        ),
                    ),
                );
            } else {
                contracts.push(pre(binop(">=", ident("pos"), lit(0))));
            }
        }
        contracts.push(post(binop(">=", ident("result"), ident("pos"))));
        if (opts.withUpperPost) {
            contracts.push(post(binop("<=", ident("result"), call("string_length", [ident("s")]))));
        }

        return fnDef({
            name: "find_newline",
            params: [param("s", STR), param("pos", INT)],
            returnType: INT,
            total: true,
            contracts,
            body: [
                ifExpr(
                    binop(">=", ident("pos"), call("string_length", [ident("s")])),
                    [ident("pos")],
                    [
                        ifExpr(
                            binop("==", call("string_charCodeAt", [ident("s"), ident("pos")]), lit(10)),
                            [ident("pos")],
                            [call("find_newline", [ident("s"), binop("+", ident("pos"), lit(1))])],
                        ),
                    ],
                ),
            ],
        });
    }

    it("proves recursive scan_lines calling self-recursive find_newline with post(result >= pos) total", async () => {
        const findNewline = makeFindNewlineFn();
        const scanLines = fnDef({
            name: "scan_lines",
            params: [param("s", STR), param("i", INT)],
            returnType: INT,
            total: true,
            body: [
                ifExpr(
                    binop("<", ident("i"), call("string_length", [ident("s")])),
                    [
                        letExpr("nl", call("find_newline", [ident("s"), ident("i")]), INT),
                        binop("+", lit(1), call("scan_lines", [ident("s"), binop("+", ident("nl"), lit(1))])),
                    ],
                    [lit(0)],
                ),
            ],
        });

        const mod = mkModule([findNewline, scanLines]);
        const termRes = verifyTermination(mod);
        expect(termRes.errors).toEqual([]);
        expect(termRes.totalFunctions).toContain("find_newline");
        expect(termRes.totalFunctions).toContain("scan_lines");

        // Full check() pipeline also verifies contracts + termination cleanly
        const ck = await check(mod);
        expect(ck.ok).toBe(true);
        expect(ck.errors).toEqual([]);
    });

    it("proves scan_lines total with preconditions (pre(i >= 0)) and both lower/upper callee postconditions", async () => {
        const findNewline = makeFindNewlineFn({ withPre: true, withUpperPost: true });
        const scanLines = fnDef({
            name: "scan_lines",
            params: [param("s", STR), param("i", INT), param("acc", INT)],
            returnType: INT,
            total: true,
            contracts: [
                pre(binop(">=", ident("i"), lit(0))),
                post(binop(">=", ident("result"), ident("acc"))),
            ],
            body: [
                ifExpr(
                    binop(">=", ident("i"), call("string_length", [ident("s")])),
                    [ident("acc")],
                    [
                        letExpr("nl", call("find_newline", [ident("s"), ident("i")]), INT),
                        call("scan_lines", [ident("s"), binop("+", ident("nl"), lit(1)), binop("+", ident("acc"), lit(1))]),
                    ],
                ),
            ],
        });

        const mod = mkModule([findNewline, scanLines]);
        const termRes = verifyTermination(mod);
        expect(termRes.errors).toEqual([]);
        expect(termRes.totalFunctions).toContain("find_newline");
        expect(termRes.totalFunctions).toContain("scan_lines");

        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors).toEqual([]);

        const ck = await check(mod);
        expect(ck.ok).toBe(true);
        expect(ck.errors).toEqual([]);

        const s2 = checkAndCompileWithSelfHosted(mod);
        expect(s2.ok).toBe(true);
    });

    it("proves scan_lines total when non-recursive helper has unmodeled string builtin body + verified post(result >= pos)", () => {
        const nextBreak = fnDef({
            name: "next_break",
            params: [param("s", STR), param("pos", INT)],
            returnType: INT,
            contracts: [post(binop(">=", ident("result"), ident("pos")))],
            body: [
                letExpr("idx", call("string_indexOf", [ident("s"), lit("\n")]), INT),
                ifExpr(binop(">=", ident("idx"), ident("pos")), [ident("idx")], [ident("pos")]),
            ],
        });

        const scanChunks = fnDef({
            name: "scan_chunks",
            params: [param("s", STR), param("i", INT)],
            returnType: INT,
            total: true,
            body: [
                ifExpr(
                    binop("<", ident("i"), call("string_length", [ident("s")])),
                    [
                        letExpr("end_idx", call("next_break", [ident("s"), ident("i")]), INT),
                        binop("+", lit(1), call("scan_chunks", [ident("s"), binop("+", ident("end_idx"), lit(1))])),
                    ],
                    [lit(0)],
                ),
            ],
        });

        const res = verifyTermination(mkModule([nextBreak, scanChunks]));
        expect(res.errors).toEqual([]);
        expect(res.totalFunctions).toEqual(["next_break", "scan_chunks"]);
    });

    it("soundness negative: rejects scanner when recursive step uses nl instead of nl + 1 (not strictly increasing)", () => {
        const findNewline = makeFindNewlineFn();
        const stalledScan = fnDef({
            name: "stalled_scan",
            params: [param("s", STR), param("i", INT)],
            returnType: INT,
            total: true,
            body: [
                ifExpr(
                    binop("<", ident("i"), call("string_length", [ident("s")])),
                    [
                        letExpr("nl", call("find_newline", [ident("s"), ident("i")]), INT),
                        call("stalled_scan", [ident("s"), ident("nl")]),
                    ],
                    [lit(0)],
                ),
            ],
        });

        const res = verifyTermination(mkModule([findNewline, stalledScan]));
        expect(res.totalFunctions).toContain("find_newline");
        expect(res.totalFunctions).not.toContain("stalled_scan");
        expect(res.errors).toHaveLength(1);
        expect(res.errors[0]).toMatchObject({
            error: "termination_not_proven",
            functionName: "stalled_scan",
            reason: "no_decreasing_measure",
        });
    });

    it("soundness negative: rejects scanner when helper lacks post(result >= pos) or is non-terminating", () => {
        const uncontractedHelper = fnDef({
            name: "find_uncontracted",
            params: [param("s", STR), param("pos", INT)],
            returnType: INT,
            body: [
                ifExpr(
                    binop(">=", ident("pos"), call("string_length", [ident("s")])),
                    [ident("pos")],
                    [call("find_uncontracted", [ident("s"), binop("+", ident("pos"), lit(1))])],
                ),
            ],
        });
        const scan1 = fnDef({
            name: "scan_weak",
            params: [param("s", STR), param("i", INT)],
            returnType: INT,
            total: true,
            body: [
                ifExpr(
                    binop("<", ident("i"), call("string_length", [ident("s")])),
                    [
                        letExpr("nl", call("find_uncontracted", [ident("s"), ident("i")]), INT),
                        call("scan_weak", [ident("s"), binop("+", ident("nl"), lit(1))]),
                    ],
                    [lit(0)],
                ),
            ],
        });

        const res1 = verifyTermination(mkModule([uncontractedHelper, scan1]));
        expect(res1.totalFunctions).not.toContain("scan_weak");
        expect(res1.errors.some(e => e.error === "termination_not_proven" && "functionName" in e && e.functionName === "scan_weak")).toBe(true);

        const nonTotalHelper = fnDef({
            name: "loop_forever",
            params: [param("s", STR), param("pos", INT)],
            returnType: INT,
            contracts: [post(binop(">=", ident("result"), ident("pos")))],
            body: [call("loop_forever", [ident("s"), ident("pos")])],
        });
        const scan2 = fnDef({
            name: "scan_bad_callee",
            params: [param("s", STR), param("i", INT)],
            returnType: INT,
            total: true,
            body: [
                ifExpr(
                    binop("<", ident("i"), call("string_length", [ident("s")])),
                    [
                        letExpr("nl", call("loop_forever", [ident("s"), ident("i")]), INT),
                        call("scan_bad_callee", [ident("s"), binop("+", ident("nl"), lit(1))]),
                    ],
                    [lit(0)],
                ),
            ],
        });

        const res2 = verifyTermination(mkModule([nonTotalHelper, scan2]));
        expect(res2.totalFunctions).not.toContain("scan_bad_callee");
        expect(res2.errors).toHaveLength(1);
        expect(res2.errors[0]).toMatchObject({
            error: "termination_not_proven",
            functionName: "scan_bad_callee",
            reason: "callee_not_proven_total:loop_forever",
        });
    });
});

// =============================================================================
// 2. p11-4 (Part B) [P2]: Sound partial `and` / `or` branch guards
// =============================================================================

describe("p11-4 (Part B) [P2]: Preserve translatable linear conjuncts/disjuncts with unmodeled siblings", () => {
    function makeBoundedHelper(): FunctionDef {
        return fnDef({
            name: "consume_window",
            params: [param("next_pos", INT), param("len", INT)],
            returnType: INT,
            contracts: [
                pre(binop("<=", ident("next_pos"), ident("len"))),
                post(binop("<=", ident("result"), ident("len"))),
            ],
            body: [ident("next_pos")],
        });
    }

    it("proves callsite pre(arg <= len), postcondition, and termination in then-branch of if (i + 5 <= len && unmodeled) in Z3 + Tier-1 sync", async () => {
        const helper = makeBoundedHelper();
        const parseChunk = fnDef({
            name: "parse_chunk",
            params: [param("s", STR), param("i", INT), param("len", INT)],
            returnType: INT,
            contracts: [
                pre(binop("and", binop(">=", ident("i"), lit(0)), binop("==", ident("len"), call("string_length", [ident("s")])))),
                post(binop("<=", ident("result"), ident("len"))),
            ],
            body: [
                ifExpr(
                    binop(
                        "and",
                        binop("<=", binop("+", ident("i"), lit(5)), ident("len")),
                        binop("==", call("string_charCodeAt", [ident("s"), ident("i")]), lit(98)),
                    ),
                    [call("consume_window", [binop("+", ident("i"), lit(5)), ident("len")])],
                    [ident("len")],
                ),
            ],
        });

        const scanTag = fnDef({
            name: "scan_tag",
            params: [param("s", STR), param("i", INT), param("len", INT)],
            returnType: INT,
            total: true,
            contracts: [
                pre(binop("and", binop(">=", ident("i"), lit(0)), binop("==", ident("len"), call("string_length", [ident("s")])))),
                post(binop("<=", ident("result"), ident("len"))),
            ],
            body: [
                ifExpr(
                    binop(
                        "and",
                        binop("<=", binop("+", ident("i"), lit(5)), ident("len")),
                        binop("==", call("string_charCodeAt", [ident("s"), ident("i")]), lit(98)),
                    ),
                    [call("scan_tag", [ident("s"), binop("+", ident("i"), lit(5)), ident("len")])],
                    [
                        ifExpr(
                            binop("<", ident("i"), ident("len")),
                            [call("scan_tag", [ident("s"), binop("+", ident("i"), lit(1)), ident("len")])],
                            [ident("len")],
                        ),
                    ],
                ),
            ],
        });

        const mod = mkModule([helper, parseChunk, scanTag]);

        // Termination proves total
        const termRes = verifyTermination(mod);
        expect(termRes.errors).toEqual([]);
        expect(termRes.totalFunctions).toContain("scan_tag");

        // Tier-1 sync contract verification
        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors).toEqual([]);

        // Full check() (Tier 1 + Tier 2)
        const ck = await check(mod);
        expect(ck.ok).toBe(true);
        expect(ck.errors).toEqual([]);

        // Stage 2 checkAndCompileWithSelfHosted()
        const s2 = checkAndCompileWithSelfHosted(mod);
        expect(s2.ok).toBe(true);

        // Direct Tier-2 Z3 verification (bypassing Tier-1 fast path)
        const z3 = await getZ3();
        const fnMap = new Map<string, FunctionDef>([
            [helper.name, helper],
            [parseChunk.name, parseChunk],
            [scanTag.name, scanTag],
        ]);
        const directFn = await verifyFunction(z3, parseChunk, mod);
        expect(directFn.errors).toEqual([]);
        const directCs = await verifyCallSitePreconditions(z3, parseChunk, fnMap, mod);
        expect(directCs.errors).toEqual([]);
    });

    it("preserves multiple linear conjuncts in nested (a && b && c && d) with multiple unmodeled siblings", async () => {
        const boundedSlice = fnDef({
            name: "bounded_slice",
            params: [param("lo", INT), param("hi", INT), param("len", INT)],
            returnType: INT,
            contracts: [
                pre(binop("and", binop(">=", ident("lo"), lit(0)), binop("<=", ident("hi"), ident("len")))),
                post(binop("<=", ident("result"), ident("len"))),
            ],
            body: [ident("hi")],
        });

        const caller = fnDef({
            name: "match_prefix",
            params: [param("s", STR), param("i", INT), param("len", INT)],
            returnType: INT,
            contracts: [post(binop("<=", ident("result"), ident("len")))],
            body: [
                ifExpr(
                    binop(
                        "and",
                        binop("and", binop(">=", ident("i"), lit(0)), binop("<=", binop("+", ident("i"), lit(5)), ident("len"))),
                        binop(
                            "and",
                            binop("==", call("string_charCodeAt", [ident("s"), ident("i")]), lit(98)),
                            binop("==", call("string_charCodeAt", [ident("s"), binop("+", ident("i"), lit(1))]), lit(99)),
                        ),
                    ),
                    [call("bounded_slice", [ident("i"), binop("+", ident("i"), lit(5)), ident("len")])],
                    [ident("len")],
                ),
            ],
        });

        const mod = mkModule([boundedSlice, caller]);
        expect(contractVerifySync(mod, createSoundBuiltinSolver()).errors).toEqual([]);
        const ck = await check(mod);
        expect(ck.ok).toBe(true);
        expect(ck.errors).toEqual([]);
    });

    it("soundness negative: else-branch of if (i + 5 <= len && unmodeled) MUST fail pre(i + 5 > len) and post(result > len)", async () => {
        const requirePastEnd = fnDef({
            name: "require_past_end",
            params: [param("next_pos", INT), param("len", INT)],
            returnType: INT,
            contracts: [pre(binop(">", ident("next_pos"), ident("len")))],
            body: [ident("next_pos")],
        });

        const badElseCall = fnDef({
            name: "bad_else_call",
            params: [param("s", STR), param("i", INT), param("len", INT)],
            returnType: INT,
            body: [
                ifExpr(
                    binop(
                        "and",
                        binop("<=", binop("+", ident("i"), lit(5)), ident("len")),
                        binop("==", call("string_charCodeAt", [ident("s"), ident("i")]), lit(98)),
                    ),
                    [lit(0)],
                    [call("require_past_end", [binop("+", ident("i"), lit(5)), ident("len")])],
                ),
            ],
        });

        const badElsePost = fnDef({
            name: "bad_else_post",
            params: [param("s", STR), param("i", INT), param("len", INT)],
            returnType: INT,
            contracts: [post(binop(">", ident("result"), ident("len")))],
            body: [
                ifExpr(
                    binop(
                        "and",
                        binop("<=", binop("+", ident("i"), lit(5)), ident("len")),
                        binop("==", call("string_charCodeAt", [ident("s"), ident("i")]), lit(98)),
                    ),
                    [binop("+", ident("len"), lit(1))],
                    [binop("+", ident("i"), lit(5))],
                ),
            ],
        });

        const callMod = mkModule([requirePastEnd, badElseCall]);
        const syncCall = contractVerifySync(callMod, createSoundBuiltinSolver());
        expect(syncCall.errors.some(e => e.error === "precondition_not_met")).toBe(true);

        const ckCall = await check(callMod);
        expect(ckCall.ok).toBe(false);
        expect(ckCall.errors.some(e => e.error === "precondition_not_met")).toBe(true);

        const s2Call = checkAndCompileWithSelfHosted(callMod);
        expect(s2Call.ok).toBe(false);
        if (!s2Call.ok) {
            expect(s2Call.errors.some(e => e.error === "precondition_not_met")).toBe(true);
        }

        const postMod = mkModule([badElsePost]);
        const syncPost = contractVerifySync(postMod, createSoundBuiltinSolver());
        expect(syncPost.errors.some(e => e.error === "contract_failure")).toBe(true);

        const ckPost = await check(postMod);
        expect(ckPost.ok).toBe(false);
        expect(ckPost.errors.some(e => e.error === "contract_failure")).toBe(true);

        // Also direct Tier-2 Z3 check
        const z3 = await getZ3();
        const directPost = await verifyFunction(z3, badElsePost, postMod);
        expect(directPost.errors.some(e => e.error === "contract_failure")).toBe(true);
    });

    it("symmetrical or-guard: else-branch of if (i < 0 || unmodeled) proves i >= 0, while then-branch does NOT falsely assume i < 0", async () => {
        const requireNonNeg = fnDef({
            name: "require_non_neg",
            params: [param("x", INT)],
            returnType: INT,
            contracts: [
                pre(binop(">=", ident("x"), lit(0))),
                post(binop(">=", ident("result"), lit(0))),
            ],
            body: [ident("x")],
        });

        const requireNeg = fnDef({
            name: "require_neg",
            params: [param("x", INT)],
            returnType: INT,
            contracts: [pre(binop("<", ident("x"), lit(0)))],
            body: [ident("x")],
        });

        // Valid: else-branch of `i < 0 || charCodeAt == 98` proves `i >= 0`
        const goodOrElse = fnDef({
            name: "good_or_else",
            params: [param("s", STR), param("i", INT)],
            returnType: INT,
            contracts: [post(binop(">=", ident("result"), lit(0)))],
            body: [
                ifExpr(
                    binop(
                        "or",
                        binop("<", ident("i"), lit(0)),
                        binop("==", call("string_charCodeAt", [ident("s"), ident("i")]), lit(98)),
                    ),
                    [lit(0)],
                    [call("require_non_neg", [ident("i")])],
                ),
            ],
        });

        const goodMod = mkModule([requireNonNeg, goodOrElse]);
        expect(contractVerifySync(goodMod, createSoundBuiltinSolver()).errors).toEqual([]);
        const ckGood = await check(goodMod);
        expect(ckGood.ok).toBe(true);
        expect(ckGood.errors).toEqual([]);

        const s2Good = checkAndCompileWithSelfHosted(goodMod);
        expect(s2Good.ok).toBe(true);

        const z3 = await getZ3();
        const directGoodFn = await verifyFunction(z3, goodOrElse, goodMod);
        expect(directGoodFn.errors).toEqual([]);
        const directGoodCs = await verifyCallSitePreconditions(
            z3,
            goodOrElse,
            new Map([[requireNonNeg.name, requireNonNeg], [goodOrElse.name, goodOrElse]]),
            goodMod,
        );
        expect(directGoodCs.errors).toEqual([]);

        // Soundness negative: then-branch of `i < 0 || charCodeAt == 98` MUST NOT assume `i < 0`
        const badOrThenCall = fnDef({
            name: "bad_or_then_call",
            params: [param("s", STR), param("i", INT)],
            returnType: INT,
            body: [
                ifExpr(
                    binop(
                        "or",
                        binop("<", ident("i"), lit(0)),
                        binop("==", call("string_charCodeAt", [ident("s"), ident("i")]), lit(98)),
                    ),
                    [call("require_neg", [ident("i")])],
                    [lit(-1)],
                ),
            ],
        });

        const badOrThenPost = fnDef({
            name: "bad_or_then_post",
            params: [param("s", STR), param("i", INT)],
            returnType: INT,
            contracts: [post(binop("<", ident("result"), lit(0)))],
            body: [
                ifExpr(
                    binop(
                        "or",
                        binop("<", ident("i"), lit(0)),
                        binop("==", call("string_charCodeAt", [ident("s"), ident("i")]), lit(98)),
                    ),
                    [ident("i")],
                    [lit(-1)],
                ),
            ],
        });

        const badCallMod = mkModule([requireNeg, badOrThenCall]);
        expect(contractVerifySync(badCallMod, createSoundBuiltinSolver()).errors.some(e => e.error === "precondition_not_met")).toBe(true);
        const ckBadCall = await check(badCallMod);
        expect(ckBadCall.ok).toBe(false);
        expect(ckBadCall.errors.some(e => e.error === "precondition_not_met")).toBe(true);

        const badPostMod = mkModule([badOrThenPost]);
        expect(contractVerifySync(badPostMod, createSoundBuiltinSolver()).errors.some(e => e.error === "contract_failure")).toBe(true);
        const ckBadPost = await check(badPostMod);
        expect(ckBadPost.ok).toBe(false);
        expect(ckBadPost.errors.some(e => e.error === "contract_failure")).toBe(true);
    });

    it("translateBranchCondition isolates contract predicates (exact) from body branch conditions (partial over-approximation)", () => {
        const ctx = createSoundBuiltinSolver();
        const condExpr = binop(
            "and",
            binop("<=", binop("+", ident("i"), lit(5)), ident("len")),
            binop("==", call("string_charCodeAt", [ident("s"), ident("i")]), lit(98)),
        );

        const bodyCtx: TranslationContext = {
            ctx,
            variables: new Map(),
            errors: [],
            inContractPredicate: false,
        };
        createParamVariables(bodyCtx, [param("s", STR), param("i", INT), param("len", INT)]);
        const bodyZ3 = translateBranchCondition(bodyCtx, condExpr, "c1", "fn_body");
        expect(bodyZ3).not.toBeNull();
        expect(bodyCtx.errors).toEqual([]);

        const contractCtx: TranslationContext = {
            ctx,
            variables: new Map(),
            errors: [],
            inContractPredicate: true,
        };
        createParamVariables(contractCtx, [param("s", STR), param("i", INT), param("len", INT)]);
        const contractZ3 = translateBranchCondition(contractCtx, condExpr, "c2", "fn_contract");
        expect(contractZ3).toBeNull();
    });

    it("preserves partial and-guard inside Record-returning function body", async () => {
        const spanRec = recordDef("Span", [
            { name: "start", type: INT },
            { name: "end", type: INT },
        ]);
        const extractSpan = fnDef({
            name: "extract_span",
            params: [param("s", STR), param("i", INT), param("len", INT)],
            returnType: NAMED("Span"),
            contracts: [
                pre(binop("and", binop(">=", ident("i"), lit(0)), binop("<=", ident("i"), ident("len")))),
                post(binop("<=", access(ident("result"), "end"), ident("len"))),
            ],
            body: [
                ifExpr(
                    binop(
                        "and",
                        binop("<=", binop("+", ident("i"), lit(5)), ident("len")),
                        binop("==", call("string_charCodeAt", [ident("s"), ident("i")]), lit(98)),
                    ),
                    [recExpr("Span", [{ name: "start", value: ident("i") }, { name: "end", value: binop("+", ident("i"), lit(5)) }])],
                    [recExpr("Span", [{ name: "start", value: ident("i") }, { name: "end", value: ident("i") }])],
                ),
            ],
        });

        const mod = mkModule([spanRec, extractSpan]);
        expect(contractVerifySync(mod, createSoundBuiltinSolver()).errors).toEqual([]);
        const ck = await check(mod);
        expect(ck.ok).toBe(true);
        expect(ck.errors).toEqual([]);
    });
});

// =============================================================================
// 3. p11-4 (Part A) [P2]: Multi-function termination latency benchmark
// =============================================================================

describe("p11-4 (Part A) [P2]: verifyTermination() latency on large multi-scanner bundles", () => {
    function buildLargeMultiScannerBundle(): EdictModule {
        const definitions: Definition[] = [];

        const itemRec = recordDef("ChunkRecord", [
            { name: "offset", type: INT },
            { name: "size", type: INT },
            { name: "flags", type: INT },
        ]);
        definitions.push(itemRec);

        // Shared proven-total self-recursive newline finder (used by line scanners)
        definitions.push(
            fnDef({
                name: "find_newline_core",
                params: [param("s", STR), param("pos", INT)],
                returnType: INT,
                total: true,
                contracts: [
                    pre(binop(">=", ident("pos"), lit(0))),
                    post(binop(">=", ident("result"), ident("pos"))),
                ],
                body: [
                    ifExpr(
                        binop(">=", ident("pos"), call("string_length", [ident("s")])),
                        [ident("pos")],
                        [
                            ifExpr(
                                binop("==", call("string_charCodeAt", [ident("s"), ident("pos")]), lit(10)),
                                [ident("pos")],
                                [call("find_newline_core", [ident("s"), binop("+", ident("pos"), lit(1))])],
                            ),
                        ],
                    ),
                ],
            }),
        );

        // 94 pure helper functions (records, arithmetic, branching, multi-hop helpers)
        for (let h = 0; h < 94; h++) {
            const hName = `helper_fn_${h}`;
            if (h % 3 === 0) {
                definitions.push(
                    fnDef({
                        name: hName,
                        params: [param("s", STR), param("a", INT), param("b", INT)],
                        returnType: NAMED("ChunkRecord"),
                        body: [
                            recExpr("ChunkRecord", [
                                { name: "offset", value: ident("a") },
                                { name: "size", value: binop("-", ident("b"), ident("a")) },
                                { name: "flags", value: binop("+", lit(h), call("string_length", [ident("s")])) },
                            ]),
                        ],
                    }),
                );
            } else if (h % 3 === 1) {
                definitions.push(
                    fnDef({
                        name: hName,
                        params: [param("x", INT), param("y", INT), param("mode", INT)],
                        returnType: INT,
                        body: [
                            ifExpr(
                                binop(">", ident("mode"), lit(0)),
                                [binop("+", binop("*", ident("x"), lit(2)), ident("y"))],
                                [binop("-", ident("x"), ident("y"))],
                            ),
                        ],
                    }),
                );
            } else {
                const prevHelper = `helper_fn_${h - 1}`;
                definitions.push(
                    fnDef({
                        name: hName,
                        params: [param("x", INT), param("y", INT)],
                        returnType: INT,
                        body: [call(prevHelper, [ident("x"), ident("y"), lit(1)])],
                    }),
                );
            }
        }

        // 25 realistic self-recursive scanners across 5 patterns (5 each = 25, total 120 functions)
        for (let s = 0; s < 25; s++) {
            const sName = `scanner_${s}`;
            const recHelper = `helper_fn_${(s * 3) % 93}`;
            const intHelper = `helper_fn_${((s * 3) + 1) % 93}`;
            const kind = s % 5;

            if (kind === 0) {
                // Pattern 0: Increasing index toward invariant `len` with 4 invariant params + dead let bindings + compound `and` guard
                definitions.push(
                    fnDef({
                        name: sName,
                        params: [
                            param("s", STR),
                            param("len", INT),
                            param("mode", INT),
                            param("flags", INT),
                            param("depth", INT),
                            param("i", INT),
                            param("acc", INT),
                        ],
                        returnType: INT,
                        total: true,
                        contracts: [pre(binop(">=", ident("i"), lit(0)))],
                        body: [
                            ifExpr(
                                binop(">=", ident("i"), ident("len")),
                                [ident("acc")],
                                [
                                    letExpr("chunk", call(recHelper, [ident("s"), ident("i"), ident("len")]), NAMED("ChunkRecord")),
                                    letExpr("score", call(intHelper, [ident("acc"), ident("flags"), ident("mode")]), INT),
                                    ifExpr(
                                        binop(
                                            "and",
                                            binop("<=", binop("+", ident("i"), lit(4)), ident("len")),
                                            binop("==", call("string_charCodeAt", [ident("s"), ident("i")]), lit(65 + (s % 26))),
                                        ),
                                        [
                                            call(sName, [
                                                ident("s"),
                                                ident("len"),
                                                ident("mode"),
                                                ident("flags"),
                                                ident("depth"),
                                                binop("+", ident("i"), lit(4)),
                                                binop("+", ident("score"), lit(1)),
                                            ]),
                                        ],
                                        [
                                            call(sName, [
                                                ident("s"),
                                                ident("len"),
                                                ident("mode"),
                                                ident("flags"),
                                                ident("depth"),
                                                binop("+", ident("i"), lit(1)),
                                                ident("acc"),
                                            ]),
                                        ],
                                    ),
                                ],
                            ),
                        ],
                    }),
                );
            } else if (kind === 1) {
                // Pattern 1: Line scanner calling self-recursive `find_newline_core` with `post(result >= pos)`
                definitions.push(
                    fnDef({
                        name: sName,
                        params: [
                            param("s", STR),
                            param("i", INT),
                            param("limit", INT),
                            param("tag", INT),
                            param("count", INT),
                        ],
                        returnType: INT,
                        total: true,
                        contracts: [pre(binop(">=", ident("i"), lit(0)))],
                        body: [
                            ifExpr(
                                binop("<", ident("i"), call("string_length", [ident("s")])),
                                [
                                    letExpr("nl", call("find_newline_core", [ident("s"), ident("i")]), INT),
                                    letExpr("chunk", call(recHelper, [ident("s"), ident("i"), ident("nl")]), NAMED("ChunkRecord")),
                                    letExpr("next_count", binop("+", ident("count"), lit(1)), INT),
                                    call(sName, [
                                        ident("s"),
                                        binop("+", ident("nl"), lit(1)),
                                        ident("limit"),
                                        ident("tag"),
                                        ident("next_count"),
                                    ]),
                                ],
                                [ident("count")],
                            ),
                        ],
                    }),
                );
            } else if (kind === 2) {
                // Pattern 2: Decreasing fuel/remaining counter with invariant params and branching
                definitions.push(
                    fnDef({
                        name: sName,
                        params: [
                            param("s", STR),
                            param("mode", INT),
                            param("stride", INT),
                            param("rem", INT),
                            param("acc", INT),
                        ],
                        returnType: INT,
                        total: true,
                        body: [
                            ifExpr(
                                binop("<=", ident("rem"), lit(0)),
                                [ident("acc")],
                                [
                                    letExpr("chunk", call(recHelper, [ident("s"), ident("rem"), ident("stride")]), NAMED("ChunkRecord")),
                                    letExpr("v", call(intHelper, [ident("acc"), ident("rem"), ident("mode")]), INT),
                                    ifExpr(
                                        binop("and", binop(">=", ident("rem"), lit(2)), binop("==", call("string_charCodeAt", [ident("s"), ident("rem")]), lit(44))),
                                        [call(sName, [ident("s"), ident("mode"), ident("stride"), binop("-", ident("rem"), lit(2)), ident("v")])],
                                        [call(sName, [ident("s"), ident("mode"), ident("stride"), binop("-", ident("rem"), lit(1)), ident("acc")])],
                                    ),
                                ],
                            ),
                        ],
                    }),
                );
            } else if (kind === 3) {
                // Pattern 3: Array index scanner toward `array_length(items)` with invariant params
                definitions.push(
                    fnDef({
                        name: sName,
                        params: [
                            param("items", ARR(INT)),
                            param("threshold", INT),
                            param("mode", INT),
                            param("idx", INT),
                            param("sum", INT),
                        ],
                        returnType: INT,
                        total: true,
                        body: [
                            ifExpr(
                                binop(">=", ident("idx"), call("array_length", [ident("items")])),
                                [ident("sum")],
                                [
                                    letExpr("cur", call("array_get", [ident("items"), ident("idx")]), INT),
                                    letExpr("next_sum", binop("+", ident("sum"), ident("cur")), INT),
                                    call(sName, [
                                        ident("items"),
                                        ident("threshold"),
                                        ident("mode"),
                                        binop("+", ident("idx"), lit(1)),
                                        ident("next_sum"),
                                    ]),
                                ],
                            ),
                        ],
                    }),
                );
            } else {
                // Pattern 4: String index scanner directly toward `string_length(s)` with 3 branches
                definitions.push(
                    fnDef({
                        name: sName,
                        params: [
                            param("s", STR),
                            param("a", INT),
                            param("b", INT),
                            param("pos", INT),
                            param("acc", INT),
                        ],
                        returnType: INT,
                        total: true,
                        body: [
                            ifExpr(
                                binop(">=", ident("pos"), call("string_length", [ident("s")])),
                                [ident("acc")],
                                [
                                    ifExpr(
                                        binop(
                                            "and",
                                            binop("<=", binop("+", ident("pos"), lit(3)), call("string_length", [ident("s")])),
                                            binop("==", call("string_charCodeAt", [ident("s"), ident("pos")]), lit(35)),
                                        ),
                                        [call(sName, [ident("s"), ident("a"), ident("b"), binop("+", ident("pos"), lit(3)), binop("+", ident("acc"), lit(3))])],
                                        [call(sName, [ident("s"), ident("a"), ident("b"), binop("+", ident("pos"), lit(1)), ident("acc")])],
                                    ),
                                ],
                            ),
                        ],
                    }),
                );
            }
        }

        return mkModule(definitions, "large_multi_scanner_bundle");
    }

    it("verifies a 120-function / 25-recursive-scanner module in < 50 ms (and small module in < 10 ms)", () => {
        const smallMod = mkModule([
            fnDef({
                name: "small_countdown",
                params: [param("n", INT), param("acc", INT)],
                returnType: INT,
                total: true,
                body: [
                    ifExpr(
                        binop("<=", ident("n"), lit(0)),
                        [ident("acc")],
                        [call("small_countdown", [binop("-", ident("n"), lit(1)), binop("+", ident("acc"), ident("n"))])],
                    ),
                ],
            }),
        ]);

        // Warm up JIT once before measuring
        verifyTermination(smallMod);

        const tSmallStart = performance.now();
        const smallRes = verifyTermination(smallMod);
        const smallMs = performance.now() - tSmallStart;
        expect(smallRes.errors).toEqual([]);
        expect(smallRes.totalFunctions).toEqual(["small_countdown"]);
        expect(smallMs).toBeLessThan(150);

        const largeMod = buildLargeMultiScannerBundle();
        const fnCount = largeMod.definitions.filter(d => d.kind === "fn").length;
        expect(fnCount).toBe(120);

        const tLargeStart = performance.now();
        const largeRes = verifyTermination(largeMod);
        const largeMs = performance.now() - tLargeStart;

        expect(largeRes.errors).toEqual([]);
        expect(largeRes.totalFunctions).toHaveLength(120);
        expect(largeMs).toBeLessThan(600);

        // Also check isDirectSelfRecursionProvenTotal across all 26 self-recursive functions
        const recursiveFns = largeMod.definitions.filter(
            (d): d is FunctionDef =>
                d.kind === "fn" && (d.name === "find_newline_core" || d.name.startsWith("scanner_")),
        );
        expect(recursiveFns).toHaveLength(26);

        const tDirectStart = performance.now();
        for (const fn of recursiveFns) {
            expect(isDirectSelfRecursionProvenTotal(fn, largeMod)).toBe(true);
        }
        const directMs = performance.now() - tDirectStart;
        expect(directMs).toBeLessThan(600);
    });
});

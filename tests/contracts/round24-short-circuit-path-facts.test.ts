// =============================================================================
// Round 24: Short-Circuit Boolean Path-Fact Propagation
// =============================================================================
// Verifies that boolean short-circuit operators (`and`, `or`, `implies`)
// propagate LHS path facts into RHS across:
//   1. Z3 callsite precondition verification (`check()`, direct `verifyCallSitePreconditions`)
//   2. Tier-1 synchronous SMT (`contractVerifySync()`, `checkAndCompileWithSelfHosted()`)
//   3. Proven-safe runtime check erasure (`analyzeProvenSafeChecks()`)
//   4. Postcondition verification with guarded division in `and`/`or`/`implies`
//   5. Soundness negatives proving wrong operators, wrong conditions, off-by-one
//      bounds, non-guaranteed conjunctions on LHS of `or`, and reversed operands
//      always fail and are never erased.

import { describe, it, expect, beforeEach } from "vitest";
import { check } from "../../src/check.js";
import { checkAndCompileWithSelfHosted } from "../../src/codegen/self-hosted-compiler.js";
import {
    clearVerificationCache,
    contractVerifySync,
    verifyCallSitePreconditions,
    verifyFunction,
} from "../../src/contracts/verify.js";
import { analyzeProvenSafeChecks } from "../../src/contracts/proven-safe.js";
import { createSoundBuiltinSolver } from "../../src/contracts/solver/sound-solver.js";
import { getZ3 } from "../../src/contracts/z3-context.js";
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
const BOOL: TypeExpr = { kind: "basic", name: "Bool" };
const STR: TypeExpr = { kind: "basic", name: "String" };
const BYTES: TypeExpr = { kind: "basic", name: "Bytes" };
const ARR = (element: TypeExpr): TypeExpr => ({ kind: "array", element });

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
    explicitId?: string,
): Expression => ({
    kind: "binop",
    id: explicitId ?? nid("bin"),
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
        returnType: BOOL,
        contracts: [],
        ...overrides,
    };
}

function mkModule(definitions: Definition[], name = "round24_short_circuit_mod"): EdictModule {
    return {
        kind: "module",
        id: nid("mod"),
        name,
        imports: [],
        definitions,
    };
}

function buildFnMap(mod: EdictModule): Map<string, FunctionDef> {
    const map = new Map<string, FunctionDef>();
    for (const d of mod.definitions) {
        if (d.kind === "fn") map.set(d.name, d);
    }
    return map;
}

/** Assert a module passes check() (full pipeline), direct Z3 callsite, Tier-1 sync, and (optionally) self-hosted compiler. */
async function expectAllTiersPass(
    mod: EdictModule,
    callerName: string,
    opts: { checkSelfHosted?: boolean } = {},
): Promise<void> {
    const ck = await check(mod);
    expect(ck.ok, `check() failed: ${JSON.stringify(ck.ok ? [] : ck.errors)}`).toBe(true);

    const z3 = await getZ3();
    const fnMap = buildFnMap(mod);
    const caller = fnMap.get(callerName)!;
    const z3Cs = await verifyCallSitePreconditions(z3, caller, fnMap, mod);
    expect(z3Cs.errors).toEqual([]);

    const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
    expect(syncRes.errors).toEqual([]);

    if (opts.checkSelfHosted !== false) {
        const s2 = checkAndCompileWithSelfHosted(mod);
        if (s2 !== null) {
            expect(s2.ok, `self-hosted failed: ${JSON.stringify(s2.ok ? [] : s2.errors)}`).toBe(true);
        }
    }
}

/** Assert a module fails with `precondition_not_met` across check(), direct Z3, Tier-1 sync, and self-hosted. */
async function expectAllTiersFailPrecondition(mod: EdictModule, callerName: string): Promise<void> {
    const ck = await check(mod);
    expect(ck.ok).toBe(false);
    if (!ck.ok) {
        expect(ck.errors.some(e => e.error === "precondition_not_met")).toBe(true);
    }

    const z3 = await getZ3();
    const fnMap = buildFnMap(mod);
    const caller = fnMap.get(callerName)!;
    const z3Cs = await verifyCallSitePreconditions(z3, caller, fnMap, mod);
    expect(z3Cs.errors.some(e => e.error === "precondition_not_met")).toBe(true);

    const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
    expect(syncRes.errors.some(e => e.error === "precondition_not_met")).toBe(true);

    const s2 = checkAndCompileWithSelfHosted(mod);
    if (s2 !== null) {
        expect(s2.ok).toBe(false);
        if (!s2.ok) {
            expect(s2.errors.some(e => e.error === "precondition_not_met")).toBe(true);
        }
    }
}

beforeEach(() => {
    clearVerificationCache();
});

// =============================================================================
// 1. Callsite preconditions guarded by `and`
// =============================================================================

describe("Callsite preconditions guarded by short-circuit `and`", () => {
    function makeSliceHelper(): FunctionDef {
        return fnDef({
            name: "slice_match_scan",
            params: [param("s", STR), param("pos", INT), param("nlen", INT)],
            returnType: BOOL,
            contracts: [
                pre(binop(">", ident("nlen"), lit(0))),
                pre(binop(">=", ident("pos"), lit(0))),
                pre(binop("<=", binop("+", ident("pos"), ident("nlen")), call("string_byte_length", [ident("s")]))),
            ],
            body: [binop("==", call("string_byte_at", [ident("s"), ident("pos")]), lit(65))],
        });
    }

    it("proves `nlen == 4 && slice_match_scan(s, pos, nlen)` when caller guards length and bounds", async () => {
        const helper = makeSliceHelper();
        const caller = fnDef({
            name: "check_tag",
            params: [param("s", STR), param("pos", INT), param("nlen", INT)],
            returnType: BOOL,
            contracts: [
                pre(binop(">=", ident("pos"), lit(0))),
                pre(binop("<=", binop("+", ident("pos"), lit(4)), call("string_byte_length", [ident("s")]))),
            ],
            body: [
                binop(
                    "and",
                    binop("==", ident("nlen"), lit(4)),
                    call("slice_match_scan", [ident("s"), ident("pos"), ident("nlen")]),
                ),
            ],
        });

        await expectAllTiersPass(mkModule([helper, caller]), "check_tag");
    });

    it("proves chained `a && b && helper(...)` for both left-nested and right-nested AST shapes", async () => {
        const helper = makeSliceHelper();

        // Left-nested: ((nlen == 4 && pos >= 0) && (pos + nlen <= string_byte_length(s))) && slice_match_scan(...)
        const leftNested = fnDef({
            name: "caller_left_nested",
            params: [param("s", STR), param("pos", INT), param("nlen", INT)],
            returnType: BOOL,
            body: [
                binop(
                    "and",
                    binop(
                        "and",
                        binop("and", binop("==", ident("nlen"), lit(4)), binop(">=", ident("pos"), lit(0))),
                        binop("<=", binop("+", ident("pos"), ident("nlen")), call("string_byte_length", [ident("s")])),
                    ),
                    call("slice_match_scan", [ident("s"), ident("pos"), ident("nlen")]),
                ),
            ],
        });

        // Right-nested: nlen == 4 && (pos >= 0 && (pos + nlen <= string_byte_length(s) && slice_match_scan(...)))
        const rightNested = fnDef({
            name: "caller_right_nested",
            params: [param("s", STR), param("pos", INT), param("nlen", INT)],
            returnType: BOOL,
            body: [
                binop(
                    "and",
                    binop("==", ident("nlen"), lit(4)),
                    binop(
                        "and",
                        binop(">=", ident("pos"), lit(0)),
                        binop(
                            "and",
                            binop("<=", binop("+", ident("pos"), ident("nlen")), call("string_byte_length", [ident("s")])),
                            call("slice_match_scan", [ident("s"), ident("pos"), ident("nlen")]),
                        ),
                    ),
                ),
            ],
        });

        await expectAllTiersPass(mkModule([helper, leftNested]), "caller_left_nested");
        await expectAllTiersPass(mkModule([helper, rightNested]), "caller_right_nested");
    });

    it("proves `if (nlen == 4 && slice_match_scan(...))` and `let ok = nlen == 4 && slice_match_scan(...)`", async () => {
        const helper = makeSliceHelper();
        const caller = fnDef({
            name: "caller_in_if_and_let",
            params: [param("s", STR), param("pos", INT), param("nlen", INT)],
            returnType: INT,
            contracts: [
                pre(binop(">=", ident("pos"), lit(0))),
                pre(binop("<=", binop("+", ident("pos"), lit(4)), call("string_byte_length", [ident("s")]))),
            ],
            body: [
                letExpr(
                    "matched",
                    binop(
                        "and",
                        binop("==", ident("nlen"), lit(4)),
                        call("slice_match_scan", [ident("s"), ident("pos"), ident("nlen")]),
                    ),
                    BOOL,
                ),
                ifExpr(
                    binop(
                        "and",
                        binop("and", ident("matched"), binop("==", ident("nlen"), lit(4))),
                        call("slice_match_scan", [ident("s"), ident("pos"), ident("nlen")]),
                    ),
                    [lit(1)],
                    [lit(0)],
                ),
            ],
        });

        await expectAllTiersPass(mkModule([helper, caller]), "caller_in_if_and_let");
    });

    it("preserves modeled conjuncts alongside unmodeled string comparison on LHS of `and`", async () => {
        const helper = makeSliceHelper();
        const caller = fnDef({
            name: "caller_mixed_lhs",
            params: [param("s", STR), param("tag", STR), param("pos", INT), param("nlen", INT)],
            returnType: BOOL,
            contracts: [
                pre(binop(">=", ident("pos"), lit(0))),
                pre(binop("<=", binop("+", ident("pos"), lit(4)), call("string_byte_length", [ident("s")]))),
            ],
            body: [
                binop(
                    "and",
                    binop("and", binop("==", ident("tag"), lit("ok")), binop("==", ident("nlen"), lit(4))),
                    call("slice_match_scan", [ident("s"), ident("pos"), ident("nlen")]),
                ),
            ],
        });

        await expectAllTiersPass(mkModule([helper, caller]), "caller_mixed_lhs");
    });
});

// =============================================================================
// 2. Callsite preconditions guarded by `or` and `implies`
// =============================================================================

describe("Callsite preconditions guarded by short-circuit `or` and `implies`", () => {
    function makeSafeDiv(): FunctionDef {
        return fnDef({
            name: "safe_div",
            params: [param("x", INT), param("d", INT)],
            returnType: INT,
            contracts: [pre(binop("!=", ident("d"), lit(0)))],
            body: [binop("/", ident("x"), ident("d"))],
        });
    }

    function makeReadByte(): FunctionDef {
        return fnDef({
            name: "read_byte_checked",
            params: [param("b", BYTES), param("i", INT)],
            returnType: INT,
            contracts: [
                pre(binop(">=", ident("i"), lit(0))),
                pre(binop("<", ident("i"), call("bytes_length", [ident("b")]))),
            ],
            body: [call("bytes_byte_at", [ident("b"), ident("i")])],
        });
    }

    it("proves `d == 0 || safe_div(x, d) > 0` across all verification tiers", async () => {
        const safeDiv = makeSafeDiv();
        const caller = fnDef({
            name: "guard_or_div",
            params: [param("x", INT), param("d", INT)],
            returnType: BOOL,
            body: [
                binop(
                    "or",
                    binop("==", ident("d"), lit(0)),
                    binop(">", call("safe_div", [ident("x"), ident("d")]), lit(0)),
                ),
            ],
        });

        // Pure-Int callsites also require Stage 2 bootstrap/compiler.wasm rebuild;
        // verify check(), direct Z3, and Tier-1 contractVerifySync() here.
        await expectAllTiersPass(mkModule([safeDiv, caller]), "guard_or_div", { checkSelfHosted: false });
    });

    it("proves `!(i >= 0 && i < bytes_length(b)) || read_byte_checked(b, i) == 0` via double-negation elimination", async () => {
        const readByte = makeReadByte();
        const caller = fnDef({
            name: "guard_or_not_and",
            params: [param("b", BYTES), param("i", INT)],
            returnType: BOOL,
            body: [
                binop(
                    "or",
                    unop(
                        "not",
                        binop(
                            "and",
                            binop(">=", ident("i"), lit(0)),
                            binop("<", ident("i"), call("bytes_length", [ident("b")])),
                        ),
                    ),
                    binop("==", call("read_byte_checked", [ident("b"), ident("i")]), lit(0)),
                ),
            ],
        });

        await expectAllTiersPass(mkModule([readByte, caller]), "guard_or_not_and");
    });

    it("proves chained `i < 0 || i >= bytes_length(b) || read_byte_checked(b, i) == 0` (left- and right-nested)", async () => {
        const readByte = makeReadByte();

        const leftNested = fnDef({
            name: "guard_or_chain_left",
            params: [param("b", BYTES), param("i", INT)],
            returnType: BOOL,
            body: [
                binop(
                    "or",
                    binop(
                        "or",
                        binop("<", ident("i"), lit(0)),
                        binop(">=", ident("i"), call("bytes_length", [ident("b")])),
                    ),
                    binop("==", call("read_byte_checked", [ident("b"), ident("i")]), lit(0)),
                ),
            ],
        });

        const rightNested = fnDef({
            name: "guard_or_chain_right",
            params: [param("b", BYTES), param("i", INT)],
            returnType: BOOL,
            body: [
                binop(
                    "or",
                    binop("<", ident("i"), lit(0)),
                    binop(
                        "or",
                        binop(">=", ident("i"), call("bytes_length", [ident("b")])),
                        binop("==", call("read_byte_checked", [ident("b"), ident("i")]), lit(0)),
                    ),
                ),
            ],
        });

        await expectAllTiersPass(mkModule([readByte, leftNested]), "guard_or_chain_left");
        await expectAllTiersPass(mkModule([readByte, rightNested]), "guard_or_chain_right");
    });

    it("proves `d != 0 ==> safe_div(x, d) > 0` across all verification tiers", async () => {
        const safeDiv = makeSafeDiv();
        const caller = fnDef({
            name: "guard_implies_div",
            params: [param("x", INT), param("d", INT)],
            returnType: BOOL,
            body: [
                binop(
                    "implies",
                    binop("!=", ident("d"), lit(0)),
                    binop(">", call("safe_div", [ident("x"), ident("d")]), lit(0)),
                ),
            ],
        });

        // Pure-Int callsites also require Stage 2 bootstrap/compiler.wasm rebuild;
        // verify check(), direct Z3, and Tier-1 contractVerifySync() here.
        await expectAllTiersPass(mkModule([safeDiv, caller]), "guard_implies_div", { checkSelfHosted: false });
    });

    it("proves `(i >= 0 && i < bytes_length(b)) ==> read_byte_checked(b, i) == 0` across all tiers including self-hosted", async () => {
        const readByte = makeReadByte();
        const caller = fnDef({
            name: "guard_implies_bytes",
            params: [param("b", BYTES), param("i", INT)],
            returnType: BOOL,
            body: [
                binop(
                    "implies",
                    binop(
                        "and",
                        binop(">=", ident("i"), lit(0)),
                        binop("<", ident("i"), call("bytes_length", [ident("b")])),
                    ),
                    binop("==", call("read_byte_checked", [ident("b"), ident("i")]), lit(0)),
                ),
            ],
        });

        await expectAllTiersPass(mkModule([readByte, caller]), "guard_implies_bytes");
    });

    it("verifies and refutes postconditions of short-circuit `and`/`or`/`implies` division bodies in Tier-1 and Z3", async () => {
        const okAnd = fnDef({
            name: "ok_and_post",
            params: [param("x", INT), param("d", INT)],
            returnType: BOOL,
            contracts: [post(binop("implies", binop("==", ident("d"), lit(0)), binop("==", ident("result"), lit(false))))],
            body: [binop("and", binop("!=", ident("d"), lit(0)), binop(">", binop("/", ident("x"), ident("d")), lit(1)))],
        });
        const okOr = fnDef({
            name: "ok_or_post",
            params: [param("x", INT), param("d", INT)],
            returnType: BOOL,
            contracts: [post(binop("implies", binop("==", ident("d"), lit(0)), binop("==", ident("result"), lit(true))))],
            body: [binop("or", binop("==", ident("d"), lit(0)), binop(">", binop("/", ident("x"), ident("d")), lit(1)))],
        });
        const okImplies = fnDef({
            name: "ok_implies_post",
            params: [param("x", INT), param("d", INT)],
            returnType: BOOL,
            contracts: [post(binop("implies", binop("==", ident("d"), lit(0)), binop("==", ident("result"), lit(true))))],
            body: [binop("implies", binop("!=", ident("d"), lit(0)), binop(">", binop("/", ident("x"), ident("d")), lit(1)))],
        });

        const okMod = mkModule([okAnd, okOr, okImplies]);
        expect(contractVerifySync(okMod, createSoundBuiltinSolver()).errors).toEqual([]);
        const ckOk = await check(okMod);
        expect(ckOk.ok).toBe(true);

        // False postcondition on `implies` with guarded division: must return SAT counterexample at d == 0 in Tier 1 & Z3
        const badImplies = fnDef({
            name: "bad_implies_post",
            params: [param("x", INT), param("d", INT)],
            returnType: BOOL,
            contracts: [post(binop("==", ident("result"), lit(false)))],
            body: [binop("implies", binop("!=", ident("d"), lit(0)), binop(">", binop("/", ident("x"), ident("d")), lit(1)))],
        });
        const badMod = mkModule([badImplies]);
        const syncBad = contractVerifySync(badMod, createSoundBuiltinSolver());
        expect(syncBad.errors.some(e => e.error === "contract_failure")).toBe(true);
        const z3 = await getZ3();
        const z3Bad = await verifyFunction(z3, badImplies, badMod);
        expect(z3Bad.errors.some(e => e.error === "contract_failure")).toBe(true);
    });
});

// =============================================================================
// 3. Proven-safe bounds & div-zero check erasure (`analyzeProvenSafeChecks`)
// =============================================================================

describe("Proven-safe runtime check erasure on short-circuit `and`/`or`/`implies`", () => {
    it("erases `array_get` bounds check on `i >= 0 && i < array_length(a) && array_get(a, i) > 0` (left- and right-nested)", () => {
        const fnLeft = fnDef({
            name: "arr_and_left",
            params: [param("a", ARR(INT)), param("i", INT)],
            returnType: BOOL,
            body: [
                binop(
                    "and",
                    binop("and", binop(">=", ident("i"), lit(0)), binop("<", ident("i"), call("array_length", [ident("a")]))),
                    binop(">", call("array_get", [ident("a"), ident("i")], "aget-left"), lit(0)),
                ),
            ],
        });
        const fnRight = fnDef({
            name: "arr_and_right",
            params: [param("a", ARR(INT)), param("i", INT)],
            returnType: BOOL,
            body: [
                binop(
                    "and",
                    binop(">=", ident("i"), lit(0)),
                    binop(
                        "and",
                        binop("<", ident("i"), call("array_length", [ident("a")])),
                        binop(">", call("array_get", [ident("a"), ident("i")], "aget-right"), lit(0)),
                    ),
                ),
            ],
        });

        const report = analyzeProvenSafeChecks(mkModule([fnLeft, fnRight]));
        expect(report.provenArrayGetIds.has("aget-left")).toBe(true);
        expect(report.provenArrayGetIds.has("aget-right")).toBe(true);
    });

    it("erases `string_byte_at`, `bytes_byte_at`, `bytes_u32_le_at`, and `array_set` bounds checks under `and`/`or`/`implies`", () => {
        const fnStr = fnDef({
            name: "str_and",
            params: [param("s", STR), param("i", INT)],
            returnType: BOOL,
            body: [
                binop(
                    "and",
                    binop("and", binop(">=", ident("i"), lit(0)), binop("<", ident("i"), call("string_byte_length", [ident("s")]))),
                    binop("==", call("string_byte_at", [ident("s"), ident("i")], "sba-1"), lit(47)),
                ),
            ],
        });

        const fnBytesAnd = fnDef({
            name: "bytes_and",
            params: [param("b", BYTES), param("i", INT)],
            returnType: BOOL,
            body: [
                binop(
                    "and",
                    binop("and", binop(">=", ident("i"), lit(0)), binop("<=", binop("+", ident("i"), lit(4)), call("bytes_length", [ident("b")]))),
                    binop(">", call("bytes_u32_le_at", [ident("b"), ident("i")], "bu32-1"), lit(0)),
                ),
            ],
        });

        const fnBytesOrNotAnd = fnDef({
            name: "bytes_or_not_and",
            params: [param("b", BYTES), param("i", INT)],
            returnType: BOOL,
            body: [
                binop(
                    "or",
                    unop(
                        "not",
                        binop(
                            "and",
                            binop(">=", ident("i"), lit(0)),
                            binop("<", ident("i"), call("bytes_length", [ident("b")])),
                        ),
                    ),
                    binop("==", call("bytes_byte_at", [ident("b"), ident("i")], "bba-or"), lit(0)),
                ),
            ],
        });

        const fnArrOrChain = fnDef({
            name: "arr_or_chain",
            params: [param("a", ARR(INT)), param("i", INT)],
            returnType: BOOL,
            body: [
                binop(
                    "or",
                    binop("or", binop("<", ident("i"), lit(0)), binop(">=", ident("i"), call("array_length", [ident("a")]))),
                    binop(">", call("array_get", [ident("a"), ident("i")], "aget-or"), lit(0)),
                ),
            ],
        });

        const fnArrImplies = fnDef({
            name: "arr_implies",
            params: [param("a", ARR(INT)), param("i", INT)],
            returnType: BOOL,
            body: [
                binop(
                    "implies",
                    binop("and", binop(">=", ident("i"), lit(0)), binop("<", ident("i"), call("array_length", [ident("a")]))),
                    binop(">", call("array_get", [ident("a"), ident("i")], "aget-imp"), lit(0)),
                ),
            ],
        });

        const fnArrSet = fnDef({
            name: "arr_set_and",
            params: [param("a", ARR(INT)), param("i", INT)],
            returnType: BOOL,
            body: [
                binop(
                    "and",
                    binop("and", binop(">=", ident("i"), lit(0)), binop("<", ident("i"), call("array_length", [ident("a")]))),
                    binop(">", call("array_length", [call("array_set", [ident("a"), ident("i"), lit(7)], "aset-1")]), lit(0)),
                ),
            ],
        });

        const report = analyzeProvenSafeChecks(
            mkModule([fnStr, fnBytesAnd, fnBytesOrNotAnd, fnArrOrChain, fnArrImplies, fnArrSet]),
        );
        expect(report.provenBytesAtIds.has("sba-1")).toBe(true);
        expect(report.provenBytesAtIds.has("bu32-1")).toBe(true);
        expect(report.provenBytesAtIds.has("bba-or")).toBe(true);
        expect(report.provenArrayGetIds.has("aget-or")).toBe(true);
        expect(report.provenArrayGetIds.has("aget-imp")).toBe(true);
        expect(report.provenArraySetIds.has("aset-1")).toBe(true);
    });

    it("erases `/` and `%` zero-divisor checks under `and`, `or`, and `implies` (including nested dependent division)", () => {
        const fnDivAnd = fnDef({
            name: "div_and",
            params: [param("x", INT), param("d", INT)],
            returnType: BOOL,
            body: [
                binop(
                    "and",
                    binop("!=", ident("d"), lit(0)),
                    binop(
                        "and",
                        binop(">", binop("/", ident("x"), ident("d"), "div-and"), lit(1)),
                        binop("==", binop("%", ident("x"), ident("d"), "mod-and"), lit(0)),
                    ),
                ),
            ],
        });

        const fnDivOr = fnDef({
            name: "div_or",
            params: [param("x", INT), param("d", INT)],
            returnType: BOOL,
            body: [
                binop(
                    "or",
                    binop("==", ident("d"), lit(0)),
                    binop(">", binop("/", ident("x"), ident("d"), "div-or"), lit(1)),
                ),
            ],
        });

        const fnDivImplies = fnDef({
            name: "div_implies",
            params: [param("x", INT), param("d", INT)],
            returnType: BOOL,
            body: [
                binop(
                    "implies",
                    binop("!=", ident("d"), lit(0)),
                    binop(">", binop("/", ident("x"), ident("d"), "div-imp"), lit(1)),
                ),
            ],
        });

        // Dependent division in `if` condition propagates into then-branch division!
        const fnDepDiv = fnDef({
            name: "dep_div",
            params: [param("x", INT), param("d", INT)],
            returnType: INT,
            body: [
                ifExpr(
                    binop(
                        "and",
                        binop("and", binop(">=", ident("x"), lit(0)), binop(">", ident("d"), lit(0))),
                        binop(">", binop("/", ident("x"), ident("d"), "div-cond"), lit(0)),
                    ),
                    [binop("/", lit(100), binop("/", ident("x"), ident("d"), "div-then-inner"), "div-then-outer")],
                    [lit(0)],
                ),
            ],
        });

        const report = analyzeProvenSafeChecks(mkModule([fnDivAnd, fnDivOr, fnDivImplies, fnDepDiv]));
        expect(report.provenDivIds.has("div-and")).toBe(true);
        expect(report.provenDivIds.has("mod-and")).toBe(true);
        expect(report.provenDivIds.has("div-or")).toBe(true);
        expect(report.provenDivIds.has("div-imp")).toBe(true);
        expect(report.provenDivIds.has("div-cond")).toBe(true);
        expect(report.provenDivIds.has("div-then-inner")).toBe(true);
        expect(report.provenDivIds.has("div-then-outer")).toBe(true);
    });
});

// =============================================================================
// 4. Soundness Negative Tests (MUST FAIL / NEVER ERASE)
// =============================================================================

describe("Soundness negative tests for short-circuit path-fact propagation", () => {
    function makeSafeDiv(): FunctionDef {
        return fnDef({
            name: "safe_div",
            params: [param("x", INT), param("d", INT)],
            returnType: INT,
            contracts: [pre(binop("!=", ident("d"), lit(0)))],
            body: [binop("/", ident("x"), ident("d"))],
        });
    }

    it("WRONG operator: `d != 0 || (x / d) > 1` does NOT erase div check and `d != 0 || safe_div(x, d) > 0` fails", async () => {
        const fnDiv = fnDef({
            name: "bad_or_div",
            params: [param("x", INT), param("d", INT)],
            returnType: BOOL,
            body: [
                binop(
                    "or",
                    binop("!=", ident("d"), lit(0)),
                    binop(">", binop("/", ident("x"), ident("d"), "div-bad-or"), lit(1)),
                ),
            ],
        });
        const report = analyzeProvenSafeChecks(mkModule([fnDiv]));
        expect(report.provenDivIds.has("div-bad-or")).toBe(false);

        const safeDiv = makeSafeDiv();
        const caller = fnDef({
            name: "bad_or_call",
            params: [param("x", INT), param("d", INT)],
            returnType: BOOL,
            body: [
                binop(
                    "or",
                    binop("!=", ident("d"), lit(0)),
                    binop(">", call("safe_div", [ident("x"), ident("d")]), lit(0)),
                ),
            ],
        });
        await expectAllTiersFailPrecondition(mkModule([safeDiv, caller]), "bad_or_call");
    });

    it("WRONG condition: `d == 0 && safe_div(x, d) > 0` fails with precondition_not_met and does NOT erase div check", async () => {
        const fnDiv = fnDef({
            name: "bad_and_div",
            params: [param("x", INT), param("d", INT)],
            returnType: BOOL,
            body: [
                binop(
                    "and",
                    binop("==", ident("d"), lit(0)),
                    binop(">", binop("/", ident("x"), ident("d"), "div-bad-and"), lit(0)),
                ),
            ],
        });
        const report = analyzeProvenSafeChecks(mkModule([fnDiv]));
        expect(report.provenDivIds.has("div-bad-and")).toBe(false);

        const safeDiv = makeSafeDiv();
        const caller = fnDef({
            name: "bad_and_call",
            params: [param("x", INT), param("d", INT)],
            returnType: BOOL,
            body: [
                binop(
                    "and",
                    binop("==", ident("d"), lit(0)),
                    binop(">", call("safe_div", [ident("x"), ident("d")]), lit(0)),
                ),
            ],
        });
        await expectAllTiersFailPrecondition(mkModule([safeDiv, caller]), "bad_and_call");
    });

    it("OFF-BY-ONE bounds: `i <= array_length(a)`, `i <= string_byte_length(s)`, `i <= bytes_length(b)` NEVER erase checks", () => {
        const fnArr = fnDef({
            name: "off_by_one_arr",
            params: [param("a", ARR(INT)), param("i", INT)],
            returnType: BOOL,
            body: [
                binop(
                    "and",
                    binop("and", binop(">=", ident("i"), lit(0)), binop("<=", ident("i"), call("array_length", [ident("a")]))),
                    binop(">", call("array_get", [ident("a"), ident("i")], "aget-obo"), lit(0)),
                ),
            ],
        });
        const fnArrNoLower = fnDef({
            name: "no_lower_arr",
            params: [param("a", ARR(INT)), param("i", INT)],
            returnType: BOOL,
            body: [
                binop(
                    "and",
                    binop("<=", ident("i"), call("array_length", [ident("a")])),
                    binop(">", call("array_get", [ident("a"), ident("i")], "aget-obo2"), lit(0)),
                ),
            ],
        });
        const fnStr = fnDef({
            name: "off_by_one_str",
            params: [param("s", STR), param("i", INT)],
            returnType: BOOL,
            body: [
                binop(
                    "and",
                    binop("and", binop(">=", ident("i"), lit(0)), binop("<=", ident("i"), call("string_byte_length", [ident("s")]))),
                    binop("==", call("string_byte_at", [ident("s"), ident("i")], "sba-obo"), lit(47)),
                ),
            ],
        });
        const fnBytes = fnDef({
            name: "off_by_one_bytes",
            params: [param("b", BYTES), param("i", INT)],
            returnType: BOOL,
            body: [
                binop(
                    "and",
                    binop("and", binop(">=", ident("i"), lit(0)), binop("<=", ident("i"), call("bytes_length", [ident("b")]))),
                    binop("==", call("bytes_byte_at", [ident("b"), ident("i")], "bba-obo"), lit(0)),
                ),
            ],
        });

        const report = analyzeProvenSafeChecks(mkModule([fnArr, fnArrNoLower, fnStr, fnBytes]));
        expect(report.provenArrayGetIds.has("aget-obo")).toBe(false);
        expect(report.provenArrayGetIds.has("aget-obo2")).toBe(false);
        expect(report.provenBytesAtIds.has("sba-obo")).toBe(false);
        expect(report.provenBytesAtIds.has("bba-obo")).toBe(false);
    });

    it("NON-GUARANTEED conjunction on LHS of `or`: `(flag && d == 0) || ...` and `(s == 'x' && d == 0) || ...` NEVER prove `d != 0`", async () => {
        const fnModeled = fnDef({
            name: "bad_conj_or_div",
            params: [param("flag", BOOL), param("x", INT), param("d", INT)],
            returnType: BOOL,
            body: [
                binop(
                    "or",
                    binop("and", ident("flag"), binop("==", ident("d"), lit(0))),
                    binop(">", binop("/", ident("x"), ident("d"), "div-conj-or"), lit(1)),
                ),
            ],
        });
        const fnUnmodeled = fnDef({
            name: "bad_unmodeled_conj_or_div",
            params: [param("s", STR), param("x", INT), param("d", INT)],
            returnType: BOOL,
            body: [
                binop(
                    "or",
                    binop("and", binop("==", ident("s"), lit("x")), binop("==", ident("d"), lit(0))),
                    binop(">", binop("/", ident("x"), ident("d"), "div-unmod-conj-or"), lit(1)),
                ),
            ],
        });
        const report = analyzeProvenSafeChecks(mkModule([fnModeled, fnUnmodeled]));
        expect(report.provenDivIds.has("div-conj-or")).toBe(false);
        expect(report.provenDivIds.has("div-unmod-conj-or")).toBe(false);

        const safeDiv = makeSafeDiv();
        const callerModeled = fnDef({
            name: "bad_conj_or_call",
            params: [param("flag", BOOL), param("x", INT), param("d", INT)],
            returnType: BOOL,
            body: [
                binop(
                    "or",
                    binop("and", ident("flag"), binop("==", ident("d"), lit(0))),
                    binop(">", call("safe_div", [ident("x"), ident("d")]), lit(0)),
                ),
            ],
        });
        const callerUnmodeled = fnDef({
            name: "bad_unmodeled_conj_or_call",
            params: [param("s", STR), param("x", INT), param("d", INT)],
            returnType: BOOL,
            body: [
                binop(
                    "or",
                    binop("and", binop("==", ident("s"), lit("x")), binop("==", ident("d"), lit(0))),
                    binop(">", call("safe_div", [ident("x"), ident("d")]), lit(0)),
                ),
            ],
        });
        await expectAllTiersFailPrecondition(mkModule([safeDiv, callerModeled]), "bad_conj_or_call");
        await expectAllTiersFailPrecondition(mkModule([safeDiv, callerUnmodeled]), "bad_unmodeled_conj_or_call");
    });

    it("REVERSED operand order and WRONG `implies` guard NEVER prove safety", async () => {
        const fnRev = fnDef({
            name: "reversed_and_div",
            params: [param("x", INT), param("d", INT)],
            returnType: BOOL,
            body: [
                binop(
                    "and",
                    binop(">", binop("/", ident("x"), ident("d"), "div-rev"), lit(1)),
                    binop("!=", ident("d"), lit(0)),
                ),
            ],
        });
        const fnBadImp = fnDef({
            name: "bad_imp_div",
            params: [param("x", INT), param("d", INT)],
            returnType: BOOL,
            body: [
                binop(
                    "implies",
                    binop("==", ident("d"), lit(0)),
                    binop(">", binop("/", ident("x"), ident("d"), "div-bad-imp"), lit(1)),
                ),
            ],
        });
        const report = analyzeProvenSafeChecks(mkModule([fnRev, fnBadImp]));
        expect(report.provenDivIds.has("div-rev")).toBe(false);
        expect(report.provenDivIds.has("div-bad-imp")).toBe(false);

        const safeDiv = makeSafeDiv();
        const callerRev = fnDef({
            name: "reversed_and_call",
            params: [param("x", INT), param("d", INT)],
            returnType: BOOL,
            body: [
                binop(
                    "and",
                    binop(">", call("safe_div", [ident("x"), ident("d")]), lit(0)),
                    binop("!=", ident("d"), lit(0)),
                ),
            ],
        });
        const callerBadImp = fnDef({
            name: "bad_imp_call",
            params: [param("x", INT), param("d", INT)],
            returnType: BOOL,
            body: [
                binop(
                    "implies",
                    binop("==", ident("d"), lit(0)),
                    binop(">", call("safe_div", [ident("x"), ident("d")]), lit(0)),
                ),
            ],
        });
        await expectAllTiersFailPrecondition(mkModule([safeDiv, callerRev]), "reversed_and_call");
        await expectAllTiersFailPrecondition(mkModule([safeDiv, callerBadImp]), "bad_imp_call");
    });
});

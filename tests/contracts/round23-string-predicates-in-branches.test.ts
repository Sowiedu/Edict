// =============================================================================
// Round 23: Pure Boolean String/Bytes Predicates Directly in Body Expressions
// =============================================================================
// Verifies that pure boolean string/bytes predicates (`string_startsWith`,
// `string_endsWith`, `string_contains`, `string_contains_ci`, `string_glob_match`,
// `string_equals`, `bytes_ct_eq`, `bytes_is_valid_base64`,
// `bytes_is_valid_base64_strict`, `isValidUtf8`) work uniformly in function
// bodies (`if`/`else`, `not`, `and`, `or`, `match`, `block`, return, record
// fields, and helper calls) without manual `let` hoisting and without emitting
// `contract_skipped_unsupported_params`, while keeping 100% soundness in both
// Z3 and Tier-1 synchronous SMT (`contractVerifySync` / self-hosted compiler)
// and refusing to falsely prove predicates appearing inside `pre`/`post`.

import { describe, it, expect, beforeEach } from "vitest";
import { check } from "../../src/check.js";
import { checkAndCompileWithSelfHosted } from "../../src/codegen/self-hosted-compiler.js";
import {
    clearVerificationCache,
    contractVerify,
    contractVerifySync,
    verifyFunction,
} from "../../src/contracts/verify.js";
import { getZ3 } from "../../src/contracts/z3-context.js";
import { createSoundBuiltinSolver } from "../../src/contracts/solver/sound-solver.js";
import type {
    Contract,
    EdictModule,
    Expression,
    FunctionDef,
    MatchArm,
    Param,
    RecordDef,
    TypeExpr,
} from "../../src/ast/nodes.js";

let seq = 0;
function id(prefix: string): string {
    return `${prefix}-${++seq}`;
}

const INT: TypeExpr = { kind: "basic", name: "Int" };
const BOOL: TypeExpr = { kind: "basic", name: "Bool" };
const STR: TypeExpr = { kind: "basic", name: "String" };
const BYTES: TypeExpr = { kind: "basic", name: "Bytes" };
const named = (name: string): TypeExpr => ({ kind: "named", name });

const lit = (value: number | string | boolean): Expression => ({
    kind: "literal",
    id: id("lit"),
    value,
});
const ident = (name: string): Expression => ({ kind: "ident", id: id("id"), name });
const binop = (
    op: "+" | "-" | "*" | "/" | "%" | "==" | "!=" | "<" | ">" | "<=" | ">=" | "and" | "or" | "implies",
    left: Expression,
    right: Expression,
): Expression => ({ kind: "binop", id: id("bin"), op, left, right });
const notExpr = (operand: Expression): Expression => ({
    kind: "unop",
    id: id("not"),
    op: "not",
    operand,
});
const call = (fnName: string, args: Expression[]): Expression => ({
    kind: "call",
    id: id("call"),
    fn: ident(fnName),
    args,
});
const letExpr = (name: string, value: Expression, type?: TypeExpr): Expression => ({
    kind: "let",
    id: id("let"),
    name,
    value,
    ...(type ? { type } : {}),
});
const ifExpr = (condition: Expression, thenBranch: Expression[], elseBranch: Expression[]): Expression => ({
    kind: "if",
    id: id("if"),
    condition,
    then: thenBranch,
    else: elseBranch,
});
const blockExpr = (body: Expression[]): Expression => ({
    kind: "block",
    id: id("blk"),
    body,
});
const matchExpr = (target: Expression, arms: MatchArm[]): Expression => ({
    kind: "match",
    id: id("match"),
    target,
    arms,
});
const access = (target: Expression, field: string): Expression => ({
    kind: "access",
    id: id("acc"),
    target,
    field,
});
const recordExpr = (name: string, fields: { name: string; value: Expression }[]): Expression => ({
    kind: "record_expr",
    id: id("rec"),
    name,
    fields: fields.map(f => ({ kind: "field_init" as const, name: f.name, value: f.value })),
});
const param = (name: string, type: TypeExpr): Param => ({ kind: "param", id: id("p"), name, type });
const pre = (condition: Expression): Contract => ({ kind: "pre", id: id("pre"), condition });
const post = (condition: Expression): Contract => ({ kind: "post", id: id("post"), condition });

function fnDef(overrides: Partial<FunctionDef> & { name: string; body: Expression[] }): FunctionDef {
    return {
        kind: "fn",
        id: id(`fn-${overrides.name}`),
        params: [],
        effects: ["pure"],
        returnType: BOOL,
        contracts: [],
        export: true,
        ...overrides,
    };
}

function mkModule(definitions: EdictModule["definitions"]): EdictModule {
    return {
        kind: "module",
        id: id("mod"),
        name: "round23_string_predicates_in_branches",
        imports: [],
        definitions,
    };
}

async function expectVerifiedFullPipeline(mod: EdictModule, fn: FunctionDef): Promise<void> {
    // Full check() pipeline (Tier-1 + Z3 + verdict + coverage)
    const checkRes = await check(mod);
    expect(checkRes.ok).toBe(true);
    expect(checkRes.errors).toEqual([]);
    const skipped = (checkRes.diagnostics ?? []).filter(
        d => d.diagnostic === "contract_skipped_unsupported_params",
    );
    expect(skipped).toEqual([]);
    expect(checkRes.coverage?.contracts.skipped).toBe(0);

    // Direct Tier-2 Z3 verification
    const z3 = await getZ3();
    const z3Res = await verifyFunction(z3, fn, mod);
    expect(z3Res.errors).toEqual([]);
    expect(z3Res.diagnostics).toEqual([]);

    // Tier-1 synchronous SMT
    const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
    expect(syncRes.errors).toEqual([]);
    expect(syncRes.diagnostics).toEqual([]);

    // Self-hosted compiler end-to-end (Tier-1 sync SMT + compilation)
    const shRes = checkAndCompileWithSelfHosted(mod);
    if (shRes !== null) {
        expect(shRes.ok).toBe(true);
    }
}

beforeEach(() => {
    clearVerificationCache();
});

// =============================================================================
// 1. Exact Repro: !string_startsWith(tag, "W/") directly in else branch
// =============================================================================

describe("exact repro: pure string_startsWith directly in if/else branch", () => {
    it("verifies is_strong_tag without let-hoisting in Z3, Tier-1 sync SMT, and self-hosted compiler", async () => {
        const isStrongTag = fnDef({
            name: "is_strong_tag",
            params: [param("tag", STR)],
            returnType: BOOL,
            contracts: [
                post(
                    binop(
                        "implies",
                        binop("==", call("string_length", [ident("tag")]), lit(0)),
                        binop("==", ident("result"), lit(false)),
                    ),
                ),
            ],
            body: [
                ifExpr(
                    binop("==", call("string_length", [ident("tag")]), lit(0)),
                    [lit(false)],
                    [notExpr(call("string_startsWith", [ident("tag"), lit("W/")]))],
                ),
            ],
        });

        await expectVerifiedFullPipeline(mkModule([isStrongTag]), isStrongTag);
    });

    it("matches hoisted let behavior identically", async () => {
        const isStrongTagHoisted = fnDef({
            name: "is_strong_tag_hoisted",
            params: [param("tag", STR)],
            returnType: BOOL,
            contracts: [
                post(
                    binop(
                        "implies",
                        binop("==", call("string_length", [ident("tag")]), lit(0)),
                        binop("==", ident("result"), lit(false)),
                    ),
                ),
            ],
            body: [
                ifExpr(
                    binop("==", call("string_length", [ident("tag")]), lit(0)),
                    [lit(false)],
                    [
                        letExpr("weak", call("string_startsWith", [ident("tag"), lit("W/")]), BOOL),
                        notExpr(ident("weak")),
                    ],
                ),
            ],
        });

        await expectVerifiedFullPipeline(mkModule([isStrongTagHoisted]), isStrongTagHoisted);
    });
});

// =============================================================================
// 2. All Pure Boolean String/Bytes Predicates Across Body Positions
// =============================================================================

describe("pure boolean string/bytes predicates in if/else, not, and, or, match, block, return", () => {
    it("verifies string_endsWith directly in if/else + not", async () => {
        const fn = fnDef({
            name: "is_non_temp_name",
            params: [param("name", STR)],
            returnType: BOOL,
            contracts: [
                post(
                    binop(
                        "implies",
                        binop("==", call("string_length", [ident("name")]), lit(0)),
                        binop("==", ident("result"), lit(false)),
                    ),
                ),
            ],
            body: [
                ifExpr(
                    binop("==", call("string_length", [ident("name")]), lit(0)),
                    [lit(false)],
                    [notExpr(call("string_endsWith", [ident("name"), lit(".tmp")]))],
                ),
            ],
        });

        await expectVerifiedFullPipeline(mkModule([fn]), fn);
    });

    it("verifies string_contains directly in boolean and expression", async () => {
        const fn = fnDef({
            name: "has_no_space",
            params: [param("s", STR)],
            returnType: BOOL,
            contracts: [
                post(
                    binop(
                        "implies",
                        binop("==", call("string_length", [ident("s")]), lit(0)),
                        binop("==", ident("result"), lit(false)),
                    ),
                ),
            ],
            body: [
                binop(
                    "and",
                    binop(">", call("string_length", [ident("s")]), lit(0)),
                    notExpr(call("string_contains", [ident("s"), lit(" ")])),
                ),
            ],
        });

        await expectVerifiedFullPipeline(mkModule([fn]), fn);
    });

    it("verifies string_contains_ci directly in boolean or expression", async () => {
        const fn = fnDef({
            name: "is_empty_or_ok",
            params: [param("s", STR)],
            returnType: BOOL,
            contracts: [
                post(
                    binop(
                        "implies",
                        binop("==", call("string_length", [ident("s")]), lit(0)),
                        binop("==", ident("result"), lit(true)),
                    ),
                ),
            ],
            body: [
                binop(
                    "or",
                    binop("==", call("string_length", [ident("s")]), lit(0)),
                    call("string_contains_ci", [ident("s"), lit("ok")]),
                ),
            ],
        });

        await expectVerifiedFullPipeline(mkModule([fn]), fn);
    });

    it("verifies string_glob_match directly in block expression inside if/else", async () => {
        const fn = fnDef({
            name: "matches_non_empty_pattern",
            params: [param("s", STR)],
            returnType: BOOL,
            contracts: [
                post(
                    binop(
                        "implies",
                        binop("==", call("string_length", [ident("s")]), lit(0)),
                        binop("==", ident("result"), lit(false)),
                    ),
                ),
            ],
            body: [
                ifExpr(
                    binop("==", call("string_length", [ident("s")]), lit(0)),
                    [lit(false)],
                    [blockExpr([call("string_glob_match", [ident("s"), lit("*.txt")])])],
                ),
            ],
        });

        await expectVerifiedFullPipeline(mkModule([fn]), fn);
    });

    it("verifies bytes_is_valid_base64 directly in match arm and if/else", async () => {
        const fn = fnDef({
            name: "check_base64_mode",
            params: [param("s", STR), param("mode", INT)],
            returnType: BOOL,
            contracts: [
                post(
                    binop(
                        "implies",
                        binop("==", ident("mode"), lit(0)),
                        binop("==", ident("result"), lit(false)),
                    ),
                ),
            ],
            body: [
                matchExpr(ident("mode"), [
                    {
                        id: id("arm"),
                        pattern: { kind: "literal_pattern", value: 0 },
                        body: [lit(false)],
                    },
                    {
                        id: id("arm"),
                        pattern: { kind: "wildcard" },
                        body: [call("bytes_is_valid_base64", [ident("s")])],
                    },
                ]),
            ],
        });

        await expectVerifiedFullPipeline(mkModule([fn]), fn);
    });

    it("verifies bytes_is_valid_base64_strict directly in return + and position", async () => {
        const fn = fnDef({
            name: "is_non_empty_strict_base64",
            params: [param("s", STR)],
            returnType: BOOL,
            contracts: [
                post(
                    binop(
                        "implies",
                        binop("==", call("string_length", [ident("s")]), lit(0)),
                        binop("==", ident("result"), lit(false)),
                    ),
                ),
            ],
            body: [
                binop(
                    "and",
                    binop(">", call("string_length", [ident("s")]), lit(0)),
                    call("bytes_is_valid_base64_strict", [ident("s")]),
                ),
            ],
        });

        await expectVerifiedFullPipeline(mkModule([fn]), fn);
    });

    it("verifies bytes_ct_eq directly in if/else branch on Bytes parameters", async () => {
        const fn = fnDef({
            name: "secure_bytes_equal",
            params: [param("a", BYTES), param("b", BYTES)],
            returnType: BOOL,
            contracts: [
                post(
                    binop(
                        "implies",
                        binop("!=", call("bytes_length", [ident("a")]), call("bytes_length", [ident("b")])),
                        binop("==", ident("result"), lit(false)),
                    ),
                ),
            ],
            body: [
                ifExpr(
                    binop("!=", call("bytes_length", [ident("a")]), call("bytes_length", [ident("b")])),
                    [lit(false)],
                    [call("bytes_ct_eq", [ident("a"), ident("b")])],
                ),
            ],
        });

        await expectVerifiedFullPipeline(mkModule([fn]), fn);
    });

    it("verifies direct return expression and record field initialization with !string_startsWith", async () => {
        const tagRec: RecordDef = {
            kind: "record",
            id: id("recdef"),
            name: "TagCheck",
            fields: [
                { kind: "field", id: id("f"), name: "strong", type: BOOL },
                { kind: "field", id: id("f"), name: "len", type: INT },
            ],
        };

        const directReturn = fnDef({
            name: "direct_not_weak",
            params: [param("tag", STR)],
            returnType: BOOL,
            contracts: [
                post(binop("or", binop("==", ident("result"), lit(true)), binop("==", ident("result"), lit(false)))),
            ],
            body: [notExpr(call("string_startsWith", [ident("tag"), lit("W/")]))],
        });

        const recordCheck = fnDef({
            name: "inspect_tag",
            params: [param("tag", STR)],
            returnType: named("TagCheck"),
            contracts: [
                post(
                    binop(
                        "implies",
                        binop("==", call("string_length", [ident("tag")]), lit(0)),
                        binop("==", access(ident("result"), "strong"), lit(false)),
                    ),
                ),
            ],
            body: [
                ifExpr(
                    binop("==", call("string_length", [ident("tag")]), lit(0)),
                    [
                        recordExpr("TagCheck", [
                            { name: "strong", value: lit(false) },
                            { name: "len", value: lit(0) },
                        ]),
                    ],
                    [
                        recordExpr("TagCheck", [
                            { name: "strong", value: notExpr(call("string_startsWith", [ident("tag"), lit("W/")])) },
                            { name: "len", value: call("string_length", [ident("tag")]) },
                        ]),
                    ],
                ),
            ],
        });

        await expectVerifiedFullPipeline(mkModule([directReturn]), directReturn);
        await expectVerifiedFullPipeline(mkModule([tagRec, recordCheck]), recordCheck);
    });

    it("verifies string_equals and isValidUtf8 directly in branches in both Z3 and Tier-1 sync SMT", async () => {
        const strEqFn = fnDef({
            name: "same_non_empty_str",
            params: [param("a", STR), param("b", STR)],
            returnType: BOOL,
            contracts: [
                post(
                    binop(
                        "implies",
                        binop("!=", call("string_length", [ident("a")]), call("string_length", [ident("b")])),
                        binop("==", ident("result"), lit(false)),
                    ),
                ),
            ],
            body: [
                ifExpr(
                    binop("!=", call("string_length", [ident("a")]), call("string_length", [ident("b")])),
                    [lit(false)],
                    [call("string_equals", [ident("a"), ident("b")])],
                ),
            ],
        });

        const utf8Fn = fnDef({
            name: "check_utf8_bytes",
            params: [param("buf", BYTES)],
            returnType: BOOL,
            contracts: [
                post(
                    binop(
                        "implies",
                        binop("==", call("bytes_length", [ident("buf")]), lit(0)),
                        binop("==", ident("result"), lit(true)),
                    ),
                ),
            ],
            body: [
                ifExpr(
                    binop("==", call("bytes_length", [ident("buf")]), lit(0)),
                    [lit(true)],
                    [call("isValidUtf8", [ident("buf")])],
                ),
            ],
        });

        const mod = mkModule([strEqFn, utf8Fn]);

        // Direct Z3 verification
        const z3 = await getZ3();
        for (const fn of [strEqFn, utf8Fn]) {
            const z3Res = await verifyFunction(z3, fn, mod);
            expect(z3Res.errors).toEqual([]);
            expect(z3Res.diagnostics).toEqual([]);
        }
        const cvRes = await contractVerify(mod, { useWorker: false });
        expect(cvRes.errors).toEqual([]);
        expect(cvRes.diagnostics).toEqual([]);

        // Tier-1 synchronous SMT
        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors).toEqual([]);
        expect(syncRes.diagnostics).toEqual([]);
    });
});

// =============================================================================
// 3. Soundness Negative Tests (Z3 + Tier-1 Sync SMT)
// =============================================================================

describe("soundness negative tests for pure boolean string/bytes predicates", () => {
    it("FAILS post { result == true } on is_strong_tag in both Z3 and Tier-1 sync SMT", async () => {
        const fn = fnDef({
            name: "is_strong_tag_always_true",
            params: [param("tag", STR)],
            returnType: BOOL,
            contracts: [post(binop("==", ident("result"), lit(true)))],
            body: [
                ifExpr(
                    binop("==", call("string_length", [ident("tag")]), lit(0)),
                    [lit(false)],
                    [notExpr(call("string_startsWith", [ident("tag"), lit("W/")]))],
                ),
            ],
        });
        const mod = mkModule([fn]);

        // Tier-1 sync SMT MUST reject with contract_failure
        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors.some(e => e.error === "contract_failure")).toBe(true);
        expect(syncRes.diagnostics).toEqual([]);

        // Direct Z3 MUST reject with contract_failure
        const z3 = await getZ3();
        const z3Res = await verifyFunction(z3, fn, mod);
        expect(z3Res.errors.some(e => e.error === "contract_failure")).toBe(true);
        expect(z3Res.diagnostics).toEqual([]);

        // Full check() pipeline MUST fail
        const checkRes = await check(mod);
        expect(checkRes.ok).toBe(false);
        expect(checkRes.errors.some(e => e.error === "contract_failure")).toBe(true);
    });

    it("FAILS post { string_length(tag) > 0 ==> result == true } in both Z3 and Tier-1 sync SMT", async () => {
        const fn = fnDef({
            name: "is_strong_tag_nonempty_true",
            params: [param("tag", STR)],
            returnType: BOOL,
            contracts: [
                post(
                    binop(
                        "implies",
                        binop(">", call("string_length", [ident("tag")]), lit(0)),
                        binop("==", ident("result"), lit(true)),
                    ),
                ),
            ],
            body: [
                ifExpr(
                    binop("==", call("string_length", [ident("tag")]), lit(0)),
                    [lit(false)],
                    [notExpr(call("string_startsWith", [ident("tag"), lit("W/")]))],
                ),
            ],
        });
        const mod = mkModule([fn]);

        // Tier-1 sync SMT MUST reject with contract_failure
        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors.some(e => e.error === "contract_failure")).toBe(true);
        expect(syncRes.diagnostics).toEqual([]);

        // Direct Z3 MUST reject with contract_failure
        const z3 = await getZ3();
        const z3Res = await verifyFunction(z3, fn, mod);
        expect(z3Res.errors.some(e => e.error === "contract_failure")).toBe(true);
        expect(z3Res.diagnostics).toEqual([]);

        // Full check() pipeline MUST fail
        const checkRes = await check(mod);
        expect(checkRes.ok).toBe(false);
        expect(checkRes.errors.some(e => e.error === "contract_failure")).toBe(true);
    });

    it("FAILS post { bytes_length(a) == bytes_length(b) ==> result == true } for bytes_ct_eq in Z3 and Tier-1", async () => {
        const fn = fnDef({
            name: "bytes_eq_unsound_post",
            params: [param("a", BYTES), param("b", BYTES)],
            returnType: BOOL,
            contracts: [
                post(
                    binop(
                        "implies",
                        binop("==", call("bytes_length", [ident("a")]), call("bytes_length", [ident("b")])),
                        binop("==", ident("result"), lit(true)),
                    ),
                ),
            ],
            body: [
                ifExpr(
                    binop("!=", call("bytes_length", [ident("a")]), call("bytes_length", [ident("b")])),
                    [lit(false)],
                    [call("bytes_ct_eq", [ident("a"), ident("b")])],
                ),
            ],
        });
        const mod = mkModule([fn]);

        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors.some(e => e.error === "contract_failure")).toBe(true);

        const z3 = await getZ3();
        const z3Res = await verifyFunction(z3, fn, mod);
        expect(z3Res.errors.some(e => e.error === "contract_failure")).toBe(true);
    });

    it("keeps post { string_startsWith(tag, 'W/') ==> result == false } safely skipped/unmodeled rather than falsely proven", async () => {
        const fn = fnDef({
            name: "post_mentions_startsWith",
            params: [param("tag", STR)],
            returnType: BOOL,
            contracts: [
                post(
                    binop(
                        "implies",
                        call("string_startsWith", [ident("tag"), lit("W/")]),
                        binop("==", ident("result"), lit(false)),
                    ),
                ),
            ],
            body: [
                ifExpr(
                    binop("==", call("string_length", [ident("tag")]), lit(0)),
                    [lit(false)],
                    [notExpr(call("string_startsWith", [ident("tag"), lit("W/")]))],
                ),
            ],
        });
        const mod = mkModule([fn]);

        // Tier-1 sync SMT MUST mark as skipped (not proven)
        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors).toEqual([]);
        expect(syncRes.diagnostics.some(d => d.diagnostic === "contract_skipped_unsupported_params")).toBe(true);

        // Direct Z3 MUST mark as skipped (not proven)
        const z3 = await getZ3();
        const z3Res = await verifyFunction(z3, fn, mod);
        expect(z3Res.errors).toEqual([]);
        expect(z3Res.diagnostics.some(d => d.diagnostic === "contract_skipped_unsupported_params")).toBe(true);

        // Full check() MUST report skipped > 0 (not verified)
        const checkRes = await check(mod);
        expect(
            (checkRes.diagnostics ?? []).some(d => d.diagnostic === "contract_skipped_unsupported_params"),
        ).toBe(true);
        expect(checkRes.coverage?.contracts.skipped).toBeGreaterThan(0);
    });

    it("keeps pre { string_startsWith(tag, 'W/') } and helper-wrapped predicates inside post safely skipped", async () => {
        const withPre = fnDef({
            name: "pre_mentions_startsWith",
            params: [param("tag", STR)],
            returnType: BOOL,
            contracts: [
                pre(call("string_startsWith", [ident("tag"), lit("W/")])),
                post(binop("==", ident("result"), lit(true))),
            ],
            body: [lit(false)],
        });

        const isWeakHelper = fnDef({
            name: "is_weak_helper",
            params: [param("s", STR)],
            returnType: BOOL,
            body: [call("string_startsWith", [ident("s"), lit("W/")])],
        });

        const postUsesHelper = fnDef({
            name: "post_mentions_weak_helper",
            params: [param("tag", STR)],
            returnType: BOOL,
            contracts: [
                post(
                    binop(
                        "implies",
                        call("is_weak_helper", [ident("tag")]),
                        binop("==", ident("result"), lit(false)),
                    ),
                ),
            ],
            body: [
                ifExpr(
                    binop("==", call("string_length", [ident("tag")]), lit(0)),
                    [lit(false)],
                    [notExpr(call("is_weak_helper", [ident("tag")]))],
                ),
            ],
        });

        const modPre = mkModule([withPre]);
        const syncPre = contractVerifySync(modPre, createSoundBuiltinSolver());
        expect(syncPre.diagnostics.some(d => d.diagnostic === "contract_skipped_unsupported_params")).toBe(true);

        const modHelper = mkModule([isWeakHelper, postUsesHelper]);
        const syncHelper = contractVerifySync(modHelper, createSoundBuiltinSolver());
        expect(syncHelper.errors).toEqual([]);
        expect(syncHelper.diagnostics.some(d => d.diagnostic === "contract_skipped_unsupported_params")).toBe(true);

        const z3 = await getZ3();
        const z3Helper = await verifyFunction(z3, postUsesHelper, modHelper);
        expect(z3Helper.errors).toEqual([]);
        expect(z3Helper.diagnostics.some(d => d.diagnostic === "contract_skipped_unsupported_params")).toBe(true);

        // Constant-literal predicate inside postcondition (no String param) -> undecidable_predicate, never falsely proven
        const constPredPost = fnDef({
            name: "const_pred_in_post",
            params: [param("x", INT)],
            returnType: BOOL,
            contracts: [
                post(binop("==", call("string_startsWith", [lit("W/abc"), lit("W/")]), lit(true))),
            ],
            body: [lit(true)],
        });
        const modConst = mkModule([constPredPost]);
        const syncConst = contractVerifySync(modConst, createSoundBuiltinSolver());
        expect(syncConst.errors.some(e => e.error === "undecidable_predicate")).toBe(true);
        const z3Const = await verifyFunction(z3, constPredPost, modConst);
        expect(z3Const.errors.some(e => e.error === "undecidable_predicate")).toBe(true);
    });
});

// =============================================================================
// Round 14: Sound Z3 & Tier-1 `json_len(...)` Contract Verification
// =============================================================================
// Covers p14-3:
//   - Passing `json_len(root)` to helpers with `pre: n >= 0` proves cleanly
//     with ZERO `contract_skipped_unmodeled_callsite_arg` diagnostics and
//     `verdict.status === "verified"` in BOTH `check()` (Z3) AND synchronous
//     `contractVerifySync()` / `checkAndCompileWithSelfHosted()` (Tier 1).
//   - Works for `match json_parse(text) { Ok(root) => ... }`, unannotated and
//     `: Int`-annotated `let` bindings (`unwrapOkOr`, `unwrapOk`, `json_field`,
//     `json_at`, and direct `json_parse`), and direct nested calls.
//   - Works for `post: result >= 0`, recursive termination (`json_len(root) - i`),
//     and `analyzeProvenSafeChecks` bounds-check / div-zero erasure.
//   - Soundness negatives: `pre: n >= 1`, `post: result > 0`, shadowed `root`,
//     and unguarded division by `json_len(root)` are strictly rejected.

import { describe, it, expect, beforeEach } from "vitest";
import { check } from "../../src/check.js";
import { checkAndCompileWithSelfHosted } from "../../src/codegen/self-hosted-compiler.js";
import { analyzeProvenSafeChecks } from "../../src/contracts/proven-safe.js";
import { verifyTermination } from "../../src/contracts/termination.js";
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
    MatchArm,
    Param,
    TypeExpr,
} from "../../src/ast/nodes.js";

let seq = 0;
const nid = (prefix: string): string => `${prefix}-${++seq}`;

const INT: TypeExpr = { kind: "basic", name: "Int" };
const STR: TypeExpr = { kind: "basic", name: "String" };
const ARR_INT: TypeExpr = { kind: "array", element: INT };

const lit = (value: number | string | boolean, type?: TypeExpr): Expression => ({
    kind: "literal",
    id: nid("lit"),
    value,
    ...(type ? { type } : {}),
});
const ident = (name: string): Expression => ({
    kind: "ident",
    id: nid("id"),
    name,
});
const unop = (op: "-" | "not", operand: Expression): Expression => ({
    kind: "unop",
    id: nid("un"),
    op,
    operand,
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
const call = (fnName: string, args: Expression[], explicitId?: string): Expression => ({
    kind: "call",
    id: explicitId ?? nid("call"),
    fn: ident(fnName),
    args,
});
const arrLit = (elements: Expression[]): Expression => ({
    kind: "array",
    id: nid("arr"),
    elements,
});
const letExpr = (name: string, value: Expression, type?: TypeExpr): Expression => ({
    kind: "let",
    id: nid("let"),
    name,
    value,
    ...(type ? { type } : {}),
});
const ifExpr = (
    condition: Expression,
    thenBranch: Expression[],
    elseBranch: Expression[],
): Expression => ({
    kind: "if",
    id: nid("if"),
    condition,
    then: thenBranch,
    else: elseBranch,
});
const matchExpr = (target: Expression, arms: MatchArm[]): Expression => ({
    kind: "match",
    id: nid("match"),
    target,
    arms,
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
        export: true,
        ...overrides,
    };
}

function mkModule(definitions: Definition[]): EdictModule {
    return {
        kind: "module",
        id: nid("mod"),
        name: "round14_json_len_test",
        imports: [],
        definitions,
    };
}

function makeScanItems(extraPre?: Contract): FunctionDef {
    return fnDef({
        name: "scan_items",
        params: [
            param("h", INT),
            param("idx", INT),
            param("n", INT),
            param("acc", ARR_INT),
        ],
        returnType: INT,
        contracts: [
            pre(binop(">=", ident("idx"), lit(0))),
            pre(binop(">=", ident("n"), lit(0))),
            ...(extraPre ? [extraPre] : []),
            post(binop(">=", ident("result"), lit(0))),
        ],
        body: [
            ifExpr(
                binop(">=", ident("idx"), ident("n")),
                [call("array_length", [ident("acc")])],
                [ident("n")],
            ),
        ],
    });
}

function makeScanItems3(minN = 0): FunctionDef {
    return fnDef({
        name: "scan_items",
        params: [param("h", INT), param("idx", INT), param("n", INT)],
        returnType: INT,
        contracts: [
            pre(binop(">=", ident("idx"), lit(0))),
            pre(binop(">=", ident("n"), lit(minN))),
            post(binop(">=", ident("result"), lit(0))),
        ],
        body: [
            ifExpr(
                binop(">=", ident("idx"), ident("n")),
                [lit(0)],
                [ident("n")],
            ),
        ],
    });
}

function makeMainCalling(fnName: string, args: Expression[]): FunctionDef {
    return fnDef({
        name: "main",
        params: [],
        returnType: INT,
        body: [call(fnName, args)],
    });
}

beforeEach(() => {
    clearVerificationCache();
});

// =============================================================================
// 1. Call-site `pre: n >= 0` verification with `json_len(...)`
// =============================================================================

describe("p14-3: json_len(...) call-site verification (Z3 + Tier-1 sync + self-hosted)", () => {
    it("verifies match json_parse(text) { Ok(root) => scan_items(root, 0, json_len(root), []) } with zero diagnostics", async () => {
        const scanItems = makeScanItems();
        const parseItems = fnDef({
            name: "parse_items",
            params: [param("text", STR)],
            returnType: INT,
            contracts: [post(binop(">=", ident("result"), lit(0)))],
            body: [
                matchExpr(call("json_parse", [ident("text")]), [
                    {
                        id: nid("arm-ok"),
                        pattern: {
                            kind: "constructor",
                            name: "Ok",
                            fields: [{ kind: "binding", name: "root" }],
                        },
                        body: [
                            call("scan_items", [
                                ident("root"),
                                lit(0),
                                call("json_len", [ident("root")]),
                                arrLit([]),
                            ]),
                        ],
                    },
                    {
                        id: nid("arm-err"),
                        pattern: {
                            kind: "constructor",
                            name: "Err",
                            fields: [{ kind: "wildcard" }],
                        },
                        body: [lit(0)],
                    },
                ]),
            ],
        });

        const mod = mkModule([scanItems, parseItems, makeMainCalling("parse_items", [lit("[1,2,3]")])]);

        const ck = await check(mod);
        expect(ck.ok).toBe(true);
        expect(ck.errors).toEqual([]);
        expect(ck.diagnostics).toEqual([]);
        expect(ck.verdict?.status).toBe("verified");
        expect(ck.verdict?.skippedContracts).toEqual([]);
        expect(ck.coverage?.contracts.skipped).toBe(0);

        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors).toEqual([]);
        expect(syncRes.diagnostics).toEqual([]);

        const selfHosted = checkAndCompileWithSelfHosted(mod);
        expect(selfHosted.ok).toBe(true);
    });

    it("verifies unannotated and :Int-annotated let bindings (json_field, json_at, unwrapOkOr) with zero diagnostics", async () => {
        const scanItems = makeScanItems();

        // Pure-WASM module (match json_parse + unannotated & annotated json_field / json_at)
        const parseUnannotatedPure = fnDef({
            name: "parse_unannotated_pure",
            params: [param("text", STR)],
            returnType: INT,
            contracts: [post(binop(">=", ident("result"), lit(0)))],
            body: [
                matchExpr(call("json_parse", [ident("text")]), [
                    {
                        id: nid("arm-ok"),
                        pattern: { kind: "constructor", name: "Ok", fields: [{ kind: "binding", name: "root" }] },
                        body: [
                            letExpr("arr", call("json_field", [ident("root"), lit("items")])),
                            letExpr("child", call("json_at", [ident("arr"), lit(0)])),
                            binop(
                                "+",
                                binop(
                                    "+",
                                    call("scan_items", [ident("root"), lit(0), call("json_len", [ident("root")]), arrLit([])]),
                                    call("scan_items", [ident("arr"), lit(0), call("json_len", [ident("arr")]), arrLit([])]),
                                ),
                                call("scan_items", [ident("child"), lit(0), call("json_len", [ident("child")]), arrLit([])]),
                            ),
                        ],
                    },
                    {
                        id: nid("arm-err"),
                        pattern: { kind: "constructor", name: "Err", fields: [{ kind: "wildcard" }] },
                        body: [lit(0)],
                    },
                ]),
            ],
        });

        const parseAnnotatedPure = fnDef({
            name: "parse_annotated_pure",
            params: [param("root", INT)],
            returnType: INT,
            contracts: [post(binop(">=", ident("result"), lit(0)))],
            body: [
                letExpr("arr", call("json_field", [ident("root"), lit("items")]), INT),
                letExpr("child", call("json_at", [ident("arr"), lit(0)]), INT),
                binop(
                    "+",
                    call("scan_items", [ident("root"), lit(0), call("json_len", [ident("root")]), arrLit([])]),
                    call("scan_items", [ident("child"), lit(0), call("json_len", [ident("child")]), arrLit([])]),
                ),
            ],
        });

        const pureMod = mkModule([
            scanItems,
            parseUnannotatedPure,
            parseAnnotatedPure,
            makeMainCalling("parse_unannotated_pure", [lit('{"items":[[1]]}')]),
        ]);

        const ckPure = await check(pureMod);
        expect(ckPure.ok).toBe(true);
        expect(ckPure.errors).toEqual([]);
        expect(ckPure.diagnostics).toEqual([]);
        expect(ckPure.verdict?.status).toBe("verified");
        expect(ckPure.verdict?.skippedContracts).toEqual([]);
        expect(ckPure.coverage?.contracts.skipped).toBe(0);

        const syncPure = contractVerifySync(pureMod, createSoundBuiltinSolver());
        expect(syncPure.errors).toEqual([]);
        expect(syncPure.diagnostics).toEqual([]);

        const selfHostedPure = checkAndCompileWithSelfHosted(pureMod);
        expect(selfHostedPure.ok).toBe(true);

        // Host-builtin unwrapOkOr (both unannotated and :Int-annotated) also proves zero contract skips
        const parseUnwrapUnannotated = fnDef({
            name: "parse_unwrap_unannotated",
            params: [param("text", STR)],
            returnType: INT,
            contracts: [post(binop(">=", ident("result"), lit(0)))],
            body: [
                letExpr("parsed", call("json_parse", [ident("text")])),
                letExpr("root", call("unwrapOkOr", [ident("parsed"), unop("-", lit(1))])),
                letExpr("arr", call("json_field", [ident("root"), lit("items")])),
                call("scan_items", [ident("arr"), lit(0), call("json_len", [ident("arr")]), arrLit([])]),
            ],
        });

        const parseUnwrapAnnotated = fnDef({
            name: "parse_unwrap_annotated",
            params: [param("text", STR)],
            returnType: INT,
            contracts: [post(binop(">=", ident("result"), lit(0)))],
            body: [
                letExpr("root", call("unwrapOkOr", [call("json_parse", [ident("text")]), unop("-", lit(1))]), INT),
                call("scan_items", [ident("root"), lit(0), call("json_len", [ident("root")]), arrLit([])]),
            ],
        });

        const unwrapMod = mkModule([
            scanItems,
            parseUnwrapUnannotated,
            parseUnwrapAnnotated,
            makeMainCalling("parse_unwrap_unannotated", [lit('{"items":[1]}')]),
        ]);

        const ckUnwrap = await check(unwrapMod);
        expect(ckUnwrap.ok).toBe(true);
        expect(ckUnwrap.errors).toEqual([]);
        expect(ckUnwrap.diagnostics).toEqual([]);
        expect(ckUnwrap.verdict?.skippedContracts).toEqual([]);
        expect(ckUnwrap.coverage?.contracts.skipped).toBe(0);

        const syncUnwrap = contractVerifySync(unwrapMod, createSoundBuiltinSolver());
        expect(syncUnwrap.errors).toEqual([]);
        expect(syncUnwrap.diagnostics).toEqual([]);
    });

    it("verifies direct nested calls json_len(json_field(root, 'items')), json_len(json_at(arr, 0)), and json_len(unwrapOkOr(...))", async () => {
        const scanItems = makeScanItems3(0);

        const parseDirectPure = fnDef({
            name: "parse_direct_pure",
            params: [param("root", INT), param("arr", INT)],
            returnType: INT,
            contracts: [post(binop(">=", ident("result"), lit(0)))],
            body: [
                binop(
                    "+",
                    call("scan_items", [
                        call("json_field", [ident("root"), lit("items")]),
                        lit(0),
                        call("json_len", [call("json_field", [ident("root"), lit("items")])]),
                    ]),
                    call("scan_items", [
                        call("json_at", [ident("arr"), lit(0)]),
                        lit(0),
                        call("json_len", [call("json_at", [ident("arr"), lit(0)])]),
                    ]),
                ),
            ],
        });

        const pureMod = mkModule([
            scanItems,
            parseDirectPure,
            makeMainCalling("parse_direct_pure", [lit(0), lit(0)]),
        ]);

        const ckPure = await check(pureMod);
        expect(ckPure.ok).toBe(true);
        expect(ckPure.errors).toEqual([]);
        expect(ckPure.diagnostics).toEqual([]);
        expect(ckPure.verdict?.status).toBe("verified");
        expect(ckPure.verdict?.skippedContracts).toEqual([]);
        expect(ckPure.coverage?.contracts.skipped).toBe(0);

        const syncPure = contractVerifySync(pureMod, createSoundBuiltinSolver());
        expect(syncPure.errors).toEqual([]);
        expect(syncPure.diagnostics).toEqual([]);

        const selfHosted = checkAndCompileWithSelfHosted(pureMod);
        expect(selfHosted.ok).toBe(true);

        const parseDirectUnwrap = fnDef({
            name: "parse_direct_unwrap",
            params: [param("text", STR)],
            returnType: INT,
            contracts: [post(binop(">=", ident("result"), lit(0)))],
            body: [
                call("scan_items", [
                    call("unwrapOkOr", [call("json_parse", [ident("text")]), unop("-", lit(1))]),
                    lit(0),
                    call("json_len", [
                        call("unwrapOkOr", [call("json_parse", [ident("text")]), unop("-", lit(1))]),
                    ]),
                ]),
            ],
        });

        const unwrapMod = mkModule([scanItems, parseDirectUnwrap]);
        const ckUnwrap = await check(unwrapMod);
        expect(ckUnwrap.ok).toBe(true);
        expect(ckUnwrap.errors).toEqual([]);
        expect(ckUnwrap.diagnostics).toEqual([]);
        expect(ckUnwrap.verdict?.skippedContracts).toEqual([]);
        expect(ckUnwrap.coverage?.contracts.skipped).toBe(0);
    });

    it("verifies direct json_len(root) when let root = json_parse(text) is unmodeled (unannotated, annotated, and nested)", async () => {
        const scanItems = makeScanItems3(0);

        const unannotated = fnDef({
            name: "direct_unannotated",
            params: [param("text", STR)],
            returnType: INT,
            body: [
                letExpr("root", call("json_parse", [ident("text")])),
                call("scan_items", [ident("root"), lit(0), call("json_len", [ident("root")])]),
            ],
        });

        const annotated = fnDef({
            name: "direct_annotated",
            params: [param("text", STR)],
            returnType: INT,
            body: [
                letExpr("root", call("json_parse", [ident("text")]), INT),
                call("scan_items", [ident("root"), lit(0), call("json_len", [ident("root")])]),
            ],
        });

        const nested = fnDef({
            name: "direct_nested",
            params: [param("text", STR)],
            returnType: INT,
            body: [
                call("scan_items", [
                    call("json_parse", [ident("text")]),
                    lit(0),
                    call("json_len", [call("json_parse", [ident("text")])]),
                ]),
            ],
        });

        const mod = mkModule([scanItems, unannotated, annotated, nested]);

        const z3Res = await contractVerify(mod, { useWorker: false });
        expect(z3Res.errors).toEqual([]);
        expect(z3Res.diagnostics).toEqual([]);

        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors).toEqual([]);
        expect(syncRes.diagnostics).toEqual([]);
    });
});

// =============================================================================
// 2. Postcondition `post: result >= 0` & Termination (`json_len(root) - i`)
// =============================================================================

describe("p14-3: postcondition result >= 0 and termination proofs for json_len", () => {
    it("proves post: result >= 0 on functions returning json_len(...) in both Z3 and Tier-1 sync", async () => {
        const countUnwrapped = fnDef({
            name: "count_unwrapped",
            params: [param("s", STR)],
            returnType: INT,
            contracts: [post(binop(">=", ident("result"), lit(0)))],
            body: [call("json_len", [call("unwrapOkOr", [call("json_parse", [ident("s")]), unop("-", lit(1))])])],
        });

        const countMatched = fnDef({
            name: "count_matched",
            params: [param("s", STR)],
            returnType: INT,
            contracts: [post(binop(">=", ident("result"), lit(0)))],
            body: [
                matchExpr(call("json_parse", [ident("s")]), [
                    {
                        id: nid("arm-ok"),
                        pattern: { kind: "constructor", name: "Ok", fields: [{ kind: "binding", name: "root" }] },
                        body: [call("json_len", [ident("root")])],
                    },
                    {
                        id: nid("arm-err"),
                        pattern: { kind: "constructor", name: "Err", fields: [{ kind: "wildcard" }] },
                        body: [lit(0)],
                    },
                ]),
            ],
        });

        const countField = fnDef({
            name: "count_field",
            params: [param("root", INT)],
            returnType: INT,
            contracts: [post(binop(">=", ident("result"), lit(0)))],
            body: [call("json_len", [call("json_field", [ident("root"), lit("items")])])],
        });

        const pureMod = mkModule([
            countMatched,
            countField,
            makeMainCalling("count_matched", [lit("[1,2]")]),
        ]);

        const ck = await check(pureMod);
        expect(ck.ok).toBe(true);
        expect(ck.errors).toEqual([]);
        expect(ck.diagnostics).toEqual([]);
        expect(ck.verdict?.status).toBe("verified");
        expect(ck.verdict?.skippedContracts).toEqual([]);
        expect(ck.coverage?.contracts.skipped).toBe(0);

        const syncRes = contractVerifySync(pureMod, createSoundBuiltinSolver());
        expect(syncRes.errors).toEqual([]);
        expect(syncRes.diagnostics).toEqual([]);

        const selfHosted = checkAndCompileWithSelfHosted(pureMod);
        expect(selfHosted.ok).toBe(true);

        const unwrapMod = mkModule([countUnwrapped]);
        const ckUnwrap = await check(unwrapMod);
        expect(ckUnwrap.ok).toBe(true);
        expect(ckUnwrap.errors).toEqual([]);
        expect(ckUnwrap.diagnostics).toEqual([]);
        expect(ckUnwrap.verdict?.skippedContracts).toEqual([]);
        expect(ckUnwrap.coverage?.contracts.skipped).toBe(0);
        const syncUnwrap = contractVerifySync(unwrapMod, createSoundBuiltinSolver());
        expect(syncUnwrap.errors).toEqual([]);
        expect(syncUnwrap.diagnostics).toEqual([]);

        // Also direct contractVerify / contractVerifySync on `json_len(json_parse(s))`
        const countDirect = fnDef({
            name: "count_direct",
            params: [param("s", STR)],
            returnType: INT,
            contracts: [post(binop(">=", ident("result"), lit(0)))],
            body: [call("json_len", [call("json_parse", [ident("s")])])],
        });
        const directMod = mkModule([countDirect]);
        const directZ3 = await contractVerify(directMod, { useWorker: false });
        expect(directZ3.errors).toEqual([]);
        expect(directZ3.diagnostics).toEqual([]);
        const directSync = contractVerifySync(directMod, createSoundBuiltinSolver());
        expect(directSync.errors).toEqual([]);
        expect(directSync.diagnostics).toEqual([]);
    });

    it("proves recursive termination with json_len(root) - i and total caller using json_parse", async () => {
        const walkItems = fnDef({
            name: "walk_items",
            total: true,
            params: [param("root", INT), param("i", INT), param("n", INT)],
            returnType: INT,
            contracts: [
                pre(binop(">=", ident("i"), lit(0))),
                pre(binop(">=", ident("n"), lit(0))),
                post(binop(">=", ident("result"), lit(0))),
            ],
            body: [
                ifExpr(
                    binop(">=", ident("i"), call("json_len", [ident("root")])),
                    [lit(0)],
                    [binop("+", lit(1), call("walk_items", [ident("root"), binop("+", ident("i"), lit(1)), ident("n")]))],
                ),
            ],
        });

        const parseMatch = fnDef({
            name: "parse_match",
            total: true,
            params: [param("s", STR)],
            returnType: INT,
            contracts: [post(binop(">=", ident("result"), lit(0)))],
            body: [
                matchExpr(call("json_parse", [ident("s")]), [
                    {
                        id: nid("arm-ok"),
                        pattern: { kind: "constructor", name: "Ok", fields: [{ kind: "binding", name: "root" }] },
                        body: [call("walk_items", [ident("root"), lit(0), call("json_len", [ident("root")])])],
                    },
                    {
                        id: nid("arm-err"),
                        pattern: { kind: "constructor", name: "Err", fields: [{ kind: "wildcard" }] },
                        body: [lit(0)],
                    },
                ]),
            ],
        });

        const parseLetField = fnDef({
            name: "parse_let_field",
            total: true,
            params: [param("s", STR)],
            returnType: INT,
            contracts: [post(binop(">=", ident("result"), lit(0)))],
            body: [
                matchExpr(call("json_parse", [ident("s")]), [
                    {
                        id: nid("arm-ok"),
                        pattern: { kind: "constructor", name: "Ok", fields: [{ kind: "binding", name: "root" }] },
                        body: [
                            letExpr("arr", call("json_field", [ident("root"), lit("items")])),
                            call("walk_items", [ident("arr"), lit(0), call("json_len", [ident("arr")])]),
                        ],
                    },
                    {
                        id: nid("arm-err"),
                        pattern: { kind: "constructor", name: "Err", fields: [{ kind: "wildcard" }] },
                        body: [lit(0)],
                    },
                ]),
            ],
        });

        const mod = mkModule([walkItems, parseMatch, parseLetField, makeMainCalling("parse_let_field", [lit('{"items":[1,2]}')])]);

        const term = verifyTermination(mod);
        expect(term.errors).toEqual([]);
        expect(term.totalFunctions).toContain("walk_items");
        expect(term.totalFunctions).toContain("parse_match");
        expect(term.totalFunctions).toContain("parse_let_field");

        const ck = await check(mod);
        expect(ck.ok).toBe(true);
        expect(ck.errors).toEqual([]);
        expect(ck.diagnostics).toEqual([]);
        expect(ck.verdict?.status).toBe("verified");
        expect(ck.verdict?.skippedContracts).toEqual([]);
        expect(ck.coverage?.contracts.skipped).toBe(0);
    });
});

// =============================================================================
// 3. Proven-safe runtime bounds & div-zero elimination for `json_len`
// =============================================================================

describe("p14-3: analyzeProvenSafeChecks models json_len(x) >= 0 soundly", () => {
    it("proves division by json_len(root) + 1 and guarded array_get(xs, json_len(root)) safe, while rejecting unguarded div", () => {
        const safeDivId = "div-json-len-plus-1";
        const unsafeDivId = "div-json-len-raw";
        const safeArrGetLetId = "arr-get-json-len-let";
        const safeArrGetMatchId = "arr-get-json-len-match";

        const fnSafeDiv = fnDef({
            name: "safe_div_json_len",
            params: [param("text", STR), param("total", INT)],
            returnType: INT,
            body: [
                letExpr("root", call("unwrapOkOr", [call("json_parse", [ident("text")]), unop("-", lit(1))])),
                binop("/", ident("total"), binop("+", call("json_len", [ident("root")]), lit(1)), safeDivId),
            ],
        });

        const fnUnsafeDiv = fnDef({
            name: "unsafe_div_json_len",
            params: [param("root", INT), param("total", INT)],
            returnType: INT,
            body: [
                binop("/", ident("total"), call("json_len", [ident("root")]), unsafeDivId),
            ],
        });

        const fnSafeArrLet = fnDef({
            name: "safe_arr_get_let",
            params: [param("text", STR), param("xs", ARR_INT)],
            returnType: INT,
            body: [
                letExpr("root", call("unwrapOkOr", [call("json_parse", [ident("text")]), unop("-", lit(1))])),
                letExpr("idx", call("json_len", [ident("root")])),
                ifExpr(
                    binop("<", ident("idx"), call("array_length", [ident("xs")])),
                    [call("array_get", [ident("xs"), ident("idx")], safeArrGetLetId)],
                    [lit(0)],
                ),
            ],
        });

        const fnSafeArrMatch = fnDef({
            name: "safe_arr_get_match",
            params: [param("text", STR), param("xs", ARR_INT)],
            returnType: INT,
            body: [
                matchExpr(call("json_parse", [ident("text")]), [
                    {
                        id: nid("arm-ok"),
                        pattern: { kind: "constructor", name: "Ok", fields: [{ kind: "binding", name: "root" }] },
                        body: [
                            ifExpr(
                                binop("<", call("json_len", [ident("root")]), call("array_length", [ident("xs")])),
                                [call("array_get", [ident("xs"), call("json_len", [ident("root")])], safeArrGetMatchId)],
                                [lit(0)],
                            ),
                        ],
                    },
                    {
                        id: nid("arm-err"),
                        pattern: { kind: "constructor", name: "Err", fields: [{ kind: "wildcard" }] },
                        body: [lit(0)],
                    },
                ]),
            ],
        });

        const report = analyzeProvenSafeChecks(
            mkModule([fnSafeDiv, fnUnsafeDiv, fnSafeArrLet, fnSafeArrMatch]),
        );

        expect(report.provenDivIds.has(safeDivId)).toBe(true);
        expect(report.provenDivIds.has(unsafeDivId)).toBe(false);
        expect(report.provenArrayGetIds.has(safeArrGetLetId)).toBe(true);
        expect(report.provenArrayGetIds.has(safeArrGetMatchId)).toBe(true);
    });
});

// =============================================================================
// 4. Determinism & Soundness Negatives (ZERO false UNSAT!)
// =============================================================================

describe("p14-3: determinism and soundness negatives", () => {
    it("preserves determinism json_len(root) == json_len(root) for same ident inside match Ok(root)", async () => {
        const requirePos = fnDef({
            name: "require_pos",
            params: [param("n", INT)],
            returnType: INT,
            contracts: [pre(binop(">=", ident("n"), lit(1)))],
            body: [ident("n")],
        });

        const guarded = fnDef({
            name: "guarded_match",
            params: [param("text", STR)],
            returnType: INT,
            body: [
                matchExpr(call("json_parse", [ident("text")]), [
                    {
                        id: nid("arm-ok"),
                        pattern: { kind: "constructor", name: "Ok", fields: [{ kind: "binding", name: "root" }] },
                        body: [
                            ifExpr(
                                binop(">=", call("json_len", [ident("root")]), lit(1)),
                                [call("require_pos", [call("json_len", [ident("root")])])],
                                [lit(0)],
                            ),
                        ],
                    },
                    {
                        id: nid("arm-err"),
                        pattern: { kind: "constructor", name: "Err", fields: [{ kind: "wildcard" }] },
                        body: [lit(0)],
                    },
                ]),
            ],
        });

        const mod = mkModule([requirePos, guarded, makeMainCalling("guarded_match", [lit("[1]")])]);

        const ck = await check(mod);
        expect(ck.ok).toBe(true);
        expect(ck.errors).toEqual([]);
        expect(ck.diagnostics).toEqual([]);
        expect(ck.verdict?.status).toBe("verified");

        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors).toEqual([]);
        expect(syncRes.diagnostics).toEqual([]);
    });

    it("rejects pre: n >= 1 on scan_items(root, 0, json_len(root)) with precondition_not_met in Z3 and Tier-1 sync", async () => {
        const scanStrict = makeScanItems3(1);

        // Case A: match Ok(root)
        const callerMatch = fnDef({
            name: "caller_match",
            params: [param("text", STR)],
            returnType: INT,
            body: [
                matchExpr(call("json_parse", [ident("text")]), [
                    {
                        id: nid("arm-ok"),
                        pattern: { kind: "constructor", name: "Ok", fields: [{ kind: "binding", name: "root" }] },
                        body: [call("scan_items", [ident("root"), lit(0), call("json_len", [ident("root")])])],
                    },
                    {
                        id: nid("arm-err"),
                        pattern: { kind: "constructor", name: "Err", fields: [{ kind: "wildcard" }] },
                        body: [lit(0)],
                    },
                ]),
            ],
        });

        // Case B: unannotated let root = unwrapOkOr(...)
        const callerLet = fnDef({
            name: "caller_let",
            params: [param("text", STR)],
            returnType: INT,
            body: [
                letExpr("root", call("unwrapOkOr", [call("json_parse", [ident("text")]), unop("-", lit(1))])),
                call("scan_items", [ident("root"), lit(0), call("json_len", [ident("root")])]),
            ],
        });

        // Case C: direct nested json_len(json_field(root, "items"))
        const callerNested = fnDef({
            name: "caller_nested",
            params: [param("root", INT)],
            returnType: INT,
            body: [
                call("scan_items", [
                    ident("root"),
                    lit(0),
                    call("json_len", [call("json_field", [ident("root"), lit("items")])]),
                ]),
            ],
        });

        for (const caller of [callerMatch, callerLet, callerNested]) {
            const mod = mkModule([scanStrict, caller]);
            const ck = await check(mod);
            expect(ck.ok).toBe(false);
            expect(ck.errors.some(e => e.error === "precondition_not_met")).toBe(true);

            const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
            expect(syncRes.errors.some(e => e.error === "precondition_not_met")).toBe(true);
        }
    });

    it("rejects post: result > 0 on json_len(...) in both Z3 and Tier-1 sync", async () => {
        const badUnwrapped = fnDef({
            name: "bad_count_unwrapped",
            params: [param("s", STR)],
            returnType: INT,
            contracts: [post(binop(">", ident("result"), lit(0)))],
            body: [call("json_len", [call("unwrapOkOr", [call("json_parse", [ident("s")]), unop("-", lit(1))])])],
        });

        const badField = fnDef({
            name: "bad_count_field",
            params: [param("root", INT)],
            returnType: INT,
            contracts: [post(binop(">", ident("result"), lit(0)))],
            body: [call("json_len", [call("json_field", [ident("root"), lit("items")])])],
        });

        for (const fn of [badUnwrapped, badField]) {
            const mod = mkModule([fn]);
            const ck = await check(mod);
            expect(ck.ok).toBe(false);
            expect(ck.errors.some(e => e.error === "contract_failure")).toBe(true);

            const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
            expect(syncRes.errors.some(e => e.error === "contract_failure")).toBe(true);
        }

        // Direct unmodeled json_len(json_parse(s))
        const badDirect = fnDef({
            name: "bad_count_direct",
            params: [param("s", STR)],
            returnType: INT,
            contracts: [post(binop(">", ident("result"), lit(0)))],
            body: [call("json_len", [call("json_parse", [ident("s")])])],
        });
        const directMod = mkModule([badDirect]);
        const directZ3 = await contractVerify(directMod, { useWorker: false });
        expect(directZ3.errors.some(e => e.error === "contract_failure")).toBe(true);
        const directSync = contractVerifySync(directMod, createSoundBuiltinSolver());
        expect(directSync.errors.some(e => e.error === "contract_failure")).toBe(true);
    });

    it("does not conflate shadowed let root bindings or leak outer let into match Ok(root)", async () => {
        // Shadowed let root: json_len(old root) != json_len(new root) in general
        const shadowedLet = fnDef({
            name: "shadowed_root_diff",
            params: [param("a", STR), param("b", STR)],
            returnType: INT,
            contracts: [post(binop("==", ident("result"), lit(0)))],
            body: [
                letExpr("root", call("unwrapOkOr", [call("json_parse", [ident("a")]), unop("-", lit(1))])),
                letExpr("n1", call("json_len", [ident("root")])),
                letExpr("root", call("unwrapOkOr", [call("json_parse", [ident("b")]), unop("-", lit(1))])),
                letExpr("n2", call("json_len", [ident("root")])),
                binop("-", ident("n1"), ident("n2")),
            ],
        });

        const modShadow = mkModule([shadowedLet]);
        const ckShadow = await check(modShadow);
        expect(ckShadow.ok).toBe(false);
        expect(ckShadow.errors.some(e => e.error === "contract_failure")).toBe(true);
        const syncShadow = contractVerifySync(modShadow, createSoundBuiltinSolver());
        expect(syncShadow.errors.some(e => e.error === "contract_failure")).toBe(true);

        // Outer `let root = 42` MUST NOT leak into `match json_parse(text) { Ok(root) => require_eq_42(root) }`
        const requireEq42 = fnDef({
            name: "require_eq_42",
            params: [param("x", INT)],
            returnType: INT,
            contracts: [pre(binop("==", ident("x"), lit(42)))],
            body: [ident("x")],
        });
        const matchShadowCaller = fnDef({
            name: "match_shadow_caller",
            params: [param("text", STR)],
            returnType: INT,
            body: [
                letExpr("root", lit(42), INT),
                matchExpr(call("json_parse", [ident("text")]), [
                    {
                        id: nid("arm-ok"),
                        pattern: { kind: "constructor", name: "Ok", fields: [{ kind: "binding", name: "root" }] },
                        body: [call("require_eq_42", [ident("root")])],
                    },
                    {
                        id: nid("arm-err"),
                        pattern: { kind: "constructor", name: "Err", fields: [{ kind: "wildcard" }] },
                        body: [lit(0)],
                    },
                ]),
            ],
        });
        const modMatchShadow = mkModule([requireEq42, matchShadowCaller]);
        const syncMatchShadow = contractVerifySync(modMatchShadow, createSoundBuiltinSolver());
        // Must NOT prove x == 42 (either fails with precondition_not_met or skips unmodeled arg)
        const provenUnsoundly =
            syncMatchShadow.errors.length === 0 && syncMatchShadow.diagnostics.length === 0;
        expect(provenUnsoundly).toBe(false);
    });
});

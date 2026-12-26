// =============================================================================
// Round 22: string_byte_length in Pre/Post Contracts, UTF-8 Upper Bound (<= 4x),
// and Proven-Safe string_byte_at Bounds Elimination
// =============================================================================
// Covers:
//   1. Recursive byte scanner with `pre { i >= 0 && end >= i && end <= string_byte_length(s) }`
//      calling `string_byte_at(s, i)` when `i < end`:
//      - 0 skipped contracts (no `contract_skipped_unsupported_params`)
//      - Z3 `check()` + direct Z3 `verifyFunction` / `verifyCallSitePreconditions` PASS
//      - Tier-1 synchronous SMT (`contractVerifySync` + `checkAndCompileWithSelfHosted`) PASS
//      - `analyzeProvenSafeChecks()` statically erases the `string_byte_at` bounds check
//   2. UTF-8 length equivalence & upper bound (`0 <= string_length(s) <= string_byte_length(s) <= 4 * string_length(s)`):
//      - Guarding on `string_byte_length(id) < 1 || string_byte_length(id) > 128` proves
//        both `post { string_length(id) == 0 ==> result == false }` and
//        `post { string_length(id) > 128 ==> result == false }` in Z3 and Tier-1 sync SMT
//   3. Record field access:
//      - `pre { string_byte_length(rec.name) > 0 }` -> `post { string_length(rec.name) > 0 }`
//        passes in both Z3 and Tier-1 sync SMT with 0 skipped contracts
//      - Call-site precondition verification passing record identifiers & literals
//      - `analyzeProvenSafeChecks()` erases `string_byte_at(rec.name, i)` under field pre
//   4. Soundness negative & positive bound tests:
//      - `post { string_byte_length(s) == string_length(s) }` MUST FAIL (Z3 + Tier-1)
//      - `post { string_byte_length(s) <= 3 * string_length(s) }` MUST FAIL (Z3 + Tier-1)
//      - `post { string_byte_length(s) <= 4 * string_length(s) }` MUST PASS (Z3 + Tier-1)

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
import { getZ3 } from "../../src/contracts/z3-context.js";
import { createSoundBuiltinSolver } from "../../src/contracts/solver/sound-solver.js";
import type {
    Contract,
    EdictModule,
    Expression,
    FunctionDef,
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
const named = (name: string): TypeExpr => ({ kind: "named", name });

const lit = (value: number | string | boolean): Expression => ({ kind: "literal", id: id("lit"), value });
const ident = (name: string): Expression => ({ kind: "ident", id: id("id"), name });
const binop = (
    op: "+" | "-" | "*" | "/" | "%" | "==" | "!=" | "<" | ">" | "<=" | ">=" | "and" | "or" | "implies",
    left: Expression,
    right: Expression,
): Expression => ({ kind: "binop", id: id("bin"), op, left, right });
const call = (fnName: string, args: Expression[], explicitId?: string): Expression => ({
    kind: "call",
    id: explicitId ?? id("call"),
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
        returnType: INT,
        contracts: [],
        export: true,
        ...overrides,
    };
}

function mkModule(definitions: EdictModule["definitions"]): EdictModule {
    return {
        kind: "module",
        id: id("mod"),
        name: "round22_string_byte_length_contracts",
        imports: [],
        definitions,
    };
}

function fnMapOf(mod: EdictModule): Map<string, FunctionDef> {
    const m = new Map<string, FunctionDef>();
    for (const d of mod.definitions) {
        if (d.kind === "fn") m.set(d.name, d);
    }
    return m;
}

beforeEach(() => {
    clearVerificationCache();
});

// =============================================================================
// 1. Recursive byte scanner: Z3 + Tier-1 Sync SMT + Proven-Safe Erasure
// =============================================================================

describe("recursive byte scanner with string_byte_length precondition", () => {
    it("verifies with 0 skipped contracts in Z3 and Tier-1 sync SMT and statically erases string_byte_at bounds check", async () => {
        const byteAtId = "scan-byte-at-proven";
        const scanBytes = fnDef({
            name: "scan_bytes",
            params: [param("s", STR), param("i", INT), param("end", INT)],
            returnType: INT,
            contracts: [
                pre(
                    binop(
                        "and",
                        binop("and", binop(">=", ident("i"), lit(0)), binop(">=", ident("end"), ident("i"))),
                        binop("<=", ident("end"), call("string_byte_length", [ident("s")])),
                    ),
                ),
            ],
            body: [
                ifExpr(
                    binop("<", ident("i"), ident("end")),
                    [
                        letExpr("b", call("string_byte_at", [ident("s"), ident("i")], byteAtId), INT),
                        ifExpr(
                            binop("==", ident("b"), lit(0)),
                            [ident("i")],
                            [call("scan_bytes", [ident("s"), binop("+", ident("i"), lit(1)), ident("end")])],
                        ),
                    ],
                    [ident("end")],
                ),
            ],
        });

        const scanAll = fnDef({
            name: "scan_all",
            params: [param("s", STR)],
            returnType: INT,
            body: [
                call("scan_bytes", [ident("s"), lit(0), call("string_byte_length", [ident("s")])]),
            ],
        });

        const mod = mkModule([scanBytes, scanAll]);

        // Full check() pipeline (Tier 1 + Z3 + proven-safe)
        const checkRes = await check(mod);
        expect(checkRes.ok).toBe(true);
        expect(checkRes.errors).toEqual([]);
        const skipped = (checkRes.diagnostics ?? []).filter(
            d => d.diagnostic === "contract_skipped_unsupported_params",
        );
        expect(skipped).toEqual([]);
        expect(checkRes.coverage?.contracts.skipped).toBe(0);
        expect(checkRes.provenSafeNodes?.has(byteAtId)).toBe(true);

        // Direct Tier-2 Z3 verification (post + call-site preconditions)
        const z3 = await getZ3();
        const fns = fnMapOf(mod);
        const z3Post = await verifyFunction(z3, scanBytes, mod);
        expect(z3Post.errors).toEqual([]);
        expect(z3Post.diagnostics).toEqual([]);
        const z3CallSelf = await verifyCallSitePreconditions(z3, scanBytes, fns, mod);
        expect(z3CallSelf.errors).toEqual([]);
        expect(z3CallSelf.diagnostics).toEqual([]);
        const z3CallWrapper = await verifyCallSitePreconditions(z3, scanAll, fns, mod);
        expect(z3CallWrapper.errors).toEqual([]);
        expect(z3CallWrapper.diagnostics).toEqual([]);

        // Tier-1 synchronous SMT (`contractVerifySync`)
        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors).toEqual([]);
        expect(syncRes.diagnostics).toEqual([]);

        // Self-hosted compiler end-to-end (Tier-1 synchronous SMT + compilation)
        const shRes = checkAndCompileWithSelfHosted(mod);
        if (shRes !== null) {
            expect(shRes.ok).toBe(true);
        }

        // Proven-safe static bounds-check analysis directly
        const proven = analyzeProvenSafeChecks(mod);
        expect(proven.provenBytesAtIds.has(byteAtId)).toBe(true);
    });

    it("rejects out-of-bounds call-site to recursive byte scanner and keeps unproven string_byte_at checks", async () => {
        const unprovenId = "scan-byte-at-unproven";
        const scanBytes = fnDef({
            name: "scan_bytes_bad",
            params: [param("s", STR), param("i", INT), param("end", INT)],
            returnType: INT,
            contracts: [
                pre(
                    binop(
                        "and",
                        binop("and", binop(">=", ident("i"), lit(0)), binop(">=", ident("end"), ident("i"))),
                        binop("<=", ident("end"), call("string_byte_length", [ident("s")])),
                    ),
                ),
            ],
            body: [
                // Unguarded read at `i` (could equal `end` == `string_byte_length(s)`)
                call("string_byte_at", [ident("s"), ident("i")], unprovenId),
            ],
        });

        const badCaller = fnDef({
            name: "bad_caller",
            params: [param("s", STR)],
            returnType: INT,
            body: [
                call("scan_bytes_bad", [
                    ident("s"),
                    lit(0),
                    binop("+", call("string_byte_length", [ident("s")]), lit(1)),
                ]),
            ],
        });

        const mod = mkModule([scanBytes, badCaller]);

        // Unproven bounds check must NOT be erased
        const proven = analyzeProvenSafeChecks(mod);
        expect(proven.provenBytesAtIds.has(unprovenId)).toBe(false);

        // Call-site precondition violation caught by both Tier-1 sync SMT and Z3
        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors.some(e => e.error === "precondition_not_met")).toBe(true);

        const z3 = await getZ3();
        const z3Res = await verifyCallSitePreconditions(z3, badCaller, fnMapOf(mod), mod);
        expect(z3Res.errors.some(e => e.error === "precondition_not_met")).toBe(true);
    });
});

// =============================================================================
// 2. Empty-string and length-bound implication via UTF-8 upper bound (<= 4x)
// =============================================================================

describe("UTF-8 string_byte_length <-> string_length implication contracts", () => {
    it("proves empty-string and upper-bound postconditions from string_byte_length guards in Z3 and Tier-1 sync SMT", async () => {
        const validateToken = fnDef({
            name: "validate_token",
            params: [param("token", STR)],
            returnType: BOOL,
            contracts: [
                post(
                    binop(
                        "implies",
                        binop("==", call("string_length", [ident("token")]), lit(0)),
                        binop("==", ident("result"), lit(false)),
                    ),
                ),
                post(
                    binop(
                        "implies",
                        binop(">", call("string_length", [ident("token")]), lit(128)),
                        binop("==", ident("result"), lit(false)),
                    ),
                ),
            ],
            body: [
                letExpr("n", call("string_byte_length", [ident("token")]), INT),
                ifExpr(
                    binop("or", binop("<", ident("n"), lit(1)), binop(">", ident("n"), lit(128))),
                    [lit(false)],
                    [lit(true)],
                ),
            ],
        });

        const mod = mkModule([validateToken]);

        // Full check() pipeline
        const checkRes = await check(mod);
        expect(checkRes.ok).toBe(true);
        expect(checkRes.errors).toEqual([]);
        expect(
            (checkRes.diagnostics ?? []).filter(d => d.diagnostic === "contract_skipped_unsupported_params"),
        ).toEqual([]);
        expect(checkRes.coverage?.contracts).toEqual({ proven: 1, skipped: 0, total: 1 });

        // Direct Tier-2 Z3
        const z3 = await getZ3();
        const z3Res = await verifyFunction(z3, validateToken, mod);
        expect(z3Res.errors).toEqual([]);
        expect(z3Res.diagnostics).toEqual([]);

        // Tier-1 sync SMT
        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors).toEqual([]);
        expect(syncRes.diagnostics).toEqual([]);

        // Self-hosted compiler end-to-end
        const shRes = checkAndCompileWithSelfHosted(mod);
        if (shRes !== null) {
            expect(shRes.ok).toBe(true);
        }
    });

    it("rejects empty-string postcondition when the < 1 byte-length guard is missing", async () => {
        const missingGuard = fnDef({
            name: "missing_empty_guard",
            params: [param("token", STR)],
            returnType: BOOL,
            contracts: [
                post(
                    binop(
                        "implies",
                        binop("==", call("string_length", [ident("token")]), lit(0)),
                        binop("==", ident("result"), lit(false)),
                    ),
                ),
            ],
            body: [
                ifExpr(
                    binop(">", call("string_byte_length", [ident("token")]), lit(128)),
                    [lit(false)],
                    [lit(true)],
                ),
            ],
        });

        const mod = mkModule([missingGuard]);

        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors.some(e => e.error === "contract_failure")).toBe(true);

        const z3 = await getZ3();
        const z3Res = await verifyFunction(z3, missingGuard, mod);
        expect(z3Res.errors.some(e => e.error === "contract_failure")).toBe(true);
    });
});

// =============================================================================
// 3. Record field access: string_byte_length(rec.name) -> string_length(rec.name)
// =============================================================================

describe("record field string_byte_length contracts", () => {
    const entryRecord: RecordDef = {
        kind: "record",
        id: "rec-entry",
        name: "Entry",
        fields: [
            { kind: "field", id: "f-name", name: "name", type: STR },
            { kind: "field", id: "f-rank", name: "rank", type: INT },
        ],
    };

    it("proves pre string_byte_length(rec.name) > 0 implies post string_length(rec.name) > 0 with 0 skipped contracts", async () => {
        const fieldByteAtId = "field-byte-at-proven";
        const checkEntry = fnDef({
            name: "check_entry",
            params: [param("rec", named("Entry"))],
            returnType: INT,
            contracts: [
                pre(binop(">", call("string_byte_length", [access(ident("rec"), "name")]), lit(0))),
                post(binop(">", call("string_length", [access(ident("rec"), "name")]), lit(0))),
                post(
                    binop(
                        "<=",
                        call("string_byte_length", [access(ident("rec"), "name")]),
                        binop("*", lit(4), call("string_length", [access(ident("rec"), "name")])),
                    ),
                ),
            ],
            body: [
                call("string_byte_at", [access(ident("rec"), "name"), lit(0)], fieldByteAtId),
            ],
        });

        const callWithIdent = fnDef({
            name: "forward_entry",
            params: [param("e", named("Entry"))],
            returnType: INT,
            contracts: [
                pre(binop(">", call("string_byte_length", [access(ident("e"), "name")]), lit(0))),
            ],
            body: [call("check_entry", [ident("e")])],
        });

        const callWithLiteral = fnDef({
            name: "make_and_check",
            params: [],
            returnType: INT,
            body: [
                call("check_entry", [
                    recordExpr("Entry", [
                        { name: "name", value: lit("alpha") },
                        { name: "rank", value: lit(1) },
                    ]),
                ]),
            ],
        });

        const mod = mkModule([entryRecord, checkEntry, callWithIdent, callWithLiteral]);

        // Full check() pipeline
        const checkRes = await check(mod);
        expect(checkRes.ok).toBe(true);
        expect(checkRes.errors).toEqual([]);
        expect(
            (checkRes.diagnostics ?? []).filter(d => d.diagnostic === "contract_skipped_unsupported_params"),
        ).toEqual([]);
        expect(checkRes.coverage?.contracts.skipped).toBe(0);

        // Direct Tier-2 Z3
        const z3 = await getZ3();
        const fns = fnMapOf(mod);
        const z3Post = await verifyFunction(z3, checkEntry, mod);
        expect(z3Post.errors).toEqual([]);
        expect(z3Post.diagnostics).toEqual([]);
        const z3Call1 = await verifyCallSitePreconditions(z3, callWithIdent, fns, mod);
        expect(z3Call1.errors).toEqual([]);
        expect(z3Call1.diagnostics).toEqual([]);
        const z3Call2 = await verifyCallSitePreconditions(z3, callWithLiteral, fns, mod);
        expect(z3Call2.errors).toEqual([]);
        expect(z3Call2.diagnostics).toEqual([]);

        // Tier-1 sync SMT
        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors).toEqual([]);
        expect(syncRes.diagnostics).toEqual([]);

        // Self-hosted compiler end-to-end
        const shRes = checkAndCompileWithSelfHosted(mod);
        if (shRes !== null) {
            expect(shRes.ok).toBe(true);
        }

        // Proven-safe erases string_byte_at(rec.name, 0) under pre string_byte_length(rec.name) > 0
        const proven = analyzeProvenSafeChecks(mod);
        expect(proven.provenBytesAtIds.has(fieldByteAtId)).toBe(true);
    });
});

// =============================================================================
// 4. Soundness negative & positive UTF-8 bound tests
// =============================================================================

describe("UTF-8 upper bound soundness (exact 4x multiplier)", () => {
    it("FAILS post { string_byte_length(s) == string_length(s) } in both Z3 and Tier-1 sync SMT", async () => {
        const fn = fnDef({
            name: "claim_ascii_only",
            params: [param("s", STR)],
            returnType: INT,
            contracts: [
                post(binop("==", call("string_byte_length", [ident("s")]), call("string_length", [ident("s")]))),
            ],
            body: [lit(0)],
        });
        const mod = mkModule([fn]);

        // Tier-1 sync SMT
        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors).toHaveLength(1);
        expect(syncRes.errors[0]!.error).toBe("contract_failure");
        const syncCe = (syncRes.errors[0] as { counterexample: Record<string, string> }).counterexample;
        const syncCharLen = Number(syncCe["string_length(s)"]);
        const syncByteLen = Number(syncCe["string_byte_length(s)"]);
        expect(syncByteLen).toBeGreaterThan(syncCharLen);
        expect(syncByteLen).toBeLessThanOrEqual(4 * syncCharLen);

        // Direct Tier-2 Z3
        const z3 = await getZ3();
        const z3Res = await verifyFunction(z3, fn, mod);
        expect(z3Res.errors).toHaveLength(1);
        expect(z3Res.errors[0]!.error).toBe("contract_failure");
        const z3Ce = (z3Res.errors[0] as { counterexample: Record<string, string> }).counterexample;
        const z3CharLen = Number(z3Ce["string_length(s)"]);
        const z3ByteLen = Number(z3Ce["string_byte_length(s)"]);
        expect(z3ByteLen).toBeGreaterThan(z3CharLen);
        expect(z3ByteLen).toBeLessThanOrEqual(4 * z3CharLen);
    });

    it("FAILS post { string_byte_length(s) <= 3 * string_length(s) } in both Z3 and Tier-1 sync SMT", async () => {
        const fn = fnDef({
            name: "claim_at_most_3x",
            params: [param("s", STR)],
            returnType: INT,
            contracts: [
                post(
                    binop(
                        "<=",
                        call("string_byte_length", [ident("s")]),
                        binop("*", lit(3), call("string_length", [ident("s")])),
                    ),
                ),
            ],
            body: [lit(0)],
        });
        const mod = mkModule([fn]);

        // Tier-1 sync SMT
        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors).toHaveLength(1);
        expect(syncRes.errors[0]!.error).toBe("contract_failure");
        const syncCe = (syncRes.errors[0] as { counterexample: Record<string, string> }).counterexample;
        const syncCharLen = Number(syncCe["string_length(s)"]);
        const syncByteLen = Number(syncCe["string_byte_length(s)"]);
        expect(syncByteLen).toBeGreaterThan(3 * syncCharLen);
        expect(syncByteLen).toBeLessThanOrEqual(4 * syncCharLen);

        // Direct Tier-2 Z3
        const z3 = await getZ3();
        const z3Res = await verifyFunction(z3, fn, mod);
        expect(z3Res.errors).toHaveLength(1);
        expect(z3Res.errors[0]!.error).toBe("contract_failure");
        const z3Ce = (z3Res.errors[0] as { counterexample: Record<string, string> }).counterexample;
        const z3CharLen = Number(z3Ce["string_length(s)"]);
        const z3ByteLen = Number(z3Ce["string_byte_length(s)"]);
        expect(z3ByteLen).toBeGreaterThan(3 * z3CharLen);
        expect(z3ByteLen).toBeLessThanOrEqual(4 * z3CharLen);
    });

    it("PASSES post { string_byte_length(s) <= 4 * string_length(s) } in both Z3 and Tier-1 sync SMT", async () => {
        const fn = fnDef({
            name: "utf8_upper_bound_4x",
            params: [param("s", STR)],
            returnType: INT,
            contracts: [
                post(
                    binop(
                        "<=",
                        call("string_byte_length", [ident("s")]),
                        binop("*", lit(4), call("string_length", [ident("s")])),
                    ),
                ),
            ],
            body: [lit(0)],
        });
        const mod = mkModule([fn]);

        // Full check() pipeline
        const checkRes = await check(mod);
        expect(checkRes.ok).toBe(true);
        expect(checkRes.errors).toEqual([]);
        expect(
            (checkRes.diagnostics ?? []).filter(d => d.diagnostic === "contract_skipped_unsupported_params"),
        ).toEqual([]);
        expect(checkRes.coverage?.contracts).toEqual({ proven: 1, skipped: 0, total: 1 });

        // Direct Tier-2 Z3
        const z3 = await getZ3();
        const z3Res = await verifyFunction(z3, fn, mod);
        expect(z3Res.errors).toEqual([]);
        expect(z3Res.diagnostics).toEqual([]);

        // Tier-1 sync SMT
        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors).toEqual([]);
        expect(syncRes.diagnostics).toEqual([]);

        // Self-hosted compiler end-to-end
        const shRes = checkAndCompileWithSelfHosted(mod);
        if (shRes !== null) {
            expect(shRes.ok).toBe(true);
        }
    });
});

// =============================================================================
// Round 9: First-Class Bytes Contract Verification, Termination & Bounds Proofs
// =============================================================================
// Covers:
//   1. Bytes parameters, record fields, and bytes_length(b) >= 0 in both
//      Tier-1 sync (contractVerifySync) and Tier-2 Z3 (contractVerify / verifyFunction)
//   2. Bytes-returning functions with bytes_length(result) postconditions across
//      bytes_empty, bytes_append, bytes_slice, bytes_from_array, string_to_bytes,
//      hmac_bytes_raw, ident, access, if/match/block/let, and helper calls
//   3. Sound modeling of bytes_byte_at and zero-alloc integer readers
//      (bytes_u16_{le,be}_at, bytes_u32_{le,be}_at)
//   4. Negative soundness checks (broken Bytes contracts fail with contract_failure)
//   5. Backward and forward recursive Bytes scanners with total: true and
//      post(result >= -1 && result < bytes_length(buf))
//   6. RecordDef invariants on Bytes fields (valid construction, field copy,
//      let-bound Bytes, and rejection of bytes_empty())
//   7. Static bytes_byte_at bounds proofs in analyzeProvenSafeChecks and
//      provenSafeNodes wiring across check(), checkBrowserFull(), incrementalCheck()

import { describe, it, expect, beforeEach } from "vitest";
import { check } from "../../src/check.js";
import { checkBrowserFull } from "../../src/check-browser-full.js";
import { incrementalCheck } from "../../src/incremental/check.js";
import {
    clearVerificationCache,
    contractVerify,
    contractVerifySync,
    verifyFunction,
} from "../../src/contracts/verify.js";
import { verifyRecordInvariants } from "../../src/contracts/record-invariants.js";
import { verifyTermination } from "../../src/contracts/termination.js";
import { analyzeProvenSafeChecks } from "../../src/contracts/proven-safe.js";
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
const STR: TypeExpr = { kind: "basic", name: "String" };
const BYTES: TypeExpr = { kind: "basic", name: "Bytes" };
const NAMED = (name: string): TypeExpr => ({ kind: "named", name });
const ARR = (element: TypeExpr): TypeExpr => ({ kind: "array", element });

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
const access = (target: Expression, field: string): Expression => ({ kind: "access", id: id("acc"), target, field });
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
const matchExpr = (target: Expression, arms: MatchArm[]): Expression => ({
    kind: "match",
    id: id("match"),
    target,
    arms,
});
const recExpr = (name: string, fields: { name: string; value: Expression }[], explicitId?: string): Expression => ({
    kind: "record_expr",
    id: explicitId ?? id("rec"),
    name,
    fields: fields.map(f => ({ kind: "field_init", name: f.name, value: f.value })),
});
const arrExpr = (elements: Expression[]): Expression => ({ kind: "array", id: id("arr"), elements });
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

function recordDef(
    name: string,
    fields: { name: string; type: TypeExpr }[],
    invariants?: Contract[],
): RecordDef {
    return {
        kind: "record",
        id: id(`recdef-${name}`),
        name,
        fields: fields.map(f => ({ kind: "field", id: id(`f-${f.name}`), name: f.name, type: f.type })),
        ...(invariants ? { invariants } : {}),
    };
}

function mkModule(definitions: EdictModule["definitions"]): EdictModule {
    return {
        kind: "module",
        id: id("mod"),
        name: "round9_bytes_contracts",
        imports: [],
        definitions,
    };
}

beforeEach(() => {
    clearVerificationCache();
});

// =============================================================================
// 1. Core Bytes parameter modeling & negative soundness checks
// =============================================================================

describe("Bytes parameter contracts (Tier 1 sync + Tier 2 Z3)", () => {
    it("verifies fn blen(b: Bytes) -> Int post(result >= 0) with 0 skipped contracts in both Tier 1 and Tier 2", async () => {
        const blen = fnDef({
            name: "blen",
            params: [param("b", BYTES)],
            returnType: INT,
            contracts: [post(binop(">=", ident("result"), lit(0)))],
            body: [call("bytes_length", [ident("b")])],
        });
        const mod = mkModule([blen]);

        // Tier-1 synchronous solver
        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors).toEqual([]);
        expect(syncRes.diagnostics).toEqual([]);

        // Tier-2 direct Z3 verification
        const z3 = await getZ3();
        const z3FnRes = await verifyFunction(z3, blen, mod);
        expect(z3FnRes.errors).toEqual([]);
        expect(z3FnRes.diagnostics).toEqual([]);

        // Full check() pipeline + verdict
        const ck = await check(mod);
        expect(ck.ok).toBe(true);
        expect(ck.errors).toEqual([]);
        expect(ck.diagnostics).toEqual([]);
        expect(ck.verdict?.status).toBe("verified");
        expect(ck.verdict?.skippedContracts).toEqual([]);
    });

    it("rejects broken fn blen_bad(b: Bytes) -> Int post(result > 0) with contract_failure", async () => {
        const blenBad = fnDef({
            name: "blen_bad",
            params: [param("b", BYTES)],
            returnType: INT,
            contracts: [post(binop(">", ident("result"), lit(0)))],
            body: [call("bytes_length", [ident("b")])],
        });
        const mod = mkModule([blenBad]);

        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors).toHaveLength(1);
        expect(syncRes.errors[0]!.error).toBe("contract_failure");
        if (syncRes.errors[0]!.error === "contract_failure") {
            expect(syncRes.errors[0]!.counterexample["bytes_length(b)"]).toBe("0");
        }

        const z3 = await getZ3();
        const z3Res = await verifyFunction(z3, blenBad, mod);
        expect(z3Res.errors).toHaveLength(1);
        expect(z3Res.errors[0]!.error).toBe("contract_failure");

        const ck = await check(mod);
        expect(ck.ok).toBe(false);
        expect(ck.errors.some(e => e.error === "contract_failure")).toBe(true);
    });

    it("models bytes_byte_at range (-1..255), in-bounds (0..255), and OOB (-1) soundly", async () => {
        const readAny = fnDef({
            name: "read_any",
            params: [param("b", BYTES), param("i", INT)],
            returnType: INT,
            contracts: [
                post(binop("and", binop(">=", ident("result"), lit(-1)), binop("<=", ident("result"), lit(255)))),
            ],
            body: [call("bytes_byte_at", [ident("b"), ident("i")])],
        });
        const readInBounds = fnDef({
            name: "read_in_bounds",
            params: [param("b", BYTES), param("i", INT)],
            returnType: INT,
            contracts: [
                pre(binop("and", binop(">=", ident("i"), lit(0)), binop("<", ident("i"), call("bytes_length", [ident("b")])))),
                post(binop("and", binop(">=", ident("result"), lit(0)), binop("<=", ident("result"), lit(255)))),
            ],
            body: [call("bytes_byte_at", [ident("b"), ident("i")])],
        });
        const readNegIdx = fnDef({
            name: "read_neg_idx",
            params: [param("b", BYTES), param("i", INT)],
            returnType: INT,
            contracts: [
                pre(binop("<", ident("i"), lit(0))),
                post(binop("==", ident("result"), lit(-1))),
            ],
            body: [call("bytes_byte_at", [ident("b"), ident("i")])],
        });
        const modOk = mkModule([readAny, readInBounds, readNegIdx]);

        expect(contractVerifySync(modOk, createSoundBuiltinSolver()).errors).toEqual([]);
        const ck = await check(modOk);
        expect(ck.ok).toBe(true);
        expect(ck.diagnostics).toEqual([]);
        expect(ck.verdict?.status).toBe("verified");

        // Soundness check: unguarded bytes_byte_at MUST NOT satisfy post(result >= 0)
        const readBad = fnDef({
            name: "read_bad",
            params: [param("b", BYTES), param("i", INT)],
            returnType: INT,
            contracts: [post(binop(">=", ident("result"), lit(0)))],
            body: [call("bytes_byte_at", [ident("b"), ident("i")])],
        });
        const badMod = mkModule([readBad]);
        expect(contractVerifySync(badMod, createSoundBuiltinSolver()).errors.some(e => e.error === "contract_failure")).toBe(true);
        const z3 = await getZ3();
        expect((await verifyFunction(z3, readBad, badMod)).errors.some(e => e.error === "contract_failure")).toBe(true);
    });

    it("soundly models bytes_u16_{le,be}_at and bytes_u32_{le,be}_at in both Tier 1 and Z3", async () => {
        const u16LeInBounds = fnDef({
            name: "u16_le_ok",
            params: [param("b", BYTES), param("off", INT)],
            returnType: INT,
            contracts: [
                pre(binop("and",
                    binop(">=", ident("off"), lit(0)),
                    binop("<=", binop("+", ident("off"), lit(2)), call("bytes_length", [ident("b")])),
                )),
                post(binop("and", binop(">=", ident("result"), lit(0)), binop("<=", ident("result"), lit(65535)))),
            ],
            body: [call("bytes_u16_le_at", [ident("b"), ident("off")])],
        });
        const u16BeAny = fnDef({
            name: "u16_be_any",
            params: [param("b", BYTES), param("off", INT)],
            returnType: INT,
            contracts: [
                post(binop("and", binop(">=", ident("result"), lit(-1)), binop("<=", ident("result"), lit(65535)))),
            ],
            body: [call("bytes_u16_be_at", [ident("b"), ident("off")])],
        });
        const u32LeInBounds = fnDef({
            name: "u32_le_ok",
            params: [param("b", BYTES), param("off", INT)],
            returnType: INT,
            contracts: [
                pre(binop("and",
                    binop(">=", ident("off"), lit(0)),
                    binop("<=", binop("+", ident("off"), lit(4)), call("bytes_length", [ident("b")])),
                )),
                post(binop("and", binop(">=", ident("result"), lit(0)), binop("<=", ident("result"), lit(4294967295)))),
            ],
            body: [call("bytes_u32_le_at", [ident("b"), ident("off")])],
        });
        const u32BeOob = fnDef({
            name: "u32_be_oob",
            params: [param("b", BYTES), param("off", INT)],
            returnType: INT,
            contracts: [
                pre(binop(">", binop("+", ident("off"), lit(4)), call("bytes_length", [ident("b")]))),
                post(binop("==", ident("result"), lit(-1))),
            ],
            body: [call("bytes_u32_be_at", [ident("b"), ident("off")])],
        });

        const okMod = mkModule([u16LeInBounds, u16BeAny, u32LeInBounds, u32BeOob]);
        const syncRes = contractVerifySync(okMod, createSoundBuiltinSolver());
        expect(syncRes.errors).toEqual([]);
        expect(syncRes.diagnostics).toEqual([]);

        const z3 = await getZ3();
        for (const fn of [u16LeInBounds, u16BeAny, u32LeInBounds, u32BeOob]) {
            const z3Res = await verifyFunction(z3, fn, okMod);
            expect(z3Res.errors).toEqual([]);
            expect(z3Res.diagnostics).toEqual([]);
        }

        // Negative soundness check: u32 read with only off + 3 <= len can return -1
        const u32Bad = fnDef({
            name: "u32_bad",
            params: [param("b", BYTES), param("off", INT)],
            returnType: INT,
            contracts: [
                pre(binop("and",
                    binop(">=", ident("off"), lit(0)),
                    binop("<=", binop("+", ident("off"), lit(3)), call("bytes_length", [ident("b")])),
                )),
                post(binop(">=", ident("result"), lit(0))),
            ],
            body: [call("bytes_u32_le_at", [ident("b"), ident("off")])],
        });
        const badMod = mkModule([u32Bad]);
        expect(contractVerifySync(badMod, createSoundBuiltinSolver()).errors.some(e => e.error === "contract_failure")).toBe(true);
        expect((await verifyFunction(z3, u32Bad, badMod)).errors.some(e => e.error === "contract_failure")).toBe(true);
    });
});

// =============================================================================
// 2. Bytes-returning functions & bytes_length(result) postconditions
// =============================================================================

describe("Bytes-returning functions and bytes_length(result) postconditions", () => {
    it("proves bytes_slice(b, 0, cap) <= cap and <= bytes_length(b), plus bytes_append exact length", async () => {
        const capBytes = fnDef({
            name: "cap_bytes",
            params: [param("b", BYTES), param("cap", INT)],
            returnType: BYTES,
            contracts: [
                pre(binop(">=", ident("cap"), lit(0))),
                post(binop("<=", call("bytes_length", [ident("result")]), ident("cap"))),
                post(binop("<=", call("bytes_length", [ident("result")]), call("bytes_length", [ident("b")]))),
            ],
            body: [call("bytes_slice", [ident("b"), lit(0), ident("cap")])],
        });

        const concatBytes = fnDef({
            name: "concat_bytes",
            params: [param("a", BYTES), param("b", BYTES)],
            returnType: BYTES,
            contracts: [
                post(binop(
                    "==",
                    call("bytes_length", [ident("result")]),
                    binop("+", call("bytes_length", [ident("a")]), call("bytes_length", [ident("b")])),
                )),
            ],
            body: [call("bytes_append", [ident("a"), ident("b")])],
        });

        const subsliceBytes = fnDef({
            name: "subslice_bytes",
            params: [param("b", BYTES), param("start", INT), param("end", INT)],
            returnType: BYTES,
            contracts: [
                pre(binop("and",
                    binop(">=", ident("start"), lit(0)),
                    binop("and",
                        binop("<=", ident("start"), ident("end")),
                        binop("<=", ident("end"), call("bytes_length", [ident("b")])),
                    ),
                )),
                post(binop("==", call("bytes_length", [ident("result")]), binop("-", ident("end"), ident("start")))),
            ],
            body: [call("bytes_slice", [ident("b"), ident("start"), ident("end")])],
        });

        const emptyBytes = fnDef({
            name: "mk_empty",
            params: [],
            returnType: BYTES,
            contracts: [post(binop("==", call("bytes_length", [ident("result")]), lit(0)))],
            body: [call("bytes_empty", [])],
        });

        const fromArr = fnDef({
            name: "from_arr",
            params: [param("xs", ARR(INT))],
            returnType: BYTES,
            contracts: [post(binop("==", call("bytes_length", [ident("result")]), call("array_length", [ident("xs")])))],
            body: [call("bytes_from_array", [ident("xs")])],
        });

        const fromStr = fnDef({
            name: "from_str",
            params: [param("s", STR)],
            returnType: BYTES,
            contracts: [post(binop(">=", call("bytes_length", [ident("result")]), lit(0)))],
            body: [call("string_to_bytes", [ident("s")])],
        });

        const fromHmac = fnDef({
            name: "from_hmac",
            params: [param("key", BYTES), param("msg", BYTES)],
            returnType: BYTES,
            contracts: [post(binop(">=", call("bytes_length", [ident("result")]), lit(0)))],
            body: [call("hmac_bytes_raw", [lit("sha256"), ident("key"), ident("msg")])],
        });

        const branchHelper = fnDef({
            name: "choose_bytes",
            params: [param("a", BYTES), param("b", BYTES), param("mode", INT)],
            returnType: BYTES,
            contracts: [
                post(binop(">=", call("bytes_length", [ident("result")]), lit(0))),
            ],
            body: [
                matchExpr(ident("mode"), [
                    { kind: "arm", id: id("arm"), pattern: { kind: "literal_pattern", value: 0 }, body: [call("mk_empty", [])] },
                    { kind: "arm", id: id("arm"), pattern: { kind: "wildcard" }, body: [call("concat_bytes", [ident("a"), ident("b")])] },
                ]),
            ],
        });

        const mod = mkModule([capBytes, concatBytes, subsliceBytes, emptyBytes, fromArr, fromStr, fromHmac, branchHelper]);

        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors).toEqual([]);
        expect(syncRes.diagnostics).toEqual([]);

        const z3Res = await contractVerify(mod, { useWorker: false });
        expect(z3Res.errors).toEqual([]);
        expect(z3Res.diagnostics).toEqual([]);

        const ck = await check(mod);
        expect(ck.ok).toBe(true);
        expect(ck.diagnostics).toEqual([]);
        expect(ck.verdict?.status).toBe("verified");
    });

    it("rejects broken bytes_append postcondition post(bytes_length(result) < bytes_length(b))", async () => {
        const badAppend = fnDef({
            name: "bad_append",
            params: [param("a", BYTES), param("b", BYTES)],
            returnType: BYTES,
            contracts: [
                post(binop("<", call("bytes_length", [ident("result")]), call("bytes_length", [ident("b")]))),
            ],
            body: [call("bytes_append", [ident("a"), ident("b")])],
        });

        const mod = mkModule([badAppend]);
        expect(contractVerifySync(mod, createSoundBuiltinSolver()).errors.some(e => e.error === "contract_failure")).toBe(true);
        expect((await contractVerify(mod, { useWorker: false })).errors.some(e => e.error === "contract_failure")).toBe(true);
    });

    it("verifies callsite preconditions on Bytes-taking helpers", async () => {
        const needHeader = fnDef({
            name: "need_header",
            params: [param("b", BYTES)],
            returnType: INT,
            contracts: [
                pre(binop(">=", call("bytes_length", [ident("b")]), lit(4))),
                post(binop(">=", ident("result"), lit(4))),
            ],
            body: [call("bytes_length", [ident("b")])],
        });

        const goodCaller = fnDef({
            name: "good_caller",
            params: [param("x", BYTES)],
            returnType: INT,
            body: [
                ifExpr(
                    binop(">=", call("bytes_length", [ident("x")]), lit(4)),
                    [call("need_header", [ident("x")])],
                    [lit(0)],
                ),
            ],
        });

        const okCk = await check(mkModule([needHeader, goodCaller]));
        expect(okCk.ok).toBe(true);
        expect(okCk.diagnostics).toEqual([]);
        expect(okCk.verdict?.status).toBe("verified");

        const badCaller = fnDef({
            name: "bad_caller",
            params: [],
            returnType: INT,
            body: [call("need_header", [call("bytes_empty", [])])],
        });

        const badCk = await check(mkModule([needHeader, badCaller]));
        expect(badCk.ok).toBe(false);
        expect(badCk.errors.some(e => e.error === "precondition_not_met")).toBe(true);
    });
});

// =============================================================================
// 3. Backward and forward recursive Bytes scanners (total: true + postcondition)
// =============================================================================

describe("Recursive Bytes scanners: termination and postcondition verification", () => {
    it("proves backward Bytes scanner total and verified with 0 skipped contracts", async () => {
        const scanBackward = fnDef({
            name: "scan_backward",
            params: [param("buf", BYTES), param("pos", INT)],
            returnType: INT,
            total: true,
            contracts: [
                pre(binop("and",
                    binop(">=", ident("pos"), lit(-1)),
                    binop("<", ident("pos"), call("bytes_length", [ident("buf")])),
                )),
                post(binop("and",
                    binop(">=", ident("result"), lit(-1)),
                    binop("<", ident("result"), call("bytes_length", [ident("buf")])),
                )),
            ],
            body: [
                ifExpr(
                    binop("<", ident("pos"), lit(0)),
                    [lit(-1)],
                    [
                        letExpr("b", call("bytes_byte_at", [ident("buf"), ident("pos")])),
                        ifExpr(
                            binop("==", ident("b"), lit(80)),
                            [ident("pos")],
                            [call("scan_backward", [ident("buf"), binop("-", ident("pos"), lit(1))])],
                        ),
                    ],
                ),
            ],
        });

        const mod = mkModule([scanBackward]);

        const termRes = verifyTermination(mod);
        expect(termRes.errors).toEqual([]);
        expect(termRes.totalFunctions).toContain("scan_backward");

        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors).toEqual([]);
        expect(syncRes.diagnostics).toEqual([]);

        const ck = await check(mod);
        expect(ck.ok).toBe(true);
        expect(ck.diagnostics).toEqual([]);
        expect(ck.verdict?.status).toBe("verified");
        expect(ck.verdict?.guarantees.totalFunctions).toContain("scan_backward");
    });

    it("proves forward Bytes scanner total (via bytes_length(buf) - pos) and verified with 0 skipped contracts", async () => {
        const scanForward = fnDef({
            name: "scan_forward",
            params: [param("buf", BYTES), param("pos", INT)],
            returnType: INT,
            total: true,
            contracts: [
                pre(binop("and",
                    binop(">=", ident("pos"), lit(0)),
                    binop("<=", ident("pos"), call("bytes_length", [ident("buf")])),
                )),
                post(binop("and",
                    binop(">=", ident("result"), lit(-1)),
                    binop("<", ident("result"), call("bytes_length", [ident("buf")])),
                )),
            ],
            body: [
                ifExpr(
                    binop(">=", ident("pos"), call("bytes_length", [ident("buf")])),
                    [lit(-1)],
                    [
                        letExpr("b", call("bytes_byte_at", [ident("buf"), ident("pos")])),
                        ifExpr(
                            binop("==", ident("b"), lit(80)),
                            [ident("pos")],
                            [call("scan_forward", [ident("buf"), binop("+", ident("pos"), lit(1))])],
                        ),
                    ],
                ),
            ],
        });

        const mod = mkModule([scanForward]);

        const termRes = verifyTermination(mod);
        expect(termRes.errors).toEqual([]);
        expect(termRes.totalFunctions).toContain("scan_forward");

        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors).toEqual([]);
        expect(syncRes.diagnostics).toEqual([]);

        const ck = await check(mod);
        expect(ck.ok).toBe(true);
        expect(ck.diagnostics).toEqual([]);
        expect(ck.verdict?.status).toBe("verified");
        expect(ck.verdict?.guarantees.totalFunctions).toContain("scan_forward");
    });

    it("rejects broken scanner postcondition and non-terminating forward scanner", async () => {
        // Broken base case returns -2 instead of -1
        const badBase = fnDef({
            name: "scan_bad_base",
            params: [param("buf", BYTES), param("pos", INT)],
            returnType: INT,
            total: true,
            contracts: [
                pre(binop("and",
                    binop(">=", ident("pos"), lit(0)),
                    binop("<=", ident("pos"), call("bytes_length", [ident("buf")])),
                )),
                post(binop("and",
                    binop(">=", ident("result"), lit(-1)),
                    binop("<", ident("result"), call("bytes_length", [ident("buf")])),
                )),
            ],
            body: [
                ifExpr(
                    binop(">=", ident("pos"), call("bytes_length", [ident("buf")])),
                    [lit(-2)],
                    [call("scan_bad_base", [ident("buf"), binop("+", ident("pos"), lit(1))])],
                ),
            ],
        });
        const badBaseCk = await check(mkModule([badBase]));
        expect(badBaseCk.ok).toBe(false);
        expect(badBaseCk.errors.some(e => e.error === "contract_failure")).toBe(true);

        // Non-terminating forward scanner (forgets to advance pos)
        const nonTerm = fnDef({
            name: "scan_stuck",
            params: [param("buf", BYTES), param("pos", INT)],
            returnType: INT,
            total: true,
            contracts: [pre(binop(">=", ident("pos"), lit(0)))],
            body: [
                ifExpr(
                    binop(">=", ident("pos"), call("bytes_length", [ident("buf")])),
                    [lit(-1)],
                    [call("scan_stuck", [ident("buf"), ident("pos")])],
                ),
            ],
        });
        const termErr = verifyTermination(mkModule([nonTerm]));
        expect(termErr.errors.some(e => e.error === "termination_not_proven")).toBe(true);
    });
});

// =============================================================================
// 4. RecordDef invariants on Bytes fields
// =============================================================================

describe("RecordDef invariants with Bytes fields", () => {
    const PACKET_REC = () =>
        recordDef(
            "Packet",
            [
                { name: "tag", type: INT },
                { name: "data", type: BYTES },
            ],
            [post(binop(">=", call("bytes_length", [ident("data")]), lit(4)))],
        );

    it("verifies valid Packet construction from guarded param, bytes_append, bytes_slice let, and field copy", async () => {
        const fromGuardedParam = fnDef({
            name: "mk_from_param",
            params: [param("buf", BYTES)],
            returnType: NAMED("Packet"),
            contracts: [
                pre(binop(">=", call("bytes_length", [ident("buf")]), lit(4))),
                post(binop(">=", call("bytes_length", [access(ident("result"), "data")]), lit(4))),
            ],
            body: [recExpr("Packet", [{ name: "tag", value: lit(1) }, { name: "data", value: ident("buf") }])],
        });

        const fromAppend = fnDef({
            name: "mk_from_append",
            params: [param("a", BYTES), param("b", BYTES)],
            returnType: NAMED("Packet"),
            contracts: [
                pre(binop("and",
                    binop(">=", call("bytes_length", [ident("a")]), lit(2)),
                    binop(">=", call("bytes_length", [ident("b")]), lit(2)),
                )),
            ],
            body: [
                letExpr("combined", call("bytes_append", [ident("a"), ident("b")]), BYTES),
                recExpr("Packet", [{ name: "tag", value: lit(2) }, { name: "data", value: ident("combined") }]),
            ],
        });

        const fromSliceLet = fnDef({
            name: "mk_from_slice",
            params: [param("buf", BYTES)],
            returnType: NAMED("Packet"),
            contracts: [pre(binop(">=", call("bytes_length", [ident("buf")]), lit(8)))],
            body: [
                letExpr("hdr", call("bytes_slice", [ident("buf"), lit(0), lit(4)]), BYTES),
                recExpr("Packet", [{ name: "tag", value: lit(3) }, { name: "data", value: ident("hdr") }]),
            ],
        });

        const fromCopy = fnDef({
            name: "retag_packet",
            params: [param("cur", NAMED("Packet")), param("newTag", INT)],
            returnType: NAMED("Packet"),
            contracts: [
                post(binop(">=", call("bytes_length", [access(ident("result"), "data")]), lit(4))),
            ],
            body: [
                recExpr("Packet", [
                    { name: "tag", value: ident("newTag") },
                    { name: "data", value: access(ident("cur"), "data") },
                ]),
            ],
        });

        const mod = mkModule([PACKET_REC(), fromGuardedParam, fromAppend, fromSliceLet, fromCopy]);
        const invErrors = await verifyRecordInvariants(mod);
        expect(invErrors).toEqual([]);

        const ck = await check(mod);
        expect(ck.ok).toBe(true);
        expect(ck.diagnostics).toEqual([]);
        expect(ck.verdict?.status).toBe("verified");
    });

    it("rejects Packet construction with bytes_empty() via record_invariant_violation", async () => {
        const mkBad = fnDef({
            name: "mk_bad_packet",
            params: [],
            returnType: NAMED("Packet"),
            body: [
                recExpr("Packet", [
                    { name: "tag", value: lit(0) },
                    { name: "data", value: call("bytes_empty", []) },
                ], "rec-bad-packet"),
            ],
        });

        const mod = mkModule([PACKET_REC(), mkBad]);
        const invErrors = await verifyRecordInvariants(mod);
        expect(invErrors).toHaveLength(1);
        expect(invErrors[0]!.error).toBe("record_invariant_violation");
        if (invErrors[0]!.error === "record_invariant_violation") {
            expect(invErrors[0]!.nodeId).toBe("rec-bad-packet");
            expect(invErrors[0]!.counterexample["bytes_length(data)"]).toBe("0");
        }

        const ck = await check(mod);
        expect(ck.ok).toBe(false);
        expect(ck.errors.some(e => e.error === "record_invariant_violation")).toBe(true);
    });

    it("assumes RecordDef Bytes invariants on record parameters for bytes_length and bytes_byte_at", async () => {
        const pktLen = fnDef({
            name: "pkt_len",
            params: [param("p", NAMED("Packet"))],
            returnType: INT,
            contracts: [post(binop(">=", ident("result"), lit(4)))],
            body: [call("bytes_length", [access(ident("p"), "data")])],
        });

        const pktFirstByte = fnDef({
            name: "pkt_first_byte",
            params: [param("p", NAMED("Packet"))],
            returnType: INT,
            contracts: [
                post(binop("and", binop(">=", ident("result"), lit(0)), binop("<=", ident("result"), lit(255)))),
            ],
            body: [call("bytes_byte_at", [access(ident("p"), "data"), lit(0)])],
        });

        const mod = mkModule([PACKET_REC(), pktLen, pktFirstByte]);
        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors).toEqual([]);
        expect(syncRes.diagnostics).toEqual([]);

        const ck = await check(mod);
        expect(ck.ok).toBe(true);
        expect(ck.diagnostics).toEqual([]);
        expect(ck.verdict?.status).toBe("verified");
    });
});

// =============================================================================
// 5. Static bytes_byte_at bounds proofs & provenSafeNodes wiring
// =============================================================================

describe("analyzeProvenSafeChecks for bytes_byte_at and provenSafeNodes wiring", () => {
    it("proves guarded bytes_byte_at safe across if-guard, pre, append, slice, from_array, and string_to_bytes", async () => {
        const idIfGuarded = "call-bytes-if-safe";
        const idPreGuarded = "call-bytes-pre-safe";
        const idAppendSafe = "call-bytes-append-safe";
        const idSliceSafe = "call-bytes-slice-safe";
        const idFromArrSafe = "call-bytes-from-arr-safe";
        const idStrBytesSafe = "call-bytes-str-safe";
        const idUnguarded = "call-bytes-unguarded";
        const idOffByOne = "call-bytes-off-by-one";
        const idMissingLower = "call-bytes-missing-lower";
        const idEmptyOob = "call-bytes-empty-oob";
        const idShadowed = "call-bytes-shadowed";

        const fnSafe = fnDef({
            name: "bytes_bounds_cases",
            params: [param("b", BYTES), param("a", BYTES), param("i", INT), param("s", STR)],
            returnType: INT,
            contracts: [
                pre(binop(">", call("bytes_length", [ident("a")]), lit(0))),
            ],
            body: [
                // 1. Guarded by if (i >= 0 && i < bytes_length(b))
                letExpr(
                    "v1",
                    ifExpr(
                        binop("and", binop(">=", ident("i"), lit(0)), binop("<", ident("i"), call("bytes_length", [ident("b")]))),
                        [call("bytes_byte_at", [ident("b"), ident("i")], idIfGuarded)],
                        [lit(-1)],
                    ),
                ),
                // 2. bytes_append(a, b) with pre(bytes_length(a) > 0) -> index 0 always in bounds
                letExpr("joined", call("bytes_append", [ident("a"), ident("b")])),
                letExpr("v2", call("bytes_byte_at", [ident("joined"), lit(0)], idAppendSafe)),
                // 3. bytes_slice(b, 0, 4) with branch guard
                letExpr("sl", call("bytes_slice", [ident("b"), lit(0), lit(4)])),
                letExpr(
                    "v3",
                    ifExpr(
                        binop("and", binop(">=", ident("i"), lit(0)), binop("<", ident("i"), call("bytes_length", [ident("sl")]))),
                        [call("bytes_byte_at", [ident("sl"), ident("i")], idSliceSafe)],
                        [lit(-1)],
                    ),
                ),
                // 4. bytes_from_array([1, 2, 3]) -> index 2 in bounds
                letExpr("fromA", call("bytes_from_array", [arrExpr([lit(1), lit(2), lit(3)])])),
                letExpr("v4", call("bytes_byte_at", [ident("fromA"), lit(2)], idFromArrSafe)),
                // 5. string_to_bytes(s) guarded by bytes_length(sb) > 0
                letExpr("sb", call("string_to_bytes", [ident("s")])),
                letExpr(
                    "v5",
                    ifExpr(
                        binop(">", call("bytes_length", [ident("sb")]), lit(0)),
                        [call("bytes_byte_at", [ident("sb"), lit(0)], idStrBytesSafe)],
                        [lit(-1)],
                    ),
                ),
                // 6. Negative cases (MUST NOT be marked proven safe)
                letExpr("u1", call("bytes_byte_at", [ident("b"), ident("i")], idUnguarded)),
                letExpr(
                    "u2",
                    ifExpr(
                        binop("and", binop(">=", ident("i"), lit(0)), binop("<=", ident("i"), call("bytes_length", [ident("b")]))),
                        [call("bytes_byte_at", [ident("b"), ident("i")], idOffByOne)],
                        [lit(-1)],
                    ),
                ),
                letExpr(
                    "u3",
                    ifExpr(
                        binop("<", ident("i"), call("bytes_length", [ident("b")])),
                        [call("bytes_byte_at", [ident("b"), ident("i")], idMissingLower)],
                        [lit(-1)],
                    ),
                ),
                letExpr("emptyB", call("bytes_empty", [])),
                letExpr("u4", call("bytes_byte_at", [ident("emptyB"), lit(0)], idEmptyOob)),
                // Shadowed i breaks guard
                letExpr(
                    "u5",
                    ifExpr(
                        binop("and", binop(">=", ident("i"), lit(0)), binop("<", ident("i"), call("bytes_length", [ident("b")]))),
                        [
                            letExpr("i", binop("+", ident("i"), lit(1))),
                            call("bytes_byte_at", [ident("b"), ident("i")], idShadowed),
                        ],
                        [lit(-1)],
                    ),
                ),
                binop("+", ident("v1"), binop("+", ident("v2"), binop("+", ident("v3"), binop("+", ident("v4"), binop("+", ident("v5"), binop("+", ident("u1"), binop("+", ident("u2"), binop("+", ident("u3"), binop("+", ident("u4"), ident("u5")))))))))),
            ],
        });

        const fnPreGuarded = fnDef({
            name: "bytes_pre_safe",
            params: [param("b", BYTES), param("i", INT)],
            returnType: INT,
            contracts: [
                pre(binop("and", binop(">=", ident("i"), lit(0)), binop("<", ident("i"), call("bytes_length", [ident("b")])))),
            ],
            body: [call("bytes_byte_at", [ident("b"), ident("i")], idPreGuarded)],
        });

        const mod = mkModule([fnSafe, fnPreGuarded]);
        const report = analyzeProvenSafeChecks(mod);

        expect(report.totalChecked).toBe(11);
        expect(report.provenBytesAtIds.has(idIfGuarded)).toBe(true);
        expect(report.provenBytesAtIds.has(idPreGuarded)).toBe(true);
        expect(report.provenBytesAtIds.has(idAppendSafe)).toBe(true);
        expect(report.provenBytesAtIds.has(idSliceSafe)).toBe(true);
        expect(report.provenBytesAtIds.has(idFromArrSafe)).toBe(true);
        expect(report.provenBytesAtIds.has(idStrBytesSafe)).toBe(true);

        expect(report.provenBytesAtIds.has(idUnguarded)).toBe(false);
        expect(report.provenBytesAtIds.has(idOffByOne)).toBe(false);
        expect(report.provenBytesAtIds.has(idMissingLower)).toBe(false);
        expect(report.provenBytesAtIds.has(idEmptyOob)).toBe(false);
        expect(report.provenBytesAtIds.has(idShadowed)).toBe(false);
        expect(report.provenBytesAtIds.size).toBe(6);

        // Verify check(), checkBrowserFull(), and incrementalCheck() all surface provenBytesAtIds in provenSafeNodes
        const ck = await check(mod);
        expect(ck.ok).toBe(true);
        expect(ck.provenSafeNodes).toBeDefined();
        expect(ck.provenSafeNodes!.has(idIfGuarded)).toBe(true);
        expect(ck.provenSafeNodes!.has(idPreGuarded)).toBe(true);
        expect(ck.provenSafeNodes!.has(idUnguarded)).toBe(false);
        expect(ck.verdict?.guarantees.boundsChecksEliminated).toBe(6);

        const browserRes = checkBrowserFull(mod);
        expect(browserRes.ok).toBe(true);
        if (browserRes.ok) {
            expect(browserRes.provenSafeNodes).toBeDefined();
            expect(browserRes.provenSafeNodes!.has(idIfGuarded)).toBe(true);
            expect(browserRes.provenSafeNodes!.has(idPreGuarded)).toBe(true);
            expect(browserRes.provenSafeNodes!.has(idUnguarded)).toBe(false);
        }

        const incRes = await incrementalCheck(mod, mod);
        expect(incRes.ok).toBe(true);
        expect(incRes.provenSafeNodes).toBeDefined();
        expect(incRes.provenSafeNodes!.has(idIfGuarded)).toBe(true);
        expect(incRes.provenSafeNodes!.has(idPreGuarded)).toBe(true);
        expect(incRes.provenSafeNodes!.has(idUnguarded)).toBe(false);
    });
});

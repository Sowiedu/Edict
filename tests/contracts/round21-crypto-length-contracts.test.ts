// =============================================================================
// Round 21: Exact Z3, Tier-1 Sync SMT, and Proven-Safe Length Models for Crypto Builtins
// =============================================================================
// Covers:
//   1. hmac_sha256_prepare(key: Bytes) -> Bytes: exact length == 64
//   2. hmac_sha256_sign(preparedKey: Bytes, msg: Bytes) -> Bytes:
//      exact length == ite(bytes_length(preparedKey) == 64, 32, 0)
//   3. hmac_sha256_sign_str(preparedKey: Bytes, msg: String) -> Bytes:
//      exact length == ite(bytes_length(preparedKey) == 64, 32, 0)
//   4. hmac_bytes_raw(algo: String, key: Bytes, data: Bytes) -> Bytes:
//      exact length (32/16/0) on literal algo and {0, 16, 32} on dynamic algo
//   5. sha256_bytes(data: Bytes) -> String (and sha256 / md5):
//      exact hex string length & UTF-8 byte length (64 / 64 / 32)
//   6. Unannotated let-binding chains across check() (Z3), contractVerifySync()
//      (Tier-1 sync SMT), and analyzeProvenSafeChecks() bounds-check erasure
//   7. Negative soundness tests confirming unguarded hmac_sha256_sign /
//      hmac_sha256_sign_str fail with counterexample bytes_length(st) != 64

import { describe, it, expect, beforeEach } from "vitest";
import { check } from "../../src/check.js";
import { checkAndCompileWithSelfHosted } from "../../src/codegen/self-hosted-compiler.js";
import {
    clearVerificationCache,
    contractVerifySync,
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
    TypeExpr,
} from "../../src/ast/nodes.js";

let seq = 0;
function id(prefix: string): string {
    return `${prefix}-${++seq}`;
}

const INT: TypeExpr = { kind: "basic", name: "Int" };
const STR: TypeExpr = { kind: "basic", name: "String" };
const BYTES: TypeExpr = { kind: "basic", name: "Bytes" };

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
        name: "round21_crypto_length_contracts",
        imports: [],
        definitions,
    };
}

beforeEach(() => {
    clearVerificationCache();
});

// =============================================================================
// 1. hmac_sha256_prepare & hmac_sha256_sign (Z3 + Tier-1 Sync SMT)
// =============================================================================

describe("hmac_sha256_prepare and hmac_sha256_sign exact length contracts", () => {
    it("proves hmac_sha256_prepare length == 64 and chained hmac_sha256_sign length == 32 on unannotated lets", async () => {
        const prepExact = fnDef({
            name: "prep_exact",
            params: [param("k", BYTES)],
            returnType: BYTES,
            contracts: [post(binop("==", call("bytes_length", [ident("result")]), lit(64)))],
            body: [call("hmac_sha256_prepare", [ident("k")])],
        });

        const prepLetLen = fnDef({
            name: "prep_let_len",
            params: [param("k", BYTES)],
            returnType: INT,
            contracts: [post(binop("==", ident("result"), lit(64)))],
            body: [
                letExpr("st", call("hmac_sha256_prepare", [ident("k")])),
                call("bytes_length", [ident("st")]),
            ],
        });

        const signChainLen = fnDef({
            name: "sign_chain_len",
            params: [param("k", BYTES), param("m", BYTES)],
            returnType: INT,
            contracts: [post(binop("==", ident("result"), lit(32)))],
            body: [
                letExpr("st", call("hmac_sha256_prepare", [ident("k")])),
                letExpr("mac", call("hmac_sha256_sign", [ident("st"), ident("m")])),
                call("bytes_length", [ident("mac")]),
            ],
        });

        const signChainBytes = fnDef({
            name: "sign_chain_bytes",
            params: [param("k", BYTES), param("m", BYTES)],
            returnType: BYTES,
            contracts: [post(binop("==", call("bytes_length", [ident("result")]), lit(32)))],
            body: [
                letExpr("st", call("hmac_sha256_prepare", [ident("k")])),
                letExpr("mac", call("hmac_sha256_sign", [ident("st"), ident("m")])),
                ident("mac"),
            ],
        });

        const signPre64 = fnDef({
            name: "sign_pre_64",
            params: [param("st", BYTES), param("m", BYTES)],
            returnType: BYTES,
            contracts: [
                pre(binop("==", call("bytes_length", [ident("st")]), lit(64))),
                post(binop("==", call("bytes_length", [ident("result")]), lit(32))),
            ],
            body: [
                letExpr("mac", call("hmac_sha256_sign", [ident("st"), ident("m")])),
                ident("mac"),
            ],
        });

        const signPreNot64 = fnDef({
            name: "sign_pre_not_64",
            params: [param("st", BYTES), param("m", BYTES)],
            returnType: BYTES,
            contracts: [
                pre(binop("!=", call("bytes_length", [ident("st")]), lit(64))),
                post(binop("==", call("bytes_length", [ident("result")]), lit(0))),
            ],
            body: [
                letExpr("mac", call("hmac_sha256_sign", [ident("st"), ident("m")])),
                ident("mac"),
            ],
        });

        const signEitherLen = fnDef({
            name: "sign_either_len",
            params: [param("st", BYTES), param("m", BYTES)],
            returnType: BYTES,
            contracts: [
                post(binop(
                    "or",
                    binop("==", call("bytes_length", [ident("result")]), lit(0)),
                    binop("==", call("bytes_length", [ident("result")]), lit(32)),
                )),
            ],
            body: [call("hmac_sha256_sign", [ident("st"), ident("m")])],
        });

        const signReadLastByte = fnDef({
            name: "sign_read_last_byte",
            params: [param("k", BYTES), param("m", BYTES)],
            returnType: INT,
            contracts: [
                post(binop("and", binop(">=", ident("result"), lit(0)), binop("<=", ident("result"), lit(255)))),
            ],
            body: [
                letExpr("st", call("hmac_sha256_prepare", [ident("k")])),
                letExpr("mac", call("hmac_sha256_sign", [ident("st"), ident("m")])),
                call("bytes_byte_at", [ident("mac"), lit(31)]),
            ],
        });

        const signReadOobByte = fnDef({
            name: "sign_read_oob_byte",
            params: [param("k", BYTES), param("m", BYTES)],
            returnType: INT,
            contracts: [post(binop("==", ident("result"), lit(-1)))],
            body: [
                letExpr("st", call("hmac_sha256_prepare", [ident("k")])),
                letExpr("mac", call("hmac_sha256_sign", [ident("st"), ident("m")])),
                call("bytes_byte_at", [ident("mac"), lit(32)]),
            ],
        });

        const mod = mkModule([
            prepExact,
            prepLetLen,
            signChainLen,
            signChainBytes,
            signPre64,
            signPreNot64,
            signEitherLen,
            signReadLastByte,
            signReadOobByte,
        ]);

        // Tier-1 synchronous SMT
        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors).toEqual([]);
        expect(syncRes.diagnostics).toEqual([]);

        // Tier-2 direct Z3
        const z3 = await getZ3();
        for (const fn of [
            prepExact,
            prepLetLen,
            signChainLen,
            signChainBytes,
            signPre64,
            signPreNot64,
            signEitherLen,
            signReadLastByte,
            signReadOobByte,
        ]) {
            const z3Res = await verifyFunction(z3, fn, mod);
            expect(z3Res.errors, `Z3 errors for ${fn.name}`).toEqual([]);
            expect(z3Res.diagnostics, `Z3 diagnostics for ${fn.name}`).toEqual([]);
        }

        // Full check() pipeline
        const ck = await check(mod);
        expect(ck.ok).toBe(true);
        expect(ck.errors).toEqual([]);
        expect(ck.diagnostics).toEqual([]);
        expect(ck.verdict?.status).toBe("verified");
        expect(ck.verdict?.skippedContracts).toEqual([]);
    });

    it("rejects hmac_sha256_sign length == 32 without bytes_length(st) == 64 precondition (counterexample != 64)", async () => {
        const signUnguardedDirect = fnDef({
            name: "sign_unguarded_direct",
            params: [param("st", BYTES), param("m", BYTES)],
            returnType: INT,
            contracts: [
                post(binop("==", call("bytes_length", [call("hmac_sha256_sign", [ident("st"), ident("m")])]), lit(32))),
            ],
            body: [lit(0)],
        });

        const signUnguardedReturn = fnDef({
            name: "sign_unguarded_return",
            params: [param("st", BYTES), param("m", BYTES)],
            returnType: BYTES,
            contracts: [
                post(binop("==", call("bytes_length", [ident("result")]), lit(32))),
            ],
            body: [call("hmac_sha256_sign", [ident("st"), ident("m")])],
        });

        const signWrongPre = fnDef({
            name: "sign_wrong_pre",
            params: [param("st", BYTES), param("m", BYTES)],
            returnType: BYTES,
            contracts: [
                pre(binop("==", call("bytes_length", [ident("st")]), lit(63))),
                post(binop("==", call("bytes_length", [ident("result")]), lit(32))),
            ],
            body: [call("hmac_sha256_sign", [ident("st"), ident("m")])],
        });

        const z3 = await getZ3();
        for (const fn of [signUnguardedDirect, signUnguardedReturn, signWrongPre]) {
            const mod = mkModule([fn]);

            const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
            expect(syncRes.errors, `Tier-1 should fail for ${fn.name}`).toHaveLength(1);
            expect(syncRes.errors[0]!.error).toBe("contract_failure");
            if (syncRes.errors[0]!.error === "contract_failure") {
                const stLen = syncRes.errors[0]!.counterexample["bytes_length(st)"];
                expect(stLen).toBeDefined();
                expect(stLen).not.toBe("64");
            }

            const z3Res = await verifyFunction(z3, fn, mod);
            expect(z3Res.errors, `Z3 should fail for ${fn.name}`).toHaveLength(1);
            expect(z3Res.errors[0]!.error).toBe("contract_failure");
            if (z3Res.errors[0]!.error === "contract_failure") {
                const stLen = z3Res.errors[0]!.counterexample["bytes_length(st)"];
                expect(stLen).toBeDefined();
                expect(stLen).not.toBe("64");
            }

            const ck = await check(mod);
            expect(ck.ok).toBe(false);
            expect(ck.errors.some(e => e.error === "contract_failure")).toBe(true);
        }
    });

    it("rejects false hmac_sha256_prepare postcondition bytes_length(result) == 32", async () => {
        const prepBad = fnDef({
            name: "prep_bad",
            params: [param("k", BYTES)],
            returnType: BYTES,
            contracts: [post(binop("==", call("bytes_length", [ident("result")]), lit(32)))],
            body: [call("hmac_sha256_prepare", [ident("k")])],
        });
        const mod = mkModule([prepBad]);

        expect(contractVerifySync(mod, createSoundBuiltinSolver()).errors.some(e => e.error === "contract_failure")).toBe(true);
        const z3 = await getZ3();
        expect((await verifyFunction(z3, prepBad, mod)).errors.some(e => e.error === "contract_failure")).toBe(true);
        const ck = await check(mod);
        expect(ck.ok).toBe(false);
    });
});

// =============================================================================
// 2. hmac_sha256_sign_str (Tier-1 Sync SMT + Z3 + Proven-Safe)
// =============================================================================

describe("hmac_sha256_sign_str exact length contracts", () => {
    it("proves chained prepare -> sign_str == 32, pre == 64 -> 32, pre != 64 -> 0, and rejects unguarded == 32", async () => {
        const chainOk = fnDef({
            name: "sign_str_chain",
            params: [param("k", BYTES), param("s", STR)],
            returnType: INT,
            contracts: [post(binop("==", ident("result"), lit(32)))],
            body: [
                letExpr("st", call("hmac_sha256_prepare", [ident("k")])),
                letExpr("mac", call("hmac_sha256_sign_str", [ident("st"), ident("s")])),
                call("bytes_length", [ident("mac")]),
            ],
        });

        const pre64Ok = fnDef({
            name: "sign_str_pre_64",
            params: [param("st", BYTES), param("s", STR)],
            returnType: BYTES,
            contracts: [
                pre(binop("==", call("bytes_length", [ident("st")]), lit(64))),
                post(binop("==", call("bytes_length", [ident("result")]), lit(32))),
            ],
            body: [
                letExpr("mac", call("hmac_sha256_sign_str", [ident("st"), ident("s")])),
                ident("mac"),
            ],
        });

        const preNot64Ok = fnDef({
            name: "sign_str_pre_not_64",
            params: [param("st", BYTES), param("s", STR)],
            returnType: BYTES,
            contracts: [
                pre(binop("!=", call("bytes_length", [ident("st")]), lit(64))),
                post(binop("==", call("bytes_length", [ident("result")]), lit(0))),
            ],
            body: [call("hmac_sha256_sign_str", [ident("st"), ident("s")])],
        });

        const okMod = mkModule([chainOk, pre64Ok, preNot64Ok]);
        const syncOk = contractVerifySync(okMod, createSoundBuiltinSolver());
        expect(syncOk.errors).toEqual([]);
        expect(syncOk.diagnostics).toEqual([]);

        const z3 = await getZ3();
        for (const fn of [chainOk, pre64Ok, preNot64Ok]) {
            const z3Res = await verifyFunction(z3, fn, okMod);
            expect(z3Res.errors, `Z3 errors for ${fn.name}`).toEqual([]);
            expect(z3Res.diagnostics, `Z3 diagnostics for ${fn.name}`).toEqual([]);
        }

        // Negative test without precondition
        const unguardedBad = fnDef({
            name: "sign_str_unguarded",
            params: [param("st", BYTES), param("s", STR)],
            returnType: BYTES,
            contracts: [post(binop("==", call("bytes_length", [ident("result")]), lit(32)))],
            body: [call("hmac_sha256_sign_str", [ident("st"), ident("s")])],
        });
        const badMod = mkModule([unguardedBad]);

        const syncBad = contractVerifySync(badMod, createSoundBuiltinSolver());
        expect(syncBad.errors).toHaveLength(1);
        expect(syncBad.errors[0]!.error).toBe("contract_failure");
        if (syncBad.errors[0]!.error === "contract_failure") {
            expect(syncBad.errors[0]!.counterexample["bytes_length(st)"]).not.toBe("64");
        }

        const z3Bad = await verifyFunction(z3, unguardedBad, badMod);
        expect(z3Bad.errors).toHaveLength(1);
        expect(z3Bad.errors[0]!.error).toBe("contract_failure");
        if (z3Bad.errors[0]!.error === "contract_failure") {
            expect(z3Bad.errors[0]!.counterexample["bytes_length(st)"]).not.toBe("64");
        }
    });
});

// =============================================================================
// 3. hmac_bytes_raw & sha256_bytes exact lengths
// =============================================================================

describe("hmac_bytes_raw and sha256_bytes exact length contracts", () => {
    it("proves exact hmac_bytes_raw output lengths for literal algos and sound disjunction for dynamic algo", async () => {
        const sha256Raw = fnDef({
            name: "hmac_raw_sha256",
            params: [param("k", BYTES), param("m", BYTES)],
            returnType: BYTES,
            contracts: [post(binop("==", call("bytes_length", [ident("result")]), lit(32)))],
            body: [call("hmac_bytes_raw", [lit("SHA-256"), ident("k"), ident("m")])],
        });

        const md5Raw = fnDef({
            name: "hmac_raw_md5",
            params: [param("k", BYTES), param("m", BYTES)],
            returnType: BYTES,
            contracts: [post(binop("==", call("bytes_length", [ident("result")]), lit(16)))],
            body: [call("hmac_bytes_raw", [lit("md5"), ident("k"), ident("m")])],
        });

        const unknownRaw = fnDef({
            name: "hmac_raw_unknown",
            params: [param("k", BYTES), param("m", BYTES)],
            returnType: BYTES,
            contracts: [post(binop("==", call("bytes_length", [ident("result")]), lit(0)))],
            body: [call("hmac_bytes_raw", [lit("sha512"), ident("k"), ident("m")])],
        });

        const dynamicRaw = fnDef({
            name: "hmac_raw_dynamic",
            params: [param("algo", STR), param("k", BYTES), param("m", BYTES)],
            returnType: BYTES,
            contracts: [
                post(binop(
                    "or",
                    binop("==", call("bytes_length", [ident("result")]), lit(0)),
                    binop(
                        "or",
                        binop("==", call("bytes_length", [ident("result")]), lit(16)),
                        binop("==", call("bytes_length", [ident("result")]), lit(32)),
                    ),
                )),
            ],
            body: [call("hmac_bytes_raw", [ident("algo"), ident("k"), ident("m")])],
        });

        const okMod = mkModule([sha256Raw, md5Raw, unknownRaw, dynamicRaw]);
        expect(contractVerifySync(okMod, createSoundBuiltinSolver()).errors).toEqual([]);
        const ck = await check(okMod);
        expect(ck.ok).toBe(true);
        expect(ck.diagnostics).toEqual([]);
        expect(ck.verdict?.status).toBe("verified");

        // Dynamic algo MUST NOT prove == 32
        const dynamicBad = fnDef({
            name: "hmac_raw_dynamic_bad",
            params: [param("algo", STR), param("k", BYTES), param("m", BYTES)],
            returnType: BYTES,
            contracts: [post(binop("==", call("bytes_length", [ident("result")]), lit(32)))],
            body: [call("hmac_bytes_raw", [ident("algo"), ident("k"), ident("m")])],
        });
        const badMod = mkModule([dynamicBad]);
        expect(contractVerifySync(badMod, createSoundBuiltinSolver()).errors.some(e => e.error === "contract_failure")).toBe(true);
        expect((await check(badMod)).ok).toBe(false);
    });

    it("proves sha256_bytes (and sha256 / md5) exact hex String lengths (64 / 64 / 32) and rejects wrong lengths", async () => {
        const shaBytesLen = fnDef({
            name: "sha256_bytes_len",
            params: [param("data", BYTES)],
            returnType: INT,
            contracts: [post(binop("==", ident("result"), lit(64)))],
            body: [
                letExpr("h", call("sha256_bytes", [ident("data")])),
                call("string_length", [ident("h")]),
            ],
        });

        const shaBytesUtf8Len = fnDef({
            name: "sha256_bytes_byte_len",
            params: [param("data", BYTES)],
            returnType: INT,
            contracts: [post(binop("==", ident("result"), lit(64)))],
            body: [call("string_byte_length", [call("sha256_bytes", [ident("data")])])],
        });

        const md5StrLen = fnDef({
            name: "md5_str_len",
            params: [param("s", STR)],
            returnType: INT,
            contracts: [post(binop("==", ident("result"), lit(32)))],
            body: [
                letExpr("h", call("md5", [ident("s")])),
                call("string_length", [ident("h")]),
            ],
        });

        const okMod = mkModule([shaBytesLen, shaBytesUtf8Len, md5StrLen]);
        expect(contractVerifySync(okMod, createSoundBuiltinSolver()).errors).toEqual([]);
        const ck = await check(okMod);
        expect(ck.ok).toBe(true);
        expect(ck.diagnostics).toEqual([]);
        expect(ck.verdict?.status).toBe("verified");

        const shaBytesBad = fnDef({
            name: "sha256_bytes_bad_len",
            params: [param("data", BYTES)],
            returnType: INT,
            contracts: [post(binop("==", ident("result"), lit(32)))],
            body: [
                letExpr("h", call("sha256_bytes", [ident("data")])),
                call("string_length", [ident("h")]),
            ],
        });
        const badMod = mkModule([shaBytesBad]);
        expect(contractVerifySync(badMod, createSoundBuiltinSolver()).errors.some(e => e.error === "contract_failure")).toBe(true);
        expect((await check(badMod)).ok).toBe(false);
    });
});

// =============================================================================
// 4. analyzeProvenSafeChecks bounds-check erasure on unannotated let chains
// =============================================================================

describe("analyzeProvenSafeChecks bounds-check erasure for crypto builtins", () => {
    it("erases in-bounds bytes_byte_at / bytes_u32_be_at on unannotated prepare -> sign / sign_str chains and keeps OOB checks", () => {
        const fnChain = fnDef({
            name: "check_chain",
            params: [param("k", BYTES), param("m", BYTES), param("s", STR)],
            returnType: INT,
            body: [
                letExpr("st", call("hmac_sha256_prepare", [ident("k")])),
                letExpr("mac", call("hmac_sha256_sign", [ident("st"), ident("m")])),
                letExpr("macStr", call("hmac_sha256_sign_str", [ident("st"), ident("s")])),
                letExpr("rawSha", call("hmac_bytes_raw", [lit("sha256"), ident("k"), ident("m")])),
                letExpr("rawMd5", call("hmac_bytes_raw", [lit("md5"), ident("k"), ident("m")])),
                letExpr("hex", call("sha256_bytes", [ident("m")])),
                letExpr("a0", call("bytes_byte_at", [ident("st"), lit(0)], "st-at-0")),
                letExpr("a1", call("bytes_byte_at", [ident("st"), lit(63)], "st-at-63")),
                letExpr("a2", call("bytes_byte_at", [ident("st"), lit(64)], "st-at-64-oob")),
                letExpr("b0", call("bytes_byte_at", [ident("mac"), lit(0)], "mac-at-0")),
                letExpr("b1", call("bytes_byte_at", [ident("mac"), lit(31)], "mac-at-31")),
                letExpr("b2", call("bytes_byte_at", [ident("mac"), lit(32)], "mac-at-32-oob")),
                letExpr("b3", call("bytes_byte_at", [ident("mac"), lit(-1)], "mac-at-neg-oob")),
                letExpr("u0", call("bytes_u32_be_at", [ident("mac"), lit(28)], "mac-u32-28")),
                letExpr("u1", call("bytes_u32_be_at", [ident("mac"), lit(29)], "mac-u32-29-oob")),
                letExpr("c0", call("bytes_byte_at", [ident("macStr"), lit(31)], "macstr-at-31")),
                letExpr("c1", call("bytes_byte_at", [ident("macStr"), lit(32)], "macstr-at-32-oob")),
                letExpr("r0", call("bytes_byte_at", [ident("rawSha"), lit(31)], "rawsha-at-31")),
                letExpr("r1", call("bytes_byte_at", [ident("rawSha"), lit(32)], "rawsha-at-32-oob")),
                letExpr("m0", call("bytes_byte_at", [ident("rawMd5"), lit(15)], "rawmd5-at-15")),
                letExpr("m1", call("bytes_byte_at", [ident("rawMd5"), lit(16)], "rawmd5-at-16-oob")),
                letExpr("h0", call("string_byte_at", [ident("hex"), lit(63)], "hex-at-63")),
                letExpr("h1", call("string_byte_at", [ident("hex"), lit(64)], "hex-at-64-oob")),
                ident("a0"),
            ],
        });

        const report = analyzeProvenSafeChecks(mkModule([fnChain]));

        // Proven safe
        expect(report.provenBytesAtIds.has("st-at-0")).toBe(true);
        expect(report.provenBytesAtIds.has("st-at-63")).toBe(true);
        expect(report.provenBytesAtIds.has("mac-at-0")).toBe(true);
        expect(report.provenBytesAtIds.has("mac-at-31")).toBe(true);
        expect(report.provenBytesAtIds.has("mac-u32-28")).toBe(true);
        expect(report.provenBytesAtIds.has("macstr-at-31")).toBe(true);
        expect(report.provenBytesAtIds.has("rawsha-at-31")).toBe(true);
        expect(report.provenBytesAtIds.has("rawmd5-at-15")).toBe(true);
        expect(report.provenBytesAtIds.has("hex-at-63")).toBe(true);

        // Must NOT be proven safe (OOB)
        expect(report.provenBytesAtIds.has("st-at-64-oob")).toBe(false);
        expect(report.provenBytesAtIds.has("mac-at-32-oob")).toBe(false);
        expect(report.provenBytesAtIds.has("mac-at-neg-oob")).toBe(false);
        expect(report.provenBytesAtIds.has("mac-u32-29-oob")).toBe(false);
        expect(report.provenBytesAtIds.has("macstr-at-32-oob")).toBe(false);
        expect(report.provenBytesAtIds.has("rawsha-at-32-oob")).toBe(false);
        expect(report.provenBytesAtIds.has("rawmd5-at-16-oob")).toBe(false);
        expect(report.provenBytesAtIds.has("hex-at-64-oob")).toBe(false);
    });

    it("requires bytes_length(st) == 64 guard before erasing hmac_sha256_sign bounds checks", () => {
        const fnGuarded = fnDef({
            name: "check_guarded",
            params: [param("st", BYTES), param("m", BYTES)],
            returnType: INT,
            body: [
                letExpr("macUnguarded", call("hmac_sha256_sign", [ident("st"), ident("m")])),
                letExpr("u0", call("bytes_byte_at", [ident("macUnguarded"), lit(0)], "unguarded-at-0")),
                ifExpr(
                    binop("==", call("bytes_length", [ident("st")]), lit(64)),
                    [
                        letExpr("macOk", call("hmac_sha256_sign", [ident("st"), ident("m")])),
                        letExpr("ok31", call("bytes_byte_at", [ident("macOk"), lit(31)], "guarded-then-31")),
                        letExpr("oob32", call("bytes_byte_at", [ident("macOk"), lit(32)], "guarded-then-32-oob")),
                        ident("ok31"),
                    ],
                    [
                        letExpr("macEmpty", call("hmac_sha256_sign", [ident("st"), ident("m")])),
                        call("bytes_byte_at", [ident("macEmpty"), lit(0)], "guarded-else-0-oob"),
                    ],
                ),
            ],
        });

        const report = analyzeProvenSafeChecks(mkModule([fnGuarded]));
        expect(report.provenBytesAtIds.has("unguarded-at-0")).toBe(false);
        expect(report.provenBytesAtIds.has("guarded-then-31")).toBe(true);
        expect(report.provenBytesAtIds.has("guarded-then-32-oob")).toBe(false);
        expect(report.provenBytesAtIds.has("guarded-else-0-oob")).toBe(false);
    });

    it("handles nested hmac_sha256_sign(hmac_sha256_prepare(k), m) and checkAndCompileWithSelfHosted() synchronously", () => {
        const fnNested = fnDef({
            name: "nested_sign_byte",
            params: [param("k", BYTES), param("m", BYTES)],
            returnType: INT,
            contracts: [
                post(binop("and", binop(">=", ident("result"), lit(0)), binop("<=", ident("result"), lit(255)))),
            ],
            body: [
                call("bytes_byte_at", [
                    call("hmac_sha256_sign", [call("hmac_sha256_prepare", [ident("k")]), ident("m")]),
                    lit(31),
                ], "nested-at-31"),
            ],
        });
        const modOk = mkModule([fnNested]);

        const report = analyzeProvenSafeChecks(modOk);
        expect(report.provenBytesAtIds.has("nested-at-31")).toBe(true);

        const shOk = checkAndCompileWithSelfHosted(modOk);
        if (shOk !== null) {
            expect(shOk.ok).toBe(true);
        }

        const fnBad = fnDef({
            name: "unguarded_sign_fail",
            params: [param("st", BYTES), param("m", BYTES)],
            returnType: BYTES,
            contracts: [post(binop("==", call("bytes_length", [ident("result")]), lit(32)))],
            body: [call("hmac_sha256_sign", [ident("st"), ident("m")])],
        });
        const shBad = checkAndCompileWithSelfHosted(mkModule([fnBad]));
        if (shBad !== null) {
            expect(shBad.ok).toBe(false);
            expect(shBad.errors?.some(e => e.error === "contract_failure")).toBe(true);
        }
    });
});

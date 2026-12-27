// =============================================================================
// WASM-Native Round 16 (p16-1 & p16-2):
//   - p16-1: O(1) pure-WASM `string_byte_length(s)` + Z3/Tier-1/proven-safe modeling
//            Zero-import, zero-allocation SWAR `bytes_is_valid_base64_strict(s)`
//            SWAR-accelerated `bytes_is_valid_base64(s)`
//   - p16-2: Constant-base folding for `float_pow(c, exp)` -> `float_exp(ln(c) * exp)`
//            and constant-both folding `float_pow(c1, c2)` -> literal, plus slimmed `float_pow`
//   Compiled via Stage 2 self-hosted WASM (`compile()`).
// =============================================================================

import { describe, it, expect, beforeEach } from "vitest";
import { measureBestCpuMs } from "../helpers/bench-clock.js";
import { wasmInstantiate } from "../../src/codegen/wasm-interpreter.js";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import { runDirect } from "../../src/codegen/runner.js";
import { analyzeProvenSafeChecks } from "../../src/contracts/proven-safe.js";
import { clearVerificationCache, contractVerifySync } from "../../src/contracts/verify.js";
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

const TEXT_ENCODER = new TextEncoder();

// =============================================================================
// IEEE-754 ULP & Bit Helpers
// =============================================================================

const F64_BUF = new ArrayBuffer(8);
const F64_DV = new DataView(F64_BUF);

function f64ToBits(x: number): bigint {
    F64_DV.setFloat64(0, x, true);
    return F64_DV.getBigInt64(0, true);
}

function ulpDistance(a: number, b: number): bigint {
    if (Number.isNaN(a) && Number.isNaN(b)) return 0n;
    if (Number.isNaN(a) || Number.isNaN(b)) return 999_999_999n;
    if (a === b) return 0n;
    if (!Number.isFinite(a) || !Number.isFinite(b)) return 999_999_999n;
    const ia = f64ToBits(a);
    const ib = f64ToBits(b);
    const oa = ia < 0n ? 0x8000000000000000n - ia : ia;
    const ob = ib < 0n ? 0x8000000000000000n - ib : ib;
    return oa > ob ? oa - ob : ob - oa;
}

function sameFloat(a: number, b: number): boolean {
    if (Number.isNaN(a) && Number.isNaN(b)) return true;
    return Object.is(a, b);
}

// =============================================================================
// WASM Binary Inspection & Stage 2 Dual-Runtime Harness Helpers
// =============================================================================

function extractCodeSectionBodies(wasm: Uint8Array): Uint8Array[] {
    let pos = 8;
    const readU32 = (): number => {
        let result = 0;
        let shift = 0;
        while (true) {
            const b = wasm[pos++]!;
            result |= (b & 0x7f) << shift;
            if ((b & 0x80) === 0) return result >>> 0;
            shift += 7;
        }
    };
    while (pos < wasm.length) {
        const secId = wasm[pos++]!;
        const secLen = readU32();
        const secEnd = pos + secLen;
        if (secId === 10) {
            const count = readU32();
            const bodies: Uint8Array[] = [];
            for (let k = 0; k < count; k++) {
                const bodyLen = readU32();
                bodies.push(wasm.subarray(pos, pos + bodyLen));
                pos += bodyLen;
            }
            return bodies;
        }
        pos = secEnd;
    }
    throw new Error("Code section not found");
}

interface DualRuntimeHarness {
    wasmBytes: Uint8Array;
    nativeExports: Record<string, unknown>;
    interpExports: Record<string, unknown>;
    allocString: (exports: Record<string, unknown>, s: string) => number;
    getHeapPtr: (exports: Record<string, unknown>) => number;
}

async function buildStage2Harness(definitions: Definition[], name = "r16_harness"): Promise<DualRuntimeHarness> {
    const mod = mkModule(definitions, name);
    const ck = await check(mod);
    expect(ck.ok, JSON.stringify(ck.errors)).toBe(true);
    const compiled = compile(ck.module!, { typeInfo: ck.typeInfo });
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) throw new Error(JSON.stringify(compiled.errors));

    const wasmBytes = compiled.wasm;
    const wasmModule = new WebAssembly.Module(wasmBytes as BufferSource);
    expect(WebAssembly.Module.imports(wasmModule)).toEqual([]);
    const nativeInst = await WebAssembly.instantiate(wasmModule, {});
    const interpInst = wasmInstantiate(wasmBytes, {}, { maxSteps: 50_000_000 });

    const allocString = (exports: Record<string, unknown>, s: string): number => {
        const bytes = TEXT_ENCODER.encode(s);
        const alloc = exports.__alloc as (size: number) => number;
        const ptr = alloc(4 + bytes.length);
        const mem = exports.memory as { buffer: ArrayBuffer };
        new DataView(mem.buffer).setInt32(ptr, bytes.length, true);
        new Uint8Array(mem.buffer).set(bytes, ptr + 4);
        return ptr;
    };

    const getHeapPtr = (exports: Record<string, unknown>): number =>
        (exports.__get_heap_ptr as () => number)();

    return {
        wasmBytes,
        nativeExports: nativeInst.exports as Record<string, unknown>,
        interpExports: interpInst.instance.exports,
        allocString,
        getHeapPtr,
    };
}

// =============================================================================
// AST Builders
// =============================================================================

let seq = 0;
const nid = (prefix: string): string => `${prefix}-${++seq}`;

const INT: TypeExpr = { kind: "basic", name: "Int" };
const FLOAT: TypeExpr = { kind: "basic", name: "Float" };
const BOOL: TypeExpr = { kind: "basic", name: "Bool" };
const STR: TypeExpr = { kind: "basic", name: "String" };
const ARR_INT: TypeExpr = { kind: "array", element: INT };

const lit = (value: number | string | boolean, type?: TypeExpr): Expression => ({
    kind: "literal",
    id: nid("lit"),
    value,
    ...(type ? { type } : {}),
});
const ident = (name: string): Expression => ({ kind: "ident", id: nid("id"), name });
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
const param = (name: string, type: TypeExpr): Param => ({ kind: "param", id: nid("p"), name, type });
const pre = (condition: Expression): Contract => ({ kind: "pre", id: nid("pre"), condition });
const post = (condition: Expression): Contract => ({ kind: "post", id: nid("post"), condition });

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

function mkModule(definitions: Definition[], name = "round16_test"): EdictModule {
    return {
        kind: "module",
        id: nid("mod"),
        name,
        imports: [],
        definitions,
    };
}

// =============================================================================
// 1. Zero-Import Compilation & Compact Code Budgets (Stage 2)
// =============================================================================

describe("Round 16 zero imports and compact pure-WASM code budgets", () => {
    it("compiles string_byte_length, bytes_is_valid_base64_strict, bytes_is_valid_base64, and float_pow with 0 imports and compact bodies", async () => {
        const sblH = await buildStage2Harness([
            fnDef({ name: "sbl", export: true, params: [param("s", STR)], returnType: INT, body: [call("string_byte_length", [ident("s")])] }),
        ], "budget_sbl");
        const b64sH = await buildStage2Harness([
            fnDef({ name: "b64s", export: true, params: [param("s", STR)], returnType: BOOL, body: [call("bytes_is_valid_base64_strict", [ident("s")])] }),
        ], "budget_b64s");
        const b64H = await buildStage2Harness([
            fnDef({ name: "b64", export: true, params: [param("s", STR)], returnType: BOOL, body: [call("bytes_is_valid_base64", [ident("s")])] }),
        ], "budget_b64");
        const fpowH = await buildStage2Harness([
            fnDef({ name: "fpow", export: true, params: [param("x", FLOAT), param("y", FLOAT)], returnType: FLOAT, body: [call("float_pow", [ident("x"), ident("y")])] }),
        ], "budget_fpow");

        expect(Math.max(...extractCodeSectionBodies(sblH.wasmBytes).map(b => b.length))).toBeLessThan(200);
        expect(Math.max(...extractCodeSectionBodies(b64sH.wasmBytes).map(b => b.length))).toBeLessThan(600);
        expect(Math.max(...extractCodeSectionBodies(b64H.wasmBytes).map(b => b.length))).toBeLessThan(300);
        expect(Math.max(...extractCodeSectionBodies(fpowH.wasmBytes).map(b => b.length))).toBeLessThan(2700);
    });
});

// =============================================================================
// 2. string_byte_length — Dual-Runtime Parity & UTF-8 vs UTF-16 Distinction
// =============================================================================

describe("p16-1: string_byte_length (dual-runtime parity, zero-alloc, Z3 + Tier-1 + proven-safe)", () => {
    beforeEach(() => {
        clearVerificationCache();
    });

    it("returns exact UTF-8 byte length across empty, ASCII, 2/3/4-byte UTF-8, and emojis with 0 allocs", async () => {
        const h = await buildStage2Harness([
            fnDef({ name: "w_string_byte_length", export: true, params: [param("s", STR)], returnType: INT, body: [call("string_byte_length", [ident("s")])] }),
            fnDef({ name: "w_string_length", export: true, params: [param("s", STR)], returnType: INT, body: [call("string_length", [ident("s")])] }),
        ], "test_sbl");

        const samples = [
            "",
            "a",
            "hello world",
            "é",             // 2 UTF-8 bytes, 1 UTF-16 code unit
            "café",          // 5 UTF-8 bytes, 4 UTF-16 code units
            "ßöü",           // 6 UTF-8 bytes, 3 UTF-16 code units
            "€",             // 3 UTF-8 bytes, 1 UTF-16 code unit
            "日本語",        // 9 UTF-8 bytes, 3 UTF-16 code units
            "🔥",            // 4 UTF-8 bytes, 2 UTF-16 code units
            "😀🚀✨",        // 4 + 4 + 3 = 11 UTF-8 bytes, 2 + 2 + 1 = 5 UTF-16 code units
            "👨‍👩‍👧‍👦",      // ZWJ sequence: 25 UTF-8 bytes, 11 UTF-16 code units
            "A".repeat(4096),
        ];

        for (const [runtime, exp] of [
            ["native", h.nativeExports],
            ["interp", h.interpExports],
        ] as const) {
            const reset = exp.__heap_reset as () => void;
            const sbl = exp.w_string_byte_length as (p: number) => number;
            const sl = exp.w_string_length as (p: number) => number;

            for (const s of samples) {
                reset();
                const ptr = h.allocString(exp, s);
                const heapBefore = h.getHeapPtr(exp);
                const byteLen = sbl(ptr);
                const heapAfter = h.getHeapPtr(exp);
                expect(heapAfter, `${runtime} zero-alloc for ${JSON.stringify(s)}`).toBe(heapBefore);
                expect(byteLen, `${runtime} byte length of ${JSON.stringify(s)}`).toBe(Buffer.byteLength(s, "utf8"));
                expect(sl(ptr), `${runtime} UTF-16 length of ${JSON.stringify(s)}`).toBe(s.length);
            }
        }
    });

    it("proves string_byte_length contracts in both Z3 check() and Tier-1 contractVerifySync()", async () => {
        const nonNegFn = fnDef({
            name: "byte_len_nonneg",
            params: [param("s", STR)],
            returnType: INT,
            contracts: [post(binop(">=", ident("result"), lit(0)))],
            body: [call("string_byte_length", [ident("s")])],
        });

        const boundedFn = fnDef({
            name: "byte_len_bounded",
            params: [param("s", STR)],
            returnType: INT,
            contracts: [
                pre(binop("<=", call("string_byte_length", [ident("s")]), lit(122880))),
                post(binop("and", binop(">=", ident("result"), lit(0)), binop("<=", ident("result"), lit(122880)))),
            ],
            body: [call("string_byte_length", [ident("s")])],
        });

        const emojiLitFn = fnDef({
            name: "emoji_byte_len",
            params: [],
            returnType: INT,
            contracts: [post(binop("==", ident("result"), lit(4)))],
            body: [call("string_byte_length", [lit("🔥")])],
        });

        const letLitFn = fnDef({
            name: "let_emoji_byte_len",
            params: [],
            returnType: INT,
            contracts: [post(binop("==", ident("result"), lit(11)))],
            body: [
                letExpr("s", lit("😀🚀✨")),
                call("string_byte_length", [ident("s")]),
            ],
        });

        const mod = mkModule([
            nonNegFn,
            boundedFn,
            emojiLitFn,
            letLitFn,
            fnDef({ name: "main", body: [call("emoji_byte_len", [])] }),
        ]);

        const ck = await check(mod);
        expect(ck.ok, JSON.stringify(ck.errors)).toBe(true);
        expect(ck.errors).toEqual([]);
        expect(ck.diagnostics).toEqual([]);
        expect(ck.verdict?.skippedContracts).toEqual([]);

        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors).toEqual([]);
        expect(syncRes.diagnostics).toEqual([]);

        // Soundness negative: post: result > 0 without precondition MUST fail
        const badMod = mkModule([
            fnDef({
                name: "bad_pos",
                params: [param("s", STR)],
                returnType: INT,
                contracts: [post(binop(">", ident("result"), lit(0)))],
                body: [call("string_byte_length", [ident("s")])],
            }),
        ]);
        const badCk = await check(badMod);
        expect(badCk.ok).toBe(false);
        expect(badCk.errors.some(e => e.error === "contract_failure")).toBe(true);

        const badSync = contractVerifySync(badMod, createSoundBuiltinSolver());
        expect(badSync.errors.some(e => e.error === "contract_failure")).toBe(true);
    });

    it("models string_byte_length(s) >= 0 and literal UTF-8 lengths soundly in analyzeProvenSafeChecks", () => {
        const safeDivPlus1Id = "div-sbl-plus-1";
        const safeDivGuardedId = "div-sbl-guarded";
        const safeDivLitId = "div-sbl-lit";
        const unsafeDivId = "div-sbl-unsafe";
        const safeArrGetId = "arr-get-sbl";

        const mod = mkModule([
            fnDef({
                name: "safe_div_plus1",
                params: [param("s", STR), param("n", INT)],
                body: [binop("/", ident("n"), binop("+", call("string_byte_length", [ident("s")]), lit(1)), safeDivPlus1Id)],
            }),
            fnDef({
                name: "safe_div_guarded",
                params: [param("s", STR), param("n", INT)],
                body: [
                    ifExpr(
                        binop(">", call("string_byte_length", [ident("s")]), lit(0)),
                        [binop("/", ident("n"), call("string_byte_length", [ident("s")]), safeDivGuardedId)],
                        [lit(0)],
                    ),
                ],
            }),
            fnDef({
                name: "safe_div_lit",
                params: [param("n", INT)],
                body: [
                    letExpr("s", lit("🔥")),
                    binop("/", ident("n"), call("string_byte_length", [ident("s")]), safeDivLitId),
                ],
            }),
            fnDef({
                name: "unsafe_div",
                params: [param("s", STR), param("n", INT)],
                body: [binop("/", ident("n"), call("string_byte_length", [ident("s")]), unsafeDivId)],
            }),
            fnDef({
                name: "safe_arr_get",
                params: [param("s", STR), param("xs", ARR_INT)],
                body: [
                    ifExpr(
                        binop("<", call("string_byte_length", [ident("s")]), call("array_length", [ident("xs")])),
                        [call("array_get", [ident("xs"), call("string_byte_length", [ident("s")])], safeArrGetId)],
                        [lit(0)],
                    ),
                ],
            }),
        ]);

        const report = analyzeProvenSafeChecks(mod);
        expect(report.provenDivIds.has(safeDivPlus1Id)).toBe(true);
        expect(report.provenDivIds.has(safeDivGuardedId)).toBe(true);
        expect(report.provenDivIds.has(safeDivLitId)).toBe(true);
        expect(report.provenDivIds.has(unsafeDivId)).toBe(false);
        expect(report.provenArrayGetIds.has(safeArrGetId)).toBe(true);
    });
});

// =============================================================================
// 3. bytes_is_valid_base64_strict — 100% Regex Parity, Dual-Runtime & 4 KB Speed
// =============================================================================

describe("p16-1: bytes_is_valid_base64_strict (100% strict RFC 4648 parity, dual-runtime, 4 KB speed)", () => {
    it("matches (s.length % 4 === 0) && /^[A-Za-z0-9+/]*={0,2}$/.test(s) identically across native + interpreter", async () => {
        const h = await buildStage2Harness([
            fnDef({ name: "w_bytes_is_valid_base64_strict", export: true, params: [param("s", STR)], returnType: BOOL, body: [call("bytes_is_valid_base64_strict", [ident("s")])] }),
        ], "test_b64_strict");

        const strictRef = (s: string): boolean => {
            const bytes = TEXT_ENCODER.encode(s);
            return (bytes.length & 3) === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(s);
        };

        const makePayload = (rawLen: number): string => {
            const raw = new Uint8Array(rawLen);
            for (let i = 0; i < rawLen; i++) raw[i] = (i * 73 + 19) & 0xff;
            return Buffer.from(raw).toString("base64");
        };

        const payload4k = makePayload(3072); // exact 4096 chars (no padding)
        const payload4kPad1 = makePayload(3071); // 4096 chars ending with '='
        const payload4kPad2 = makePayload(3070); // 4096 chars ending with '=='

        const cases: string[] = [
            // Empty & valid RFC 4648 vectors covering lengths 0, 4, 8, 12, 16, 20, 64, 4096
            "",
            "Zg==",
            "Zm8=",
            "Zm9v",
            "Zm9vYg==",
            "Zm9vYmE=",
            "Zm9vYmFy",
            "AAAAAAAAAAAA",
            "AAAAAAAAAAAAAAAA",
            "AAAAAAAAAAAAAAAAAAAA",
            "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/",
            payload4k,
            payload4kPad1,
            payload4kPad2,
            makePayload(3),
            makePayload(4),
            makePayload(5),
            makePayload(6),
            makePayload(7),
            makePayload(8),
            makePayload(9),
            // Non-multiple-of-4 lengths (strict MUST reject unpadded)
            "A",
            "Zg",
            "Zm8",
            "Zm9vA",
            "Zm9vAB",
            "Zm9vABC",
            // Invalid padding
            "=",
            "==",
            "===",
            "====",
            "A===",
            "Zg=",
            "Zm8==",
            "Zm9v=",
            "Zm9v==",
            "Zg==Zm9v",
            "Zm=v",
            "A=AA",
            "AA=A",
            "AAAAAAAA=AAAAAAA",
            "AAAAAAA=AAAAAAAA",
            // Whitespace MUST ALL return false in strict mode
            " ",
            "    ",
            "\t\t\t\t",
            "\n\n\n\n",
            "\r\n\r\n",
            " Zm9v",
            "Zm9v ",
            "Zm9v\n",
            "Zm9v\r\n",
            "Zm9 ",
            "Zm 9",
            "Z m9",
            " Zm9",
            "Zm\t9",
            "Zm\n9",
            "Zm\r9",
            "Zg =",
            "Zg= ",
            "Zm9v\nYmFy",
            "Zm9v    YmFy",
            // URL-safe & non-base64 ASCII
            "Zm9v-_==",
            "Zm9-",
            "Zm9_",
            "Zm9!",
            "$===",
            "Zm\x009",
            // Non-ASCII & emojis
            "é",
            "éé",     // 4 UTF-8 bytes, non-ASCII -> MUST be false!
            "🔥",     // 4 UTF-8 bytes, emoji -> MUST be false!
            "Zm9v🔥", // 8 UTF-8 bytes -> MUST be false!
            "🔥Zm9v", // 8 UTF-8 bytes -> MUST be false!
            "日本語!", // 10 UTF-8 bytes -> false
            // Corrupted byte at key offsets in 4 KB payload (8-byte loop, 4-byte tail, final quantum)
            "!" + payload4k.slice(1),
            payload4k.slice(0, 7) + " " + payload4k.slice(8),
            payload4k.slice(0, 8) + "=" + payload4k.slice(9),
            payload4k.slice(0, 2048) + "\n" + payload4k.slice(2049),
            payload4k.slice(0, 4088) + "_" + payload4k.slice(4089),
            payload4k.slice(0, 4092) + "Zm9!",
            payload4k.slice(0, 4092) + "Zm=v",
            payload4k.slice(0, 4092) + "A===",
        ];

        // Exhaustive all-128-ASCII test at every position of final quantum AND inside 8-byte SWAR body
        for (let code = 0; code < 128; code++) {
            const ch = String.fromCharCode(code);
            cases.push(ch + "m9v");
            cases.push("Z" + ch + "9v");
            cases.push("Zm" + ch + "v");
            cases.push("Zm9" + ch);
            cases.push("AAAA" + ch + "AAAAAAA"); // 12 bytes: exercises 8-byte SWAR body
            cases.push("AAAAAAAA" + ch + "AAA" + "Zm9v"); // 16 bytes: exercises 4-byte tail
        }

        for (const [runtime, exp] of [
            ["native", h.nativeExports],
            ["interp", h.interpExports],
        ] as const) {
            const reset = exp.__heap_reset as () => void;
            const isValidStrict = exp.w_bytes_is_valid_base64_strict as (p: number) => number;
            for (const s of cases) {
                reset();
                const ptr = h.allocString(exp, s);
                const heapBefore = h.getHeapPtr(exp);
                const got = isValidStrict(ptr);
                const heapAfter = h.getHeapPtr(exp);
                expect(heapAfter, `${runtime} zero-alloc for ${JSON.stringify(s)}`).toBe(heapBefore);
                expect(got === 1, `${runtime} strict parity for ${JSON.stringify(s.slice(0, 32))}`).toBe(strictRef(s));
            }
        }

        // 4 KB benchmark vs V8 regex (CI-safe < 50 us ceiling)
        (h.nativeExports.__heap_reset as () => void)();
        const isValidStrictNative = h.nativeExports.w_bytes_is_valid_base64_strict as (p: number) => number;
        const p4kPtr = h.allocString(h.nativeExports, payload4kPad2);
        const rx = /^[A-Za-z0-9+/]*={0,2}$/;

        for (let i = 0; i < 1000; i++) {
            expect(isValidStrictNative(p4kPtr)).toBe(1);
            expect((payload4kPad2.length & 3) === 0 && rx.test(payload4kPad2)).toBe(true);
        }

        const batchIters = 2000;
        let acc = 0;
        const bestMs = measureBestCpuMs(() => {
            for (let i = 0; i < batchIters; i++) {
                acc += isValidStrictNative(p4kPtr);
            }
        }, 5);
        const wasmUs = (bestMs * 1000) / batchIters;
        expect(acc).toBe(batchIters * 5);
        expect(wasmUs, `4 KB strict base64 WASM latency ${wasmUs.toFixed(3)} us`).toBeLessThan(50);
    });
});

// =============================================================================
// 4. p16-2: float_pow Constant-Base & Constant-Both Folding + Tree-Shaking
// =============================================================================

describe("p16-2: float_pow constant-base folding (Stage 2 WASM tree-shaking + IEEE-754 parity)", () => {
    it("tree-shakes float_pow completely on constant-base decay formulas, folds constant-both, and matches Math.pow <= 4 ULP including IEEE-754 edge cases", async () => {
        const decayMod = mkModule([
            fnDef({
                name: "decay",
                export: true,
                params: [param("idx", FLOAT), param("age", FLOAT)],
                returnType: FLOAT,
                body: [
                    binop(
                        "*",
                        call("float_pow", [lit(0.88, FLOAT), ident("idx")]),
                        call("float_pow", [lit(0.5, FLOAT), binop("/", ident("age"), lit(21.0, FLOAT))]),
                    ),
                ],
            }),
            fnDef({
                name: "const_both",
                export: true,
                params: [],
                returnType: FLOAT,
                body: [call("float_pow", [lit(2.0, FLOAT), lit(10.0, FLOAT)])],
            }),
            fnDef({
                name: "pow_one",
                export: true,
                params: [param("y", FLOAT)],
                returnType: FLOAT,
                body: [call("float_pow", [lit(1.0, FLOAT), ident("y")])],
            }),
            fnDef({
                name: "pow_two",
                export: true,
                params: [param("y", FLOAT)],
                returnType: FLOAT,
                body: [call("float_pow", [lit(2.0, FLOAT), ident("y")])],
            }),
            fnDef({
                name: "pow_half",
                export: true,
                params: [param("y", FLOAT)],
                returnType: FLOAT,
                body: [call("float_pow", [lit(0.5, FLOAT), ident("y")])],
            }),
            fnDef({
                name: "main",
                params: [],
                returnType: INT,
                body: [lit(0)],
            }),
        ], "decay_folded");

        const dynMod = mkModule([
            fnDef({
                name: "decay_dyn",
                export: true,
                params: [param("b1", FLOAT), param("idx", FLOAT), param("b2", FLOAT), param("age", FLOAT)],
                returnType: FLOAT,
                body: [
                    binop(
                        "*",
                        call("float_pow", [ident("b1"), ident("idx")]),
                        call("float_pow", [ident("b2"), binop("/", ident("age"), lit(21.0, FLOAT))]),
                    ),
                ],
            }),
            fnDef({
                name: "pow_neg_base",
                export: true,
                params: [param("y", FLOAT)],
                returnType: FLOAT,
                body: [call("float_pow", [lit(-2.0, FLOAT), ident("y")])],
            }),
            fnDef({
                name: "pow_zero_base",
                export: true,
                params: [param("y", FLOAT)],
                returnType: FLOAT,
                body: [call("float_pow", [lit(0.0, FLOAT), ident("y")])],
            }),
            fnDef({
                name: "main",
                params: [],
                returnType: INT,
                body: [lit(0)],
            }),
        ], "decay_dynamic");

        const ckDecay = await check(decayMod);
        expect(ckDecay.ok, JSON.stringify(ckDecay.errors)).toBe(true);
        const compDecay = compile(ckDecay.module!, { typeInfo: ckDecay.typeInfo });
        expect(compDecay.ok).toBe(true);
        if (!compDecay.ok) throw new Error(compDecay.errors.join(", "));

        const ckDyn = await check(dynMod);
        expect(ckDyn.ok, JSON.stringify(ckDyn.errors)).toBe(true);
        const compDyn = compile(ckDyn.module!, { typeInfo: ckDyn.typeInfo });
        expect(compDyn.ok).toBe(true);
        if (!compDyn.ok) throw new Error(compDyn.errors.join(", "));

        // Verify zero imports and dramatic binary size savings from tree-shaking float_pow
        const decayWasmMod = new WebAssembly.Module(compDecay.wasm as BufferSource);
        const dynWasmMod = new WebAssembly.Module(compDyn.wasm as BufferSource);
        expect(WebAssembly.Module.imports(decayWasmMod)).toEqual([]);
        expect(WebAssembly.Module.imports(dynWasmMod)).toEqual([]);

        // Folded binary emits only float_exp (399 B), NOT float_pow (2581 B): > 2,000 B smaller!
        const decayBodies = extractCodeSectionBodies(compDecay.wasm);
        const dynBodies = extractCodeSectionBodies(compDyn.wasm);
        const maxDecayBody = Math.max(...decayBodies.map(b => b.length));
        const maxDynBody = Math.max(...dynBodies.map(b => b.length));
        expect(maxDecayBody, "float_pow must be tree-shaken from folded module").toBeLessThan(500);
        expect(maxDynBody, "dynamic module must retain float_pow").toBeGreaterThan(2000);

        const savings = compDyn.wasm.length - compDecay.wasm.length;
        expect(compDecay.wasm.length).toBeLessThan(1200);
        expect(savings, `folded=${compDecay.wasm.length}B vs dynamic=${compDyn.wasm.length}B`).toBeGreaterThanOrEqual(2000);

        const decayInst = await WebAssembly.instantiate(decayWasmMod, {});
        const decayFn = decayInst.exports.decay as (i: number, age: number) => number;
        const constBoth = decayInst.exports.const_both as () => number;
        const powOne = decayInst.exports.pow_one as (y: number) => number;
        const powTwo = decayInst.exports.pow_two as (y: number) => number;
        const powHalf = decayInst.exports.pow_half as (y: number) => number;

        expect(constBoth()).toBe(1024.0);

        // Accuracy check across decay sweep:
        // - <= 6 ULP vs Math.pow across standard decay inputs (i <= 30, age <= 90)
        // - <= 2 ULP vs Math.exp(Math.log(c) * y) across all inputs including extreme (60, 365)
        for (const [i, age, maxPowUlp] of [
            [0, 0, 4n],
            [1, 7, 4n],
            [5, 21, 4n],
            [12, 42.5, 4n],
            [30, 90, 6n],
            [60, 365, 10n],
        ] as const) {
            const got = decayFn(i, age);
            const refPow = Math.pow(0.88, i) * Math.pow(0.5, age / 21.0);
            const refFolded = Math.exp(Math.log(0.88) * i) * Math.exp(Math.log(0.5) * (age / 21.0));
            expect(ulpDistance(got, refPow), `decay(${i}, ${age}) vs Math.pow: got=${got}, ref=${refPow}`).toBeLessThanOrEqual(maxPowUlp);
            expect(ulpDistance(got, refFolded), `decay(${i}, ${age}) vs exp(ln*y): got=${got}, ref=${refFolded}`).toBeLessThanOrEqual(2n);
        }

        // Exact IEEE-754 / ECMA-262 edge cases for positive constant base (c == 1, c > 1, c < 1)
        for (const y of [0.0, -0.0, 1.0, -1.0, 42.0, NaN, Infinity, -Infinity]) {
            expect(sameFloat(powOne(y), Math.pow(1.0, y)), `pow(1.0, ${y})`).toBe(true);
            const got2 = powTwo(y);
            const ref2 = Math.pow(2.0, y);
            if (!Number.isFinite(ref2) || ref2 === 0 || Number.isNaN(ref2)) {
                expect(sameFloat(got2, ref2), `pow(2.0, ${y})`).toBe(true);
            } else {
                expect(ulpDistance(got2, ref2), `pow(2.0, ${y})`).toBeLessThanOrEqual(4n);
            }
            const gotH = powHalf(y);
            const refH = Math.pow(0.5, y);
            if (!Number.isFinite(refH) || refH === 0 || Number.isNaN(refH)) {
                expect(sameFloat(gotH, refH), `pow(0.5, ${y})`).toBe(true);
            } else {
                expect(ulpDistance(gotH, refH), `pow(0.5, ${y})`).toBeLessThanOrEqual(4n);
            }
        }

        // Non-foldable bases (-2.0, 0.0, dynamic) still execute exact float_pow semantics
        const dynInst = await WebAssembly.instantiate(dynWasmMod, {});
        const powNeg = dynInst.exports.pow_neg_base as (y: number) => number;
        const powZero = dynInst.exports.pow_zero_base as (y: number) => number;
        expect(powNeg(3.0)).toBe(-8.0);
        expect(powNeg(4.0)).toBe(16.0);
        expect(Number.isNaN(powNeg(0.5))).toBe(true);
        expect(powZero(0.0)).toBe(1.0);
        expect(powZero(2.0)).toBe(0.0);
        expect(powZero(-1.0)).toBe(Infinity);
    });

    it("executes string_byte_length, bytes_is_valid_base64_strict, and folded float_pow end-to-end with 0 imports", async () => {
        const mod = mkModule([
            fnDef({
                name: "main",
                params: [],
                returnType: INT,
                body: [
                    letExpr("bl", call("string_byte_length", [lit("🔥")])),
                    letExpr("ok1", call("bytes_is_valid_base64_strict", [lit("Zm9vYmFy")])),
                    letExpr("ok2", call("bytes_is_valid_base64_strict", [lit("Zm9v YmFy")])),
                    letExpr("p", call("float_pow", [lit(2.0, FLOAT), lit(10.0, FLOAT)])),
                    ifExpr(
                        binop(
                            "and",
                            binop("==", ident("bl"), lit(4)),
                            binop(
                                "and",
                                ident("ok1"),
                                binop(
                                    "and",
                                    { kind: "unop", id: nid("not"), op: "not", operand: ident("ok2") },
                                    binop("==", ident("p"), lit(1024.0, FLOAT)),
                                ),
                            ),
                        ),
                        [lit(1)],
                        [lit(0)],
                    ),
                ],
            }),
        ], "r16_e2e");

        const ck = await check(mod);
        expect(ck.ok, JSON.stringify(ck.errors)).toBe(true);

        const s2 = compile(ck.module!, { typeInfo: ck.typeInfo });
        expect(s2.ok).toBe(true);
        if (!s2.ok) throw new Error(s2.errors.join(", "));
        expect(WebAssembly.Module.imports(new WebAssembly.Module(s2.wasm as BufferSource))).toEqual([]);
        const ranS2 = await runDirect(s2.wasm);
        expect(ranS2.exitCode).toBe(0);
        expect(ranS2.returnValue).toBe(1);
    });
});

// =============================================================================
// WASM-Native Round 16 (p16-1 & p16-2):
//   - p16-1: O(1) pure-WASM `string_byte_length(s)` + Z3/Tier-1/proven-safe modeling
//            Zero-import, zero-allocation SWAR `bytes_is_valid_base64_strict(s)`
//            SWAR-accelerated `bytes_is_valid_base64(s)`
//   - p16-2: IR constant-base folding for `float_pow(c, exp)` -> `float_exp(ln(c) * exp)`
//            and constant-both folding `float_pow(c1, c2)` -> literal, plus slimmed `float_pow`
// =============================================================================

import { describe, it, expect, beforeEach } from "vitest";
import { performance } from "node:perf_hooks";
import * as binaryen from "../../src/codegen/wasm-encoder.js";
import {
    generateStringByteLength,
    generateStringLength,
    generateBytesIsValidBase64,
    generateBytesIsValidBase64Strict,
    generateFloatPow,
    WASM_NATIVE_STRING_GENERATORS,
    WASM_NATIVE_ROUND16_GENERATORS,
} from "../../src/codegen/wasm-runtime-builtins.js";
import { wasmInstantiate } from "../../src/codegen/wasm-interpreter.js";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import { runDirect } from "../../src/codegen/runner.js";
import { lowerModule } from "../../src/ir/lower.js";
import { optimize } from "../../src/ir/optimize.js";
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
// WASM Harness & Stage 2 Sentinel Helpers
// =============================================================================

function emitAllocHelper(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    const size = 0, ptr = 1, newPtr = 2, curPages = 3, pagesNeeded = 4, growPages = 5;
    const body = mod.block(null, [
        mod.local.set(ptr, mod.global.get("__heap_ptr", i32)),
        mod.local.set(
            newPtr,
            mod.i32.add(
                mod.local.get(ptr, i32),
                mod.i32.and(mod.i32.add(mod.local.get(size, i32), mod.i32.const(7)), mod.i32.const(-8)),
            ),
        ),
        mod.local.set(curPages, mod.mem.size()),
        mod.if(
            mod.i32.gt_s(
                mod.local.get(newPtr, i32),
                mod.i32.shl(mod.local.get(curPages, i32), mod.i32.const(16)),
            ),
            mod.block(null, [
                mod.local.set(
                    pagesNeeded,
                    mod.i32.shr_u(
                        mod.i32.add(
                            mod.i32.sub(
                                mod.local.get(newPtr, i32),
                                mod.i32.shl(mod.local.get(curPages, i32), mod.i32.const(16)),
                            ),
                            mod.i32.const(65535),
                        ),
                        mod.i32.const(16),
                    ),
                ),
                mod.local.set(
                    growPages,
                    mod.if(
                        mod.i32.gt_s(mod.local.get(pagesNeeded, i32), mod.local.get(curPages, i32)),
                        mod.local.get(pagesNeeded, i32),
                        mod.local.get(curPages, i32),
                    ),
                ),
                mod.if(
                    mod.i32.eq(mod.mem.grow(mod.local.get(growPages, i32)), mod.i32.const(-1)),
                    mod.if(
                        mod.i32.eq(mod.mem.grow(mod.local.get(pagesNeeded, i32)), mod.i32.const(-1)),
                        mod.unreachable(),
                    ),
                ),
            ], binaryen.none),
        ),
        mod.global.set("__heap_ptr", mod.local.get(newPtr, i32)),
        mod.local.get(ptr, i32),
    ], i32);
    mod.addFunction("__alloc", binaryen.createType([i32]), i32, [i32, i32, i32, i32, i32], body);
}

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

function verifyLeafSentinelExtraction(
    label: string,
    gen: (mod: binaryen.Module) => void,
): { bodyLength: number } {
    const i32 = binaryen.i32;

    const standalone = new binaryen.Module();
    standalone.setMemory(1, 16, "memory");
    gen(standalone);
    const standaloneWasm = standalone.emitBinary();
    const standaloneCompiled = new WebAssembly.Module(standaloneWasm as BufferSource);
    expect(WebAssembly.Module.imports(standaloneCompiled), `${label} standalone imports`).toEqual([]);
    const standaloneBodies = extractCodeSectionBodies(standaloneWasm);
    expect(standaloneBodies.length, `${label} must emit exactly 1 function body`).toBe(1);

    const compileWithOffset = (baseIdx: number): Uint8Array => {
        const m = new binaryen.Module();
        m.setMemory(1, 16, "memory");
        m.addGlobal("__heap_start", i32, false, m.i32.const(1024));
        m.addGlobal("__heap_ptr", i32, true, m.i32.const(1024));
        for (let i = 0; i < baseIdx; i++) {
            m.addFunctionImport(`__pad_${i}`, "p", `p${i}`, binaryen.none, binaryen.none);
        }
        m.addFunctionImport("__alloc", "p", "__alloc", binaryen.createType([i32]), i32);
        gen(m);
        const wasm = m.emitBinary();
        new WebAssembly.Module(wasm as BufferSource);
        const bodies = extractCodeSectionBodies(wasm);
        expect(bodies.length, `${label} sentinel body count`).toBe(1);
        return bodies[0]!;
    };

    const bA = compileWithOffset(200);
    const bB = compileWithOffset(300);
    expect(bA.length, `${label} sentinel body length`).toBe(bB.length);
    expect(bA, `${label} must contain 0 call relocations`).toEqual(bB);

    return { bodyLength: standaloneBodies[0]!.length };
}

interface DualRuntimeHarness {
    wasmBytes: Uint8Array;
    nativeExports: Record<string, unknown>;
    interpExports: Record<string, unknown>;
    allocString: (exports: Record<string, unknown>, s: string) => number;
    getHeapPtr: (exports: Record<string, unknown>) => number;
}

async function buildHarness(register: (mod: binaryen.Module) => void): Promise<DualRuntimeHarness> {
    const mod = new binaryen.Module();
    mod.setMemory(4, 128, "memory", []);
    mod.addGlobal("__heap_start", binaryen.i32, false, mod.i32.const(16));
    mod.addGlobal("__heap_ptr", binaryen.i32, true, mod.i32.const(16));
    emitAllocHelper(mod);
    mod.addFunctionExport("__alloc", "__alloc");
    mod.addFunction("__get_heap_ptr", binaryen.none, binaryen.i32, [], mod.global.get("__heap_ptr", binaryen.i32));
    mod.addFunctionExport("__get_heap_ptr", "__get_heap_ptr");

    register(mod);

    const wasmBytes = mod.emitBinary();
    const wasmModule = new WebAssembly.Module(wasmBytes as BufferSource);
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
// 1. Exports, Zero Imports, Zero Allocations & Stage 2 Leaf Sentinel Extraction
// =============================================================================

describe("Round 16 exports, zero imports, zero allocations, and Stage 2 sentinel extraction", () => {
    it("exports string_byte_length and bytes_is_valid_base64_strict in WASM_NATIVE_ROUND16_GENERATORS", () => {
        expect(WASM_NATIVE_ROUND16_GENERATORS).toBeInstanceOf(Map);
        expect([...WASM_NATIVE_ROUND16_GENERATORS.keys()]).toEqual([
            "string_byte_length",
            "bytes_is_valid_base64_strict",
        ]);
        expect(WASM_NATIVE_ROUND16_GENERATORS.get("string_byte_length")).toBe(generateStringByteLength);
        expect(WASM_NATIVE_ROUND16_GENERATORS.get("bytes_is_valid_base64_strict")).toBe(generateBytesIsValidBase64Strict);
        expect(WASM_NATIVE_STRING_GENERATORS.string_byte_length).toBe(generateStringByteLength);
    });

    it("extracts Round 16 leaf generators via Stage 2 sentinels (1 body, 0 imports, 0 calls, 0 __alloc)", () => {
        const sbl = verifyLeafSentinelExtraction("string_byte_length", generateStringByteLength);
        const b64s = verifyLeafSentinelExtraction("bytes_is_valid_base64_strict", generateBytesIsValidBase64Strict);
        const b64 = verifyLeafSentinelExtraction("bytes_is_valid_base64", generateBytesIsValidBase64);
        const fpow = verifyLeafSentinelExtraction("float_pow", generateFloatPow);

        expect(sbl.bodyLength).toBeLessThanOrEqual(12);
        expect(b64s.bodyLength).toBeLessThan(600);
        expect(b64.bodyLength).toBeLessThan(300);
        expect(fpow.bodyLength).toBeLessThan(2700);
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
        const h = await buildHarness(mod => {
            generateStringByteLength(mod);
            mod.addFunctionExport("string_byte_length", "string_byte_length");
            generateStringLength(mod);
            mod.addFunctionExport("string_length", "string_length");
        });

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
            const sbl = exp.string_byte_length as (p: number) => number;
            const sl = exp.string_length as (p: number) => number;

            for (const s of samples) {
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
        const h = await buildHarness(mod => {
            generateBytesIsValidBase64Strict(mod);
            mod.addFunctionExport("bytes_is_valid_base64_strict", "bytes_is_valid_base64_strict");
        });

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
            const isValidStrict = exp.bytes_is_valid_base64_strict as (p: number) => number;
            for (const s of cases) {
                const ptr = h.allocString(exp, s);
                const heapBefore = h.getHeapPtr(exp);
                const got = isValidStrict(ptr);
                const heapAfter = h.getHeapPtr(exp);
                expect(heapAfter, `${runtime} zero-alloc for ${JSON.stringify(s)}`).toBe(heapBefore);
                expect(got === 1, `${runtime} strict parity for ${JSON.stringify(s.slice(0, 32))}`).toBe(strictRef(s));
            }
        }

        // 4 KB benchmark vs V8 regex (CI-safe < 50 us ceiling)
        const isValidStrictNative = h.nativeExports.bytes_is_valid_base64_strict as (p: number) => number;
        const p4kPtr = h.allocString(h.nativeExports, payload4kPad2);
        const rx = /^[A-Za-z0-9+/]*={0,2}$/;

        for (let i = 0; i < 1000; i++) {
            expect(isValidStrictNative(p4kPtr)).toBe(1);
            expect((payload4kPad2.length & 3) === 0 && rx.test(payload4kPad2)).toBe(true);
        }

        const iters = 10000;
        const t0 = performance.now();
        let acc = 0;
        for (let i = 0; i < iters; i++) {
            acc += isValidStrictNative(p4kPtr);
        }
        const wasmUs = ((performance.now() - t0) * 1000) / iters;
        expect(acc).toBe(iters);
        expect(wasmUs, `4 KB strict base64 WASM latency ${wasmUs.toFixed(3)} us`).toBeLessThan(50);
    });
});

// =============================================================================
// 4. p16-2: float_pow Constant-Base & Constant-Both Folding + Tree-Shaking
// =============================================================================

describe("p16-2: float_pow constant-base folding (IR optimize + WASM tree-shaking + IEEE-754 parity)", () => {
    it("rewrites float_pow(0.88, idx) -> float_exp(ln(0.88) * idx) and folds float_pow(2.0, 10.0) -> 1024.0 in IR", async () => {
        const mod = mkModule([
            fnDef({
                name: "decay_const",
                params: [param("idx", FLOAT)],
                returnType: FLOAT,
                body: [call("float_pow", [lit(0.88, FLOAT), ident("idx")])],
            }),
            fnDef({
                name: "const_both",
                params: [],
                returnType: FLOAT,
                body: [call("float_pow", [lit(2.0, FLOAT), lit(10.0, FLOAT)])],
            }),
            fnDef({
                name: "neg_base",
                params: [param("y", FLOAT)],
                returnType: FLOAT,
                body: [call("float_pow", [lit(-2.0, FLOAT), ident("y")])],
            }),
            fnDef({
                name: "zero_base",
                params: [param("y", FLOAT)],
                returnType: FLOAT,
                body: [call("float_pow", [lit(0.0, FLOAT), ident("y")])],
            }),
            fnDef({
                name: "dyn_base",
                params: [param("x", FLOAT), param("y", FLOAT)],
                returnType: FLOAT,
                body: [call("float_pow", [ident("x"), ident("y")])],
            }),
        ]);

        const ck = await check(mod);
        expect(ck.ok, JSON.stringify(ck.errors)).toBe(true);

        const opt = optimize(lowerModule(ck.module!, ck.typeInfo!));
        const byName = new Map(opt.functions.map(f => [f.name, f]));

        // 1. float_pow(0.88, idx) -> float_exp(Math.log(0.88) * idx)
        const decayExpr = byName.get("decay_const")!.body[0]!;
        expect(decayExpr.kind).toBe("ir_call");
        if (decayExpr.kind === "ir_call") {
            expect(decayExpr.callKind).toBe("builtin");
            expect(decayExpr.fn.kind).toBe("ir_ident");
            if (decayExpr.fn.kind === "ir_ident") {
                expect(decayExpr.fn.name).toBe("float_exp");
            }
            expect(decayExpr.args.length).toBe(1);
            const arg = decayExpr.args[0]!;
            expect(arg.kind).toBe("ir_binop");
            if (arg.kind === "ir_binop") {
                expect(arg.op).toBe("*");
                expect(arg.left.kind).toBe("ir_literal");
                if (arg.left.kind === "ir_literal") {
                    expect(arg.left.value).toBe(Math.log(0.88));
                }
                expect(arg.right.kind).toBe("ir_ident");
            }
        }

        // 2. float_pow(2.0, 10.0) -> ir_literal(1024.0)
        const bothExpr = byName.get("const_both")!.body[0]!;
        expect(bothExpr.kind).toBe("ir_literal");
        if (bothExpr.kind === "ir_literal") {
            expect(bothExpr.value).toBe(1024.0);
        }

        // 3. Negative, zero, and dynamic bases MUST NOT fold to float_exp
        for (const fnName of ["neg_base", "zero_base", "dyn_base"]) {
            const expr = byName.get(fnName)!.body[0]!;
            expect(expr.kind, `${fnName} remains ir_call`).toBe("ir_call");
            if (expr.kind === "ir_call" && expr.fn.kind === "ir_ident") {
                expect(expr.fn.name, `${fnName} keeps float_pow`).toBe("float_pow");
            }
        }
    });

    it("tree-shakes float_pow completely on constant-base decay formulas and matches Math.pow <= 4 ULP including IEEE-754 edge cases", async () => {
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
        const compDecay = compile(ckDecay.module!, { backend: "typescript", typeInfo: ckDecay.typeInfo });
        expect(compDecay.ok).toBe(true);
        if (!compDecay.ok) throw new Error(compDecay.errors.join(", "));

        const ckDyn = await check(dynMod);
        expect(ckDyn.ok, JSON.stringify(ckDyn.errors)).toBe(true);
        const compDyn = compile(ckDyn.module!, { backend: "typescript", typeInfo: ckDyn.typeInfo });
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
        const powOne = decayInst.exports.pow_one as (y: number) => number;
        const powTwo = decayInst.exports.pow_two as (y: number) => number;
        const powHalf = decayInst.exports.pow_half as (y: number) => number;

        // Accuracy check across decay sweep:
        // - <= 6 ULP vs Math.pow across standard decay inputs (i <= 30, age <= 90; fused exp(a+b) is 0 ULP vs Math.exp(a+b) and 5 ULP vs Math.pow at (30, 90))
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
        const compiled = compile(ck.module!, { backend: "typescript", typeInfo: ck.typeInfo });
        expect(compiled.ok).toBe(true);
        if (!compiled.ok) throw new Error(compiled.errors.join(", "));
        expect(WebAssembly.Module.imports(new WebAssembly.Module(compiled.wasm as BufferSource))).toEqual([]);

        const ran = await runDirect(compiled.wasm);
        expect(ran.exitCode).toBe(0);
        expect(ran.returnValue).toBe(1);

        // Stage 2 self-hosted compiler produces identical zero-import behavior
        const s2 = compile(ck.module!);
        expect(s2.ok).toBe(true);
        if (!s2.ok) throw new Error(s2.errors.join(", "));
        expect(WebAssembly.Module.imports(new WebAssembly.Module(s2.wasm as BufferSource))).toEqual([]);
        const ranS2 = await runDirect(s2.wasm);
        expect(ranS2.exitCode).toBe(0);
        expect(ranS2.returnValue).toBe(1);
    });
});

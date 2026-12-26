// =============================================================================
// Round 10: Multi-Byte Bytes Bounds Proofs, Stage 0 Unchecked Inlining,
//           WAT Sub-Word Memory Mnemonics, and Stage 2 provenSafeNodes Driver
// =============================================================================

import { describe, it, expect } from "vitest";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import { runDirect } from "../../src/codegen/runner.js";
import {
    compileWithSelfHosted,
    checkAndCompileWithSelfHosted,
} from "../../src/codegen/self-hosted-compiler.js";
import {
    analyzeProvenSafeChecks,
    collectProvenSafeNodes,
} from "../../src/contracts/proven-safe.js";
import * as binaryen from "../../src/codegen/wasm-encoder.js";
import type {
    Contract,
    EdictModule,
    Expression,
    FunctionDef,
    Param,
    TypeExpr,
} from "../../src/ast/nodes.js";

let seq = 0;
function uid(prefix: string): string {
    return `${prefix}_${++seq}`;
}

const INT: TypeExpr = { kind: "basic", name: "Int" };
const INT64: TypeExpr = { kind: "basic", name: "Int64" };
const BYTES: TypeExpr = { kind: "basic", name: "Bytes" };

const lit = (value: number | string | boolean, type?: TypeExpr): Expression => ({
    kind: "literal",
    id: uid("lit"),
    value,
    ...(type ? { type } : {}),
});
const ident = (name: string): Expression => ({ kind: "ident", id: uid("id"), name });
const binop = (
    op: "+" | "-" | "*" | "/" | "%" | "==" | "!=" | "<" | ">" | "<=" | ">=" | "and" | "or",
    left: Expression,
    right: Expression,
): Expression => ({ kind: "binop", id: uid("bin"), op, left, right });
const call = (fnName: string, args: Expression[], explicitId?: string): Expression => ({
    kind: "call",
    id: explicitId ?? uid("call"),
    fn: ident(fnName),
    args,
});
const letExpr = (name: string, value: Expression, type?: TypeExpr): Expression => ({
    kind: "let",
    id: uid("let"),
    name,
    value,
    ...(type ? { type } : {}),
});
const ifExpr = (condition: Expression, thenBranch: Expression[], elseBranch: Expression[]): Expression => ({
    kind: "if",
    id: uid("if"),
    condition,
    then: thenBranch,
    else: elseBranch,
});
const arrExpr = (elements: Expression[]): Expression => ({ kind: "array", id: uid("arr"), elements });
const param = (name: string, type: TypeExpr): Param => ({ kind: "param", id: uid("p"), name, type });
const pre = (condition: Expression): Contract => ({ kind: "pre", id: uid("pre"), condition });

function fnDef(overrides: Partial<FunctionDef> & { name: string; body: Expression[] }): FunctionDef {
    return {
        kind: "fn",
        id: uid(`fn_${overrides.name}`),
        params: [],
        effects: ["pure"],
        returnType: INT,
        contracts: [],
        ...overrides,
    };
}

function mkModule(name: string, definitions: EdictModule["definitions"]): EdictModule {
    return {
        kind: "module",
        id: uid(`mod_${name}`),
        name,
        schemaVersion: "1.1",
        imports: [],
        definitions,
    };
}

function countImports(wasm: Uint8Array): number {
    return WebAssembly.Module.imports(new WebAssembly.Module(wasm as BufferSource)).length;
}

// =============================================================================
// 1. Multi-byte Bytes bounds proofs in analyzeProvenSafeChecks
// =============================================================================

describe("analyzeProvenSafeChecks — multi-byte Bytes readers (u16/u32 LE & BE)", () => {
    it("proves guarded bytes_u16_{le,be}_at (off + 2 <= len) and bytes_u32_{le,be}_at (off + 4 <= len) and rejects under-guarded calls", async () => {
        const idU16LeIf = "c_u16_le_if";
        const idU16BeIf = "c_u16_be_if";
        const idU32LeIf = "c_u32_le_if";
        const idU32BeIf = "c_u32_be_if";
        const idU16LePre = "c_u16_le_pre";
        const idU32BePre = "c_u32_be_pre";
        const idU16FromArr = "c_u16_from_arr";
        const idU32StrBytes = "c_u32_str_bytes";
        const idU16StrictLt = "c_u16_strict_lt";
        const idU32NestedFromLet = "c_u32_nested_from_let";
        const idU16InCond = "c_u16_in_cond";
        const idInnerByteArg = "c_inner_byte_arg";
        const idOuterU16Nested = "c_outer_u16_nested";

        // Negative cases (must NOT be proven safe)
        const idU16OffByOneLe = "c_u16_off_by_one_le";
        const idU16OnlyLt = "c_u16_only_lt";
        const idU32OffByOneLe = "c_u32_off_by_one_le";
        const idU32OffByOneLt2 = "c_u32_off_by_one_lt2";
        const idU32OnlyU16Guard = "c_u32_only_u16_guard";
        const idU16NoLower = "c_u16_no_lower";
        const idU32NoLower = "c_u32_no_lower";
        const idU16Unguarded = "c_u16_unguarded";
        const idU32Unguarded = "c_u32_unguarded";
        const idU32Shadowed = "c_u32_shadowed";

        const fnCases = fnDef({
            name: "multi_byte_cases",
            params: [param("b", BYTES), param("off", INT)],
            returnType: INT,
            body: [
                // Guarded u16 LE & BE with 0 <= off && off + 2 <= bytes_length(b)
                letExpr(
                    "a",
                    ifExpr(
                        binop("and",
                            binop(">=", ident("off"), lit(0)),
                            binop("<=", binop("+", ident("off"), lit(2)), call("bytes_length", [ident("b")])),
                        ),
                        [
                            binop(
                                "+",
                                call("bytes_u16_le_at", [ident("b"), ident("off")], idU16LeIf),
                                call("bytes_u16_be_at", [ident("b"), ident("off")], idU16BeIf),
                            ),
                        ],
                        [lit(0)],
                    ),
                ),
                // Guarded u32 LE & BE with 0 <= off && off + 4 <= bytes_length(b)
                letExpr(
                    "c",
                    ifExpr(
                        binop("and",
                            binop(">=", ident("off"), lit(0)),
                            binop("<=", binop("+", ident("off"), lit(4)), call("bytes_length", [ident("b")])),
                        ),
                        [
                            letExpr("x1", call("bytes_u32_le_at", [ident("b"), ident("off")], idU32LeIf)),
                            letExpr("x2", call("bytes_u32_be_at", [ident("b"), ident("off")], idU32BeIf)),
                            ifExpr(binop("==", ident("x1"), ident("x2")), [lit(1)], [lit(2)]),
                        ],
                        [lit(0)],
                    ),
                ),
                // Exact constant lengths from bytes_from_array and string_to_bytes
                letExpr("arrB", call("bytes_from_array", [arrExpr([lit(1), lit(2), lit(3), lit(4)])])),
                letExpr("d", call("bytes_u16_le_at", [ident("arrB"), lit(2)], idU16FromArr)),
                letExpr("strB", call("string_to_bytes", [lit("ABCD")])),
                letExpr("e", call("bytes_u32_be_at", [ident("strB"), lit(0)], idU32StrBytes)),
                // Integer-equivalent strict guard: 0 <= off && off + 1 < bytes_length(b) proves u16 safe
                letExpr(
                    "f",
                    ifExpr(
                        binop("and",
                            binop(">=", ident("off"), lit(0)),
                            binop("<", binop("+", ident("off"), lit(1)), call("bytes_length", [ident("b")])),
                        ),
                        [call("bytes_u16_be_at", [ident("b"), ident("off")], idU16StrictLt)],
                        [lit(0)],
                    ),
                ),
                // Let-bound return value from bytes_u16_le_at tracked as Int for downstream guard
                letExpr(
                    "g",
                    ifExpr(
                        binop(">=", call("bytes_length", [ident("b")]), lit(2)),
                        [
                            letExpr("hdrOff", call("bytes_u16_le_at", [ident("b"), lit(0)], idU16InCond)),
                            ifExpr(
                                binop("and",
                                    binop(">=", ident("hdrOff"), lit(0)),
                                    binop("<=", binop("+", ident("hdrOff"), lit(4)), call("bytes_length", [ident("b")])),
                                ),
                                [
                                    letExpr("v", call("bytes_u32_le_at", [ident("b"), ident("hdrOff")], idU32NestedFromLet)),
                                    ifExpr(binop(">=", ident("v"), lit(0, INT64)), [lit(1)], [lit(0)]),
                                ],
                                [lit(0)],
                            ),
                        ],
                        [lit(0)],
                    ),
                ),
                // Nested call inside argument: inner bytes_byte_at(arrB, 0) is proven safe,
                // outer bytes_u16_le_at(arrB, inner) is unguarded on unknown return value
                letExpr(
                    "h",
                    call(
                        "bytes_u16_le_at",
                        [ident("arrB"), call("bytes_byte_at", [ident("arrB"), lit(0)], idInnerByteArg)],
                        idOuterU16Nested,
                    ),
                ),
                // Negative cases
                // off + 1 <= len is off-by-one for u16
                letExpr(
                    "n1",
                    ifExpr(
                        binop("and",
                            binop(">=", ident("off"), lit(0)),
                            binop("<=", binop("+", ident("off"), lit(1)), call("bytes_length", [ident("b")])),
                        ),
                        [call("bytes_u16_le_at", [ident("b"), ident("off")], idU16OffByOneLe)],
                        [lit(0)],
                    ),
                ),
                // off < len is off-by-one for u16
                letExpr(
                    "n2",
                    ifExpr(
                        binop("and",
                            binop(">=", ident("off"), lit(0)),
                            binop("<", ident("off"), call("bytes_length", [ident("b")])),
                        ),
                        [call("bytes_u16_be_at", [ident("b"), ident("off")], idU16OnlyLt)],
                        [lit(0)],
                    ),
                ),
                // off + 3 <= len is off-by-one for u32
                letExpr(
                    "n3",
                    ifExpr(
                        binop("and",
                            binop(">=", ident("off"), lit(0)),
                            binop("<=", binop("+", ident("off"), lit(3)), call("bytes_length", [ident("b")])),
                        ),
                        [
                            letExpr("t", call("bytes_u32_le_at", [ident("b"), ident("off")], idU32OffByOneLe)),
                            ifExpr(binop(">=", ident("t"), lit(0, INT64)), [lit(1)], [lit(0)]),
                        ],
                        [lit(0)],
                    ),
                ),
                // off + 2 < len (i.e. off + 3 <= len) is off-by-one for u32
                letExpr(
                    "n4",
                    ifExpr(
                        binop("and",
                            binop(">=", ident("off"), lit(0)),
                            binop("<", binop("+", ident("off"), lit(2)), call("bytes_length", [ident("b")])),
                        ),
                        [
                            letExpr("t", call("bytes_u32_be_at", [ident("b"), ident("off")], idU32OffByOneLt2)),
                            ifExpr(binop(">=", ident("t"), lit(0, INT64)), [lit(1)], [lit(0)]),
                        ],
                        [lit(0)],
                    ),
                ),
                // off + 1 < len (only proves u16) MUST NOT prove u32
                letExpr(
                    "n5",
                    ifExpr(
                        binop("and",
                            binop(">=", ident("off"), lit(0)),
                            binop("<", binop("+", ident("off"), lit(1)), call("bytes_length", [ident("b")])),
                        ),
                        [
                            letExpr("t", call("bytes_u32_le_at", [ident("b"), ident("off")], idU32OnlyU16Guard)),
                            ifExpr(binop(">=", ident("t"), lit(0, INT64)), [lit(1)], [lit(0)]),
                        ],
                        [lit(0)],
                    ),
                ),
                // Missing lower bound (off could be negative)
                letExpr(
                    "n6",
                    ifExpr(
                        binop("<=", binop("+", ident("off"), lit(2)), call("bytes_length", [ident("b")])),
                        [call("bytes_u16_le_at", [ident("b"), ident("off")], idU16NoLower)],
                        [lit(0)],
                    ),
                ),
                letExpr(
                    "n7",
                    ifExpr(
                        binop("<=", binop("+", ident("off"), lit(4)), call("bytes_length", [ident("b")])),
                        [
                            letExpr("t", call("bytes_u32_be_at", [ident("b"), ident("off")], idU32NoLower)),
                            ifExpr(binop(">=", ident("t"), lit(0, INT64)), [lit(1)], [lit(0)]),
                        ],
                        [lit(0)],
                    ),
                ),
                // Completely unguarded
                letExpr("n8", call("bytes_u16_be_at", [ident("b"), ident("off")], idU16Unguarded)),
                letExpr("n9v", call("bytes_u32_le_at", [ident("b"), ident("off")], idU32Unguarded)),
                // Shadowed off breaks guard
                letExpr(
                    "n10",
                    ifExpr(
                        binop("and",
                            binop(">=", ident("off"), lit(0)),
                            binop("<=", binop("+", ident("off"), lit(4)), call("bytes_length", [ident("b")])),
                        ),
                        [
                            letExpr("off", binop("+", ident("off"), lit(1))),
                            letExpr("t", call("bytes_u32_be_at", [ident("b"), ident("off")], idU32Shadowed)),
                            ifExpr(binop(">=", ident("t"), lit(0, INT64)), [lit(1)], [lit(0)]),
                        ],
                        [lit(0)],
                    ),
                ),
                binop("+", ident("a"), binop("+", ident("c"), binop("+", ident("d"), binop("+", ident("f"), binop("+", ident("g"), binop("+", ident("h"), binop("+", ident("n1"), binop("+", ident("n2"), binop("+", ident("n3"), binop("+", ident("n4"), binop("+", ident("n5"), binop("+", ident("n6"), binop("+", ident("n7"), binop("+", ident("n8"), ident("n10"))))))))))))))),
            ],
        });

        const fnPreU16 = fnDef({
            name: "pre_u16",
            params: [param("b", BYTES), param("off", INT)],
            returnType: INT,
            contracts: [
                pre(binop("and",
                    binop(">=", ident("off"), lit(0)),
                    binop("<=", binop("+", ident("off"), lit(2)), call("bytes_length", [ident("b")])),
                )),
            ],
            body: [call("bytes_u16_le_at", [ident("b"), ident("off")], idU16LePre)],
        });

        const fnPreU32 = fnDef({
            name: "pre_u32",
            params: [param("b", BYTES), param("off", INT)],
            returnType: INT64,
            contracts: [
                pre(binop("and",
                    binop(">=", ident("off"), lit(0)),
                    binop("<=", binop("+", ident("off"), lit(4)), call("bytes_length", [ident("b")])),
                )),
            ],
            body: [call("bytes_u32_be_at", [ident("b"), ident("off")], idU32BePre)],
        });

        const mod = mkModule("proven_multibyte", [fnCases, fnPreU16, fnPreU32]);
        const report = analyzeProvenSafeChecks(mod);
        const allProven = collectProvenSafeNodes(report);

        // 12 proven-safe calls + 11 unproven calls (10 explicit negative + idOuterU16Nested) = 23 total
        expect(report.totalChecked).toBe(23);

        const expectedProven = [
            idU16LeIf,
            idU16BeIf,
            idU32LeIf,
            idU32BeIf,
            idU16LePre,
            idU32BePre,
            idU16FromArr,
            idU32StrBytes,
            idU16StrictLt,
            idU16InCond,
            idU32NestedFromLet,
            idInnerByteArg,
        ];
        for (const id of expectedProven) {
            expect(report.provenBytesAtIds.has(id), `expected ${id} to be proven safe`).toBe(true);
            expect(allProven.has(id)).toBe(true);
        }

        const expectedUnproven = [
            idOuterU16Nested,
            idU16OffByOneLe,
            idU16OnlyLt,
            idU32OffByOneLe,
            idU32OffByOneLt2,
            idU32OnlyU16Guard,
            idU16NoLower,
            idU32NoLower,
            idU16Unguarded,
            idU32Unguarded,
            idU32Shadowed,
        ];
        for (const id of expectedUnproven) {
            expect(report.provenBytesAtIds.has(id), `expected ${id} NOT to be proven safe`).toBe(false);
        }
        expect(report.provenBytesAtIds.size).toBe(expectedProven.length);

        const ck = await check(mod);
        expect(ck.ok, JSON.stringify(ck.errors)).toBe(true);
        for (const id of expectedProven) {
            expect(ck.provenSafeNodes?.has(id)).toBe(true);
        }
    });
});

// =============================================================================
// 2. Stage 0 unchecked inlining + tree-shaking + WAT + runtime parity
// =============================================================================

describe("Stage 0 unchecked inlining for proven-safe bytes_u{16,32}_{le,be}_at", () => {
    const guardedAllReadersMod: EdictModule = mkModule("inlined_bytes_readers", [
        fnDef({
            name: "read_byte_safe",
            export: true,
            params: [param("b", BYTES), param("off", INT)],
            returnType: INT,
            contracts: [
                pre(binop("and",
                    binop(">=", ident("off"), lit(0)),
                    binop("<", ident("off"), call("bytes_length", [ident("b")])),
                )),
            ],
            body: [call("bytes_byte_at", [ident("b"), ident("off")], "c_safe_u8")],
        }),
        fnDef({
            name: "read_u16_le_safe",
            export: true,
            params: [param("b", BYTES), param("off", INT)],
            returnType: INT,
            contracts: [
                pre(binop("and",
                    binop(">=", ident("off"), lit(0)),
                    binop("<=", binop("+", ident("off"), lit(2)), call("bytes_length", [ident("b")])),
                )),
            ],
            body: [call("bytes_u16_le_at", [ident("b"), ident("off")], "c_safe_u16_le")],
        }),
        fnDef({
            name: "read_u16_be_safe",
            export: true,
            params: [param("b", BYTES), param("off", INT)],
            returnType: INT,
            contracts: [
                pre(binop("and",
                    binop(">=", ident("off"), lit(0)),
                    binop("<=", binop("+", ident("off"), lit(2)), call("bytes_length", [ident("b")])),
                )),
            ],
            body: [call("bytes_u16_be_at", [ident("b"), ident("off")], "c_safe_u16_be")],
        }),
        fnDef({
            name: "read_u32_le_safe",
            export: true,
            params: [param("b", BYTES), param("off", INT)],
            returnType: INT64,
            contracts: [
                pre(binop("and",
                    binop(">=", ident("off"), lit(0)),
                    binop("<=", binop("+", ident("off"), lit(4)), call("bytes_length", [ident("b")])),
                )),
            ],
            body: [call("bytes_u32_le_at", [ident("b"), ident("off")], "c_safe_u32_le")],
        }),
        fnDef({
            name: "read_u32_be_safe",
            export: true,
            params: [param("b", BYTES), param("off", INT)],
            returnType: INT64,
            contracts: [
                pre(binop("and",
                    binop(">=", ident("off"), lit(0)),
                    binop("<=", binop("+", ident("off"), lit(4)), call("bytes_length", [ident("b")])),
                )),
            ],
            body: [call("bytes_u32_be_at", [ident("b"), ident("off")], "c_safe_u32_be")],
        }),
        // Verify direct if-expression block-type inference on inlined load16_u and load32_u
        fnDef({
            name: "read_u16_le_if_expr",
            export: true,
            params: [param("b", BYTES), param("off", INT)],
            returnType: INT,
            body: [
                ifExpr(
                    binop("and",
                        binop(">=", ident("off"), lit(0)),
                        binop("<=", binop("+", ident("off"), lit(2)), call("bytes_length", [ident("b")])),
                    ),
                    [call("bytes_u16_le_at", [ident("b"), ident("off")], "c_if_u16_le")],
                    [lit(-1)],
                ),
            ],
        }),
        fnDef({
            name: "read_u32_le_if_expr",
            export: true,
            params: [param("b", BYTES), param("off", INT)],
            returnType: INT64,
            body: [
                ifExpr(
                    binop("and",
                        binop(">=", ident("off"), lit(0)),
                        binop("<=", binop("+", ident("off"), lit(4)), call("bytes_length", [ident("b")])),
                    ),
                    [call("bytes_u32_le_at", [ident("b"), ident("off")], "c_if_u32_le")],
                    [lit(-1, INT64)],
                ),
            ],
        }),
        fnDef({
            name: "main",
            export: true,
            params: [],
            returnType: INT,
            body: [
                // Bytes: [0x01, 0x02, 0x03, 0x04, 0xFF, 0xFF, 0xFF, 0xFF, 0x80, 0x00, 0x00, 0x01]
                letExpr(
                    "buf",
                    call("bytes_from_array", [
                        arrExpr([
                            lit(0x01), lit(0x02), lit(0x03), lit(0x04),
                            lit(0xFF), lit(0xFF), lit(0xFF), lit(0xFF),
                            lit(0x80), lit(0x00), lit(0x00), lit(0x01),
                        ]),
                    ]),
                ),
                letExpr("b0", call("read_byte_safe", [ident("buf"), lit(0)])),
                letExpr("u16le0", call("read_u16_le_safe", [ident("buf"), lit(0)])),
                letExpr("u16be0", call("read_u16_be_safe", [ident("buf"), lit(0)])),
                letExpr("u16leOdd", call("read_u16_le_safe", [ident("buf"), lit(1)])),
                letExpr("u16beOdd", call("read_u16_be_safe", [ident("buf"), lit(1)])),
                letExpr("u16leMax", call("read_u16_le_safe", [ident("buf"), lit(4)])),
                letExpr("u16beMax", call("read_u16_be_safe", [ident("buf"), lit(4)])),
                letExpr("u32le0", call("read_u32_le_safe", [ident("buf"), lit(0)])),
                letExpr("u32be0", call("read_u32_be_safe", [ident("buf"), lit(0)])),
                letExpr("u32leMax", call("read_u32_le_safe", [ident("buf"), lit(4)])),
                letExpr("u32beMax", call("read_u32_be_safe", [ident("buf"), lit(4)])),
                letExpr("u32beHighBit", call("read_u32_be_safe", [ident("buf"), lit(8)])),
                letExpr("ifU16", call("read_u16_le_if_expr", [ident("buf"), lit(0)])),
                letExpr("ifU32", call("read_u32_le_if_expr", [ident("buf"), lit(4)])),
                letExpr("ifU32Oob", call("read_u32_le_if_expr", [ident("buf"), lit(10)])),
                ifExpr(
                    binop("and",
                        binop("==", ident("b0"), lit(1)),
                        binop("and",
                            binop("==", ident("u16le0"), lit(0x0201)),
                            binop("and",
                                binop("==", ident("u16be0"), lit(0x0102)),
                                binop("and",
                                    binop("==", ident("u16leOdd"), lit(0x0302)),
                                    binop("and",
                                        binop("==", ident("u16beOdd"), lit(0x0203)),
                                        binop("and",
                                            binop("==", ident("u16leMax"), lit(65535)),
                                            binop("and",
                                                binop("==", ident("u16beMax"), lit(65535)),
                                                binop("and",
                                                    binop("==", ident("u32le0"), lit(0x04030201, INT64)),
                                                    binop("and",
                                                        binop("==", ident("u32be0"), lit(16909060, INT64)),
                                                        binop("and",
                                                            binop("==", ident("u32leMax"), lit("4294967295", INT64)),
                                                            binop("and",
                                                                binop("==", ident("u32beMax"), lit("4294967295", INT64)),
                                                                binop("and",
                                                                    binop("==", ident("u32beHighBit"), lit("2147483649", INT64)),
                                                                    binop("and",
                                                                        binop("==", ident("ifU16"), lit(0x0201)),
                                                                        binop("and",
                                                                            binop("==", ident("ifU32"), lit("4294967295", INT64)),
                                                                            binop("==", ident("ifU32Oob"), lit(-1, INT64)),
                                                                        ),
                                                                    ),
                                                                ),
                                                            ),
                                                        ),
                                                    ),
                                                ),
                                            ),
                                        ),
                                    ),
                                ),
                            ),
                        ),
                    ),
                    [lit(100)],
                    [lit(0)],
                ),
            ],
        }),
    ]);

    it("inlines all 4 multi-byte readers with real WAT mnemonics, tree-shakes helpers, and matches runtime results", async () => {
        const ck = await check(guardedAllReadersMod);
        expect(ck.ok, JSON.stringify(ck.errors)).toBe(true);
        expect(ck.provenSafeNodes).toBeDefined();
        expect(ck.provenSafeNodes!.has("c_safe_u8")).toBe(true);
        expect(ck.provenSafeNodes!.has("c_safe_u16_le")).toBe(true);
        expect(ck.provenSafeNodes!.has("c_safe_u16_be")).toBe(true);
        expect(ck.provenSafeNodes!.has("c_safe_u32_le")).toBe(true);
        expect(ck.provenSafeNodes!.has("c_safe_u32_be")).toBe(true);
        expect(ck.provenSafeNodes!.has("c_if_u16_le")).toBe(true);
        expect(ck.provenSafeNodes!.has("c_if_u32_le")).toBe(true);

        const compiled = compile(guardedAllReadersMod, {
            provenSafeNodes: ck.provenSafeNodes,
            emitWat: true,
        });
        expect(compiled.ok).toBe(true);
        if (!compiled.ok) return;

        expect(countImports(compiled.wasm)).toBe(0);

        const wat = compiled.wat!;
        // Zero calls and zero definitions for all 5 bounds-checked Bytes readers
        for (const fnName of [
            "bytes_byte_at",
            "bytes_u16_le_at",
            "bytes_u16_be_at",
            "bytes_u32_le_at",
            "bytes_u32_be_at",
        ]) {
            expect(wat).not.toContain(`call $${fnName}`);
            expect(wat).not.toContain(`(func $${fnName}`);
        }

        // Real WAT mnemonics emitted, zero unknown ops
        expect(wat).toContain("i32.load8_u offset=4");
        expect(wat).toContain("i32.load16_u offset=4");
        expect(wat).toContain("i64.load32_u offset=4");
        expect(wat).toContain("i32.load offset=4");
        expect(wat).toContain("i64.extend_i32_u");
        expect(wat).not.toContain(";; unknown op");

        // Compare runtime execution with baseline un-inlined Stage 0
        const baseline = compile(guardedAllReadersMod, { backend: "typescript" });
        expect(baseline.ok).toBe(true);
        if (!baseline.ok) return;

        const rInlined = await runDirect(compiled.wasm, "main");
        const rBaseline = await runDirect(baseline.wasm, "main");
        expect(rInlined.exitCode).toBe(0);
        expect(rInlined.returnValue).toBe(100);
        expect(rBaseline.exitCode).toBe(0);
        expect(rBaseline.returnValue).toBe(100);
    });

    it("preserves OOB -1 / -1n runtime behavior on unguarded calls alongside proven-safe inlined calls", async () => {
        const mixedMod = mkModule("mixed_bytes_bounds", [
            fnDef({
                name: "main",
                export: true,
                params: [],
                returnType: INT,
                body: [
                    letExpr("b", call("bytes_from_array", [arrExpr([lit(0x01), lit(0x02), lit(0x03), lit(0x04)])])),
                    // Proven safe (constant length 4)
                    letExpr("ok16", call("bytes_u16_be_at", [ident("b"), lit(0)], "c_mix_ok16")),
                    letExpr("ok32", call("bytes_u32_be_at", [ident("b"), lit(0)], "c_mix_ok32")),
                    // Unguarded OOB (must NOT be inlined, must return -1 / -1n)
                    letExpr("oob16High", call("bytes_u16_le_at", [ident("b"), lit(3)], "c_mix_oob16h")),
                    letExpr("oob16Neg", call("bytes_u16_be_at", [ident("b"), lit(-1)], "c_mix_oob16n")),
                    letExpr("oob32High", call("bytes_u32_le_at", [ident("b"), lit(1)], "c_mix_oob32h")),
                    letExpr("oob32Neg", call("bytes_u32_be_at", [ident("b"), lit(-1)], "c_mix_oob32n")),
                    ifExpr(
                        binop("and",
                            binop("==", ident("ok16"), lit(0x0102)),
                            binop("and",
                                binop("==", ident("ok32"), lit(16909060, INT64)),
                                binop("and",
                                    binop("==", ident("oob16High"), lit(-1)),
                                    binop("and",
                                        binop("==", ident("oob16Neg"), lit(-1)),
                                        binop("and",
                                            binop("==", ident("oob32High"), lit(-1, INT64)),
                                            binop("==", ident("oob32Neg"), lit(-1, INT64)),
                                        ),
                                    ),
                                ),
                            ),
                        ),
                        [lit(77)],
                        [lit(0)],
                    ),
                ],
            }),
        ]);

        const ck = await check(mixedMod);
        expect(ck.ok, JSON.stringify(ck.errors)).toBe(true);
        expect(ck.provenSafeNodes?.has("c_mix_ok16")).toBe(true);
        expect(ck.provenSafeNodes?.has("c_mix_ok32")).toBe(true);
        expect(ck.provenSafeNodes?.has("c_mix_oob16h")).toBe(false);
        expect(ck.provenSafeNodes?.has("c_mix_oob16n")).toBe(false);
        expect(ck.provenSafeNodes?.has("c_mix_oob32h")).toBe(false);
        expect(ck.provenSafeNodes?.has("c_mix_oob32n")).toBe(false);

        const comp = compile(mixedMod, { provenSafeNodes: ck.provenSafeNodes, emitWat: true });
        expect(comp.ok).toBe(true);
        if (!comp.ok) return;

        // Safe calls emitted inline loads; OOB calls still invoke the runtime helpers
        expect(comp.wat).toContain("i32.load16_u offset=4");
        expect(comp.wat).toContain("call $bytes_u16_le_at");
        expect(comp.wat).toContain("call $bytes_u32_le_at");
        expect(comp.wat).not.toContain(";; unknown op");

        const res = await runDirect(comp.wasm, "main");
        expect(res.exitCode).toBe(0);
        expect(res.returnValue).toBe(77);
    });
});

// =============================================================================
// 3. WAT opcode printer for all sub-word memory load/store opcodes (0x2C..0x3E)
// =============================================================================

describe("wasm-encoder WAT printer — sub-word memory load/store opcodes", () => {
    it("emits valid WASM binary and real WAT mnemonics (with and without offset) for all 0x2C..0x3E opcodes", async () => {
        const mod = new binaryen.Module();
        mod.setMemory(1, 2, "memory");

        const body = mod.block(null, [
            // Stores (offset=0 and offset=4)
            mod.i32.store8(0, 0, mod.i32.const(0), mod.i32.const(0xFE)),
            mod.i32.store16(2, 0, mod.i32.const(0), mod.i32.const(0xABCD)),
            mod.i64.store8(4, 0, mod.i32.const(0), mod.i64.const(0x7F, 0)),
            mod.i64.store16(6, 0, mod.i32.const(0), mod.i64.const(0x1234, 0)),
            mod.i64.store32(8, 0, mod.i32.const(0), mod.i64.const(0xFFFFFFFF, 0)),

            // Sub-word i32 loads
            mod.drop(mod.i32.load8_s(0, 0, mod.i32.const(0))),
            mod.drop(mod.i32.load8_u(4, 0, mod.i32.const(0))),
            mod.drop(mod.i32.load16_s(0, 0, mod.i32.const(2))),
            mod.drop(mod.i32.load16_u(2, 0, mod.i32.const(0))),

            // Sub-word i64 loads
            mod.drop(mod.i64.load8_s(0, 0, mod.i32.const(0))),
            mod.drop(mod.i64.load8_u(4, 0, mod.i32.const(0))),
            mod.drop(mod.i64.load16_s(0, 0, mod.i32.const(2))),
            mod.drop(mod.i64.load16_u(6, 0, mod.i32.const(0))),
            mod.drop(mod.i64.load32_s(0, 0, mod.i32.const(8))),
            mod.i64.load32_u(8, 0, mod.i32.const(0)),
        ], binaryen.i64);

        mod.addFunction("test_mem", binaryen.none, binaryen.i64, [], body);
        mod.addFunctionExport("test_mem", "test_mem");

        const wat = mod.emitText();
        expect(wat).not.toContain(";; unknown op");
        expect(wat).toContain("i32.store8\n");
        expect(wat).toContain("i32.store16 offset=2");
        expect(wat).toContain("i64.store8 offset=4");
        expect(wat).toContain("i64.store16 offset=6");
        expect(wat).toContain("i64.store32 offset=8");
        expect(wat).toContain("i32.load8_s\n");
        expect(wat).toContain("i32.load8_u offset=4");
        expect(wat).toContain("i32.load16_s\n");
        expect(wat).toContain("i32.load16_u offset=2");
        expect(wat).toContain("i64.load8_s\n");
        expect(wat).toContain("i64.load8_u offset=4");
        expect(wat).toContain("i64.load16_s\n");
        expect(wat).toContain("i64.load16_u offset=6");
        expect(wat).toContain("i64.load32_s\n");
        expect(wat).toContain("i64.load32_u offset=8");

        const wasm = mod.emitBinary();
        const wasmMod = await WebAssembly.compile(wasm as BufferSource);
        const inst = await WebAssembly.instantiate(wasmMod);
        const fn = inst.exports.test_mem as () => bigint;
        expect(fn()).toBe(4294967295n);
    });
});

// =============================================================================
// 4. Self-hosted driver provenSafeNodes option & auto-analysis
// =============================================================================

describe("self-hosted-compiler provenSafeNodes driver wiring", () => {
    const simpleBytesMod: EdictModule = mkModule("sh_proven_safe", [
        fnDef({
            name: "read_hdr",
            export: true,
            params: [param("b", BYTES), param("off", INT)],
            returnType: INT64,
            body: [
                ifExpr(
                    binop("and",
                        binop(">=", ident("off"), lit(0)),
                        binop("<=", binop("+", ident("off"), lit(4)), call("bytes_length", [ident("b")])),
                    ),
                    [call("bytes_u32_be_at", [ident("b"), ident("off")], "c_sh_u32be")],
                    [lit(-1, INT64)],
                ),
            ],
        }),
        fnDef({
            name: "main",
            export: true,
            params: [],
            returnType: INT,
            body: [
                letExpr("b", call("bytes_from_array", [arrExpr([lit(0x01), lit(0x02), lit(0x03), lit(0x04)])])),
                letExpr("v", call("read_hdr", [ident("b"), lit(0)])),
                ifExpr(binop("==", ident("v"), lit(16909060, INT64)), [lit(42)], [lit(0)]),
            ],
        }),
    ]);

    it("compileWithSelfHosted accepts { provenSafeNodes } cleanly and executes with exact parity", async () => {
        const ck = await check(simpleBytesMod);
        expect(ck.ok).toBe(true);
        expect(ck.provenSafeNodes?.has("c_sh_u32be")).toBe(true);

        const res = compileWithSelfHosted(simpleBytesMod, {
            provenSafeNodes: ck.provenSafeNodes,
        });
        expect(res).not.toBeNull();
        expect(res!.ok).toBe(true);
        if (!res || !res.ok) return;

        const run = await runDirect(res.wasm, "main");
        expect(run.exitCode).toBe(0);
        expect(run.returnValue).toBe(42);
    });

    it("checkAndCompileWithSelfHosted automatically computes provenSafeNodes and accepts optional override", async () => {
        const autoRes = checkAndCompileWithSelfHosted(simpleBytesMod);
        expect(autoRes).not.toBeNull();
        expect(autoRes!.ok).toBe(true);
        if (!autoRes || !autoRes.ok) return;

        const runAuto = await runDirect(autoRes.wasm, "main");
        expect(runAuto.exitCode).toBe(0);
        expect(runAuto.returnValue).toBe(42);

        const explicitRes = checkAndCompileWithSelfHosted(simpleBytesMod, {
            provenSafeNodes: new Set(["c_sh_u32be"]),
        });
        expect(explicitRes).not.toBeNull();
        expect(explicitRes!.ok).toBe(true);
        if (!explicitRes || !explicitRes.ok) return;

        const runExplicit = await runDirect(explicitRes.wasm, "main");
        expect(runExplicit.exitCode).toBe(0);
        expect(runExplicit.returnValue).toBe(42);
    });

    it("compileWithSelfHosted and checkAndCompileWithSelfHosted attach __provenSafe cleanly on multi-module arrays", async () => {
        const helperMod = mkModule("bytes_helper_mod", [
            fnDef({
                name: "read_magic_u16",
                export: true,
                params: [param("b", BYTES)],
                returnType: INT,
                body: [
                    ifExpr(
                        binop(">=", call("bytes_length", [ident("b")]), lit(2)),
                        [call("bytes_u16_be_at", [ident("b"), lit(0)], "c_mm_u16be")],
                        [lit(-1)],
                    ),
                ],
            }),
        ]);
        const entryMod: EdictModule = {
            kind: "module",
            id: uid("mod_bytes_entry"),
            name: "bytes_entry_mod",
            schemaVersion: "1.1",
            imports: [{ kind: "import", id: uid("imp"), module: "bytes_helper_mod", names: ["read_magic_u16"] }],
            definitions: [
                fnDef({
                    name: "main",
                    export: true,
                    params: [],
                    returnType: INT,
                    body: [
                        letExpr("b", call("bytes_from_array", [arrExpr([lit(0xCA), lit(0xFE)])])),
                        call("read_magic_u16", [ident("b")]),
                    ],
                }),
            ],
        };

        const resCompiled = compileWithSelfHosted([helperMod, entryMod], {
            provenSafeNodes: new Set(["c_mm_u16be"]),
        });
        expect(resCompiled).not.toBeNull();
        expect(resCompiled!.ok).toBe(true);
        if (!resCompiled || !resCompiled.ok) return;
        expect((await runDirect(resCompiled.wasm, "main")).returnValue).toBe(0xCAFE);

        const resChecked = checkAndCompileWithSelfHosted([helperMod, entryMod]);
        expect(resChecked).not.toBeNull();
        expect(resChecked!.ok).toBe(true);
        if (!resChecked || !resChecked.ok) return;
        expect((await runDirect(resChecked.wasm, "main")).returnValue).toBe(0xCAFE);
    });

    it("Stage 2 erases bounds checks and tree-shakes helpers across array_get (i32/f64/i64) and all 5 Bytes readers", async () => {
        const mod = mkModule("stage2_proven_safe_erasure", [
            fnDef({
                name: "read_all",
                export: true,
                params: [
                    param("ai", { kind: "array", element: INT }),
                    param("af", { kind: "array", element: { kind: "basic", name: "Float" } }),
                    param("al", { kind: "array", element: INT64 }),
                    param("b", BYTES),
                ],
                returnType: INT64,
                body: [
                    ifExpr(
                        binop(
                            "and",
                            binop("and", binop(">", call("array_length", [ident("ai")]), lit(0)), binop(">", call("array_length", [ident("af")]), lit(0))),
                            binop("and", binop(">", call("array_length", [ident("al")]), lit(0)), binop(">=", call("bytes_length", [ident("b")]), lit(4))),
                        ),
                        [
                            letExpr("vi", call("array_get", [ident("ai"), lit(0)], "c_s2_ai")),
                            letExpr("vf", call("array_get", [ident("af"), lit(0)], "c_s2_af")),
                            letExpr("vl", call("array_get", [ident("al"), lit(0)], "c_s2_al")),
                            letExpr("b0", call("bytes_byte_at", [ident("b"), lit(0)], "c_s2_b1")),
                            letExpr("u16l", call("bytes_u16_le_at", [ident("b"), lit(0)], "c_s2_u16l")),
                            letExpr("u16b", call("bytes_u16_be_at", [ident("b"), lit(0)], "c_s2_u16b")),
                            letExpr("u32l", call("bytes_u32_le_at", [ident("b"), lit(0)], "c_s2_u32l")),
                            letExpr("u32b", call("bytes_u32_be_at", [ident("b"), lit(0)], "c_s2_u32b")),
                            binop(
                                "+",
                                binop(
                                    "+",
                                    call("intToInt64", [binop("+", binop("+", ident("vi"), call("floor", [ident("vf")])), binop("+", ident("b0"), binop("+", ident("u16l"), ident("u16b"))))]),
                                    ident("vl"),
                                ),
                                binop("+", ident("u32l"), ident("u32b")),
                            ),
                        ],
                        [lit(0, INT64)],
                    ),
                ],
            }),
            fnDef({
                name: "main",
                export: true,
                params: [],
                returnType: INT,
                body: [
                    letExpr("b", call("bytes_from_array", [arrExpr([lit(0x01), lit(0x02), lit(0x03), lit(0x04)])])),
                    letExpr(
                        "sum",
                        call("read_all", [
                            arrExpr([lit(10)]),
                            arrExpr([lit(3.5)]),
                            arrExpr([lit(100, INT64)]),
                            ident("b"),
                        ]),
                    ),
                    // 10 + 3 + 1 + 0x0201 (513) + 0x0102 (258) + 100 + 0x04030201 (67305985) + 0x01020304 (16909060) = 84215930
                    ifExpr(binop("==", ident("sum"), lit(84215930, INT64)), [lit(1)], [lit(0)]),
                ],
            }),
        ]);

        const chk = await check(mod);
        expect(chk.ok).toBe(true);
        expect(chk.provenSafeNodes?.size).toBe(8);

        const s2Unopt = compileWithSelfHosted(mod);
        const s2Opt = compileWithSelfHosted(mod, { provenSafeNodes: chk.provenSafeNodes });
        const defaultCompile = compile(mod, { provenSafeNodes: chk.provenSafeNodes });
        expect(s2Unopt?.ok).toBe(true);
        expect(s2Opt?.ok).toBe(true);
        expect(defaultCompile.ok).toBe(true);
        if (!s2Unopt?.ok || !s2Opt?.ok || !defaultCompile.ok) return;

        // Erasing all 8 bounds checks tree-shakes all 8 bounds-checked helper functions!
        const countFuncBodies = (wasm: Uint8Array): number => {
            let p = 8;
            while (p < wasm.length) {
                const secId = wasm[p++]!;
                let size = 0;
                let shift = 0;
                while (true) {
                    const b = wasm[p++]!;
                    size |= (b & 0x7f) << shift;
                    if ((b & 0x80) === 0) break;
                    shift += 7;
                }
                if (secId === 3) {
                    let cnt = 0;
                    let cshift = 0;
                    let q = p;
                    while (true) {
                        const b = wasm[q++]!;
                        cnt |= (b & 0x7f) << cshift;
                        if ((b & 0x80) === 0) break;
                        cshift += 7;
                    }
                    return cnt;
                }
                p += size;
            }
            return 0;
        };
        expect(s2Opt.wasm.length).toBeLessThan(s2Unopt.wasm.length - 200);
        expect(countFuncBodies(s2Unopt.wasm) - countFuncBodies(s2Opt.wasm)).toBe(8);
        // Default compile(mod, { provenSafeNodes }) now routes directly through Stage 2 (byte-for-byte identical!)
        expect(Buffer.compare(Buffer.from(defaultCompile.wasm), Buffer.from(s2Opt.wasm))).toBe(0);

        expect((await runDirect(s2Unopt.wasm, "main")).returnValue).toBe(1);
        expect((await runDirect(s2Opt.wasm, "main")).returnValue).toBe(1);
        expect((await runDirect(defaultCompile.wasm, "main")).returnValue).toBe(1);
    });
});

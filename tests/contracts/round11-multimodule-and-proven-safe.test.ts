// =============================================================================
// Round 11: Multi-Module provenSafeNodes Wiring & Proven-Safe Callee Analysis
// =============================================================================
// Covers:
//   1. p11-1 [P1]: compileMultiModule() automatically forwards provenSafeNodes
//      into compile() (Stage 2 WASM bounds-check erasure, smaller binary, fewer
//      functions, exact runtime parity, plus explicit options override).
//   2. p11-2 (Part A) [P1]:
//      - Unannotated `let` return-type inference for user callees, builtins
//        (e.g. `int64ToInt`), and compound expressions (`binop`/`unop`/`if`/`block`/`match`)
//      - Verified callee postconditions (`calleePres => calleePost`) on `let`
//        bindings (Int, Bytes, Array, `implies` postconditions, self-shadowing)
//      - Soundness negatives: unsatisfied callee preconditions, untranslatable
//        callee preconditions, direct recursion, mutual recursion, and local shadowing
//      - Partial `and` branch guard preservation in `then` without falsely
//        negating partial conjuncts in `else`, plus De Morgan `or` in `else`

import { describe, it, expect, beforeEach } from "vitest";
import { check } from "../../src/check.js";
import { compileMultiModule } from "../../src/multi-module.js";
import { runDirect } from "../../src/codegen/runner.js";
import { clearVerificationCache } from "../../src/contracts/verify.js";
import { analyzeProvenSafeChecks } from "../../src/contracts/proven-safe.js";
import type {
    Contract,
    EdictModule,
    Expression,
    FunctionDef,
    MatchArm,
    Param,
    TypeExpr,
} from "../../src/ast/nodes.js";

let seq = 0;
function uid(prefix: string): string {
    return `${prefix}_${++seq}`;
}

const INT: TypeExpr = { kind: "basic", name: "Int" };
const INT64: TypeExpr = { kind: "basic", name: "Int64" };
const BOOL: TypeExpr = { kind: "basic", name: "Bool" };
const STR: TypeExpr = { kind: "basic", name: "String" };
const BYTES: TypeExpr = { kind: "basic", name: "Bytes" };
const ARR = (element: TypeExpr): TypeExpr => ({ kind: "array", element });

const lit = (value: number | string | boolean, type?: TypeExpr): Expression => ({
    kind: "literal",
    id: uid("lit"),
    value,
    ...(type ? { type } : {}),
});
const ident = (name: string): Expression => ({ kind: "ident", id: uid("id"), name });
const binop = (
    op: "+" | "-" | "*" | "/" | "%" | "==" | "!=" | "<" | ">" | "<=" | ">=" | "and" | "or" | "implies",
    left: Expression,
    right: Expression,
    explicitId?: string,
): Expression => ({ kind: "binop", id: explicitId ?? uid("bin"), op, left, right });
const unop = (op: "-" | "not", operand: Expression): Expression => ({
    kind: "unop",
    id: uid("un"),
    op,
    operand,
});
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
const blockExpr = (body: Expression[]): Expression => ({
    kind: "block",
    id: uid("blk"),
    body,
});
const matchExpr = (target: Expression, arms: MatchArm[]): Expression => ({
    kind: "match",
    id: uid("match"),
    target,
    arms,
});
const arrExpr = (elements: Expression[]): Expression => ({ kind: "array", id: uid("arr"), elements });
const param = (name: string, type: TypeExpr): Param => ({ kind: "param", id: uid("p"), name, type });
const pre = (condition: Expression): Contract => ({ kind: "pre", id: uid("pre"), condition });
const post = (condition: Expression): Contract => ({ kind: "post", id: uid("post"), condition });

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

function mkModule(
    name: string,
    definitions: EdictModule["definitions"],
    imports: EdictModule["imports"] = [],
): EdictModule {
    return {
        kind: "module",
        id: uid(`mod_${name}`),
        name,
        schemaVersion: "1.1",
        imports,
        definitions,
    };
}

/** Count defined WASM functions (section ID 3) in a compiled WASM binary. */
function countFuncBodies(wasm: Uint8Array): number {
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
}

beforeEach(() => {
    clearVerificationCache();
});

// =============================================================================
// 1. p11-1 [P1]: compileMultiModule() automatic provenSafeNodes wiring
// =============================================================================

describe("p11-1: compileMultiModule() automatically erases proven-safe bounds checks in Stage 2", () => {
    function buildTwoModuleArchive(): [EdictModule, EdictModule] {
        const readerMod = mkModule("archive_reader", [
            fnDef({
                name: "find_header",
                export: true,
                params: [param("buf", BYTES)],
                returnType: INT,
                contracts: [
                    post(binop("and",
                        binop(">=", ident("result"), lit(-1)),
                        binop("<", ident("result"), call("bytes_length", [ident("buf")])),
                    )),
                    post(binop("implies",
                        binop(">=", ident("result"), lit(0)),
                        binop("<=", binop("+", ident("result"), lit(22)), call("bytes_length", [ident("buf")])),
                    )),
                ],
                body: [
                    ifExpr(
                        binop(">=", call("bytes_length", [ident("buf")]), lit(22)),
                        [lit(0)],
                        [lit(-1)],
                    ),
                ],
            }),
            fnDef({
                name: "read_first_elem",
                export: true,
                params: [param("xs", ARR(INT))],
                returnType: INT,
                body: [
                    ifExpr(
                        binop(">", call("array_length", [ident("xs")]), lit(0)),
                        [call("array_get", [ident("xs"), lit(0)], "c_mm_arr_get")],
                        [lit(0)],
                    ),
                ],
            }),
        ]);

        const entryMod = mkModule(
            "archive_entry",
            [
                fnDef({
                    name: "parse_archive",
                    export: true,
                    params: [param("buf", BYTES), param("xs", ARR(INT))],
                    returnType: INT64,
                    body: [
                        // Unannotated `let pos = find_header(buf)` — proves downstream reads via callee postcondition!
                        letExpr("pos", call("find_header", [ident("buf")])),
                        ifExpr(
                            binop(">=", ident("pos"), lit(0)),
                            [
                                letExpr("tag", call("bytes_u16_le_at", [ident("buf"), binop("+", ident("pos"), lit(10))], "c_mm_u16_le")),
                                letExpr("size", call("bytes_u32_le_at", [ident("buf"), binop("+", ident("pos"), lit(16))], "c_mm_u32_le")),
                                letExpr("first", call("read_first_elem", [ident("xs")])),
                                binop("+", call("intToInt64", [binop("+", ident("tag"), ident("first"))]), ident("size")),
                            ],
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
                        // 22-byte header: bytes[10..11] = [0x34, 0x12] -> u16_le = 0x1234 (4660)
                        //                 bytes[16..19] = [0x01, 0x00, 0x00, 0x00] -> u32_le = 1
                        letExpr("buf", call("bytes_from_array", [
                            arrExpr([
                                lit(0), lit(0), lit(0), lit(0), lit(0),
                                lit(0), lit(0), lit(0), lit(0), lit(0),
                                lit(0x34), lit(0x12),
                                lit(0), lit(0), lit(0), lit(0),
                                lit(0x01), lit(0x00), lit(0x00), lit(0x00),
                                lit(0), lit(0),
                            ]),
                        ])),
                        letExpr("xs", arrExpr([lit(39)])),
                        // 4660 + 39 + 1 = 4700
                        call("int64ToInt", [call("parse_archive", [ident("buf"), ident("xs")])]),
                    ],
                }),
            ],
            [
                {
                    kind: "import",
                    id: uid("imp"),
                    module: "archive_reader",
                    names: ["find_header", "read_first_elem"],
                },
            ],
        );

        return [readerMod, entryMod];
    }

    it("erases proven-safe array_get and bytes_u{16,32}_le_at in Stage 2 WASM with zero manual options and exact runtime parity", async () => {
        const [readerMod, entryMod] = buildTwoModuleArchive();

        // Default compileMultiModule (no manual provenSafeNodes option)
        const optRes = await compileMultiModule([readerMod, entryMod]);
        expect(optRes.ok, JSON.stringify(optRes.errors)).toBe(true);
        if (!optRes.ok || !optRes.wasm) return;

        // Verify provenSafeNodes contains all 3 checks (array_get + u16_le + u32_le)
        expect(optRes.provenSafeNodes?.has("c_mm_arr_get")).toBe(true);
        expect(optRes.provenSafeNodes?.has("c_mm_u16_le")).toBe(true);
        expect(optRes.provenSafeNodes?.has("c_mm_u32_le")).toBe(true);

        // Baseline: explicit empty provenSafeNodes overrides automatic erasure
        const unoptRes = await compileMultiModule([readerMod, entryMod], {
            provenSafeNodes: new Set<string>(),
        });
        expect(unoptRes.ok, JSON.stringify(unoptRes.errors)).toBe(true);
        if (!unoptRes.ok || !unoptRes.wasm) return;

        // Default compileMultiModule must emit a smaller binary and fewer WASM functions
        // because all 3 bounds-checked helper functions are tree-shaken away.
        expect(optRes.wasm.length).toBeLessThan(unoptRes.wasm.length);
        expect(countFuncBodies(optRes.wasm)).toBeLessThan(countFuncBodies(unoptRes.wasm));
        expect(countFuncBodies(unoptRes.wasm) - countFuncBodies(optRes.wasm)).toBe(3);

        // Exact runtime parity between optimized default and unoptimized baseline
        const runOpt = await runDirect(optRes.wasm, "main");
        const runUnopt = await runDirect(unoptRes.wasm, "main");
        expect(runOpt.exitCode).toBe(0);
        expect(runOpt.returnValue).toBe(4700);
        expect(runUnopt.exitCode).toBe(0);
        expect(runUnopt.returnValue).toBe(4700);
    });
});

// =============================================================================
// 2. p11-2 (Part A) Problem 1: Unannotated `let` return-type & sort inference
// =============================================================================

describe("p11-2a Problem 1: Unannotated let sort inference for callees, builtins, and compound exprs", () => {
    it("preserves branch guards on unannotated `let pos = find_header(buf)` and `let lo = int64ToInt(lo64)`", async () => {
        const idU16 = "c_unannot_u16";
        const idU32 = "c_unannot_u32";
        const idLoRead = "c_unannot_lo_u32";
        const idCompoundIf = "c_unannot_if_read";
        const idCompoundBlk = "c_unannot_blk_read";
        const idCompoundMatch = "c_unannot_match_read";
        const idCompoundBinop = "c_unannot_binop_read";

        const mod = mkModule("unannotated_let_inference", [
            // User function with NO postconditions — only returnType: Int
            fnDef({
                name: "find_header",
                params: [param("buf", BYTES)],
                returnType: INT,
                body: [
                    ifExpr(
                        binop(">=", call("bytes_length", [ident("buf")]), lit(22)),
                        [lit(0)],
                        [lit(-1)],
                    ),
                ],
            }),
            fnDef({
                name: "scan_buffer",
                params: [param("buf", BYTES), param("lo64", INT64), param("s", STR), param("flag", BOOL)],
                returnType: INT,
                body: [
                    // 1. Unannotated call to user function
                    letExpr("pos", call("find_header", [ident("buf")])),
                    letExpr(
                        "r1",
                        ifExpr(
                            binop("and",
                                binop(">=", ident("pos"), lit(0)),
                                binop("<=", binop("+", ident("pos"), lit(22)), call("bytes_length", [ident("buf")])),
                            ),
                            [
                                letExpr("a", call("bytes_u16_le_at", [ident("buf"), binop("+", ident("pos"), lit(10))], idU16)),
                                letExpr("b", call("bytes_u32_le_at", [ident("buf"), binop("+", ident("pos"), lit(16))], idU32)),
                                binop("+", ident("a"), call("int64ToInt", [ident("b")])),
                            ],
                            [lit(-1)],
                        ),
                    ),
                    // 2. Unannotated call to builtin int64ToInt
                    letExpr("lo", call("int64ToInt", [ident("lo64")])),
                    letExpr(
                        "r2",
                        ifExpr(
                            binop("and",
                                binop(">=", ident("lo"), lit(0)),
                                binop("<=", binop("+", ident("lo"), lit(4)), call("bytes_length", [ident("buf")])),
                            ),
                            [call("int64ToInt", [call("bytes_u32_le_at", [ident("buf"), ident("lo")], idLoRead)])],
                            [lit(0)],
                        ),
                    ),
                    // 3. Unannotated `if` with unmodeled condition returning Int
                    letExpr(
                        "ifIdx",
                        ifExpr(
                            binop("==", call("string_length", [ident("s")]), lit(3)),
                            [call("find_header", [ident("buf")])],
                            [lit(0)],
                        ),
                    ),
                    letExpr(
                        "r3",
                        ifExpr(
                            binop("and",
                                binop(">=", ident("ifIdx"), lit(0)),
                                binop("<", ident("ifIdx"), call("bytes_length", [ident("buf")])),
                            ),
                            [call("bytes_byte_at", [ident("buf"), ident("ifIdx")], idCompoundIf)],
                            [lit(0)],
                        ),
                    ),
                    // 4. Unannotated `block` returning Int
                    letExpr(
                        "blkIdx",
                        blockExpr([
                            letExpr("tmp", call("string_length", [ident("s")])),
                            unop("-", binop("+", ident("tmp"), lit(1))),
                        ]),
                    ),
                    letExpr(
                        "r4",
                        ifExpr(
                            binop("and",
                                binop(">=", ident("blkIdx"), lit(0)),
                                binop("<", ident("blkIdx"), call("bytes_length", [ident("buf")])),
                            ),
                            [call("bytes_byte_at", [ident("buf"), ident("blkIdx")], idCompoundBlk)],
                            [lit(0)],
                        ),
                    ),
                    // 5. Unannotated `match` returning Int
                    letExpr(
                        "mIdx",
                        matchExpr(ident("flag"), [
                            { kind: "arm", id: uid("arm"), pattern: { kind: "literal_pattern", value: true }, body: [call("find_header", [ident("buf")])] },
                            { kind: "arm", id: uid("arm"), pattern: { kind: "wildcard" }, body: [lit(0)] },
                        ]),
                    ),
                    letExpr(
                        "r5",
                        ifExpr(
                            binop("and",
                                binop(">=", ident("mIdx"), lit(0)),
                                binop("<", ident("mIdx"), call("bytes_length", [ident("buf")])),
                            ),
                            [call("bytes_byte_at", [ident("buf"), ident("mIdx")], idCompoundMatch)],
                            [lit(0)],
                        ),
                    ),
                    // 6. Unannotated `binop` where one operand is an unmodeled call
                    letExpr("bIdx", binop("+", call("string_length", [ident("s")]), lit(2))),
                    letExpr(
                        "r6",
                        ifExpr(
                            binop("and",
                                binop(">=", ident("bIdx"), lit(0)),
                                binop("<", ident("bIdx"), call("bytes_length", [ident("buf")])),
                            ),
                            [call("bytes_byte_at", [ident("buf"), ident("bIdx")], idCompoundBinop)],
                            [lit(0)],
                        ),
                    ),
                    binop("+", binop("+", ident("r1"), ident("r2")), binop("+", binop("+", ident("r3"), ident("r4")), binop("+", ident("r5"), ident("r6")))),
                ],
            }),
        ]);

        const ck = await check(mod);
        expect(ck.ok, JSON.stringify(ck.errors)).toBe(true);

        const report = analyzeProvenSafeChecks(mod);
        for (const safeId of [idU16, idU32, idLoRead, idCompoundIf, idCompoundBlk, idCompoundMatch, idCompoundBinop]) {
            expect(report.provenBytesAtIds.has(safeId), `expected ${safeId} to be proven safe`).toBe(true);
            expect(ck.provenSafeNodes?.has(safeId)).toBe(true);
        }
    });

    it("does not assume int64ToInt(lo64) == lo64 (soundness negative against i64->i32 truncation)", () => {
        const idUnguarded = "c_i64_trunc_unguarded";
        const mod = mkModule("int64_truncation_soundness", [
            fnDef({
                name: "trunc_bad",
                params: [param("buf", BYTES), param("lo64", INT64)],
                returnType: INT,
                contracts: [
                    pre(binop("and",
                        binop(">=", ident("lo64"), lit(0, INT64)),
                        binop("<", ident("lo64"), call("bytes_length", [ident("buf")])),
                    )),
                ],
                body: [
                    letExpr("lo", call("int64ToInt", [ident("lo64")])),
                    call("bytes_byte_at", [ident("buf"), ident("lo")], idUnguarded),
                ],
            }),
        ]);

        const report = analyzeProvenSafeChecks(mod);
        expect(report.provenBytesAtIds.has(idUnguarded)).toBe(false);
    });
});

// =============================================================================
// 3. p11-2 (Part A) Problem 2: Verified callee postconditions & soundness
// =============================================================================

describe("p11-2a Problem 2: Verified callee postconditions on let bindings", () => {
    it("proves downstream bytes_u16_le_at and bytes_u32_le_at from find_header postconditions without redundant local guards", async () => {
        const idSafeU16 = "c_post_u16_safe";
        const idSafeU32 = "c_post_u32_safe";
        const idOobOffset = "c_post_u32_oob";
        const idOutsideIf = "c_post_outside_if";

        // Realistic self-recursive scanner + wrapper find_header + caller parse_archive
        const mod = mkModule("callee_postconditions_archive", [
            fnDef({
                name: "find_header_scan",
                params: [param("buf", BYTES), param("pos", INT)],
                returnType: INT,
                contracts: [
                    pre(binop("and",
                        binop(">=", ident("pos"), lit(0)),
                        binop("<=", ident("pos"), call("bytes_length", [ident("buf")])),
                    )),
                    post(binop("and",
                        binop(">=", ident("result"), lit(-1)),
                        binop("<", ident("result"), call("bytes_length", [ident("buf")])),
                    )),
                    post(binop("implies",
                        binop(">=", ident("result"), lit(0)),
                        binop("<=", binop("+", ident("result"), lit(22)), call("bytes_length", [ident("buf")])),
                    )),
                ],
                body: [
                    ifExpr(
                        binop(">", binop("+", ident("pos"), lit(22)), call("bytes_length", [ident("buf")])),
                        [lit(-1)],
                        [
                            ifExpr(
                                binop("==", call("bytes_byte_at", [ident("buf"), ident("pos")]), lit(0x50)),
                                [ident("pos")],
                                [call("find_header_scan", [ident("buf"), binop("+", ident("pos"), lit(1))])],
                            ),
                        ],
                    ),
                ],
            }),
            fnDef({
                name: "find_header",
                params: [param("buf", BYTES)],
                returnType: INT,
                contracts: [
                    post(binop("and",
                        binop(">=", ident("result"), lit(-1)),
                        binop("<", ident("result"), call("bytes_length", [ident("buf")])),
                    )),
                    post(binop("implies",
                        binop(">=", ident("result"), lit(0)),
                        binop("<=", binop("+", ident("result"), lit(22)), call("bytes_length", [ident("buf")])),
                    )),
                ],
                body: [call("find_header_scan", [ident("buf"), lit(0)])],
            }),
            fnDef({
                name: "parse_archive",
                params: [param("buf", BYTES)],
                returnType: INT64,
                body: [
                    // NO `: Int` annotation on `let pos` and NO `pos + 22 <= bytes_length(buf)` guard!
                    letExpr("pos", call("find_header", [ident("buf")])),
                    letExpr("unguarded", call("bytes_u16_le_at", [ident("buf"), binop("+", ident("pos"), lit(10))], idOutsideIf)),
                    ifExpr(
                        binop(">=", ident("pos"), lit(0)),
                        [
                            letExpr("a", call("bytes_u16_le_at", [ident("buf"), binop("+", ident("pos"), lit(10))], idSafeU16)),
                            letExpr("b", call("bytes_u32_le_at", [ident("buf"), binop("+", ident("pos"), lit(16))], idSafeU32)),
                            // pos + 20 + 4 = pos + 24 > pos + 22 -> MUST NOT be proven safe!
                            letExpr("c", call("bytes_u32_le_at", [ident("buf"), binop("+", ident("pos"), lit(20))], idOobOffset)),
                            binop("+", call("intToInt64", [binop("+", ident("a"), ident("unguarded"))]), binop("+", ident("b"), ident("c"))),
                        ],
                        [lit(-1, INT64)],
                    ),
                ],
            }),
        ]);

        const ck = await check(mod);
        expect(ck.ok, JSON.stringify(ck.errors)).toBe(true);

        const report = analyzeProvenSafeChecks(mod);
        expect(report.provenBytesAtIds.has(idSafeU16)).toBe(true);
        expect(report.provenBytesAtIds.has(idSafeU32)).toBe(true);
        expect(ck.provenSafeNodes?.has(idSafeU16)).toBe(true);
        expect(ck.provenSafeNodes?.has(idSafeU32)).toBe(true);

        // Soundness negatives: out-of-range offset (+20 with width 4) and unguarded call before `if (pos >= 0)`
        expect(report.provenBytesAtIds.has(idOobOffset)).toBe(false);
        expect(report.provenBytesAtIds.has(idOutsideIf)).toBe(false);
    });

    it("propagates Bytes and Array length postconditions on callee return values and handles self-shadowing", async () => {
        const idBytesPost = "c_bytes_ret_post";
        const idArrPost = "c_arr_ret_post";
        const idShadowSafe = "c_self_shadow_safe";

        const mod = mkModule("callee_bytes_array_post", [
            fnDef({
                name: "make_header",
                params: [param("buf", BYTES)],
                returnType: BYTES,
                contracts: [
                    post(binop(">=", call("bytes_length", [ident("result")]), lit(8))),
                ],
                body: [
                    ifExpr(
                        binop(">=", call("bytes_length", [ident("buf")]), lit(8)),
                        [ident("buf")],
                        [call("string_to_bytes", [lit("12345678")])],
                    ),
                ],
            }),
            fnDef({
                name: "keep_len",
                params: [param("xs", ARR(INT))],
                returnType: ARR(INT),
                contracts: [
                    post(binop("==", call("array_length", [ident("result")]), call("array_length", [ident("xs")]))),
                ],
                body: [call("array_reverse", [ident("xs")])],
            }),
            fnDef({
                name: "consume_helpers",
                params: [param("buf", BYTES), param("xs", ARR(INT))],
                returnType: INT,
                body: [
                    letExpr("hdr", call("make_header", [ident("buf")])),
                    letExpr("v1", call("int64ToInt", [call("bytes_u32_le_at", [ident("hdr"), lit(4)], idBytesPost)])),
                    // Self-shadow `buf` using old `buf` as argument
                    letExpr("buf", call("make_header", [ident("buf")])),
                    letExpr("v2", call("bytes_u16_le_at", [ident("buf"), lit(6)], idShadowSafe)),
                    letExpr("ys", call("keep_len", [ident("xs")])),
                    letExpr(
                        "v3",
                        ifExpr(
                            binop(">", call("array_length", [ident("xs")]), lit(0)),
                            [call("array_get", [ident("ys"), lit(0)], idArrPost)],
                            [lit(0)],
                        ),
                    ),
                    binop("+", binop("+", ident("v1"), ident("v2")), ident("v3")),
                ],
            }),
        ]);

        const ck = await check(mod);
        expect(ck.ok, JSON.stringify(ck.errors)).toBe(true);

        const report = analyzeProvenSafeChecks(mod);
        expect(report.provenBytesAtIds.has(idBytesPost)).toBe(true);
        expect(report.provenBytesAtIds.has(idShadowSafe)).toBe(true);
        expect(report.provenArrayGetIds.has(idArrPost)).toBe(true);
    });

    it("only asserts callee postcondition when callee precondition holds (soundness negative when pre is unsatisfied)", () => {
        const idPreSatisfied = "c_callee_pre_ok";
        const idPreUnsatisfied = "c_callee_pre_missing";
        const idPreUntranslatable = "c_callee_pre_untranslatable";

        const mod = mkModule("callee_precondition_soundness", [
            fnDef({
                name: "find_at",
                params: [param("buf", BYTES), param("start", INT)],
                returnType: INT,
                contracts: [
                    pre(binop("and",
                        binop(">=", ident("start"), lit(0)),
                        binop("<=", binop("+", ident("start"), lit(4)), call("bytes_length", [ident("buf")])),
                    )),
                    post(binop("and",
                        binop(">=", ident("result"), lit(0)),
                        binop("<=", binop("+", ident("result"), lit(4)), call("bytes_length", [ident("buf")])),
                    )),
                ],
                body: [ident("start")],
            }),
            fnDef({
                name: "find_with_str_pre",
                params: [param("buf", BYTES), param("tag", STR)],
                returnType: INT,
                contracts: [
                    // Untranslatable precondition in proven-safe.ts (string_length is unmodeled)
                    pre(binop(">", call("string_length", [ident("tag")]), lit(0))),
                    post(binop("and",
                        binop(">=", ident("result"), lit(0)),
                        binop("<=", binop("+", ident("result"), lit(4)), call("bytes_length", [ident("buf")])),
                    )),
                ],
                body: [lit(0)],
            }),
            fnDef({
                name: "good_caller",
                params: [param("buf", BYTES), param("start", INT)],
                returnType: INT64,
                body: [
                    ifExpr(
                        binop("and",
                            binop(">=", ident("start"), lit(0)),
                            binop("<=", binop("+", ident("start"), lit(4)), call("bytes_length", [ident("buf")])),
                        ),
                        [
                            letExpr("pos", call("find_at", [ident("buf"), ident("start")])),
                            call("bytes_u32_le_at", [ident("buf"), ident("pos")], idPreSatisfied),
                        ],
                        [lit(-1, INT64)],
                    ),
                ],
            }),
            fnDef({
                name: "bad_caller_missing_pre",
                params: [param("buf", BYTES), param("start", INT)],
                returnType: INT64,
                body: [
                    // Precondition NOT satisfied at callsite!
                    letExpr("pos", call("find_at", [ident("buf"), ident("start")])),
                    call("bytes_u32_le_at", [ident("buf"), ident("pos")], idPreUnsatisfied),
                ],
            }),
            fnDef({
                name: "bad_caller_untranslatable_pre",
                params: [param("buf", BYTES), param("tag", STR)],
                returnType: INT64,
                body: [
                    letExpr("pos", call("find_with_str_pre", [ident("buf"), ident("tag")])),
                    call("bytes_u32_le_at", [ident("buf"), ident("pos")], idPreUntranslatable),
                ],
            }),
        ]);

        const report = analyzeProvenSafeChecks(mod);
        expect(report.provenBytesAtIds.has(idPreSatisfied)).toBe(true);
        expect(report.provenBytesAtIds.has(idPreUnsatisfied)).toBe(false);
        expect(report.provenBytesAtIds.has(idPreUntranslatable)).toBe(false);
    });

    it("does NOT circularly assert postconditions across direct or mutual recursion (2-cycle and 3-cycle)", () => {
        const idDirectRec = "c_direct_rec_read";
        const idMutualPing = "c_mutual_ping_read";
        const idMutualPong = "c_mutual_pong_read";
        const idCycle3 = "c_cycle3_read";

        const claimedPost = post(binop("and",
            binop(">=", ident("result"), lit(0)),
            binop("<=", binop("+", ident("result"), lit(4)), call("bytes_length", [ident("buf")])),
        ));

        const mod = mkModule("recursion_soundness", [
            // Direct recursion
            fnDef({
                name: "direct_rec",
                params: [param("buf", BYTES), param("n", INT)],
                returnType: INT,
                contracts: [claimedPost],
                body: [
                    ifExpr(
                        binop("<=", ident("n"), lit(0)),
                        [lit(0)],
                        [
                            letExpr("r", call("direct_rec", [ident("buf"), binop("-", ident("n"), lit(1))])),
                            call("int64ToInt", [call("bytes_u32_le_at", [ident("buf"), ident("r")], idDirectRec)]),
                        ],
                    ),
                ],
            }),
            // Mutual 2-cycle: ping <-> pong
            fnDef({
                name: "ping",
                params: [param("buf", BYTES), param("n", INT)],
                returnType: INT,
                contracts: [claimedPost],
                body: [
                    ifExpr(
                        binop("<=", ident("n"), lit(0)),
                        [lit(0)],
                        [
                            letExpr("r", call("pong", [ident("buf"), binop("-", ident("n"), lit(1))])),
                            call("int64ToInt", [call("bytes_u32_le_at", [ident("buf"), ident("r")], idMutualPing)]),
                        ],
                    ),
                ],
            }),
            fnDef({
                name: "pong",
                params: [param("buf", BYTES), param("n", INT)],
                returnType: INT,
                contracts: [claimedPost],
                body: [
                    ifExpr(
                        binop("<=", ident("n"), lit(0)),
                        [lit(0)],
                        [
                            letExpr("r", call("ping", [ident("buf"), binop("-", ident("n"), lit(1))])),
                            call("int64ToInt", [call("bytes_u32_le_at", [ident("buf"), ident("r")], idMutualPong)]),
                        ],
                    ),
                ],
            }),
            // Mutual 3-cycle: cycle_a -> cycle_b -> cycle_c -> cycle_a
            fnDef({
                name: "cycle_a",
                params: [param("buf", BYTES), param("n", INT)],
                returnType: INT,
                contracts: [claimedPost],
                body: [
                    letExpr("r", call("cycle_b", [ident("buf"), ident("n")])),
                    call("int64ToInt", [call("bytes_u32_le_at", [ident("buf"), ident("r")], idCycle3)]),
                ],
            }),
            fnDef({
                name: "cycle_b",
                params: [param("buf", BYTES), param("n", INT)],
                returnType: INT,
                contracts: [claimedPost],
                body: [call("cycle_c", [ident("buf"), ident("n")])],
            }),
            fnDef({
                name: "cycle_c",
                params: [param("buf", BYTES), param("n", INT)],
                returnType: INT,
                contracts: [claimedPost],
                body: [
                    ifExpr(
                        binop("<=", ident("n"), lit(0)),
                        [lit(0)],
                        [call("cycle_a", [ident("buf"), binop("-", ident("n"), lit(1))])],
                    ),
                ],
            }),
        ]);

        const report = analyzeProvenSafeChecks(mod);
        expect(report.provenBytesAtIds.has(idDirectRec)).toBe(false);
        expect(report.provenBytesAtIds.has(idMutualPing)).toBe(false);
        expect(report.provenBytesAtIds.has(idMutualPong)).toBe(false);
        expect(report.provenBytesAtIds.has(idCycle3)).toBe(false);
    });

    it("respects local shadowing when a parameter shadows a function name", () => {
        const idShadowedCall = "c_shadowed_fn_read";

        const mod = mkModule("shadowed_callee", [
            fnDef({
                name: "get_offset",
                params: [param("buf", BYTES)],
                returnType: INT,
                contracts: [
                    post(binop("and",
                        binop(">=", ident("result"), lit(0)),
                        binop("<=", binop("+", ident("result"), lit(4)), call("bytes_length", [ident("buf")])),
                    )),
                ],
                body: [lit(0)],
            }),
            fnDef({
                name: "caller_with_shadow",
                params: [
                    param("buf", BYTES),
                    param("get_offset", { kind: "fn_type", params: [BYTES], effects: ["pure"], returnType: INT }),
                ],
                returnType: INT64,
                body: [
                    letExpr("pos", call("get_offset", [ident("buf")])),
                    call("bytes_u32_le_at", [ident("buf"), ident("pos")], idShadowedCall),
                ],
            }),
        ]);

        const report = analyzeProvenSafeChecks(mod);
        expect(report.provenBytesAtIds.has(idShadowedCall)).toBe(false);
    });

    it("handles module consts in callee postconditions and refined param/return types soundly", async () => {
        const idConstPost = "c_const_post_u32";
        const idRefinedOk = "c_refined_callee_ok";
        const idRefinedMissingPre = "c_refined_callee_missing_pre";

        const mod = mkModule("callee_const_and_refinements", [
            {
                kind: "const",
                id: uid("const"),
                name: "HEADER_LEN",
                type: INT,
                value: lit(22),
            },
            fnDef({
                name: "locate_block",
                params: [param("buf", BYTES)],
                returnType: INT,
                contracts: [
                    post(binop("implies",
                        binop(">=", ident("result"), lit(0)),
                        binop("<=", binop("+", ident("result"), ident("HEADER_LEN")), call("bytes_length", [ident("buf")])),
                    )),
                ],
                body: [
                    ifExpr(
                        binop(">=", call("bytes_length", [ident("buf")]), ident("HEADER_LEN")),
                        [lit(0)],
                        [lit(-1)],
                    ),
                ],
            }),
            fnDef({
                name: "safe_step",
                params: [
                    param("n", {
                        kind: "refined",
                        id: uid("ref_p"),
                        base: INT,
                        variable: "v",
                        predicate: binop(">=", ident("v"), lit(0)),
                    }),
                ],
                returnType: {
                    kind: "refined",
                    id: uid("ref_r"),
                    base: INT,
                    variable: "r",
                    predicate: binop(">=", ident("r"), lit(0)),
                },
                body: [ident("n")],
            }),
            fnDef({
                name: "caller_const_and_refined",
                params: [param("buf", BYTES), param("n", INT)],
                returnType: INT64,
                body: [
                    letExpr("pos", call("locate_block", [ident("buf")])),
                    letExpr(
                        "a",
                        ifExpr(
                            binop(">=", ident("pos"), lit(0)),
                            [call("bytes_u32_le_at", [ident("buf"), binop("+", ident("pos"), lit(16))], idConstPost)],
                            [lit(0, INT64)],
                        ),
                    ),
                    letExpr(
                        "b",
                        ifExpr(
                            binop("and",
                                binop(">=", ident("n"), lit(0)),
                                binop("<", ident("n"), call("bytes_length", [ident("buf")])),
                            ),
                            [
                                letExpr("k", call("safe_step", [ident("n")])),
                                ifExpr(
                                    binop("<", ident("k"), call("bytes_length", [ident("buf")])),
                                    [call("intToInt64", [call("bytes_byte_at", [ident("buf"), ident("k")], idRefinedOk)])],
                                    [lit(0, INT64)],
                                ),
                            ],
                            [lit(0, INT64)],
                        ),
                    ),
                    binop("+", ident("a"), ident("b")),
                ],
            }),
            // Soundness negative: refined param precondition `n >= 0` NOT satisfied -> must NOT assume `k >= 0`!
            fnDef({
                name: "caller_refined_missing_pre",
                params: [param("buf", BYTES), param("n", INT)],
                returnType: INT,
                body: [
                    letExpr("k", call("safe_step", [ident("n")])),
                    ifExpr(
                        binop("<", ident("k"), call("bytes_length", [ident("buf")])),
                        [call("bytes_byte_at", [ident("buf"), ident("k")], idRefinedMissingPre)],
                        [lit(0)],
                    ),
                ],
            }),
        ]);

        const report = analyzeProvenSafeChecks(mod);
        expect(report.provenBytesAtIds.has(idConstPost)).toBe(true);
        expect(report.provenBytesAtIds.has(idRefinedOk)).toBe(true);
        expect(report.provenBytesAtIds.has(idRefinedMissingPre)).toBe(false);
    });
});

// =============================================================================
// 4. p11-2 (Part A) Problem 3: Partial `and` guard preservation & `else` soundness
// =============================================================================

describe("p11-2a Problem 3: Partial `and` branch guard preservation", () => {
    it("proves bytes_u32_le_at in then-branch of `if (i + 4 <= bytes_length(b) && unmodeled)` without falsely negating in else-branch", async () => {
        const idThenRead = "c_partial_and_then_u32";
        const idElseFalseDiv = "c_partial_and_else_false_div";
        const idOrElseRead = "c_demorgan_or_else_u32";
        const idLetBoolThen = "c_let_bool_partial_then_u32";
        const idLetBoolElseDiv = "c_let_bool_partial_else_div";

        const mod = mkModule("partial_and_guards", [
            fnDef({
                name: "scan_with_partial_and",
                params: [param("b", BYTES), param("s", STR), param("i", INT)],
                returnType: INT64,
                contracts: [pre(binop(">=", ident("i"), lit(0)))],
                body: [
                    // Direct `if (i + 4 <= bytes_length(b) && string_charCodeAt(s, i) == 98)`
                    ifExpr(
                        binop("and",
                            binop("<=", binop("+", ident("i"), lit(4)), call("bytes_length", [ident("b")])),
                            binop("==", call("string_charCodeAt", [ident("s"), ident("i")]), lit(98)),
                        ),
                        [
                            call("bytes_u32_le_at", [ident("b"), ident("i")], idThenRead),
                        ],
                        [
                            // Soundness negative: if `else` falsely assumed `!(i + 4 <= bytes_length(b))`
                            // (i.e. `i + 4 > bytes_length(b)`), then `(i + 4) - bytes_length(b)` would
                            // falsely appear strictly > 0 and this division would be marked proven-safe!
                            call("intToInt64", [
                                binop(
                                    "/",
                                    lit(100),
                                    binop("-", binop("+", ident("i"), lit(4)), call("bytes_length", [ident("b")])),
                                    idElseFalseDiv,
                                ),
                            ]),
                        ],
                    ),
                ],
            }),
            fnDef({
                name: "scan_with_demorgan_or",
                params: [param("b", BYTES), param("s", STR), param("i", INT)],
                returnType: INT64,
                contracts: [pre(binop(">=", ident("i"), lit(0)))],
                body: [
                    // Under negation in `else`: `!(a || b) == !a && !b`, so `i + 4 <= bytes_length(b)` holds!
                    ifExpr(
                        binop("or",
                            binop(">", binop("+", ident("i"), lit(4)), call("bytes_length", [ident("b")])),
                            binop("!=", call("string_charCodeAt", [ident("s"), ident("i")]), lit(98)),
                        ),
                        [lit(-1, INT64)],
                        [call("bytes_u32_le_at", [ident("b"), ident("i")], idOrElseRead)],
                    ),
                ],
            }),
            fnDef({
                name: "scan_with_let_bool",
                params: [param("b", BYTES), param("s", STR), param("i", INT)],
                returnType: INT64,
                contracts: [pre(binop(">=", ident("i"), lit(0)))],
                body: [
                    // Unannotated `let ok = (i + 4 <= bytes_length(b)) && (unmodeled)`
                    letExpr(
                        "ok",
                        binop("and",
                            binop("<=", binop("+", ident("i"), lit(4)), call("bytes_length", [ident("b")])),
                            binop("==", call("string_charCodeAt", [ident("s"), ident("i")]), lit(98)),
                        ),
                    ),
                    ifExpr(
                        ident("ok"),
                        [call("bytes_u32_le_at", [ident("b"), ident("i")], idLetBoolThen)],
                        [
                            call("intToInt64", [
                                binop(
                                    "/",
                                    lit(100),
                                    binop("-", binop("+", ident("i"), lit(4)), call("bytes_length", [ident("b")])),
                                    idLetBoolElseDiv,
                                ),
                            ]),
                        ],
                    ),
                ],
            }),
        ]);

        const ck = await check(mod);
        expect(ck.ok, JSON.stringify(ck.errors)).toBe(true);

        const report = analyzeProvenSafeChecks(mod);
        // Positive proofs
        expect(report.provenBytesAtIds.has(idThenRead)).toBe(true);
        expect(report.provenBytesAtIds.has(idOrElseRead)).toBe(true);
        expect(report.provenBytesAtIds.has(idLetBoolThen)).toBe(true);

        // Soundness negatives: `else` branch of `a && unmodeled` MUST NOT assume `!a`
        expect(report.provenDivIds.has(idElseFalseDiv)).toBe(false);
        expect(report.provenDivIds.has(idLetBoolElseDiv)).toBe(false);
    });
});

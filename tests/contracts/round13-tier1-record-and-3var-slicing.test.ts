// =============================================================================
// Round 13: Tier-1 SoundBuiltinSolver Record Postconditions & 3-Var Slicing
// =============================================================================
// Covers p13-2:
//   (a) Record-field postconditions (e.g. `post: result.body_start >= 0` and
//       `post: result.body_start >= 0 && result.body_start <= bytes_length(raw)`)
//       on functions returning multi-field Records with branching Bytes /
//       regexCaptures / array_length calls (HTTP/1.1 header parser shape).
//   (b) Unrelated 3-variable linear constraints in `pathConditions`
//       (e.g. `data_start + size + 2 <= len`) poisoning trivial 1-variable
//       call-site precondition proofs (e.g. `pre: size >= 0` inside the `else`
//       branch of `if size < 0`, chunked body decoder shape).
//   (c) Paired soundness negatives proving `SoundBuiltinSolver` returns `"sat"`
//       with verified counterexamples and NEVER false UNSAT.

import { describe, it, expect, beforeEach } from "vitest";
import { check } from "../../src/check.js";
import { checkAndCompileWithSelfHosted } from "../../src/codegen/self-hosted-compiler.js";
import {
    clearVerificationCache,
    contractVerifySync,
} from "../../src/contracts/verify.js";
import { createSoundBuiltinSolver } from "../../src/contracts/solver/sound-solver.js";
import type {
    Contract,
    Definition,
    EdictModule,
    Expression,
    FunctionDef,
    Param,
    RecordDef,
    TypeExpr,
} from "../../src/ast/nodes.js";

let seq = 0;
const nid = (prefix: string): string => `${prefix}-${++seq}`;

const INT: TypeExpr = { kind: "basic", name: "Int" };
const BOOL: TypeExpr = { kind: "basic", name: "Bool" };
const STR: TypeExpr = { kind: "basic", name: "String" };
const BYTES: TypeExpr = { kind: "basic", name: "Bytes" };
const NAMED = (name: string): TypeExpr => ({ kind: "named", name });
const ARR = (element: TypeExpr): TypeExpr => ({ kind: "array", element });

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
const access = (target: Expression, field: string): Expression => ({
    kind: "access",
    id: nid("acc"),
    target,
    field,
});
const binop = (
    op: "+" | "-" | "*" | "/" | "%" | "==" | "!=" | "<" | ">" | "<=" | ">=" | "and" | "or" | "implies",
    left: Expression,
    right: Expression,
): Expression => ({
    kind: "binop",
    id: nid("bin"),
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
const recExpr = (
    name: string,
    fields: { name: string; value: Expression }[],
): Expression => ({
    kind: "record_expr",
    id: nid("rec"),
    name,
    fields: fields.map(f => ({ kind: "field_init", name: f.name, value: f.value })),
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

function fnDef(
    overrides: Partial<FunctionDef> & { name: string; body: Expression[] },
): FunctionDef {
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

function recordDef(
    name: string,
    fields: { name: string; type: TypeExpr }[],
): RecordDef {
    return {
        kind: "record",
        id: nid(`recdef-${name}`),
        name,
        fields: fields.map(f => ({
            kind: "field",
            id: nid(`fld-${f.name}`),
            name: f.name,
            type: f.type,
        })),
    };
}

function mkModule(definitions: Definition[], name = "round13_tier1"): EdictModule {
    return {
        kind: "module",
        id: nid("mod"),
        name,
        imports: [],
        definitions,
    };
}

// =============================================================================
// Shared AST builders for (a): HTTP/1.1 header parser returning multi-field Record
// =============================================================================

function buildHttpHeaderParserModule(postContracts: Contract[]): EdictModule {
    const httpHeaderResultRec = recordDef("HttpHeaderResult", [
        { name: "status", type: INT },
        { name: "content_length", type: INT },
        { name: "is_chunked", type: BOOL },
        { name: "body_start", type: INT },
        { name: "error", type: STR },
    ]);

    const errResult = (msg: string): Expression =>
        recExpr("HttpHeaderResult", [
            { name: "status", value: lit(0) },
            { name: "content_length", value: lit(-1) },
            { name: "is_chunked", value: lit(false) },
            { name: "body_start", value: lit(0) },
            { name: "error", value: lit(msg) },
        ]);

    // Self-recursive CRLFCRLF scanner: returns index of "\r\n\r\n" or -1
    const findHeaderEnd = fnDef({
        name: "find_header_end",
        params: [param("raw", BYTES), param("pos", INT)],
        returnType: INT,
        contracts: [
            pre(binop("and", binop(">=", ident("pos"), lit(0)), binop("<=", ident("pos"), call("bytes_length", [ident("raw")])))),
            post(binop(
                "or",
                binop("==", ident("result"), lit(-1)),
                binop("and", binop(">=", ident("result"), ident("pos")), binop("<=", binop("+", ident("result"), lit(4)), call("bytes_length", [ident("raw")]))),
            )),
        ],
        body: [
            ifExpr(
                binop(">", binop("+", ident("pos"), lit(4)), call("bytes_length", [ident("raw")])),
                [lit(-1)],
                [
                    ifExpr(
                        binop(
                            "and",
                            binop(
                                "and",
                                binop("==", call("bytes_byte_at", [ident("raw"), ident("pos")]), lit(13)),
                                binop("==", call("bytes_byte_at", [ident("raw"), binop("+", ident("pos"), lit(1))]), lit(10)),
                            ),
                            binop(
                                "and",
                                binop("==", call("bytes_byte_at", [ident("raw"), binop("+", ident("pos"), lit(2))]), lit(13)),
                                binop("==", call("bytes_byte_at", [ident("raw"), binop("+", ident("pos"), lit(3))]), lit(10)),
                            ),
                        ),
                        [ident("pos")],
                        [call("find_header_end", [ident("raw"), binop("+", ident("pos"), lit(1))])],
                    ),
                ],
            ),
        ],
    });

    // Non-recursive 3-digit ASCII status parser using bytes_byte_at
    const parseStatus3 = fnDef({
        name: "parse_status3",
        params: [param("raw", BYTES), param("off", INT)],
        returnType: INT,
        contracts: [
            pre(binop(">=", ident("off"), lit(0))),
            post(binop("and", binop(">=", ident("result"), lit(-1)), binop("<=", ident("result"), lit(999)))),
        ],
        body: [
            letExpr("d0", binop("-", call("bytes_byte_at", [ident("raw"), ident("off")]), lit(48)), INT),
            letExpr("d1", binop("-", call("bytes_byte_at", [ident("raw"), binop("+", ident("off"), lit(1))]), lit(48)), INT),
            letExpr("d2", binop("-", call("bytes_byte_at", [ident("raw"), binop("+", ident("off"), lit(2))]), lit(48)), INT),
            ifExpr(
                binop(
                    "and",
                    binop("and", binop(">=", ident("d0"), lit(0)), binop("<=", ident("d0"), lit(9))),
                    binop(
                        "and",
                        binop("and", binop(">=", ident("d1"), lit(0)), binop("<=", ident("d1"), lit(9))),
                        binop("and", binop(">=", ident("d2"), lit(0)), binop("<=", ident("d2"), lit(9))),
                    ),
                ),
                [binop("+", binop("+", binop("*", ident("d0"), lit(100)), binop("*", ident("d1"), lit(10))), ident("d2"))],
                [lit(-1)],
            ),
        ],
    });

    // Multi-branch HTTP/1.1 header parser returning HttpHeaderResult
    const parseHttpHeaders = fnDef({
        name: "parse_http_headers",
        params: [param("raw", BYTES)],
        returnType: NAMED("HttpHeaderResult"),
        contracts: postContracts,
        body: [
            letExpr("len", call("bytes_length", [ident("raw")]), INT),
            letExpr("b0", call("bytes_byte_at", [ident("raw"), lit(0)]), INT),
            letExpr("b1", call("bytes_byte_at", [ident("raw"), lit(1)]), INT),
            letExpr("b2", call("bytes_byte_at", [ident("raw"), lit(2)]), INT),
            letExpr("b3", call("bytes_byte_at", [ident("raw"), lit(3)]), INT),
            ifExpr(
                binop(
                    "or",
                    binop("<", ident("len"), lit(16)),
                    binop(
                        "or",
                        binop("or", binop("!=", ident("b0"), lit(72)), binop("!=", ident("b1"), lit(84))),
                        binop("or", binop("!=", ident("b2"), lit(84)), binop("!=", ident("b3"), lit(80))),
                    ),
                ),
                [errResult("not_http")],
                [
                    letExpr("hdr_end", call("find_header_end", [ident("raw"), lit(0)]), INT),
                    ifExpr(
                        binop("<", ident("hdr_end"), lit(0)),
                        [errResult("incomplete")],
                        [
                            letExpr("hdr_bytes", call("bytes_slice", [ident("raw"), lit(0), ident("hdr_end")]), BYTES),
                            letExpr("hdr_text", call("bytes_to_string", [ident("hdr_bytes")]), STR),
                            letExpr("status_caps", call("regexCaptures", [lit("^HTTP/1\\.[01] ([0-9]{3})"), ident("hdr_text")]), ARR(STR)),
                            ifExpr(
                                binop("<", call("array_length", [ident("status_caps")]), lit(2)),
                                [errResult("bad_status_line")],
                                [
                                    letExpr("status", call("parse_status3", [ident("raw"), lit(9)]), INT),
                                    ifExpr(
                                        binop("<", ident("status"), lit(100)),
                                        [errResult("bad_status_code")],
                                        [
                                            letExpr("cl_caps", call("regexCaptures", [lit("Content-Length: ([0-9]+)"), ident("hdr_text")]), ARR(STR)),
                                            letExpr("te_caps", call("regexCaptures", [lit("Transfer-Encoding: (chunked)"), ident("hdr_text")]), ARR(STR)),
                                            letExpr("is_chunked", binop(">=", call("array_length", [ident("te_caps")]), lit(2)), BOOL),
                                            letExpr("body_start", binop("+", ident("hdr_end"), lit(4)), INT),
                                            ifExpr(
                                                ident("is_chunked"),
                                                [
                                                    recExpr("HttpHeaderResult", [
                                                        { name: "status", value: ident("status") },
                                                        { name: "content_length", value: lit(-1) },
                                                        { name: "is_chunked", value: lit(true) },
                                                        { name: "body_start", value: ident("body_start") },
                                                        { name: "error", value: lit("") },
                                                    ]),
                                                ],
                                                [
                                                    ifExpr(
                                                        binop(">=", call("array_length", [ident("cl_caps")]), lit(2)),
                                                        [
                                                            letExpr("cl_len", call("bytes_length", [ident("hdr_bytes")]), INT),
                                                            recExpr("HttpHeaderResult", [
                                                                { name: "status", value: ident("status") },
                                                                { name: "content_length", value: ident("cl_len") },
                                                                { name: "is_chunked", value: lit(false) },
                                                                { name: "body_start", value: ident("body_start") },
                                                                { name: "error", value: lit("") },
                                                            ]),
                                                        ],
                                                        [
                                                            recExpr("HttpHeaderResult", [
                                                                { name: "status", value: ident("status") },
                                                                { name: "content_length", value: lit(0) },
                                                                { name: "is_chunked", value: lit(false) },
                                                                { name: "body_start", value: ident("body_start") },
                                                                { name: "error", value: lit("") },
                                                            ]),
                                                        ],
                                                    ),
                                                ],
                                            ),
                                        ],
                                    ),
                                ],
                            ),
                        ],
                    ),
                ],
            ),
        ],
    });

    const mainFn = fnDef({
        name: "main",
        params: [],
        returnType: INT,
        body: [
            letExpr("r", call("parse_http_headers", [call("string_to_bytes", [lit("HTTP/1.1 200 OK\r\n\r\n")])]), NAMED("HttpHeaderResult")),
            access(ident("r"), "body_start"),
        ],
    });

    return mkModule([httpHeaderResultRec, findHeaderEnd, parseStatus3, parseHttpHeaders, mainFn]);
}

// =============================================================================
// Shared AST builders for (b): Chunked body decoder with 3-var pathConditions
// =============================================================================

function buildChunkedDecoderModule(opts: {
    calleePreMinSize: number;
    inlineHexParser: boolean;
}): EdictModule {
    const findCrlf = fnDef({
        name: "find_crlf",
        params: [param("raw", BYTES), param("pos", INT)],
        returnType: INT,
        contracts: [
            pre(binop("and", binop(">=", ident("pos"), lit(0)), binop("<=", ident("pos"), call("bytes_length", [ident("raw")])))),
            post(binop(
                "or",
                binop("==", ident("result"), lit(-1)),
                binop("and", binop(">=", ident("result"), ident("pos")), binop("<=", binop("+", ident("result"), lit(2)), call("bytes_length", [ident("raw")]))),
            )),
        ],
        body: [
            ifExpr(
                binop(">", binop("+", ident("pos"), lit(2)), call("bytes_length", [ident("raw")])),
                [lit(-1)],
                [
                    ifExpr(
                        binop(
                            "and",
                            binop("==", call("bytes_byte_at", [ident("raw"), ident("pos")]), lit(13)),
                            binop("==", call("bytes_byte_at", [ident("raw"), binop("+", ident("pos"), lit(1))]), lit(10)),
                        ),
                        [ident("pos")],
                        [call("find_crlf", [ident("raw"), binop("+", ident("pos"), lit(1))])],
                    ),
                ],
            ),
        ],
    });

    // Non-recursive multi-branch hex digit parser (produces nested ITE when inlined!)
    const parseHexDigit = fnDef({
        name: "parse_hex_digit",
        params: [param("b", INT)],
        returnType: INT,
        contracts: [
            post(binop("and", binop(">=", ident("result"), lit(-1)), binop("<=", ident("result"), lit(15)))),
        ],
        body: [
            ifExpr(
                binop("and", binop(">=", ident("b"), lit(48)), binop("<=", ident("b"), lit(57))),
                [binop("-", ident("b"), lit(48))],
                [
                    ifExpr(
                        binop("and", binop(">=", ident("b"), lit(65)), binop("<=", ident("b"), lit(70))),
                        [binop("-", ident("b"), lit(55))],
                        [
                            ifExpr(
                                binop("and", binop(">=", ident("b"), lit(97)), binop("<=", ident("b"), lit(102))),
                                [binop("-", ident("b"), lit(87))],
                                [lit(-1)],
                            ),
                        ],
                    ),
                ],
            ),
        ],
    });

    const parseHexSizeInline = fnDef({
        name: "parse_hex_size",
        params: [param("raw", BYTES), param("start", INT), param("end", INT)],
        returnType: INT,
        contracts: [
            pre(binop("and", binop(">=", ident("start"), lit(0)), binop("<=", ident("end"), call("bytes_length", [ident("raw")])))),
        ],
        body: [
            ifExpr(
                binop(">=", ident("start"), ident("end")),
                [lit(-1)],
                [
                    letExpr("d0", call("parse_hex_digit", [call("bytes_byte_at", [ident("raw"), ident("start")])]), INT),
                    ifExpr(
                        binop("<", ident("d0"), lit(0)),
                        [lit(-1)],
                        [
                            ifExpr(
                                binop("==", binop("+", ident("start"), lit(1)), ident("end")),
                                [ident("d0")],
                                [
                                    letExpr("d1", call("parse_hex_digit", [call("bytes_byte_at", [ident("raw"), binop("+", ident("start"), lit(1))])]), INT),
                                    ifExpr(
                                        binop("<", ident("d1"), lit(0)),
                                        [lit(-1)],
                                        [binop("+", binop("*", ident("d0"), lit(16)), ident("d1"))],
                                    ),
                                ],
                            ),
                        ],
                    ),
                ],
            ),
        ],
    });

    const parseHexSizeRec = fnDef({
        name: "parse_hex_size",
        params: [param("raw", BYTES), param("start", INT), param("end", INT)],
        returnType: INT,
        contracts: [
            pre(binop("and", binop(">=", ident("start"), lit(0)), binop("<=", ident("end"), call("bytes_length", [ident("raw")])))),
            post(binop(">=", ident("result"), lit(-1))),
        ],
        body: [
            ifExpr(
                binop(">=", ident("start"), ident("end")),
                [lit(-1)],
                [
                    letExpr("d", call("parse_hex_digit", [call("bytes_byte_at", [ident("raw"), ident("start")])]), INT),
                    ifExpr(
                        binop("<", ident("d"), lit(0)),
                        [lit(-1)],
                        [
                            ifExpr(
                                binop("==", binop("+", ident("start"), lit(1)), ident("end")),
                                [ident("d")],
                                [call("parse_hex_size", [ident("raw"), binop("+", ident("start"), lit(1)), ident("end")])],
                            ),
                        ],
                    ),
                ],
            ),
        ],
    });

    const acceptChunkSize = fnDef({
        name: "accept_chunk_size",
        params: [param("size", INT)],
        returnType: INT,
        contracts: [
            pre(binop(">=", ident("size"), lit(opts.calleePreMinSize))),
        ],
        body: [ident("size")],
    });

    const decodeChunkStep = fnDef({
        name: "decode_chunk_step",
        params: [param("raw", BYTES), param("pos", INT)],
        returnType: INT,
        contracts: [
            pre(binop("and", binop(">=", ident("pos"), lit(0)), binop("<=", ident("pos"), call("bytes_length", [ident("raw")])))),
        ],
        body: [
            letExpr("len", call("bytes_length", [ident("raw")]), INT),
            ifExpr(
                binop(">=", ident("pos"), ident("len")),
                [lit(0)],
                [
                    letExpr("line_end", call("find_crlf", [ident("raw"), ident("pos")]), INT),
                    ifExpr(
                        binop("<", ident("line_end"), lit(0)),
                        [lit(-1)],
                        [
                            letExpr("size_line", call("bytes_slice", [ident("raw"), ident("pos"), ident("line_end")]), BYTES),
                            letExpr("size", call("parse_hex_size", [ident("raw"), ident("pos"), ident("line_end")]), INT),
                            ifExpr(
                                binop("<", ident("size"), lit(0)),
                                [lit(-1)],
                                [
                                    letExpr("data_start", binop("+", ident("line_end"), lit(2)), INT),
                                    ifExpr(
                                        binop("<=", binop("+", binop("+", ident("data_start"), ident("size")), lit(2)), ident("len")),
                                        [
                                            letExpr("chunk", call("bytes_slice", [ident("raw"), ident("data_start"), binop("+", ident("data_start"), ident("size"))]), BYTES),
                                            letExpr("cr", call("bytes_byte_at", [ident("raw"), binop("+", ident("data_start"), ident("size"))]), INT),
                                            letExpr("lf", call("bytes_byte_at", [ident("raw"), binop("+", binop("+", ident("data_start"), ident("size")), lit(1))]), INT),
                                            ifExpr(
                                                binop("and", binop("==", ident("cr"), lit(13)), binop("==", ident("lf"), lit(10))),
                                                [
                                                    letExpr("checked", call("accept_chunk_size", [ident("size")]), INT),
                                                    binop("+", ident("checked"), call("bytes_length", [ident("chunk")])),
                                                ],
                                                [lit(-1)],
                                            ),
                                        ],
                                        [lit(-1)],
                                    ),
                                ],
                            ),
                        ],
                    ),
                ],
            ),
        ],
    });

    const mainFn = fnDef({
        name: "main",
        params: [],
        returnType: INT,
        body: [call("decode_chunk_step", [call("string_to_bytes", [lit("4\r\nWiki\r\n0\r\n\r\n")]), lit(0)])],
    });

    return mkModule([
        findCrlf,
        parseHexDigit,
        opts.inlineHexParser ? parseHexSizeInline : parseHexSizeRec,
        acceptChunkSize,
        decodeChunkStep,
        mainFn,
    ]);
}

beforeEach(() => {
    clearVerificationCache();
});

// =============================================================================
// (a) Record-field postconditions on multi-field Records with Bytes + Regex
// =============================================================================

describe("p13-2 (a): Tier-1 sync record-field postconditions with branching Bytes/regex", () => {
    it("proves result.body_start >= 0 on multi-field HTTP header parser in contractVerifySync, self-hosted, and check", async () => {
        const mod = buildHttpHeaderParserModule([
            post(binop(">=", access(ident("result"), "body_start"), lit(0))),
        ]);

        const ck = await check(mod);
        expect(ck.ok).toBe(true);
        expect(ck.errors).toEqual([]);

        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors).toEqual([]);
        expect(syncRes.diagnostics).toEqual([]);

        const sh = checkAndCompileWithSelfHosted(mod);
        expect(sh).not.toBeNull();
        expect(sh!.ok).toBe(true);
    });

    it("proves result.body_start >= 0 && result.body_start <= bytes_length(raw) synchronously", async () => {
        const mod = buildHttpHeaderParserModule([
            post(binop(
                "and",
                binop(">=", access(ident("result"), "body_start"), lit(0)),
                binop("<=", access(ident("result"), "body_start"), call("bytes_length", [ident("raw")])),
            )),
        ]);

        const ck = await check(mod);
        expect(ck.ok).toBe(true);
        expect(ck.errors).toEqual([]);

        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors).toEqual([]);
        expect(syncRes.diagnostics).toEqual([]);

        const sh = checkAndCompileWithSelfHosted(mod);
        expect(sh).not.toBeNull();
        expect(sh!.ok).toBe(true);
    });

    it("proves compound cross-field postconditions on multi-field HTTP header parser synchronously", async () => {
        const mod = buildHttpHeaderParserModule([
            post(binop("implies", access(ident("result"), "is_chunked"), binop("==", access(ident("result"), "content_length"), lit(-1)))),
            post(binop("implies", binop(">=", access(ident("result"), "status"), lit(100)), binop(">=", access(ident("result"), "body_start"), lit(4)))),
            post(binop(
                "and",
                binop(">=", access(ident("result"), "status"), lit(0)),
                binop("<=", access(ident("result"), "status"), lit(999)),
            )),
        ]);

        const ck = await check(mod);
        expect(ck.ok).toBe(true);
        expect(ck.errors).toEqual([]);

        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors).toEqual([]);
        expect(syncRes.diagnostics).toEqual([]);

        const sh = checkAndCompileWithSelfHosted(mod);
        expect(sh).not.toBeNull();
        expect(sh!.ok).toBe(true);
    });

    it("soundness negative: rejects result.body_start >= 1 when error branches set body_start = 0", () => {
        const mod = buildHttpHeaderParserModule([
            post(binop(">=", access(ident("result"), "body_start"), lit(1))),
        ]);

        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors.some(e => e.error === "contract_failure")).toBe(true);
    });

    it("soundness negative (deep branch): rejects result.body_start == 0 || result.body_start < bytes_length(raw)", () => {
        const mod = buildHttpHeaderParserModule([
            post(binop(
                "or",
                binop("==", access(ident("result"), "body_start"), lit(0)),
                binop("<", access(ident("result"), "body_start"), call("bytes_length", [ident("raw")])),
            )),
        ]);

        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors.some(e => e.error === "contract_failure")).toBe(true);
    });
});

// =============================================================================
// (b) 3-variable linear pathConditions alongside 1-variable call-site pre proofs
// =============================================================================

describe("p13-2 (b): Tier-1 sync call-site precondition proof with 3-var pathConditions", () => {
    it("proves pre(size >= 0) with inlined multi-branch hex size parser + 3-var guard", async () => {
        const mod = buildChunkedDecoderModule({ calleePreMinSize: 0, inlineHexParser: true });

        const ck = await check(mod);
        expect(ck.ok).toBe(true);
        expect(ck.errors).toEqual([]);

        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors).toEqual([]);
        expect(syncRes.diagnostics).toEqual([]);

        const sh = checkAndCompileWithSelfHosted(mod);
        expect(sh).not.toBeNull();
        expect(sh!.ok).toBe(true);
    });

    it("proves pre(size >= 0) with recursive hex size parser + 3-var guard", async () => {
        const mod = buildChunkedDecoderModule({ calleePreMinSize: 0, inlineHexParser: false });

        const ck = await check(mod);
        expect(ck.ok).toBe(true);
        expect(ck.errors).toEqual([]);

        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors).toEqual([]);
        expect(syncRes.diagnostics).toEqual([]);

        const sh = checkAndCompileWithSelfHosted(mod);
        expect(sh).not.toBeNull();
        expect(sh!.ok).toBe(true);
    });

    it("proves pre(size >= 0) and multi-var slice bounds when size is a plain unmodeled let alongside 3-var guard", async () => {
        const checkSlice = fnDef({
            name: "check_chunk_bounds",
            params: [param("raw", BYTES), param("start", INT), param("size", INT)],
            returnType: INT,
            contracts: [
                pre(binop(">=", ident("size"), lit(0))),
                pre(binop("and", binop(">=", ident("start"), lit(0)), binop("<=", binop("+", ident("start"), ident("size")), call("bytes_length", [ident("raw")])))),
            ],
            body: [ident("size")],
        });

        const decodePlainLet = fnDef({
            name: "decode_chunk_plain_let",
            params: [param("raw", BYTES), param("pos", INT), param("line_end", INT)],
            returnType: INT,
            contracts: [
                pre(binop("and", binop(">=", ident("pos"), lit(0)), binop("<=", ident("pos"), call("bytes_length", [ident("raw")])))),
                pre(binop("and", binop(">=", ident("line_end"), ident("pos")), binop("<=", binop("+", ident("line_end"), lit(2)), call("bytes_length", [ident("raw")])))),
            ],
            body: [
                letExpr("len", call("bytes_length", [ident("raw")]), INT),
                letExpr("line_bytes", call("bytes_slice", [ident("raw"), ident("pos"), ident("line_end")]), BYTES),
                letExpr("line_str", call("bytes_to_string", [ident("line_bytes")]), STR),
                letExpr("caps", call("regexCaptures", [lit("^([0-9a-fA-F]+)"), ident("line_str")]), ARR(STR)),
                // Unmodeled string_indexOf -> abstracted to plain Int var __let_size_*
                letExpr("size", call("string_indexOf", [ident("line_str"), lit(";")]), INT),
                ifExpr(
                    binop("or", binop("<", call("array_length", [ident("caps")]), lit(2)), binop("<", ident("size"), lit(0))),
                    [lit(-1)],
                    [
                        letExpr("data_start", binop("+", ident("line_end"), lit(2)), INT),
                        ifExpr(
                            binop("<=", binop("+", binop("+", ident("data_start"), ident("size")), lit(2)), ident("len")),
                            [call("check_chunk_bounds", [ident("raw"), ident("data_start"), ident("size")])],
                            [lit(-1)],
                        ),
                    ],
                ),
            ],
        });

        const mainFn = fnDef({
            name: "main",
            params: [],
            returnType: INT,
            body: [call("decode_chunk_plain_let", [call("string_to_bytes", [lit("4\r\nWiki\r\n")]), lit(0), lit(1)])],
        });

        const mod = mkModule([checkSlice, decodePlainLet, mainFn]);

        const ck = await check(mod);
        expect(ck.ok).toBe(true);
        expect(ck.errors).toEqual([]);

        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors).toEqual([]);
        expect(syncRes.diagnostics).toEqual([]);

        const sh = checkAndCompileWithSelfHosted(mod);
        expect(sh).not.toBeNull();
        expect(sh!.ok).toBe(true);
    });

    it("soundness negative: rejects pre(size >= 1) in else of if (size < 0) when size == 0 is reachable (inline)", () => {
        const mod = buildChunkedDecoderModule({ calleePreMinSize: 1, inlineHexParser: true });

        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors.some(e => e.error === "precondition_not_met")).toBe(true);
    });

    it("soundness negative: rejects pre(size >= 1) in else of if (size < 0) when size == 0 is reachable (recursive)", () => {
        const mod = buildChunkedDecoderModule({ calleePreMinSize: 1, inlineHexParser: false });

        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors.some(e => e.error === "precondition_not_met")).toBe(true);
    });
});

// =============================================================================
// (c) Direct SoundBuiltinSolver unit proofs + soundness negatives
// =============================================================================

describe("p13-2 (c): Direct SoundBuiltinSolver proofs for 3-var slicing and record Implies/And", () => {
    it("proves 1-var contradiction before Step-1 ITE substitution even with 3-var guard and 16 branching clauses", () => {
        const ctx = createSoundBuiltinSolver();
        const solver = new ctx.Solver();
        const size = ctx.Int.const("size");
        const dataStart = ctx.Int.const("data_start");
        const len = ctx.Int.const("len");
        const b = Array.from({ length: 12 }, (_, i) => ctx.Int.const(`b_${i}`));

        // Build a deep nested ITE defining `size`
        let ite: any = ctx.Int.val(-1);
        for (let i = 0; i < b.length; i++) {
            ite = ctx.If(b[i]!.ge(ctx.Int.val(48)), b[i]!.sub(ctx.Int.val(48)), ite);
        }
        solver.add(size.eq(ite));
        solver.add(len.ge(ctx.Int.val(0)));
        solver.add(dataStart.ge(ctx.Int.val(0)));
        // 12 unrelated branching bytes_byte_at-style implications on `len` and `b_i`
        for (let i = 0; i < b.length; i++) {
            solver.add(ctx.Implies(ctx.Int.val(i).lt(len), b[i]!.ge(ctx.Int.val(0))));
            solver.add(ctx.Implies(ctx.Int.val(i).ge(len), b[i]!.eq(ctx.Int.val(-1))));
        }
        // Path conditions: !(size < 0) and 3-var guard `data_start + size + 2 <= len`
        solver.add(ctx.Not(size.lt(ctx.Int.val(0))));
        solver.add(dataStart.add(size).add(ctx.Int.val(2)).le(len));
        // Negated callee precondition: !(size >= 0)
        solver.add(ctx.Not(size.ge(ctx.Int.val(0))));

        expect(solver.checkSync!()).toBe("unsat");
    });

    it("soundness negative: returns verified SAT (never false UNSAT) for !(size >= 1) under same 3-var guard", () => {
        const ctx = createSoundBuiltinSolver();
        const solver = new ctx.Solver();
        const size = ctx.Int.const("size");
        const dataStart = ctx.Int.const("data_start");
        const len = ctx.Int.const("len");

        solver.add(len.ge(ctx.Int.val(0)));
        solver.add(dataStart.ge(ctx.Int.val(0)));
        solver.add(ctx.Not(size.lt(ctx.Int.val(0))));
        solver.add(dataStart.add(size).add(ctx.Int.val(2)).le(len));
        solver.add(ctx.Not(size.ge(ctx.Int.val(1))));

        expect(solver.checkSync!()).toBe("sat");
        const m = solver.model();
        expect(Number(m.eval(size, true).toString())).toBe(0);
        expect(Number(m.eval(dataStart, true).toString()) + 2).toBeLessThanOrEqual(
            Number(m.eval(len, true).toString()),
        );
    });

    it("distributes nested Implies(cond, And(5 fields)) and proves dead-field-free postcondition + SAT negative", () => {
        const ctx = createSoundBuiltinSolver();
        const buildSolver = (minBodyStart: number) => {
            const solver = new ctx.Solver();
            const len = ctx.Int.const("len");
            const hdrEnd = ctx.Int.const("hdr_end");
            const rStatus = ctx.Int.const("result.status");
            const rCl = ctx.Int.const("result.content_length");
            const rChunked = ctx.Bool.const("result.is_chunked");
            const rBodyStart = ctx.Int.const("result.body_start");
            const flags = Array.from({ length: 8 }, (_, i) => ctx.Bool.const(`f_${i}`));

            solver.add(len.ge(ctx.Int.val(0)));
            // Nested 8-level Implies(flag, And(4 record fields)) tree
            let nested: any = ctx.And(
                rStatus.eq(ctx.Int.val(200)),
                rCl.eq(ctx.Int.val(0)),
                rChunked.eq(ctx.Bool.val(false)),
                rBodyStart.eq(hdrEnd.add(ctx.Int.val(4))),
            );
            for (let i = flags.length - 1; i >= 0; i--) {
                const errBranch = ctx.And(
                    rStatus.eq(ctx.Int.val(0)),
                    rCl.eq(ctx.Int.val(-1)),
                    rChunked.eq(ctx.Bool.val(false)),
                    rBodyStart.eq(ctx.Int.val(0)),
                );
                nested = ctx.And(
                    ctx.Implies(flags[i]!, errBranch),
                    ctx.Implies(ctx.Not(flags[i]!), nested),
                );
            }
            solver.add(ctx.Implies(hdrEnd.lt(ctx.Int.val(0)), ctx.And(
                rStatus.eq(ctx.Int.val(0)),
                rCl.eq(ctx.Int.val(-1)),
                rChunked.eq(ctx.Bool.val(false)),
                rBodyStart.eq(ctx.Int.val(0)),
            )));
            solver.add(ctx.Implies(ctx.Not(hdrEnd.lt(ctx.Int.val(0))), nested));
            solver.add(ctx.Not(rBodyStart.ge(ctx.Int.val(minBodyStart))));
            return { solver, rBodyStart };
        };

        const pos = buildSolver(0);
        expect(pos.solver.checkSync!()).toBe("unsat");

        const neg = buildSolver(1);
        expect(neg.solver.checkSync!()).toBe("sat");
        expect(Number(neg.solver.model().eval(neg.rBodyStart, true).toString())).toBe(0);
    });
});

// =============================================================================
// Self-Hosted Edict Compiler Builder
// =============================================================================
// Emits bootstrap/compiler.edict.json — a complete Edict compiler written in
// pure functional Edict JSON AST (validator + effect checker + WASM codegen
// with LEB128, dynamic memory.grow __alloc, value-equality __string_eq, and
// self-tail-call optimization).
//
// Usage: npx tsx scripts/build-self-hosted-compiler.ts

import { writeFileSync, mkdirSync } from "node:fs";
import { resolve, dirname } from "node:path";
import type {
    EdictModule,
    Definition,
    FunctionDef,
    RecordDef,
    RecordField,
    Param,
    Expression,
    FieldInit,
    MatchArm,
    Pattern,
    ConcreteEffect,
    BinaryOperator,
    UnaryOperator,
} from "../src/ast/nodes.js";
import type { TypeExpr } from "../src/ast/types.js";

// =============================================================================
// Minimal AST Constructor Helpers (unique deterministic node IDs)
// =============================================================================

let idSeq = 0;
function nid(prefix: string): string {
    return `${prefix}-${++idSeq}`;
}

const TInt: TypeExpr = { kind: "basic", name: "Int" };
const TFloat: TypeExpr = { kind: "basic", name: "Float" };
const TBool: TypeExpr = { kind: "basic", name: "Bool" };
const TStr: TypeExpr = { kind: "basic", name: "String" };
const TArrStr: TypeExpr = { kind: "array", element: TStr };
const TNamed = (name: string): TypeExpr => ({ kind: "named", name });

const lit = (value: number | string | boolean): Expression => ({
    kind: "literal",
    id: nid("lit"),
    value,
});

const id = (name: string): Expression => ({
    kind: "ident",
    id: nid("id"),
    name,
});

const bin = (op: BinaryOperator, left: Expression, right: Expression): Expression => ({
    kind: "binop",
    id: nid("bin"),
    op,
    left,
    right,
});

const un = (op: UnaryOperator, operand: Expression): Expression => ({
    kind: "unop",
    id: nid("un"),
    op,
    operand,
});

const call = (fnName: string, ...args: Expression[]): Expression => ({
    kind: "call",
    id: nid("call"),
    fn: id(fnName),
    args,
});

const let_ = (name: string, type: TypeExpr, value: Expression): Expression => ({
    kind: "let",
    id: nid("let"),
    name,
    type,
    value,
});

const if_ = (condition: Expression, thenBody: Expression[], elseBody: Expression[]): Expression => ({
    kind: "if",
    id: nid("if"),
    condition,
    then: thenBody,
    else: elseBody,
});

const blk = (...body: Expression[]): Expression => ({
    kind: "block",
    id: nid("blk"),
    body,
});

const recExpr = (name: string, fields: Record<string, Expression>): Expression => ({
    kind: "record_expr",
    id: nid("rec"),
    name,
    fields: Object.entries(fields).map(([k, v]): FieldInit => ({
        kind: "field_init",
        name: k,
        value: v,
    })),
});

const acc = (target: Expression, field: string): Expression => ({
    kind: "access",
    id: nid("acc"),
    target,
    field,
});

const arm = (pattern: Pattern, ...body: Expression[]): MatchArm => ({
    kind: "arm",
    id: nid("arm"),
    pattern,
    body,
});

const litPat = (value: number | string | boolean): Pattern => ({
    kind: "literal_pattern",
    value,
});

const wildPat = (): Pattern => ({ kind: "wildcard" });

const match_ = (target: Expression, ...arms: MatchArm[]): Expression => ({
    kind: "match",
    id: nid("match"),
    target,
    arms,
});

const recDef = (name: string, fields: [string, TypeExpr][]): RecordDef => ({
    kind: "record",
    id: nid("recdef"),
    name,
    fields: fields.map(([fname, ftype]): RecordField => ({
        kind: "field",
        id: nid("fld"),
        name: fname,
        type: ftype,
    })),
});

const fnDef = (
    name: string,
    params: [string, TypeExpr][],
    returnType: TypeExpr,
    body: Expression[],
    effects: ConcreteEffect[] = ["pure"],
): FunctionDef => ({
    kind: "fn",
    id: nid("fn"),
    name,
    params: params.map(([pname, ptype]): Param => ({
        kind: "param",
        id: nid("param"),
        name: pname,
        type: ptype,
    })),
    effects,
    returnType,
    contracts: [],
    body,
});

// Helper to push a sequence of literal bytes into a bytes handle expression
function pushBytes(base: Expression, ...vals: number[]): Expression {
    return vals.reduce((accExpr, v) => call("bytes_push", accExpr, lit(v)), base);
}

// =============================================================================
// Record Definitions for the Self-Hosted Compiler
// =============================================================================

const TStrTable = TNamed("StrTable");
const TScanRes = TNamed("ScanRes");
const TTypePool = TNamed("TypePool");
const TBuiltinSig = TNamed("BuiltinSig");
const TModCtx = TNamed("ModCtx");
const TFnState = TNamed("FnState");
const TCompileOut = TNamed("CompileOut");

const RECORDS: RecordDef[] = [
    recDef("StrTable", [
        ["offsets", TInt],
        ["data", TInt],
        ["nextOff", TInt],
    ]),
    recDef("ScanRes", [
        ["strTable", TStrTable],
        ["seenIds", TInt],
        ["builtins", TInt],
        ["builtinList", TInt],
        ["builtinCount", TInt],
        ["err", TStr],
    ]),
    recDef("TypePool", [
        ["sigMap", TInt],
        ["entries", TInt],
        ["count", TInt],
    ]),
    recDef("BuiltinSig", [
        ["found", TBool],
        ["params", TStr],
        ["retWasm", TInt],
        ["retEdict", TStr],
        ["isIo", TBool],
    ]),
    recDef("ModCtx", [
        ["fnIdx", TInt],
        ["fnRetWasm", TInt],
        ["fnRetEdict", TInt],
        ["fnParams", TInt],
        ["fnIsIo", TInt],
        ["constIdx", TInt],
        ["constWasm", TInt],
        ["constEdict", TInt],
        ["recSize", TInt],
        ["recFieldOff", TInt],
        ["recFieldWasm", TInt],
        ["recFieldEdict", TInt],
        ["enumTag", TInt],
        ["enumSize", TInt],
        ["enumFieldOff", TInt],
        ["enumFieldWasm", TInt],
        ["enumIdxOff", TInt],
        ["enumIdxWasm", TInt],
        ["enumIdxEdict", TInt],
        ["strOffsets", TInt],
        ["allocFnIdx", TInt],
        ["strEqFnIdx", TInt],
        ["strConcatFnIdx", TInt],
        ["intToStrFnIdx", TInt],
        ["floatToStrFnIdx", TInt],
        ["boolToStrFnIdx", TInt],
        ["nextFnIdx", TInt],
        ["nextGlobalIdx", TInt],
        ["err", TStr],
    ]),
    recDef("FnState", [
        ["code", TInt],
        ["locals", TInt],
        ["localWasm", TInt],
        ["localEdict", TInt],
        ["varTypes", TInt],
        ["nextLocal", TInt],
        ["lastWasm", TInt],
        ["lastEdict", TStr],
        ["fnRetWasm", TInt],
        ["fnRetEdict", TStr],
        ["tcoFnName", TStr],
        ["tcoParamCount", TInt],
        ["tcoTempBase", TInt],
        ["tcoDepth", TInt],
        ["err", TStr],
    ]),
    recDef("CompileOut", [
        ["ok", TBool],
        ["wasmBytes", TInt],
        ["err", TStr],
    ]),
];

// =============================================================================
// Helper to update selected fields of ModCtx or FnState immutably
// =============================================================================

const MOD_CTX_FIELDS = [
    "fnIdx", "fnRetWasm", "fnRetEdict", "fnParams", "fnIsIo",
    "constIdx", "constWasm", "constEdict",
    "recSize", "recFieldOff", "recFieldWasm", "recFieldEdict",
    "enumTag", "enumSize", "enumFieldOff", "enumFieldWasm",
    "enumIdxOff", "enumIdxWasm", "enumIdxEdict",
    "strOffsets",
    "allocFnIdx", "strEqFnIdx", "strConcatFnIdx",
    "intToStrFnIdx", "floatToStrFnIdx", "boolToStrFnIdx",
    "nextFnIdx", "nextGlobalIdx", "err",
] as const;

function updateModCtx(baseVar: string, overrides: Partial<Record<typeof MOD_CTX_FIELDS[number], Expression>>): Expression {
    const fields: Record<string, Expression> = {};
    for (const f of MOD_CTX_FIELDS) {
        fields[f] = overrides[f] ?? acc(id(baseVar), f);
    }
    return recExpr("ModCtx", fields);
}

const FN_STATE_FIELDS = [
    "code", "locals", "localWasm", "localEdict", "varTypes", "nextLocal",
    "lastWasm", "lastEdict", "fnRetWasm", "fnRetEdict",
    "tcoFnName", "tcoParamCount", "tcoTempBase", "tcoDepth", "err",
] as const;

function updateFnState(baseVar: string, overrides: Partial<Record<typeof FN_STATE_FIELDS[number], Expression>>): Expression {
    const fields: Record<string, Expression> = {};
    for (const f of FN_STATE_FIELDS) {
        fields[f] = overrides[f] ?? acc(id(baseVar), f);
    }
    return recExpr("FnState", fields);
}

// =============================================================================
// Builtin Signature Table (encoded inside the Edict compiler!)
// =============================================================================
// Param codes: 'i' = i32 (Int/Bool/ptr), 'f' = f64 (Float), 's' = String (i32)

interface BuiltinEntry {
    name: string;
    params: string;
    retWasm: number;
    retEdict: string;
    isIo: boolean;
}

const BUILTIN_TABLE: BuiltinEntry[] = [
    // Core
    { name: "print", params: "s", retWasm: 0x7F, retEdict: "String", isIo: true },
    { name: "println", params: "s", retWasm: 0x7F, retEdict: "String", isIo: true },
    { name: "string_replace", params: "sss", retWasm: 0x7F, retEdict: "String", isIo: false },
    { name: "toString", params: "s", retWasm: 0x7F, retEdict: "String", isIo: false },
    // String
    { name: "string_length", params: "s", retWasm: 0x7F, retEdict: "Int", isIo: false },
    { name: "substring", params: "sii", retWasm: 0x7F, retEdict: "String", isIo: false },
    { name: "string_concat", params: "ss", retWasm: 0x7F, retEdict: "String", isIo: false },
    { name: "string_indexOf", params: "ss", retWasm: 0x7F, retEdict: "Int", isIo: false },
    { name: "toUpperCase", params: "s", retWasm: 0x7F, retEdict: "String", isIo: false },
    { name: "toLowerCase", params: "s", retWasm: 0x7F, retEdict: "String", isIo: false },
    { name: "string_trim", params: "s", retWasm: 0x7F, retEdict: "String", isIo: false },
    { name: "string_startsWith", params: "ss", retWasm: 0x7F, retEdict: "Bool", isIo: false },
    { name: "string_endsWith", params: "ss", retWasm: 0x7F, retEdict: "Bool", isIo: false },
    { name: "string_contains", params: "ss", retWasm: 0x7F, retEdict: "Bool", isIo: false },
    { name: "string_repeat", params: "si", retWasm: 0x7F, retEdict: "String", isIo: false },
    { name: "string_charCodeAt", params: "si", retWasm: 0x7F, retEdict: "Int", isIo: false },
    { name: "string_fromCharCode", params: "i", retWasm: 0x7F, retEdict: "String", isIo: false },
    // Type conversion
    { name: "intToString", params: "i", retWasm: 0x7F, retEdict: "String", isIo: false },
    { name: "floatToString", params: "f", retWasm: 0x7F, retEdict: "String", isIo: false },
    { name: "boolToString", params: "i", retWasm: 0x7F, retEdict: "String", isIo: false },
    { name: "floatToInt", params: "f", retWasm: 0x7F, retEdict: "Int", isIo: false },
    { name: "intToFloat", params: "i", retWasm: 0x7C, retEdict: "Float", isIo: false },
    // Math
    { name: "abs", params: "i", retWasm: 0x7F, retEdict: "Int", isIo: false },
    { name: "min", params: "ii", retWasm: 0x7F, retEdict: "Int", isIo: false },
    { name: "max", params: "ii", retWasm: 0x7F, retEdict: "Int", isIo: false },
    { name: "pow", params: "ff", retWasm: 0x7C, retEdict: "Float", isIo: false },
    { name: "sqrt", params: "f", retWasm: 0x7C, retEdict: "Float", isIo: false },
    { name: "floor", params: "f", retWasm: 0x7C, retEdict: "Float", isIo: false },
    { name: "ceil", params: "f", retWasm: 0x7C, retEdict: "Float", isIo: false },
    { name: "round", params: "f", retWasm: 0x7C, retEdict: "Float", isIo: false },
    // Array
    { name: "array_length", params: "i", retWasm: 0x7F, retEdict: "Int", isIo: false },
    { name: "array_get", params: "ii", retWasm: 0x7F, retEdict: "Int", isIo: false },
    { name: "array_set", params: "iii", retWasm: 0x7F, retEdict: "Array", isIo: false },
    { name: "array_push", params: "ii", retWasm: 0x7F, retEdict: "Array", isIo: false },
    { name: "array_pop", params: "i", retWasm: 0x7F, retEdict: "Array", isIo: false },
    { name: "array_concat", params: "ii", retWasm: 0x7F, retEdict: "Array", isIo: false },
    { name: "array_slice", params: "iii", retWasm: 0x7F, retEdict: "Array", isIo: false },
    { name: "array_isEmpty", params: "i", retWasm: 0x7F, retEdict: "Bool", isIo: false },
    { name: "array_contains", params: "ii", retWasm: 0x7F, retEdict: "Bool", isIo: false },
    { name: "array_reverse", params: "i", retWasm: 0x7F, retEdict: "Array", isIo: false },
    // Option / Result
    { name: "isSome", params: "i", retWasm: 0x7F, retEdict: "Bool", isIo: false },
    { name: "isNone", params: "i", retWasm: 0x7F, retEdict: "Bool", isIo: false },
    { name: "unwrap", params: "i", retWasm: 0x7F, retEdict: "Int", isIo: false },
    { name: "unwrapOr", params: "ii", retWasm: 0x7F, retEdict: "Int", isIo: false },
    { name: "isOk", params: "i", retWasm: 0x7F, retEdict: "Bool", isIo: false },
    { name: "isErr", params: "i", retWasm: 0x7F, retEdict: "Bool", isIo: false },
    { name: "unwrapOk", params: "i", retWasm: 0x7F, retEdict: "Int", isIo: false },
    { name: "unwrapErr", params: "i", retWasm: 0x7F, retEdict: "String", isIo: false },
    { name: "unwrapOkOr", params: "ii", retWasm: 0x7F, retEdict: "Int", isIo: false },
    { name: "unwrapErrOr", params: "ii", retWasm: 0x7F, retEdict: "String", isIo: false },
    // JSON
    { name: "jsonParse", params: "s", retWasm: 0x7F, retEdict: "Result", isIo: false },
    { name: "jsonStringify", params: "s", retWasm: 0x7F, retEdict: "String", isIo: false },
    { name: "json_parse", params: "s", retWasm: 0x7F, retEdict: "Result", isIo: false },
    { name: "json_kind", params: "i", retWasm: 0x7F, retEdict: "String", isIo: false },
    { name: "json_bool", params: "i", retWasm: 0x7F, retEdict: "Bool", isIo: false },
    { name: "json_int", params: "i", retWasm: 0x7F, retEdict: "Int", isIo: false },
    { name: "json_float", params: "i", retWasm: 0x7C, retEdict: "Float", isIo: false },
    { name: "json_is_int", params: "i", retWasm: 0x7F, retEdict: "Bool", isIo: false },
    { name: "json_str", params: "i", retWasm: 0x7F, retEdict: "String", isIo: false },
    { name: "json_len", params: "i", retWasm: 0x7F, retEdict: "Int", isIo: false },
    { name: "json_at", params: "ii", retWasm: 0x7F, retEdict: "Int", isIo: false },
    { name: "json_has", params: "is", retWasm: 0x7F, retEdict: "Bool", isIo: false },
    { name: "json_field", params: "is", retWasm: 0x7F, retEdict: "Int", isIo: false },
    { name: "json_keys", params: "i", retWasm: 0x7F, retEdict: "Array", isIo: false },
    // Map
    { name: "map_new", params: "", retWasm: 0x7F, retEdict: "Int", isIo: false },
    { name: "map_set", params: "isi", retWasm: 0x7F, retEdict: "Int", isIo: false },
    { name: "map_get", params: "isi", retWasm: 0x7F, retEdict: "Int", isIo: false },
    { name: "map_has", params: "is", retWasm: 0x7F, retEdict: "Bool", isIo: false },
    { name: "map_size", params: "i", retWasm: 0x7F, retEdict: "Int", isIo: false },
    { name: "map_keys", params: "i", retWasm: 0x7F, retEdict: "Array", isIo: false },
    // Bytes
    { name: "bytes_new", params: "", retWasm: 0x7F, retEdict: "Int", isIo: false },
    { name: "bytes_push", params: "ii", retWasm: 0x7F, retEdict: "Int", isIo: false },
    { name: "bytes_concat", params: "ii", retWasm: 0x7F, retEdict: "Int", isIo: false },
    { name: "bytes_len", params: "i", retWasm: 0x7F, retEdict: "Int", isIo: false },
    { name: "bytes_get", params: "ii", retWasm: 0x7F, retEdict: "Int", isIo: false },
    { name: "bytes_from_string", params: "s", retWasm: 0x7F, retEdict: "Int", isIo: false },
    { name: "bytes_from_f64_le", params: "f", retWasm: 0x7F, retEdict: "Int", isIo: false },
    { name: "bytes_to_base64", params: "i", retWasm: 0x7F, retEdict: "String", isIo: false },
    { name: "bytes_from_base64", params: "s", retWasm: 0x7F, retEdict: "Int", isIo: false },
    // Bitwise
    { name: "bit_and", params: "ii", retWasm: 0x7F, retEdict: "Int", isIo: false },
    { name: "bit_or", params: "ii", retWasm: 0x7F, retEdict: "Int", isIo: false },
    { name: "bit_xor", params: "ii", retWasm: 0x7F, retEdict: "Int", isIo: false },
    { name: "bit_not", params: "i", retWasm: 0x7F, retEdict: "Int", isIo: false },
    { name: "bit_shl", params: "ii", retWasm: 0x7F, retEdict: "Int", isIo: false },
    { name: "bit_shr", params: "ii", retWasm: 0x7F, retEdict: "Int", isIo: false },
    { name: "bit_ushr", params: "ii", retWasm: 0x7F, retEdict: "Int", isIo: false },
    // IO
    { name: "readFile", params: "s", retWasm: 0x7F, retEdict: "Result", isIo: true },
    { name: "writeFile", params: "ss", retWasm: 0x7F, retEdict: "Result", isIo: true },
    { name: "env", params: "s", retWasm: 0x7F, retEdict: "String", isIo: false },
    { name: "args", params: "", retWasm: 0x7F, retEdict: "String", isIo: false },
    { name: "exit", params: "i", retWasm: 0x7F, retEdict: "Int", isIo: true },
    // Crypto / Regex / Random / Datetime / HTTP
    { name: "sha256", params: "s", retWasm: 0x7F, retEdict: "String", isIo: false },
    { name: "md5", params: "s", retWasm: 0x7F, retEdict: "String", isIo: false },
    { name: "hmac", params: "sss", retWasm: 0x7F, retEdict: "String", isIo: false },
    { name: "regexTest", params: "ss", retWasm: 0x7F, retEdict: "Bool", isIo: false },
    { name: "regexMatch", params: "ss", retWasm: 0x7F, retEdict: "Option", isIo: false },
    { name: "regexReplace", params: "sss", retWasm: 0x7F, retEdict: "String", isIo: false },
    { name: "randomInt", params: "ii", retWasm: 0x7F, retEdict: "Int", isIo: false },
    { name: "randomFloat", params: "", retWasm: 0x7C, retEdict: "Float", isIo: false },
    { name: "randomUuid", params: "", retWasm: 0x7F, retEdict: "String", isIo: false },
    { name: "now", params: "", retWasm: 0x7F, retEdict: "Int", isIo: false },
    { name: "httpGet", params: "s", retWasm: 0x7F, retEdict: "Result", isIo: true },
    { name: "httpPost", params: "ss", retWasm: 0x7F, retEdict: "Result", isIo: true },
    { name: "httpPut", params: "ss", retWasm: 0x7F, retEdict: "Result", isIo: true },
    { name: "httpDelete", params: "s", retWasm: 0x7F, retEdict: "Result", isIo: true },
];

// =============================================================================
// 1. Binary / LEB128 Encoding Functions (pure Edict!)
// =============================================================================

const FN_ENCODE_U32 = fnDef("encode_u32", [["b", TInt], ["n", TInt]], TInt, [
    let_("byte0", TInt, call("bit_and", id("n"), lit(127))),
    let_("rest", TInt, call("bit_ushr", id("n"), lit(7))),
    if_(
        bin("==", id("rest"), lit(0)),
        [call("bytes_push", id("b"), id("byte0"))],
        [call("encode_u32", call("bytes_push", id("b"), call("bit_or", id("byte0"), lit(128))), id("rest"))],
    ),
]);

const FN_ENCODE_I32 = fnDef("encode_i32", [["b", TInt], ["n", TInt]], TInt, [
    let_("byte0", TInt, call("bit_and", id("n"), lit(127))),
    let_("rest", TInt, call("bit_shr", id("n"), lit(7))),
    let_("signBit", TInt, call("bit_and", id("byte0"), lit(64))),
    let_("done", TBool, bin(
        "or",
        bin("and", bin("==", id("rest"), lit(0)), bin("==", id("signBit"), lit(0))),
        bin("and", bin("==", id("rest"), lit(-1)), bin("!=", id("signBit"), lit(0))),
    )),
    if_(
        id("done"),
        [call("bytes_push", id("b"), id("byte0"))],
        [call("encode_i32", call("bytes_push", id("b"), call("bit_or", id("byte0"), lit(128))), id("rest"))],
    ),
]);

const FN_ENCODE_I32_LE4 = fnDef("encode_i32_le4", [["b", TInt], ["n", TInt]], TInt, [
    let_("b1", TInt, call("bytes_push", id("b"), call("bit_and", id("n"), lit(255)))),
    let_("b2", TInt, call("bytes_push", id("b1"), call("bit_and", call("bit_ushr", id("n"), lit(8)), lit(255)))),
    let_("b3", TInt, call("bytes_push", id("b2"), call("bit_and", call("bit_ushr", id("n"), lit(16)), lit(255)))),
    call("bytes_push", id("b3"), call("bit_and", call("bit_ushr", id("n"), lit(24)), lit(255))),
]);

const FN_ENCODE_STR = fnDef("encode_str", [["b", TInt], ["s", TStr]], TInt, [
    let_("sb", TInt, call("bytes_from_string", id("s"))),
    let_("b1", TInt, call("encode_u32", id("b"), call("bytes_len", id("sb")))),
    call("bytes_concat", id("b1"), id("sb")),
]);

const FN_ENCODE_SECTION = fnDef("encode_section", [["out", TInt], ["secId", TInt], ["content", TInt]], TInt, [
    let_("b1", TInt, call("bytes_push", id("out"), id("secId"))),
    let_("b2", TInt, call("encode_u32", id("b1"), call("bytes_len", id("content")))),
    call("bytes_concat", id("b2"), id("content")),
]);

// =============================================================================
// 2. String Table & Type / Builtin Helpers
// =============================================================================

const FN_PAD_ZERO = fnDef("pad_zero", [["b", TInt], ["n", TInt]], TInt, [
    if_(
        bin("<=", id("n"), lit(0)),
        [id("b")],
        [call("pad_zero", call("bytes_push", id("b"), lit(0)), bin("-", id("n"), lit(1)))],
    ),
]);

const FN_STR_INTERN = fnDef("str_intern", [["st", TStrTable], ["s", TStr]], TStrTable, [
    if_(
        call("map_has", acc(id("st"), "offsets"), id("s")),
        [id("st")],
        [
            let_("off", TInt, acc(id("st"), "nextOff")),
            let_("sb", TInt, call("bytes_from_string", id("s"))),
            let_("slen", TInt, call("bytes_len", id("sb"))),
            let_("d1", TInt, call("encode_i32_le4", acc(id("st"), "data"), id("slen"))),
            let_("d2", TInt, call("bytes_concat", id("d1"), id("sb"))),
            let_("rawSize", TInt, bin("+", lit(4), id("slen"))),
            let_("rem", TInt, bin("%", id("rawSize"), lit(4))),
            let_("pad", TInt, if_(bin("==", id("rem"), lit(0)), [lit(0)], [bin("-", lit(4), id("rem"))])),
            let_("d3", TInt, call("pad_zero", id("d2"), id("pad"))),
            recExpr("StrTable", {
                offsets: call("map_set", acc(id("st"), "offsets"), id("s"), id("off")),
                data: id("d3"),
                nextOff: bin("+", id("off"), bin("+", id("rawSize"), id("pad"))),
            }),
        ],
    ),
]);

const FN_TYPE_TO_WASM = fnDef("type_to_wasm", [["tNode", TInt]], TInt, [
    if_(
        bin("<", id("tNode"), lit(0)),
        [lit(0x7F)],
        [
            let_("k", TStr, call("json_str", call("json_field", id("tNode"), lit("kind")))),
            match_(
                id("k"),
                arm(litPat("basic"), if_(
                    bin("==", call("json_str", call("json_field", id("tNode"), lit("name"))), lit("Float")),
                    [lit(0x7C)],
                    [lit(0x7F)],
                )),
                arm(litPat("unit_type"), if_(
                    bin("==", call("json_str", call("json_field", id("tNode"), lit("base"))), lit("Float")),
                    [lit(0x7C)],
                    [lit(0x7F)],
                )),
                arm(litPat("refined"), call("type_to_wasm", call("json_field", id("tNode"), lit("base")))),
                arm(litPat("confidence"), call("type_to_wasm", call("json_field", id("tNode"), lit("base")))),
                arm(litPat("provenance"), call("type_to_wasm", call("json_field", id("tNode"), lit("base")))),
                arm(litPat("fresh"), call("type_to_wasm", call("json_field", id("tNode"), lit("base")))),
                arm(wildPat(), lit(0x7F)),
            ),
        ],
    ),
]);

const FN_TYPE_TO_EDICT = fnDef("type_to_edict", [["tNode", TInt]], TStr, [
    if_(
        bin("<", id("tNode"), lit(0)),
        [lit("Int")],
        [
            let_("k", TStr, call("json_str", call("json_field", id("tNode"), lit("kind")))),
            match_(
                id("k"),
                arm(litPat("basic"), call("json_str", call("json_field", id("tNode"), lit("name")))),
                arm(litPat("named"), call("json_str", call("json_field", id("tNode"), lit("name")))),
                arm(litPat("option"), lit("Option")),
                arm(litPat("result"), lit("Result")),
                arm(litPat("array"), lit("Array")),
                arm(litPat("tuple"), lit("__tuple")),
                arm(litPat("unit_type"), call("json_str", call("json_field", id("tNode"), lit("base")))),
                arm(litPat("refined"), call("type_to_edict", call("json_field", id("tNode"), lit("base")))),
                arm(litPat("confidence"), call("type_to_edict", call("json_field", id("tNode"), lit("base")))),
                arm(litPat("provenance"), call("type_to_edict", call("json_field", id("tNode"), lit("base")))),
                arm(litPat("fresh"), call("type_to_edict", call("json_field", id("tNode"), lit("base")))),
                arm(wildPat(), lit("Int")),
            ),
        ],
    ),
]);

const FN_BUILTIN_SIG = fnDef("builtin_sig", [["name", TStr]], TBuiltinSig, [
    match_(
        id("name"),
        ...BUILTIN_TABLE.map(b => arm(
            litPat(b.name),
            recExpr("BuiltinSig", {
                found: lit(true),
                params: lit(b.params),
                retWasm: lit(b.retWasm),
                retEdict: lit(b.retEdict),
                isIo: lit(b.isIo),
            }),
        )),
        arm(wildPat(), recExpr("BuiltinSig", {
            found: lit(false),
            params: lit(""),
            retWasm: lit(0x7F),
            retEdict: lit("Int"),
            isIo: lit(false),
        })),
    ),
]);

// =============================================================================
// 3. Pass 1: Validation, Duplicate ID Check, String Interning, Builtin Scan
// =============================================================================

const FN_SCAN_ID = fnDef("scan_id", [["res", TScanRes], ["node", TInt]], TScanRes, [
    if_(
        bin("!=", acc(id("res"), "err"), lit("")),
        [id("res")],
        [
            if_(
                call("json_has", id("node"), lit("id")),
                [
                    let_("nidStr", TStr, call("json_str", call("json_field", id("node"), lit("id")))),
                    if_(
                        call("map_has", acc(id("res"), "seenIds"), id("nidStr")),
                        [recExpr("ScanRes", {
                            strTable: acc(id("res"), "strTable"),
                            seenIds: acc(id("res"), "seenIds"),
                            builtins: acc(id("res"), "builtins"),
                            builtinList: acc(id("res"), "builtinList"),
                            builtinCount: acc(id("res"), "builtinCount"),
                            err: bin("+", bin("+", lit("{\"error\":\"duplicate_id\",\"nodeId\":\""), id("nidStr")), lit("\"}")),
                        })],
                        [recExpr("ScanRes", {
                            strTable: acc(id("res"), "strTable"),
                            seenIds: call("map_set", acc(id("res"), "seenIds"), id("nidStr"), lit(1)),
                            builtins: acc(id("res"), "builtins"),
                            builtinList: acc(id("res"), "builtinList"),
                            builtinCount: acc(id("res"), "builtinCount"),
                            err: lit(""),
                        })],
                    ),
                ],
                [id("res")],
            ),
        ],
    ),
]);

const FN_SCAN_ADD_BUILTIN = fnDef("scan_add_builtin", [["res", TScanRes], ["name", TStr]], TScanRes, [
    let_("sig", TBuiltinSig, call("builtin_sig", id("name"))),
    if_(
        un("not", acc(id("sig"), "found")),
        [id("res")],
        [
            if_(
                call("map_has", acc(id("res"), "builtins"), id("name")),
                [id("res")],
                [
                    let_("idx", TInt, acc(id("res"), "builtinCount")),
                    recExpr("ScanRes", {
                        strTable: acc(id("res"), "strTable"),
                        seenIds: acc(id("res"), "seenIds"),
                        builtins: call("map_set", acc(id("res"), "builtins"), id("name"), id("idx")),
                        builtinList: call("map_set", acc(id("res"), "builtinList"), call("intToString", id("idx")), id("name")),
                        builtinCount: bin("+", id("idx"), lit(1)),
                        err: acc(id("res"), "err"),
                    }),
                ],
            ),
        ],
    ),
]);

const FN_SCAN_INTERN = fnDef("scan_intern", [["res", TScanRes], ["s", TStr]], TScanRes, [
    recExpr("ScanRes", {
        strTable: call("str_intern", acc(id("res"), "strTable"), id("s")),
        seenIds: acc(id("res"), "seenIds"),
        builtins: acc(id("res"), "builtins"),
        builtinList: acc(id("res"), "builtinList"),
        builtinCount: acc(id("res"), "builtinCount"),
        err: acc(id("res"), "err"),
    }),
]);

const FN_SCAN_EXPR_LIST = fnDef("scan_expr_list", [
    ["res", TScanRes], ["arr", TInt], ["idx", TInt], ["len", TInt],
], TScanRes, [
    if_(
        bin("or", bin(">=", id("idx"), id("len")), bin("!=", acc(id("res"), "err"), lit(""))),
        [id("res")],
        [call("scan_expr_list", call("scan_expr", id("res"), call("json_at", id("arr"), id("idx"))), id("arr"), bin("+", id("idx"), lit(1)), id("len"))],
    ),
]);

const FN_SCAN_FIELD_INITS = fnDef("scan_field_inits", [
    ["res", TScanRes], ["arr", TInt], ["idx", TInt], ["len", TInt],
], TScanRes, [
    if_(
        bin("or", bin(">=", id("idx"), id("len")), bin("!=", acc(id("res"), "err"), lit(""))),
        [id("res")],
        [
            let_("fi", TInt, call("json_at", id("arr"), id("idx"))),
            let_("r1", TScanRes, call("scan_expr", id("res"), call("json_field", id("fi"), lit("value")))),
            call("scan_field_inits", id("r1"), id("arr"), bin("+", id("idx"), lit(1)), id("len")),
        ],
    ),
]);

const FN_SCAN_MATCH_ARMS = fnDef("scan_match_arms", [
    ["res", TScanRes], ["arr", TInt], ["idx", TInt], ["len", TInt],
], TScanRes, [
    if_(
        bin("or", bin(">=", id("idx"), id("len")), bin("!=", acc(id("res"), "err"), lit(""))),
        [id("res")],
        [
            let_("a", TInt, call("json_at", id("arr"), id("idx"))),
            let_("r1", TScanRes, call("scan_id", id("res"), id("a"))),
            let_("pat", TInt, call("json_field", id("a"), lit("pattern"))),
            let_("pk", TStr, call("json_str", call("json_field", id("pat"), lit("kind")))),
            let_("r2", TScanRes, if_(
                bin("==", id("pk"), lit("literal_pattern")),
                [
                    let_("pv", TInt, call("json_field", id("pat"), lit("value"))),
                    if_(
                        bin("==", call("json_kind", id("pv")), lit("string")),
                        [call("scan_intern", id("r1"), call("json_str", id("pv")))],
                        [id("r1")],
                    ),
                ],
                [id("r1")],
            )),
            let_("body", TInt, call("json_field", id("a"), lit("body"))),
            let_("r3", TScanRes, call("scan_expr_list", id("r2"), id("body"), lit(0), call("json_len", id("body")))),
            call("scan_match_arms", id("r3"), id("arr"), bin("+", id("idx"), lit(1)), id("len")),
        ],
    ),
]);

const FN_SCAN_EXPR = fnDef("scan_expr", [["res", TScanRes], ["expr", TInt]], TScanRes, [
    if_(
        bin("or", bin("<", id("expr"), lit(0)), bin("!=", acc(id("res"), "err"), lit(""))),
        [id("res")],
        [
            let_("r0", TScanRes, call("scan_id", id("res"), id("expr"))),
            let_("k", TStr, call("json_str", call("json_field", id("expr"), lit("kind")))),
            match_(
                id("k"),
                arm(litPat("literal"), blk(
                    let_("v", TInt, call("json_field", id("expr"), lit("value"))),
                    if_(
                        bin("==", call("json_kind", id("v")), lit("string")),
                        [call("scan_intern", id("r0"), call("json_str", id("v")))],
                        [id("r0")],
                    ),
                )),
                arm(litPat("ident"), id("r0")),
                arm(litPat("binop"), blk(
                    let_("op", TStr, call("json_str", call("json_field", id("expr"), lit("op")))),
                    let_("r1", TScanRes, if_(
                        bin("==", id("op"), lit("+")),
                        [call("scan_add_builtin", id("r0"), lit("string_concat"))],
                        [id("r0")],
                    )),
                    let_("r2", TScanRes, call("scan_expr", id("r1"), call("json_field", id("expr"), lit("left")))),
                    call("scan_expr", id("r2"), call("json_field", id("expr"), lit("right"))),
                )),
                arm(litPat("unop"), call("scan_expr", id("r0"), call("json_field", id("expr"), lit("operand")))),
                arm(litPat("let"), call("scan_expr", id("r0"), call("json_field", id("expr"), lit("value")))),
                arm(litPat("block"), blk(
                    let_("b", TInt, call("json_field", id("expr"), lit("body"))),
                    call("scan_expr_list", id("r0"), id("b"), lit(0), call("json_len", id("b"))),
                )),
                arm(litPat("if"), blk(
                    let_("r1", TScanRes, call("scan_expr", id("r0"), call("json_field", id("expr"), lit("condition")))),
                    let_("th", TInt, call("json_field", id("expr"), lit("then"))),
                    let_("r2", TScanRes, call("scan_expr_list", id("r1"), id("th"), lit(0), call("json_len", id("th")))),
                    if_(
                        call("json_has", id("expr"), lit("else")),
                        [
                            let_("el", TInt, call("json_field", id("expr"), lit("else"))),
                            call("scan_expr_list", id("r2"), id("el"), lit(0), call("json_len", id("el"))),
                        ],
                        [id("r2")],
                    ),
                )),
                arm(litPat("call"), blk(
                    let_("fnNode", TInt, call("json_field", id("expr"), lit("fn"))),
                    let_("r1", TScanRes, call("scan_expr", id("r0"), id("fnNode"))),
                    let_("fnName", TStr, call("json_str", call("json_field", id("fnNode"), lit("name")))),
                    let_("r2", TScanRes, call("scan_add_builtin", id("r1"), id("fnName"))),
                    let_("r3", TScanRes, if_(
                        bin("or", bin("==", id("fnName"), lit("print")), bin("==", id("fnName"), lit("println"))),
                        [
                            let_("ra", TScanRes, call("scan_add_builtin", id("r2"), lit("intToString"))),
                            let_("rb", TScanRes, call("scan_add_builtin", id("ra"), lit("floatToString"))),
                            call("scan_add_builtin", id("rb"), lit("boolToString")),
                        ],
                        [id("r2")],
                    )),
                    let_("args", TInt, call("json_field", id("expr"), lit("args"))),
                    call("scan_expr_list", id("r3"), id("args"), lit(0), call("json_len", id("args"))),
                )),
                arm(litPat("record_expr"), blk(
                    let_("fs", TInt, call("json_field", id("expr"), lit("fields"))),
                    call("scan_field_inits", id("r0"), id("fs"), lit(0), call("json_len", id("fs"))),
                )),
                arm(litPat("enum_constructor"), blk(
                    let_("fs", TInt, call("json_field", id("expr"), lit("fields"))),
                    call("scan_field_inits", id("r0"), id("fs"), lit(0), call("json_len", id("fs"))),
                )),
                arm(litPat("access"), call("scan_expr", id("r0"), call("json_field", id("expr"), lit("target")))),
                arm(litPat("array"), blk(
                    let_("els", TInt, call("json_field", id("expr"), lit("elements"))),
                    call("scan_expr_list", id("r0"), id("els"), lit(0), call("json_len", id("els"))),
                )),
                arm(litPat("tuple_expr"), blk(
                    let_("els", TInt, call("json_field", id("expr"), lit("elements"))),
                    call("scan_expr_list", id("r0"), id("els"), lit(0), call("json_len", id("els"))),
                )),
                arm(litPat("match"), blk(
                    let_("r1", TScanRes, call("scan_expr", id("r0"), call("json_field", id("expr"), lit("target")))),
                    let_("arms", TInt, call("json_field", id("expr"), lit("arms"))),
                    call("scan_match_arms", id("r1"), id("arms"), lit(0), call("json_len", id("arms"))),
                )),
                arm(litPat("string_interp"), blk(
                    let_("r1", TScanRes, call("scan_intern", id("r0"), lit(""))),
                    let_("r2", TScanRes, call("scan_add_builtin", id("r1"), lit("string_concat"))),
                    let_("r3", TScanRes, call("scan_add_builtin", id("r2"), lit("intToString"))),
                    let_("r4", TScanRes, call("scan_add_builtin", id("r3"), lit("floatToString"))),
                    let_("r5", TScanRes, call("scan_add_builtin", id("r4"), lit("boolToString"))),
                    let_("parts", TInt, call("json_field", id("expr"), lit("parts"))),
                    call("scan_expr_list", id("r5"), id("parts"), lit(0), call("json_len", id("parts"))),
                )),
                arm(wildPat(), id("r0")),
            ),
        ],
    ),
]);

const FN_SCAN_PARAMS_OR_FIELDS = fnDef("scan_ids_list", [
    ["res", TScanRes], ["arr", TInt], ["idx", TInt], ["len", TInt],
], TScanRes, [
    if_(
        bin("or", bin(">=", id("idx"), id("len")), bin("!=", acc(id("res"), "err"), lit(""))),
        [id("res")],
        [call("scan_ids_list", call("scan_id", id("res"), call("json_at", id("arr"), id("idx"))), id("arr"), bin("+", id("idx"), lit(1)), id("len"))],
    ),
]);

const FN_SCAN_VARIANTS = fnDef("scan_variants", [
    ["res", TScanRes], ["arr", TInt], ["idx", TInt], ["len", TInt],
], TScanRes, [
    if_(
        bin("or", bin(">=", id("idx"), id("len")), bin("!=", acc(id("res"), "err"), lit(""))),
        [id("res")],
        [
            let_("v", TInt, call("json_at", id("arr"), id("idx"))),
            let_("r1", TScanRes, call("scan_id", id("res"), id("v"))),
            let_("fs", TInt, call("json_field", id("v"), lit("fields"))),
            let_("r2", TScanRes, call("scan_ids_list", id("r1"), id("fs"), lit(0), call("json_len", id("fs")))),
            call("scan_variants", id("r2"), id("arr"), bin("+", id("idx"), lit(1)), id("len")),
        ],
    ),
]);

const FN_SCAN_DEFS = fnDef("scan_defs", [
    ["res", TScanRes], ["defs", TInt], ["idx", TInt], ["len", TInt],
], TScanRes, [
    if_(
        bin("or", bin(">=", id("idx"), id("len")), bin("!=", acc(id("res"), "err"), lit(""))),
        [id("res")],
        [
            let_("d", TInt, call("json_at", id("defs"), id("idx"))),
            let_("r0", TScanRes, call("scan_id", id("res"), id("d"))),
            let_("k", TStr, call("json_str", call("json_field", id("d"), lit("kind")))),
            let_("rNext", TScanRes, match_(
                id("k"),
                arm(litPat("fn"), blk(
                    let_("ps", TInt, call("json_field", id("d"), lit("params"))),
                    let_("r1", TScanRes, call("scan_ids_list", id("r0"), id("ps"), lit(0), call("json_len", id("ps")))),
                    let_("bd", TInt, call("json_field", id("d"), lit("body"))),
                    call("scan_expr_list", id("r1"), id("bd"), lit(0), call("json_len", id("bd"))),
                )),
                arm(litPat("const"), call("scan_expr", id("r0"), call("json_field", id("d"), lit("value")))),
                arm(litPat("record"), blk(
                    let_("fs", TInt, call("json_field", id("d"), lit("fields"))),
                    call("scan_ids_list", id("r0"), id("fs"), lit(0), call("json_len", id("fs"))),
                )),
                arm(litPat("enum"), blk(
                    let_("vs", TInt, call("json_field", id("d"), lit("variants"))),
                    call("scan_variants", id("r0"), id("vs"), lit(0), call("json_len", id("vs"))),
                )),
                arm(wildPat(), id("r0")),
            )),
            call("scan_defs", id("rNext"), id("defs"), bin("+", id("idx"), lit(1)), id("len")),
        ],
    ),
]);

// =============================================================================
// 4. Pass 2: Register Builtins, Records, Enums, Consts, Functions into ModCtx
// =============================================================================

const FN_BUILD_PARAM_STR = fnDef("build_param_str", [
    ["accStr", TStr], ["params", TInt], ["idx", TInt], ["len", TInt],
], TStr, [
    if_(
        bin(">=", id("idx"), id("len")),
        [id("accStr")],
        [
            let_("p", TInt, call("json_at", id("params"), id("idx"))),
            let_("wt", TInt, call("type_to_wasm", call("json_field", id("p"), lit("type")))),
            let_("ch", TStr, if_(bin("==", id("wt"), lit(0x7C)), [lit("f")], [lit("i")])),
            call("build_param_str", bin("+", id("accStr"), id("ch")), id("params"), bin("+", id("idx"), lit(1)), id("len")),
        ],
    ),
]);

const FN_HAS_IO_EFFECT = fnDef("has_io_effect", [["effs", TInt], ["idx", TInt], ["len", TInt]], TBool, [
    if_(
        bin(">=", id("idx"), id("len")),
        [lit(false)],
        [
            let_("e", TStr, call("json_str", call("json_at", id("effs"), id("idx")))),
            if_(
                bin("==", id("e"), lit("io")),
                [lit(true)],
                [call("has_io_effect", id("effs"), bin("+", id("idx"), lit(1)), id("len"))],
            ),
        ],
    ),
]);

const FN_REG_BUILTINS = fnDef("reg_builtins", [
    ["ctx", TModCtx], ["scan", TScanRes], ["idx", TInt], ["len", TInt],
], TModCtx, [
    if_(
        bin(">=", id("idx"), id("len")),
        [id("ctx")],
        [
            let_("bname", TStr, call("map_get", acc(id("scan"), "builtinList"), call("intToString", id("idx")), lit(""))),
            let_("sig", TBuiltinSig, call("builtin_sig", id("bname"))),
            let_("fIdx", TInt, acc(id("ctx"), "nextFnIdx")),
            let_("cNext", TModCtx, updateModCtx("ctx", {
                fnIdx: call("map_set", acc(id("ctx"), "fnIdx"), id("bname"), id("fIdx")),
                fnRetWasm: call("map_set", acc(id("ctx"), "fnRetWasm"), id("bname"), acc(id("sig"), "retWasm")),
                fnRetEdict: call("map_set", acc(id("ctx"), "fnRetEdict"), id("bname"), acc(id("sig"), "retEdict")),
                fnParams: call("map_set", acc(id("ctx"), "fnParams"), id("bname"), acc(id("sig"), "params")),
                fnIsIo: call("map_set", acc(id("ctx"), "fnIsIo"), id("bname"), if_(acc(id("sig"), "isIo"), [lit(1)], [lit(0)])),
                strConcatFnIdx: if_(bin("==", id("bname"), lit("string_concat")), [id("fIdx")], [acc(id("ctx"), "strConcatFnIdx")]),
                intToStrFnIdx: if_(bin("==", id("bname"), lit("intToString")), [id("fIdx")], [acc(id("ctx"), "intToStrFnIdx")]),
                floatToStrFnIdx: if_(bin("==", id("bname"), lit("floatToString")), [id("fIdx")], [acc(id("ctx"), "floatToStrFnIdx")]),
                boolToStrFnIdx: if_(bin("==", id("bname"), lit("boolToString")), [id("fIdx")], [acc(id("ctx"), "boolToStrFnIdx")]),
                nextFnIdx: bin("+", id("fIdx"), lit(1)),
            })),
            call("reg_builtins", id("cNext"), id("scan"), bin("+", id("idx"), lit(1)), id("len")),
        ],
    ),
]);

const FN_REG_REC_FIELDS = fnDef("reg_rec_fields", [
    ["ctx", TModCtx], ["recName", TStr], ["fs", TInt], ["idx", TInt], ["len", TInt],
], TModCtx, [
    if_(
        bin(">=", id("idx"), id("len")),
        [id("ctx")],
        [
            let_("f", TInt, call("json_at", id("fs"), id("idx"))),
            let_("fname", TStr, call("json_str", call("json_field", id("f"), lit("name")))),
            let_("ft", TInt, call("json_field", id("f"), lit("type"))),
            let_("key", TStr, bin("+", bin("+", id("recName"), lit(".")), id("fname"))),
            let_("cNext", TModCtx, updateModCtx("ctx", {
                recFieldOff: call("map_set", acc(id("ctx"), "recFieldOff"), id("key"), bin("*", id("idx"), lit(8))),
                recFieldWasm: call("map_set", acc(id("ctx"), "recFieldWasm"), id("key"), call("type_to_wasm", id("ft"))),
                recFieldEdict: call("map_set", acc(id("ctx"), "recFieldEdict"), id("key"), call("type_to_edict", id("ft"))),
            })),
            call("reg_rec_fields", id("cNext"), id("recName"), id("fs"), bin("+", id("idx"), lit(1)), id("len")),
        ],
    ),
]);

const FN_REG_VAR_FIELDS = fnDef("reg_var_fields", [
    ["ctx", TModCtx], ["prefix", TStr], ["fs", TInt], ["idx", TInt], ["len", TInt],
], TModCtx, [
    if_(
        bin(">=", id("idx"), id("len")),
        [id("ctx")],
        [
            let_("f", TInt, call("json_at", id("fs"), id("idx"))),
            let_("fname", TStr, call("json_str", call("json_field", id("f"), lit("name")))),
            let_("ft", TInt, call("json_field", id("f"), lit("type"))),
            let_("off", TInt, bin("+", lit(8), bin("*", id("idx"), lit(8)))),
            let_("wt", TInt, call("type_to_wasm", id("ft"))),
            let_("et", TStr, call("type_to_edict", id("ft"))),
            let_("nkey", TStr, bin("+", bin("+", id("prefix"), lit(".")), id("fname"))),
            let_("ikey", TStr, bin("+", bin("+", id("prefix"), lit("#")), call("intToString", id("idx")))),
            let_("cNext", TModCtx, updateModCtx("ctx", {
                enumFieldOff: call("map_set", acc(id("ctx"), "enumFieldOff"), id("nkey"), id("off")),
                enumFieldWasm: call("map_set", acc(id("ctx"), "enumFieldWasm"), id("nkey"), id("wt")),
                enumIdxOff: call("map_set", acc(id("ctx"), "enumIdxOff"), id("ikey"), id("off")),
                enumIdxWasm: call("map_set", acc(id("ctx"), "enumIdxWasm"), id("ikey"), id("wt")),
                enumIdxEdict: call("map_set", acc(id("ctx"), "enumIdxEdict"), id("ikey"), id("et")),
            })),
            call("reg_var_fields", id("cNext"), id("prefix"), id("fs"), bin("+", id("idx"), lit(1)), id("len")),
        ],
    ),
]);

const FN_REG_ENUM_VARIANTS = fnDef("reg_enum_variants", [
    ["ctx", TModCtx], ["enumName", TStr], ["vs", TInt], ["idx", TInt], ["len", TInt],
], TModCtx, [
    if_(
        bin(">=", id("idx"), id("len")),
        [id("ctx")],
        [
            let_("v", TInt, call("json_at", id("vs"), id("idx"))),
            let_("vname", TStr, call("json_str", call("json_field", id("v"), lit("name")))),
            let_("fs", TInt, call("json_field", id("v"), lit("fields"))),
            let_("flen", TInt, call("json_len", id("fs"))),
            let_("prefix", TStr, bin("+", bin("+", id("enumName"), lit(".")), id("vname"))),
            let_("c1", TModCtx, updateModCtx("ctx", {
                enumTag: call("map_set", acc(id("ctx"), "enumTag"), id("prefix"), id("idx")),
                enumSize: call("map_set", acc(id("ctx"), "enumSize"), id("prefix"), bin("+", lit(8), bin("*", id("flen"), lit(8)))),
            })),
            let_("c2", TModCtx, call("reg_var_fields", id("c1"), id("prefix"), id("fs"), lit(0), id("flen"))),
            call("reg_enum_variants", id("c2"), id("enumName"), id("vs"), bin("+", id("idx"), lit(1)), id("len")),
        ],
    ),
]);

const FN_REG_DEFS = fnDef("reg_defs", [
    ["ctx", TModCtx], ["defs", TInt], ["idx", TInt], ["len", TInt],
], TModCtx, [
    if_(
        bin(">=", id("idx"), id("len")),
        [id("ctx")],
        [
            let_("d", TInt, call("json_at", id("defs"), id("idx"))),
            let_("k", TStr, call("json_str", call("json_field", id("d"), lit("kind")))),
            let_("cNext", TModCtx, match_(
                id("k"),
                arm(litPat("record"), blk(
                    let_("rname", TStr, call("json_str", call("json_field", id("d"), lit("name")))),
                    let_("fs", TInt, call("json_field", id("d"), lit("fields"))),
                    let_("flen", TInt, call("json_len", id("fs"))),
                    let_("c1", TModCtx, updateModCtx("ctx", {
                        recSize: call("map_set", acc(id("ctx"), "recSize"), id("rname"), bin("*", id("flen"), lit(8))),
                    })),
                    call("reg_rec_fields", id("c1"), id("rname"), id("fs"), lit(0), id("flen")),
                )),
                arm(litPat("enum"), blk(
                    let_("ename", TStr, call("json_str", call("json_field", id("d"), lit("name")))),
                    let_("vs", TInt, call("json_field", id("d"), lit("variants"))),
                    call("reg_enum_variants", id("ctx"), id("ename"), id("vs"), lit(0), call("json_len", id("vs"))),
                )),
                arm(litPat("const"), blk(
                    let_("cname", TStr, call("json_str", call("json_field", id("d"), lit("name")))),
                    let_("ct", TInt, call("json_field", id("d"), lit("type"))),
                    let_("gIdx", TInt, acc(id("ctx"), "nextGlobalIdx")),
                    updateModCtx("ctx", {
                        constIdx: call("map_set", acc(id("ctx"), "constIdx"), id("cname"), id("gIdx")),
                        constWasm: call("map_set", acc(id("ctx"), "constWasm"), id("cname"), call("type_to_wasm", id("ct"))),
                        constEdict: call("map_set", acc(id("ctx"), "constEdict"), id("cname"), call("type_to_edict", id("ct"))),
                        nextGlobalIdx: bin("+", id("gIdx"), lit(1)),
                    }),
                )),
                arm(litPat("fn"), blk(
                    let_("fname", TStr, call("json_str", call("json_field", id("d"), lit("name")))),
                    let_("ps", TInt, call("json_field", id("d"), lit("params"))),
                    let_("pstr", TStr, call("build_param_str", lit(""), id("ps"), lit(0), call("json_len", id("ps")))),
                    let_("rt", TInt, call("json_field", id("d"), lit("returnType"))),
                    let_("bd", TInt, call("json_field", id("d"), lit("body"))),
                    let_("retW", TInt, if_(bin("==", call("json_len", id("bd")), lit(0)), [lit(0x40)], [call("type_to_wasm", id("rt"))])),
                    let_("retE", TStr, call("type_to_edict", id("rt"))),
                    let_("effs", TInt, call("json_field", id("d"), lit("effects"))),
                    let_("isIo", TBool, call("has_io_effect", id("effs"), lit(0), call("json_len", id("effs")))),
                    let_("fIdx", TInt, acc(id("ctx"), "nextFnIdx")),
                    updateModCtx("ctx", {
                        fnIdx: call("map_set", acc(id("ctx"), "fnIdx"), id("fname"), id("fIdx")),
                        fnRetWasm: call("map_set", acc(id("ctx"), "fnRetWasm"), id("fname"), id("retW")),
                        fnRetEdict: call("map_set", acc(id("ctx"), "fnRetEdict"), id("fname"), id("retE")),
                        fnParams: call("map_set", acc(id("ctx"), "fnParams"), id("fname"), id("pstr")),
                        fnIsIo: call("map_set", acc(id("ctx"), "fnIsIo"), id("fname"), if_(id("isIo"), [lit(1)], [lit(0)])),
                        nextFnIdx: bin("+", id("fIdx"), lit(1)),
                    }),
                )),
                arm(wildPat(), id("ctx")),
            )),
            call("reg_defs", id("cNext"), id("defs"), bin("+", id("idx"), lit(1)), id("len")),
        ],
    ),
]);

// =============================================================================
// 5. Type Pool & WASM Section Builders
// =============================================================================

const FN_ENCODE_PARAM_STR = fnDef("encode_param_str", [
    ["b", TInt], ["pstr", TStr], ["idx", TInt], ["len", TInt],
], TInt, [
    if_(
        bin(">=", id("idx"), id("len")),
        [id("b")],
        [
            let_("ch", TInt, call("string_charCodeAt", id("pstr"), id("idx"))),
            let_("wt", TInt, if_(bin("==", id("ch"), lit(102)), [lit(0x7C)], [lit(0x7F)])),
            call("encode_param_str", call("bytes_push", id("b"), id("wt")), id("pstr"), bin("+", id("idx"), lit(1)), id("len")),
        ],
    ),
]);

const FN_TYPE_POOL_ADD = fnDef("type_pool_add", [
    ["pool", TTypePool], ["pstr", TStr], ["retWasm", TInt],
], TTypePool, [
    let_("key", TStr, bin("+", bin("+", id("pstr"), lit("->")), call("intToString", id("retWasm")))),
    if_(
        call("map_has", acc(id("pool"), "sigMap"), id("key")),
        [id("pool")],
        [
            let_("idx", TInt, acc(id("pool"), "count")),
            let_("plen", TInt, call("string_length", id("pstr"))),
            let_("e1", TInt, call("bytes_push", acc(id("pool"), "entries"), lit(0x60))),
            let_("e2", TInt, call("encode_u32", id("e1"), id("plen"))),
            let_("e3", TInt, call("encode_param_str", id("e2"), id("pstr"), lit(0), id("plen"))),
            let_("e4", TInt, if_(
                bin("==", id("retWasm"), lit(0x40)),
                [call("bytes_push", id("e3"), lit(0))],
                [pushBytes(id("e3"), 1)],
            )),
            let_("e5", TInt, if_(
                bin("==", id("retWasm"), lit(0x40)),
                [id("e4")],
                [call("bytes_push", id("e4"), id("retWasm"))],
            )),
            recExpr("TypePool", {
                sigMap: call("map_set", acc(id("pool"), "sigMap"), id("key"), id("idx")),
                entries: id("e5"),
                count: bin("+", id("idx"), lit(1)),
            }),
        ],
    ),
]);

const FN_TYPE_POOL_GET = fnDef("type_pool_get", [
    ["pool", TTypePool], ["pstr", TStr], ["retWasm", TInt],
], TInt, [
    let_("key", TStr, bin("+", bin("+", id("pstr"), lit("->")), call("intToString", id("retWasm")))),
    call("map_get", acc(id("pool"), "sigMap"), id("key"), lit(0)),
]);

const FN_POOL_ADD_BUILTINS = fnDef("pool_add_builtins", [
    ["pool", TTypePool], ["scan", TScanRes], ["ctx", TModCtx], ["idx", TInt], ["len", TInt],
], TTypePool, [
    if_(
        bin(">=", id("idx"), id("len")),
        [id("pool")],
        [
            let_("bname", TStr, call("map_get", acc(id("scan"), "builtinList"), call("intToString", id("idx")), lit(""))),
            let_("pstr", TStr, call("map_get", acc(id("ctx"), "fnParams"), id("bname"), lit(""))),
            let_("retW", TInt, call("map_get", acc(id("ctx"), "fnRetWasm"), id("bname"), lit(0x7F))),
            call("pool_add_builtins", call("type_pool_add", id("pool"), id("pstr"), id("retW")), id("scan"), id("ctx"), bin("+", id("idx"), lit(1)), id("len")),
        ],
    ),
]);

const FN_POOL_ADD_USER_FNS = fnDef("pool_add_user_fns", [
    ["pool", TTypePool], ["defs", TInt], ["ctx", TModCtx], ["idx", TInt], ["len", TInt],
], TTypePool, [
    if_(
        bin(">=", id("idx"), id("len")),
        [id("pool")],
        [
            let_("d", TInt, call("json_at", id("defs"), id("idx"))),
            let_("k", TStr, call("json_str", call("json_field", id("d"), lit("kind")))),
            let_("pNext", TTypePool, if_(
                bin("==", id("k"), lit("fn")),
                [
                    let_("fname", TStr, call("json_str", call("json_field", id("d"), lit("name")))),
                    let_("pstr", TStr, call("map_get", acc(id("ctx"), "fnParams"), id("fname"), lit(""))),
                    let_("retW", TInt, call("map_get", acc(id("ctx"), "fnRetWasm"), id("fname"), lit(0x7F))),
                    call("type_pool_add", id("pool"), id("pstr"), id("retW")),
                ],
                [id("pool")],
            )),
            call("pool_add_user_fns", id("pNext"), id("defs"), id("ctx"), bin("+", id("idx"), lit(1)), id("len")),
        ],
    ),
]);

const FN_BUILD_IMPORT_ENTRIES = fnDef("build_import_entries", [
    ["b", TInt], ["scan", TScanRes], ["ctx", TModCtx], ["pool", TTypePool], ["idx", TInt], ["len", TInt],
], TInt, [
    if_(
        bin(">=", id("idx"), id("len")),
        [id("b")],
        [
            let_("bname", TStr, call("map_get", acc(id("scan"), "builtinList"), call("intToString", id("idx")), lit(""))),
            let_("pstr", TStr, call("map_get", acc(id("ctx"), "fnParams"), id("bname"), lit(""))),
            let_("retW", TInt, call("map_get", acc(id("ctx"), "fnRetWasm"), id("bname"), lit(0x7F))),
            let_("tIdx", TInt, call("type_pool_get", id("pool"), id("pstr"), id("retW"))),
            let_("b1", TInt, call("encode_str", id("b"), lit("host"))),
            let_("b2", TInt, call("encode_str", id("b1"), id("bname"))),
            let_("b3", TInt, call("bytes_push", id("b2"), lit(0))),
            let_("b4", TInt, call("encode_u32", id("b3"), id("tIdx"))),
            call("build_import_entries", id("b4"), id("scan"), id("ctx"), id("pool"), bin("+", id("idx"), lit(1)), id("len")),
        ],
    ),
]);

const FN_BUILD_FN_SEC_USER = fnDef("build_fn_sec_user", [
    ["b", TInt], ["defs", TInt], ["ctx", TModCtx], ["pool", TTypePool], ["idx", TInt], ["len", TInt],
], TInt, [
    if_(
        bin(">=", id("idx"), id("len")),
        [id("b")],
        [
            let_("d", TInt, call("json_at", id("defs"), id("idx"))),
            let_("k", TStr, call("json_str", call("json_field", id("d"), lit("kind")))),
            let_("bNext", TInt, if_(
                bin("==", id("k"), lit("fn")),
                [
                    let_("fname", TStr, call("json_str", call("json_field", id("d"), lit("name")))),
                    let_("pstr", TStr, call("map_get", acc(id("ctx"), "fnParams"), id("fname"), lit(""))),
                    let_("retW", TInt, call("map_get", acc(id("ctx"), "fnRetWasm"), id("fname"), lit(0x7F))),
                    call("encode_u32", id("b"), call("type_pool_get", id("pool"), id("pstr"), id("retW"))),
                ],
                [id("b")],
            )),
            call("build_fn_sec_user", id("bNext"), id("defs"), id("ctx"), id("pool"), bin("+", id("idx"), lit(1)), id("len")),
        ],
    ),
]);

const FN_COUNT_KIND = fnDef("count_kind", [
    ["defs", TInt], ["kindStr", TStr], ["idx", TInt], ["len", TInt], ["accCnt", TInt],
], TInt, [
    if_(
        bin(">=", id("idx"), id("len")),
        [id("accCnt")],
        [
            let_("d", TInt, call("json_at", id("defs"), id("idx"))),
            let_("k", TStr, call("json_str", call("json_field", id("d"), lit("kind")))),
            let_("nextCnt", TInt, if_(bin("==", id("k"), id("kindStr")), [bin("+", id("accCnt"), lit(1))], [id("accCnt")])),
            call("count_kind", id("defs"), id("kindStr"), bin("+", id("idx"), lit(1)), id("len"), id("nextCnt")),
        ],
    ),
]);

const FN_BUILD_CONST_GLOBALS = fnDef("build_const_globals", [
    ["b", TInt], ["defs", TInt], ["ctx", TModCtx], ["idx", TInt], ["len", TInt],
], TInt, [
    if_(
        bin(">=", id("idx"), id("len")),
        [id("b")],
        [
            let_("d", TInt, call("json_at", id("defs"), id("idx"))),
            let_("k", TStr, call("json_str", call("json_field", id("d"), lit("kind")))),
            let_("bNext", TInt, if_(
                bin("==", id("k"), lit("const")),
                [
                    let_("ct", TInt, call("json_field", id("d"), lit("type"))),
                    let_("wt", TInt, call("type_to_wasm", id("ct"))),
                    let_("valNode", TInt, call("json_field", id("d"), lit("value"))),
                    let_("v", TInt, call("json_field", id("valNode"), lit("value"))),
                    let_("vk", TStr, call("json_kind", id("v"))),
                    let_("g1", TInt, call("bytes_push", call("bytes_push", id("b"), id("wt")), lit(0))),
                    let_("g2", TInt, if_(
                        bin("==", id("wt"), lit(0x7C)),
                        [call("bytes_concat", call("bytes_push", id("g1"), lit(0x44)), call("bytes_from_f64_le", call("json_float", id("v"))))],
                        [if_(
                            bin("==", id("vk"), lit("string")),
                            [call("encode_i32", call("bytes_push", id("g1"), lit(0x41)), call("map_get", acc(id("ctx"), "strOffsets"), call("json_str", id("v")), lit(0)))],
                            [if_(
                                bin("==", id("vk"), lit("bool")),
                                [call("encode_i32", call("bytes_push", id("g1"), lit(0x41)), if_(call("json_bool", id("v")), [lit(1)], [lit(0)]))],
                                [call("encode_i32", call("bytes_push", id("g1"), lit(0x41)), call("json_int", id("v")))],
                            )],
                        )],
                    )),
                    call("bytes_push", id("g2"), lit(0x0B)),
                ],
                [id("b")],
            )),
            call("build_const_globals", id("bNext"), id("defs"), id("ctx"), bin("+", id("idx"), lit(1)), id("len")),
        ],
    ),
]);

// =============================================================================
// 6. Internal WASM Runtime Helper Bodies (emitted directly as WASM bytecode!)
// =============================================================================
// Globals: 0 = __heap_start (immut i32), 1 = __heap_ptr (mut i32)
// Internal funcs (starting right after imports):
//   +0: __alloc(size: i32) -> i32
//   +1: __string_eq(a: i32, b: i32) -> i32
//   +2: __get_heap_ptr() -> i32
//   +3: __set_heap_ptr(v: i32) -> void
//   +4: __heap_reset() -> void
//   +5: __get_heap_start() -> i32

const FN_WRAP_FUNC_BODY = fnDef("wrap_func_body", [["bodyBytes", TInt]], TInt, [
    let_("b1", TInt, call("encode_u32", call("bytes_new"), call("bytes_len", id("bodyBytes")))),
    call("bytes_concat", id("b1"), id("bodyBytes")),
]);

const FN_EMIT_ALLOC_BODY = fnDef("emit_alloc_body", [], TInt, [
    // locals: 1 decl of 4 i32s (ptr=1, newPtr=2, curBytes=3, pages=4)
    let_("b0", TInt, pushBytes(
        call("bytes_new"),
        0x01, 0x04, 0x7F, // 1 local run: 4 x i32
        0x23, 0x01, 0x21, 0x01, // ptr = global.get 1 (__heap_ptr)
        // newPtr = ptr + ((size + 7) & -8)
        0x20, 0x01,
        0x20, 0x00, 0x41, 0x07, 0x6A, // size + 7
        0x41, 0x78, 0x71, // & -8 (signed LEB128 for -8 is 0x78!)
        0x6A, 0x21, 0x02, // newPtr = ptr + aligned
        // curBytes = memory.size(0) * 65536
        0x3F, 0x00,
    )),
    let_("b1", TInt, call("encode_i32", call("bytes_push", id("b0"), lit(0x41)), lit(65536))),
    let_("b2", TInt, pushBytes(
        id("b1"),
        0x6C, 0x21, 0x03, // curBytes = memSize * 65536
        // if (newPtr > curBytes)
        0x20, 0x02, 0x20, 0x03, 0x4A,
        0x04, 0x40, // if void
        // pages = ((newPtr - curBytes) + 65535) / 65536
        0x20, 0x02, 0x20, 0x03, 0x6B,
    )),
    let_("b3", TInt, call("encode_i32", call("bytes_push", id("b2"), lit(0x41)), lit(65535))),
    let_("b4", TInt, call("bytes_push", id("b3"), lit(0x6A))),
    let_("b5", TInt, call("encode_i32", call("bytes_push", id("b4"), lit(0x41)), lit(65536))),
    let_("b6", TInt, pushBytes(
        id("b5"),
        0x6D, 0x21, 0x04, // pages = ... / 65536
        // if memory.grow(pages) == -1 -> unreachable
        0x20, 0x04, 0x40, 0x00, 0x41, 0x7F, 0x46,
        0x04, 0x40, 0x00, 0x0B,
        0x0B, // end outer if
        // global.set 1 (__heap_ptr) = newPtr
        0x20, 0x02, 0x24, 0x01,
        // return ptr
        0x20, 0x01,
        0x0B, // end func
    )),
    call("wrap_func_body", id("b6")),
]);

const FN_EMIT_STRING_EQ_BODY = fnDef("emit_string_eq_body", [], TInt, [
    // params: a=0, b=1; locals: lenA=2, i=3, res=4 (3 x i32)
    let_("b0", TInt, pushBytes(
        call("bytes_new"),
        0x01, 0x03, 0x7F, // 3 x i32 locals
        0x02, 0x40, // block $__done (void)
        // if a == b -> res = 1; br 1
        0x20, 0x00, 0x20, 0x01, 0x46,
        0x04, 0x40, 0x41, 0x01, 0x21, 0x04, 0x0C, 0x01, 0x0B,
        // lenA = i32.load(a, 0)
        0x20, 0x00, 0x28, 0x02, 0x00, 0x21, 0x02,
        // if lenA != i32.load(b, 0) -> res = 0; br 1
        0x20, 0x02, 0x20, 0x01, 0x28, 0x02, 0x00, 0x47,
        0x04, 0x40, 0x41, 0x00, 0x21, 0x04, 0x0C, 0x01, 0x0B,
        // res = 1; i = 0
        0x41, 0x01, 0x21, 0x04,
        0x41, 0x00, 0x21, 0x03,
        // if lenA > 0
        0x20, 0x02, 0x41, 0x00, 0x4A,
        0x04, 0x40,
        0x03, 0x40, // loop (depth: loop=0, if=1, block=2)
        // if load8_u(a+i, offset=4) != load8_u(b+i, offset=4) -> res = 0; br 3
        0x20, 0x00, 0x20, 0x03, 0x6A, 0x2D, 0x00, 0x04,
        0x20, 0x01, 0x20, 0x03, 0x6A, 0x2D, 0x00, 0x04,
        0x47,
        0x04, 0x40, 0x41, 0x00, 0x21, 0x04, 0x0C, 0x03, 0x0B,
        // i = i + 1; br_if 0 (i < lenA)
        0x20, 0x03, 0x41, 0x01, 0x6A, 0x21, 0x03,
        0x20, 0x03, 0x20, 0x02, 0x48, 0x0D, 0x00,
        0x0B, // end loop
        0x0B, // end if
        0x0B, // end block
        0x20, 0x04, // return res
        0x0B, // end func
    )),
    call("wrap_func_body", id("b0")),
]);

const FN_EMIT_HEAP_HELPERS = fnDef("emit_heap_helpers", [], TInt, [
    // __get_heap_ptr: 0 locals, global.get 1, end
    let_("f0", TInt, call("wrap_func_body", pushBytes(call("bytes_new"), 0x00, 0x23, 0x01, 0x0B))),
    // __set_heap_ptr: 0 locals, local.get 0, global.set 1, end
    let_("f1", TInt, call("wrap_func_body", pushBytes(call("bytes_new"), 0x00, 0x20, 0x00, 0x24, 0x01, 0x0B))),
    // __heap_reset: 0 locals, global.get 0, global.set 1, end
    let_("f2", TInt, call("wrap_func_body", pushBytes(call("bytes_new"), 0x00, 0x23, 0x00, 0x24, 0x01, 0x0B))),
    // __get_heap_start: 0 locals, global.get 0, end
    let_("f3", TInt, call("wrap_func_body", pushBytes(call("bytes_new"), 0x00, 0x23, 0x00, 0x0B))),
    call("bytes_concat", call("bytes_concat", id("f0"), id("f1")), call("bytes_concat", id("f2"), id("f3"))),
]);

// =============================================================================
// 7. Pass 5: Self-TCO Detection & Expression / Function Compiler
// =============================================================================

const FN_HAS_TCO_ARMS = fnDef("has_tco_arms", [
    ["arms", TInt], ["idx", TInt], ["len", TInt], ["fnName", TStr],
], TBool, [
    if_(
        bin(">=", id("idx"), id("len")),
        [lit(false)],
        [
            let_("a", TInt, call("json_at", id("arms"), id("idx"))),
            if_(
                call("has_tco_body", call("json_field", id("a"), lit("body")), id("fnName")),
                [lit(true)],
                [call("has_tco_arms", id("arms"), bin("+", id("idx"), lit(1)), id("len"), id("fnName"))],
            ),
        ],
    ),
]);

const FN_HAS_TCO_BODY = fnDef("has_tco_body", [["bodyArr", TInt], ["fnName", TStr]], TBool, [
    let_("len", TInt, call("json_len", id("bodyArr"))),
    if_(
        bin("<=", id("len"), lit(0)),
        [lit(false)],
        [
            let_("last", TInt, call("json_at", id("bodyArr"), bin("-", id("len"), lit(1)))),
            let_("k", TStr, call("json_str", call("json_field", id("last"), lit("kind")))),
            match_(
                id("k"),
                arm(litPat("call"), blk(
                    let_("fnode", TInt, call("json_field", id("last"), lit("fn"))),
                    bin("and",
                        bin("==", call("json_str", call("json_field", id("fnode"), lit("kind"))), lit("ident")),
                        bin("==", call("json_str", call("json_field", id("fnode"), lit("name"))), id("fnName")),
                    ),
                )),
                arm(litPat("if"), if_(
                    bin("and", call("json_has", id("last"), lit("else")), bin(">", call("json_len", call("json_field", id("last"), lit("else"))), lit(0))),
                    [bin("or",
                        call("has_tco_body", call("json_field", id("last"), lit("then")), id("fnName")),
                        call("has_tco_body", call("json_field", id("last"), lit("else")), id("fnName")),
                    )],
                    [lit(false)],
                )),
                arm(litPat("block"), call("has_tco_body", call("json_field", id("last"), lit("body")), id("fnName"))),
                arm(litPat("match"), blk(
                    let_("arms", TInt, call("json_field", id("last"), lit("arms"))),
                    call("has_tco_arms", id("arms"), lit(0), call("json_len", id("arms")), id("fnName")),
                )),
                arm(wildPat(), lit(false)),
            ),
        ],
    ),
]);

// Helper: allocate a fresh local in FnState
const FN_ALLOC_LOCAL = fnDef("alloc_local", [["st", TFnState], ["wt", TInt]], TFnState, [
    updateFnState("st", {
        varTypes: call("bytes_push", acc(id("st"), "varTypes"), id("wt")),
        nextLocal: bin("+", acc(id("st"), "nextLocal"), lit(1)),
    }),
]);

// Emit a call instruction (opcode 0x10 + u32 fnIdx)
const FN_EMIT_CALL_OP = fnDef("emit_call_op", [["b", TInt], ["fIdx", TInt]], TInt, [
    call("encode_u32", call("bytes_push", id("b"), lit(0x10)), id("fIdx")),
]);

// Emit local.get / local.set
const FN_EMIT_LOCAL_GET = fnDef("emit_local_get", [["b", TInt], ["idx", TInt]], TInt, [
    call("encode_u32", call("bytes_push", id("b"), lit(0x20)), id("idx")),
]);

const FN_EMIT_LOCAL_SET = fnDef("emit_local_set", [["b", TInt], ["idx", TInt]], TInt, [
    call("encode_u32", call("bytes_push", id("b"), lit(0x21)), id("idx")),
]);

// Emit i32.const / i32.load / i32.store / f64.load / f64.store
const FN_EMIT_I32_CONST = fnDef("emit_i32_const", [["b", TInt], ["v", TInt]], TInt, [
    call("encode_i32", call("bytes_push", id("b"), lit(0x41)), id("v")),
]);

const FN_EMIT_LOAD = fnDef("emit_load", [["b", TInt], ["wt", TInt], ["off", TInt]], TInt, [
    if_(
        bin("==", id("wt"), lit(0x7C)),
        [call("encode_u32", pushBytes(id("b"), 0x2B, 0x03), id("off"))],
        [call("encode_u32", pushBytes(id("b"), 0x28, 0x02), id("off"))],
    ),
]);

const FN_EMIT_STORE = fnDef("emit_store", [["b", TInt], ["wt", TInt], ["off", TInt]], TInt, [
    if_(
        bin("==", id("wt"), lit(0x7C)),
        [call("encode_u32", pushBytes(id("b"), 0x39, 0x03), id("off"))],
        [call("encode_u32", pushBytes(id("b"), 0x36, 0x02), id("off"))],
    ),
]);

// Compile a sequence of expressions; drops non-final non-let expressions,
// and appends local.get if final expression is `let` and function returns a value.
const FN_COMPILE_EXPR_LIST = fnDef("compile_expr_list", [
    ["arr", TInt], ["idx", TInt], ["len", TInt], ["ctx", TModCtx], ["st", TFnState], ["inTail", TBool],
], TFnState, [
    if_(
        bin("or", bin(">=", id("idx"), id("len")), bin("!=", acc(id("st"), "err"), lit(""))),
        [id("st")],
        [
            let_("e", TInt, call("json_at", id("arr"), id("idx"))),
            let_("isLast", TBool, bin("==", bin("+", id("idx"), lit(1)), id("len"))),
            let_("ek", TStr, call("json_str", call("json_field", id("e"), lit("kind")))),
            let_("s1", TFnState, call("compile_expr", id("e"), id("ctx"), id("st"), bin("and", id("isLast"), id("inTail")))),
            let_("s2", TFnState, if_(
                bin("and", un("not", id("isLast")), bin("!=", id("ek"), lit("let"))),
                [if_(
                    bin("!=", acc(id("s1"), "lastWasm"), lit(0x40)),
                    [updateFnState("s1", { code: call("bytes_push", acc(id("s1"), "code"), lit(0x1A)) })],
                    [id("s1")],
                )],
                [if_(
                    bin("and", id("isLast"), bin("==", id("ek"), lit("let"))),
                    [
                        let_("lname", TStr, call("json_str", call("json_field", id("e"), lit("name")))),
                        let_("lidx", TInt, call("map_get", acc(id("s1"), "locals"), id("lname"), lit(0))),
                        let_("lw", TInt, call("map_get", acc(id("s1"), "localWasm"), id("lname"), lit(0x7F))),
                        let_("le", TStr, call("map_get", acc(id("s1"), "localEdict"), id("lname"), lit("Int"))),
                        updateFnState("s1", {
                            code: call("emit_local_get", acc(id("s1"), "code"), id("lidx")),
                            lastWasm: id("lw"),
                            lastEdict: id("le"),
                        }),
                    ],
                    [id("s1")],
                )],
            )),
            call("compile_expr_list", id("arr"), bin("+", id("idx"), lit(1)), id("len"), id("ctx"), id("s2"), id("inTail")),
        ],
    ),
]);

// Compile call arguments (with int->float and print coercion)
const FN_COMPILE_CALL_ARGS = fnDef("compile_call_args", [
    ["args", TInt], ["idx", TInt], ["len", TInt], ["pstr", TStr], ["isPrint", TBool],
    ["ctx", TModCtx], ["st", TFnState],
], TFnState, [
    if_(
        bin("or", bin(">=", id("idx"), id("len")), bin("!=", acc(id("st"), "err"), lit(""))),
        [id("st")],
        [
            let_("a", TInt, call("json_at", id("args"), id("idx"))),
            let_("s1", TFnState, call("compile_expr", id("a"), id("ctx"), id("st"), lit(false))),
            let_("pChar", TInt, if_(
                bin("<", id("idx"), call("string_length", id("pstr"))),
                [call("string_charCodeAt", id("pstr"), id("idx"))],
                [lit(105)],
            )),
            let_("s2", TFnState, if_(
                bin("and", id("isPrint"), bin("!=", acc(id("s1"), "lastEdict"), lit("String"))),
                [if_(
                    bin("==", acc(id("s1"), "lastWasm"), lit(0x7C)),
                    [updateFnState("s1", { code: call("emit_call_op", acc(id("s1"), "code"), acc(id("ctx"), "floatToStrFnIdx")), lastWasm: lit(0x7F), lastEdict: lit("String") })],
                    [if_(
                        bin("==", acc(id("s1"), "lastEdict"), lit("Bool")),
                        [updateFnState("s1", { code: call("emit_call_op", acc(id("s1"), "code"), acc(id("ctx"), "boolToStrFnIdx")), lastWasm: lit(0x7F), lastEdict: lit("String") })],
                        [updateFnState("s1", { code: call("emit_call_op", acc(id("s1"), "code"), acc(id("ctx"), "intToStrFnIdx")), lastWasm: lit(0x7F), lastEdict: lit("String") })],
                    )],
                )],
                [if_(
                    bin("and", bin("==", id("pChar"), lit(102)), bin("==", acc(id("s1"), "lastWasm"), lit(0x7F))),
                    [updateFnState("s1", { code: call("bytes_push", acc(id("s1"), "code"), lit(0xB7)), lastWasm: lit(0x7C), lastEdict: lit("Float") })],
                    [id("s1")],
                )],
            )),
            call("compile_call_args", id("args"), bin("+", id("idx"), lit(1)), id("len"), id("pstr"), id("isPrint"), id("ctx"), id("s2")),
        ],
    ),
]);

// Compile TCO args into temp locals then copy to param locals 0..n-1
const FN_COMPILE_TCO_ARGS = fnDef("compile_tco_args", [
    ["args", TInt], ["idx", TInt], ["len", TInt], ["pstr", TStr], ["ctx", TModCtx], ["st", TFnState],
], TFnState, [
    if_(
        bin("or", bin(">=", id("idx"), id("len")), bin("!=", acc(id("st"), "err"), lit(""))),
        [id("st")],
        [
            let_("a", TInt, call("json_at", id("args"), id("idx"))),
            let_("s1", TFnState, call("compile_expr", id("a"), id("ctx"), id("st"), lit(false))),
            let_("pChar", TInt, call("string_charCodeAt", id("pstr"), id("idx"))),
            let_("c1", TInt, if_(
                bin("and", bin("==", id("pChar"), lit(102)), bin("==", acc(id("s1"), "lastWasm"), lit(0x7F))),
                [call("bytes_push", acc(id("s1"), "code"), lit(0xB7))],
                [acc(id("s1"), "code")],
            )),
            let_("tmpIdx", TInt, bin("+", acc(id("s1"), "tcoTempBase"), id("idx"))),
            let_("s2", TFnState, updateFnState("s1", { code: call("emit_local_set", id("c1"), id("tmpIdx")) })),
            call("compile_tco_args", id("args"), bin("+", id("idx"), lit(1)), id("len"), id("pstr"), id("ctx"), id("s2")),
        ],
    ),
]);

const FN_COPY_TCO_TEMPS = fnDef("copy_tco_temps", [
    ["b", TInt], ["idx", TInt], ["len", TInt], ["tempBase", TInt],
], TInt, [
    if_(
        bin(">=", id("idx"), id("len")),
        [id("b")],
        [
            let_("b1", TInt, call("emit_local_get", id("b"), bin("+", id("tempBase"), id("idx")))),
            let_("b2", TInt, call("emit_local_set", id("b1"), id("idx"))),
            call("copy_tco_temps", id("b2"), bin("+", id("idx"), lit(1)), id("len"), id("tempBase")),
        ],
    ),
]);

// Compile record fields stores
const FN_COMPILE_REC_FIELDS = fnDef("compile_rec_fields", [
    ["recName", TStr], ["fs", TInt], ["idx", TInt], ["len", TInt], ["ptrLocal", TInt],
    ["ctx", TModCtx], ["st", TFnState],
], TFnState, [
    if_(
        bin("or", bin(">=", id("idx"), id("len")), bin("!=", acc(id("st"), "err"), lit(""))),
        [id("st")],
        [
            let_("fi", TInt, call("json_at", id("fs"), id("idx"))),
            let_("fname", TStr, call("json_str", call("json_field", id("fi"), lit("name")))),
            let_("key", TStr, bin("+", bin("+", id("recName"), lit(".")), id("fname"))),
            let_("off", TInt, call("map_get", acc(id("ctx"), "recFieldOff"), id("key"), lit(0))),
            let_("wt", TInt, call("map_get", acc(id("ctx"), "recFieldWasm"), id("key"), lit(0x7F))),
            let_("s0", TFnState, updateFnState("st", { code: call("emit_local_get", acc(id("st"), "code"), id("ptrLocal")) })),
            let_("s1", TFnState, call("compile_expr", call("json_field", id("fi"), lit("value")), id("ctx"), id("s0"), lit(false))),
            let_("s2", TFnState, updateFnState("s1", { code: call("emit_store", acc(id("s1"), "code"), id("wt"), id("off")) })),
            call("compile_rec_fields", id("recName"), id("fs"), bin("+", id("idx"), lit(1)), id("len"), id("ptrLocal"), id("ctx"), id("s2")),
        ],
    ),
]);

// Compile enum constructor fields stores
const FN_COMPILE_ENUM_FIELDS = fnDef("compile_enum_fields", [
    ["prefix", TStr], ["fs", TInt], ["idx", TInt], ["len", TInt], ["ptrLocal", TInt],
    ["ctx", TModCtx], ["st", TFnState],
], TFnState, [
    if_(
        bin("or", bin(">=", id("idx"), id("len")), bin("!=", acc(id("st"), "err"), lit(""))),
        [id("st")],
        [
            let_("fi", TInt, call("json_at", id("fs"), id("idx"))),
            let_("fname", TStr, call("json_str", call("json_field", id("fi"), lit("name")))),
            let_("key", TStr, bin("+", bin("+", id("prefix"), lit(".")), id("fname"))),
            let_("off", TInt, call("map_get", acc(id("ctx"), "enumFieldOff"), id("key"), lit(8))),
            let_("wt", TInt, call("map_get", acc(id("ctx"), "enumFieldWasm"), id("key"), lit(0x7F))),
            let_("s0", TFnState, updateFnState("st", { code: call("emit_local_get", acc(id("st"), "code"), id("ptrLocal")) })),
            let_("s1", TFnState, call("compile_expr", call("json_field", id("fi"), lit("value")), id("ctx"), id("s0"), lit(false))),
            let_("s2", TFnState, updateFnState("s1", { code: call("emit_store", acc(id("s1"), "code"), id("wt"), id("off")) })),
            call("compile_enum_fields", id("prefix"), id("fs"), bin("+", id("idx"), lit(1)), id("len"), id("ptrLocal"), id("ctx"), id("s2")),
        ],
    ),
]);

// Compile array elements stores
const FN_COMPILE_ARR_ELEMS = fnDef("compile_arr_elems", [
    ["els", TInt], ["idx", TInt], ["len", TInt], ["ptrLocal", TInt],
    ["ctx", TModCtx], ["st", TFnState],
], TFnState, [
    if_(
        bin("or", bin(">=", id("idx"), id("len")), bin("!=", acc(id("st"), "err"), lit(""))),
        [id("st")],
        [
            let_("s0", TFnState, updateFnState("st", { code: call("emit_local_get", acc(id("st"), "code"), id("ptrLocal")) })),
            let_("s1", TFnState, call("compile_expr", call("json_at", id("els"), id("idx")), id("ctx"), id("s0"), lit(false))),
            let_("s2", TFnState, updateFnState("s1", { code: call("emit_store", acc(id("s1"), "code"), lit(0x7F), bin("+", lit(4), bin("*", id("idx"), lit(4)))) })),
            call("compile_arr_elems", id("els"), bin("+", id("idx"), lit(1)), id("len"), id("ptrLocal"), id("ctx"), id("s2")),
        ],
    ),
]);

// Compile tuple elements stores
const FN_COMPILE_TUPLE_ELEMS = fnDef("compile_tuple_elems", [
    ["els", TInt], ["idx", TInt], ["len", TInt], ["ptrLocal", TInt],
    ["ctx", TModCtx], ["st", TFnState],
], TFnState, [
    if_(
        bin("or", bin(">=", id("idx"), id("len")), bin("!=", acc(id("st"), "err"), lit(""))),
        [id("st")],
        [
            let_("s0", TFnState, updateFnState("st", { code: call("emit_local_get", acc(id("st"), "code"), id("ptrLocal")) })),
            let_("s1", TFnState, call("compile_expr", call("json_at", id("els"), id("idx")), id("ctx"), id("s0"), lit(false))),
            let_("s2", TFnState, updateFnState("s1", { code: call("emit_store", acc(id("s1"), "code"), acc(id("s1"), "lastWasm"), bin("*", id("idx"), lit(8))) })),
            call("compile_tuple_elems", id("els"), bin("+", id("idx"), lit(1)), id("len"), id("ptrLocal"), id("ctx"), id("s2")),
        ],
    ),
]);

// Compile string_interp parts
const FN_COMPILE_INTERP_PARTS = fnDef("compile_interp_parts", [
    ["parts", TInt], ["idx", TInt], ["len", TInt], ["ctx", TModCtx], ["st", TFnState],
], TFnState, [
    if_(
        bin("or", bin(">=", id("idx"), id("len")), bin("!=", acc(id("st"), "err"), lit(""))),
        [id("st")],
        [
            let_("p", TInt, call("json_at", id("parts"), id("idx"))),
            let_("s1", TFnState, call("compile_expr", id("p"), id("ctx"), id("st"), lit(false))),
            let_("c1", TInt, if_(
                bin("==", acc(id("s1"), "lastEdict"), lit("String")),
                [acc(id("s1"), "code")],
                [if_(
                    bin("==", acc(id("s1"), "lastWasm"), lit(0x7C)),
                    [call("emit_call_op", acc(id("s1"), "code"), acc(id("ctx"), "floatToStrFnIdx"))],
                    [if_(
                        bin("==", acc(id("s1"), "lastEdict"), lit("Bool")),
                        [call("emit_call_op", acc(id("s1"), "code"), acc(id("ctx"), "boolToStrFnIdx"))],
                        [call("emit_call_op", acc(id("s1"), "code"), acc(id("ctx"), "intToStrFnIdx"))],
                    )],
                )],
            )),
            let_("c2", TInt, if_(
                bin("==", id("idx"), lit(0)),
                [id("c1")],
                [call("emit_call_op", id("c1"), acc(id("ctx"), "strConcatFnIdx"))],
            )),
            let_("s2", TFnState, updateFnState("s1", { code: id("c2"), lastWasm: lit(0x7F), lastEdict: lit("String") })),
            call("compile_interp_parts", id("parts"), bin("+", id("idx"), lit(1)), id("len"), id("ctx"), id("s2")),
        ],
    ),
]);

// Bind constructor pattern fields for a match arm
const FN_BIND_PAT_FIELDS = fnDef("bind_pat_fields", [
    ["prefix", TStr], ["pfields", TInt], ["idx", TInt], ["len", TInt], ["tgtLocal", TInt],
    ["ctx", TModCtx], ["st", TFnState],
], TFnState, [
    if_(
        bin(">=", id("idx"), id("len")),
        [id("st")],
        [
            let_("pf", TInt, call("json_at", id("pfields"), id("idx"))),
            let_("pfk", TStr, call("json_str", call("json_field", id("pf"), lit("kind")))),
            let_("sNext", TFnState, if_(
                bin("==", id("pfk"), lit("binding")),
                [
                    let_("bname", TStr, call("json_str", call("json_field", id("pf"), lit("name")))),
                    let_("ikey", TStr, bin("+", bin("+", id("prefix"), lit("#")), call("intToString", id("idx")))),
                    let_("off", TInt, call("map_get", acc(id("ctx"), "enumIdxOff"), id("ikey"), lit(8))),
                    let_("wt", TInt, call("map_get", acc(id("ctx"), "enumIdxWasm"), id("ikey"), lit(0x7F))),
                    let_("et", TStr, call("map_get", acc(id("ctx"), "enumIdxEdict"), id("ikey"), lit("Int"))),
                    let_("lIdx", TInt, acc(id("st"), "nextLocal")),
                    let_("sA", TFnState, call("alloc_local", id("st"), id("wt"))),
                    let_("c1", TInt, call("emit_load", call("emit_local_get", acc(id("sA"), "code"), id("tgtLocal")), id("wt"), id("off"))),
                    let_("c2", TInt, call("emit_local_set", id("c1"), id("lIdx"))),
                    updateFnState("sA", {
                        code: id("c2"),
                        locals: call("map_set", acc(id("sA"), "locals"), id("bname"), id("lIdx")),
                        localWasm: call("map_set", acc(id("sA"), "localWasm"), id("bname"), id("wt")),
                        localEdict: call("map_set", acc(id("sA"), "localEdict"), id("bname"), id("et")),
                    }),
                ],
                [id("st")],
            )),
            call("bind_pat_fields", id("prefix"), id("pfields"), bin("+", id("idx"), lit(1)), id("len"), id("tgtLocal"), id("ctx"), id("sNext")),
        ],
    ),
]);

// Compile match arms recursively into nested WASM if/else
const FN_COMPILE_MATCH_ARMS = fnDef("compile_match_arms", [
    ["arms", TInt], ["idx", TInt], ["len", TInt], ["tgtLocal", TInt], ["tgtWasm", TInt], ["tgtEdict", TStr],
    ["ctx", TModCtx], ["st", TFnState], ["inTail", TBool],
], TFnState, [
    if_(
        bin(">=", id("idx"), id("len")),
        [updateFnState("st", {
            code: call("bytes_push", call("bytes_new"), lit(0x00)), // unreachable
            lastWasm: if_(id("inTail"), [acc(id("st"), "fnRetWasm")], [lit(0x7F)]),
            lastEdict: if_(id("inTail"), [acc(id("st"), "fnRetEdict")], [lit("Int")]),
        })],
        [
            let_("a", TInt, call("json_at", id("arms"), id("idx"))),
            let_("pat", TInt, call("json_field", id("a"), lit("pattern"))),
            let_("pk", TStr, call("json_str", call("json_field", id("pat"), lit("kind")))),
            let_("body", TInt, call("json_field", id("a"), lit("body"))),
            let_("blen", TInt, call("json_len", id("body"))),
            if_(
                bin("==", id("pk"), lit("wildcard")),
                [
                    let_("sFresh", TFnState, updateFnState("st", { code: call("bytes_new") })),
                    call("compile_expr_list", id("body"), lit(0), id("blen"), id("ctx"), id("sFresh"), id("inTail")),
                ],
                [if_(
                    bin("==", id("pk"), lit("binding")),
                    [
                        let_("bname", TStr, call("json_str", call("json_field", id("pat"), lit("name")))),
                        let_("sFresh", TFnState, updateFnState("st", {
                            code: call("bytes_new"),
                            locals: call("map_set", acc(id("st"), "locals"), id("bname"), id("tgtLocal")),
                            localWasm: call("map_set", acc(id("st"), "localWasm"), id("bname"), id("tgtWasm")),
                            localEdict: call("map_set", acc(id("st"), "localEdict"), id("bname"), id("tgtEdict")),
                        })),
                        let_("sBody", TFnState, call("compile_expr_list", id("body"), lit(0), id("blen"), id("ctx"), id("sFresh"), id("inTail"))),
                        updateFnState("sBody", {
                            locals: acc(id("st"), "locals"),
                            localWasm: acc(id("st"), "localWasm"),
                            localEdict: acc(id("st"), "localEdict"),
                        }),
                    ],
                    [
                        // Conditional arm: literal_pattern or constructor
                        let_("condCode", TInt, if_(
                            bin("==", id("pk"), lit("literal_pattern")),
                            [
                                let_("pv", TInt, call("json_field", id("pat"), lit("value"))),
                                let_("pvk", TStr, call("json_kind", id("pv"))),
                                let_("g0", TInt, call("emit_local_get", call("bytes_new"), id("tgtLocal"))),
                                if_(
                                    bin("==", id("pvk"), lit("string")),
                                    [
                                        let_("soff", TInt, call("map_get", acc(id("ctx"), "strOffsets"), call("json_str", id("pv")), lit(0))),
                                        call("emit_call_op", call("emit_i32_const", id("g0"), id("soff")), acc(id("ctx"), "strEqFnIdx")),
                                    ],
                                    [if_(
                                        bin("==", id("pvk"), lit("bool")),
                                        [call("bytes_push", call("emit_i32_const", id("g0"), if_(call("json_bool", id("pv")), [lit(1)], [lit(0)])), lit(0x46))],
                                        [call("bytes_push", call("emit_i32_const", id("g0"), call("json_int", id("pv"))), lit(0x46))],
                                    )],
                                ),
                            ],
                            [
                                // constructor pattern: check tag == i32.load(tgtLocal, 0)
                                let_("vname", TStr, call("json_str", call("json_field", id("pat"), lit("name")))),
                                let_("prefix", TStr, bin("+", bin("+", id("tgtEdict"), lit(".")), id("vname"))),
                                let_("tag", TInt, call("map_get", acc(id("ctx"), "enumTag"), id("prefix"), lit(0))),
                                let_("g0", TInt, call("emit_load", call("emit_local_get", call("bytes_new"), id("tgtLocal")), lit(0x7F), lit(0))),
                                call("bytes_push", call("emit_i32_const", id("g0"), id("tag")), lit(0x46)),
                            ],
                        )),
                        // Compile arm body with tcoDepth + 1
                        let_("sArmBase", TFnState, updateFnState("st", {
                            code: call("bytes_new"),
                            tcoDepth: bin("+", acc(id("st"), "tcoDepth"), lit(1)),
                        })),
                        let_("sArmBound", TFnState, if_(
                            bin("==", id("pk"), lit("constructor")),
                            [
                                let_("vname2", TStr, call("json_str", call("json_field", id("pat"), lit("name")))),
                                let_("prefix2", TStr, bin("+", bin("+", id("tgtEdict"), lit(".")), id("vname2"))),
                                let_("pfs", TInt, call("json_field", id("pat"), lit("fields"))),
                                call("bind_pat_fields", id("prefix2"), id("pfs"), lit(0), call("json_len", id("pfs")), id("tgtLocal"), id("ctx"), id("sArmBase")),
                            ],
                            [id("sArmBase")],
                        )),
                        let_("sArm", TFnState, call("compile_expr_list", id("body"), lit(0), id("blen"), id("ctx"), id("sArmBound"), id("inTail"))),
                        // Compile remaining arms (idx + 1) with updated nextLocal/varTypes and restored outer locals
                        let_("sRestBase", TFnState, updateFnState("st", {
                            code: call("bytes_new"),
                            varTypes: acc(id("sArm"), "varTypes"),
                            nextLocal: acc(id("sArm"), "nextLocal"),
                            tcoDepth: bin("+", acc(id("st"), "tcoDepth"), lit(1)),
                            err: acc(id("sArm"), "err"),
                        })),
                        let_("sRest", TFnState, call("compile_match_arms", id("arms"), bin("+", id("idx"), lit(1)), id("len"), id("tgtLocal"), id("tgtWasm"), id("tgtEdict"), id("ctx"), id("sRestBase"), id("inTail"))),
                        let_("resW", TInt, if_(id("inTail"), [acc(id("st"), "fnRetWasm")], [acc(id("sArm"), "lastWasm")])),
                        let_("resE", TStr, if_(id("inTail"), [acc(id("st"), "fnRetEdict")], [acc(id("sArm"), "lastEdict")])),
                        let_("c1", TInt, call("bytes_push", call("bytes_push", id("condCode"), lit(0x04)), id("resW"))),
                        let_("c2", TInt, call("bytes_concat", id("c1"), acc(id("sArm"), "code"))),
                        let_("c3", TInt, call("bytes_push", id("c2"), lit(0x05))),
                        let_("c4", TInt, call("bytes_concat", id("c3"), acc(id("sRest"), "code"))),
                        let_("c5", TInt, call("bytes_push", id("c4"), lit(0x0B))),
                        updateFnState("st", {
                            code: id("c5"),
                            varTypes: acc(id("sRest"), "varTypes"),
                            nextLocal: acc(id("sRest"), "nextLocal"),
                            lastWasm: id("resW"),
                            lastEdict: id("resE"),
                            err: acc(id("sRest"), "err"),
                        }),
                    ],
                )],
            ),
        ],
    ),
]);

// Core Expression Compiler
const FN_COMPILE_EXPR = fnDef("compile_expr", [
    ["expr", TInt], ["ctx", TModCtx], ["st", TFnState], ["inTail", TBool],
], TFnState, [
    if_(
        bin("or", bin("<", id("expr"), lit(0)), bin("!=", acc(id("st"), "err"), lit(""))),
        [id("st")],
        [
            let_("k", TStr, call("json_str", call("json_field", id("expr"), lit("kind")))),
            match_(
                id("k"),
                // ── literal ───────────────────────────────────────────
                arm(litPat("literal"), blk(
                    let_("v", TInt, call("json_field", id("expr"), lit("value"))),
                    let_("vk", TStr, call("json_kind", id("v"))),
                    match_(
                        id("vk"),
                        arm(litPat("bool"), updateFnState("st", {
                            code: call("emit_i32_const", acc(id("st"), "code"), if_(call("json_bool", id("v")), [lit(1)], [lit(0)])),
                            lastWasm: lit(0x7F),
                            lastEdict: lit("Bool"),
                        })),
                        arm(litPat("string"), blk(
                            let_("soff", TInt, call("map_get", acc(id("ctx"), "strOffsets"), call("json_str", id("v")), lit(0))),
                            updateFnState("st", {
                                code: call("emit_i32_const", acc(id("st"), "code"), id("soff")),
                                lastWasm: lit(0x7F),
                                lastEdict: lit("String"),
                            }),
                        )),
                        arm(litPat("number"), blk(
                            let_("hasFloatHint", TBool, bin("and",
                                call("json_has", id("expr"), lit("type")),
                                bin("==", call("type_to_wasm", call("json_field", id("expr"), lit("type"))), lit(0x7C)),
                            )),
                            if_(
                                bin("or", id("hasFloatHint"), un("not", call("json_is_int", id("v")))),
                                [updateFnState("st", {
                                    code: call("bytes_concat", call("bytes_push", acc(id("st"), "code"), lit(0x44)), call("bytes_from_f64_le", call("json_float", id("v")))),
                                    lastWasm: lit(0x7C),
                                    lastEdict: lit("Float"),
                                })],
                                [updateFnState("st", {
                                    code: call("emit_i32_const", acc(id("st"), "code"), call("json_int", id("v"))),
                                    lastWasm: lit(0x7F),
                                    lastEdict: lit("Int"),
                                })],
                            ),
                        )),
                        arm(wildPat(), updateFnState("st", {
                            code: call("emit_i32_const", acc(id("st"), "code"), lit(0)),
                            lastWasm: lit(0x7F),
                            lastEdict: lit("Int"),
                        })),
                    ),
                )),

                // ── ident ─────────────────────────────────────────────
                arm(litPat("ident"), blk(
                    let_("name", TStr, call("json_str", call("json_field", id("expr"), lit("name")))),
                    if_(
                        call("map_has", acc(id("st"), "locals"), id("name")),
                        [updateFnState("st", {
                            code: call("emit_local_get", acc(id("st"), "code"), call("map_get", acc(id("st"), "locals"), id("name"), lit(0))),
                            lastWasm: call("map_get", acc(id("st"), "localWasm"), id("name"), lit(0x7F)),
                            lastEdict: call("map_get", acc(id("st"), "localEdict"), id("name"), lit("Int")),
                        })],
                        [if_(
                            call("map_has", acc(id("ctx"), "constIdx"), id("name")),
                            [updateFnState("st", {
                                code: call("encode_u32", call("bytes_push", acc(id("st"), "code"), lit(0x23)), call("map_get", acc(id("ctx"), "constIdx"), id("name"), lit(0))),
                                lastWasm: call("map_get", acc(id("ctx"), "constWasm"), id("name"), lit(0x7F)),
                                lastEdict: call("map_get", acc(id("ctx"), "constEdict"), id("name"), lit("Int")),
                            })],
                            [updateFnState("st", {
                                err: bin("+", bin("+", lit("{\"error\":\"undefined_reference\",\"name\":\""), id("name")), lit("\"}")),
                            })],
                        )],
                    ),
                )),

                // ── binop ─────────────────────────────────────────────
                arm(litPat("binop"), blk(
                    let_("op", TStr, call("json_str", call("json_field", id("expr"), lit("op")))),
                    let_("sL", TFnState, call("compile_expr", call("json_field", id("expr"), lit("left")), id("ctx"), id("st"), lit(false))),
                    let_("sR", TFnState, call("compile_expr", call("json_field", id("expr"), lit("right")), id("ctx"), id("sL"), lit(false))),
                    let_("isStr", TBool, bin("==", acc(id("sL"), "lastEdict"), lit("String"))),
                    let_("isFlt", TBool, bin("==", acc(id("sL"), "lastWasm"), lit(0x7C))),
                    if_(
                        id("isStr"),
                        [match_(
                            id("op"),
                            arm(litPat("+"), updateFnState("sR", {
                                code: call("emit_call_op", acc(id("sR"), "code"), acc(id("ctx"), "strConcatFnIdx")),
                                lastWasm: lit(0x7F),
                                lastEdict: lit("String"),
                            })),
                            arm(litPat("=="), updateFnState("sR", {
                                code: call("emit_call_op", acc(id("sR"), "code"), acc(id("ctx"), "strEqFnIdx")),
                                lastWasm: lit(0x7F),
                                lastEdict: lit("Bool"),
                            })),
                            arm(litPat("!="), updateFnState("sR", {
                                code: call("bytes_push", call("emit_call_op", acc(id("sR"), "code"), acc(id("ctx"), "strEqFnIdx")), lit(0x45)),
                                lastWasm: lit(0x7F),
                                lastEdict: lit("Bool"),
                            })),
                            arm(wildPat(), updateFnState("sR", {
                                code: call("bytes_push", acc(id("sR"), "code"), lit(0x46)),
                                lastWasm: lit(0x7F),
                                lastEdict: lit("Bool"),
                            })),
                        )],
                        [if_(
                            id("isFlt"),
                            [match_(
                                id("op"),
                                arm(litPat("+"), updateFnState("sR", { code: call("bytes_push", acc(id("sR"), "code"), lit(0xA0)), lastWasm: lit(0x7C), lastEdict: lit("Float") })),
                                arm(litPat("-"), updateFnState("sR", { code: call("bytes_push", acc(id("sR"), "code"), lit(0xA1)), lastWasm: lit(0x7C), lastEdict: lit("Float") })),
                                arm(litPat("*"), updateFnState("sR", { code: call("bytes_push", acc(id("sR"), "code"), lit(0xA2)), lastWasm: lit(0x7C), lastEdict: lit("Float") })),
                                arm(litPat("/"), updateFnState("sR", { code: call("bytes_push", acc(id("sR"), "code"), lit(0xA3)), lastWasm: lit(0x7C), lastEdict: lit("Float") })),
                                arm(litPat("=="), updateFnState("sR", { code: call("bytes_push", acc(id("sR"), "code"), lit(0x61)), lastWasm: lit(0x7F), lastEdict: lit("Bool") })),
                                arm(litPat("!="), updateFnState("sR", { code: call("bytes_push", acc(id("sR"), "code"), lit(0x62)), lastWasm: lit(0x7F), lastEdict: lit("Bool") })),
                                arm(litPat("<"), updateFnState("sR", { code: call("bytes_push", acc(id("sR"), "code"), lit(0x63)), lastWasm: lit(0x7F), lastEdict: lit("Bool") })),
                                arm(litPat(">"), updateFnState("sR", { code: call("bytes_push", acc(id("sR"), "code"), lit(0x64)), lastWasm: lit(0x7F), lastEdict: lit("Bool") })),
                                arm(litPat("<="), updateFnState("sR", { code: call("bytes_push", acc(id("sR"), "code"), lit(0x65)), lastWasm: lit(0x7F), lastEdict: lit("Bool") })),
                                arm(litPat(">="), updateFnState("sR", { code: call("bytes_push", acc(id("sR"), "code"), lit(0x66)), lastWasm: lit(0x7F), lastEdict: lit("Bool") })),
                                arm(wildPat(), updateFnState("sR", { err: lit("{\"error\":\"unsupported_binop\"}") })),
                            )],
                            [match_(
                                id("op"),
                                arm(litPat("+"), updateFnState("sR", { code: call("bytes_push", acc(id("sR"), "code"), lit(0x6A)), lastWasm: lit(0x7F), lastEdict: lit("Int") })),
                                arm(litPat("-"), updateFnState("sR", { code: call("bytes_push", acc(id("sR"), "code"), lit(0x6B)), lastWasm: lit(0x7F), lastEdict: lit("Int") })),
                                arm(litPat("*"), updateFnState("sR", { code: call("bytes_push", acc(id("sR"), "code"), lit(0x6C)), lastWasm: lit(0x7F), lastEdict: lit("Int") })),
                                arm(litPat("/"), updateFnState("sR", { code: call("bytes_push", acc(id("sR"), "code"), lit(0x6D)), lastWasm: lit(0x7F), lastEdict: lit("Int") })),
                                arm(litPat("%"), updateFnState("sR", { code: call("bytes_push", acc(id("sR"), "code"), lit(0x6F)), lastWasm: lit(0x7F), lastEdict: lit("Int") })),
                                arm(litPat("=="), updateFnState("sR", { code: call("bytes_push", acc(id("sR"), "code"), lit(0x46)), lastWasm: lit(0x7F), lastEdict: lit("Bool") })),
                                arm(litPat("!="), updateFnState("sR", { code: call("bytes_push", acc(id("sR"), "code"), lit(0x47)), lastWasm: lit(0x7F), lastEdict: lit("Bool") })),
                                arm(litPat("<"), updateFnState("sR", { code: call("bytes_push", acc(id("sR"), "code"), lit(0x48)), lastWasm: lit(0x7F), lastEdict: lit("Bool") })),
                                arm(litPat(">"), updateFnState("sR", { code: call("bytes_push", acc(id("sR"), "code"), lit(0x4A)), lastWasm: lit(0x7F), lastEdict: lit("Bool") })),
                                arm(litPat("<="), updateFnState("sR", { code: call("bytes_push", acc(id("sR"), "code"), lit(0x4C)), lastWasm: lit(0x7F), lastEdict: lit("Bool") })),
                                arm(litPat(">="), updateFnState("sR", { code: call("bytes_push", acc(id("sR"), "code"), lit(0x4E)), lastWasm: lit(0x7F), lastEdict: lit("Bool") })),
                                arm(litPat("and"), updateFnState("sR", { code: call("bytes_push", acc(id("sR"), "code"), lit(0x71)), lastWasm: lit(0x7F), lastEdict: lit("Bool") })),
                                arm(litPat("or"), updateFnState("sR", { code: call("bytes_push", acc(id("sR"), "code"), lit(0x72)), lastWasm: lit(0x7F), lastEdict: lit("Bool") })),
                                arm(litPat("implies"), blk(
                                    // Recompile as (not left) or right
                                    let_("sA", TFnState, call("compile_expr", call("json_field", id("expr"), lit("left")), id("ctx"), id("st"), lit(false))),
                                    let_("sA2", TFnState, updateFnState("sA", { code: call("bytes_push", acc(id("sA"), "code"), lit(0x45)) })),
                                    let_("sB", TFnState, call("compile_expr", call("json_field", id("expr"), lit("right")), id("ctx"), id("sA2"), lit(false))),
                                    updateFnState("sB", { code: call("bytes_push", acc(id("sB"), "code"), lit(0x72)), lastWasm: lit(0x7F), lastEdict: lit("Bool") }),
                                )),
                                arm(wildPat(), updateFnState("sR", { err: lit("{\"error\":\"unsupported_binop\"}") })),
                            )],
                        )],
                    ),
                )),

                // ── unop ──────────────────────────────────────────────
                arm(litPat("unop"), blk(
                    let_("op", TStr, call("json_str", call("json_field", id("expr"), lit("op")))),
                    if_(
                        bin("==", id("op"), lit("not")),
                        [
                            let_("s1", TFnState, call("compile_expr", call("json_field", id("expr"), lit("operand")), id("ctx"), id("st"), lit(false))),
                            updateFnState("s1", { code: call("bytes_push", acc(id("s1"), "code"), lit(0x45)), lastWasm: lit(0x7F), lastEdict: lit("Bool") }),
                        ],
                        [
                            // unary "-": compile operand into temp buffer to check Float vs Int
                            let_("sProbe", TFnState, call("compile_expr", call("json_field", id("expr"), lit("operand")), id("ctx"), updateFnState("st", { code: call("bytes_new") }), lit(false))),
                            if_(
                                bin("==", acc(id("sProbe"), "lastWasm"), lit(0x7C)),
                                [updateFnState("sProbe", {
                                    code: call("bytes_push", call("bytes_concat", acc(id("st"), "code"), acc(id("sProbe"), "code")), lit(0x9A)),
                                    lastWasm: lit(0x7C),
                                    lastEdict: lit("Float"),
                                })],
                                [updateFnState("sProbe", {
                                    code: call("bytes_push", call("bytes_concat", call("emit_i32_const", acc(id("st"), "code"), lit(0)), acc(id("sProbe"), "code")), lit(0x6B)),
                                    lastWasm: lit(0x7F),
                                    lastEdict: lit("Int"),
                                })],
                            ),
                        ],
                    ),
                )),

                // ── let ───────────────────────────────────────────────
                arm(litPat("let"), blk(
                    let_("lname", TStr, call("json_str", call("json_field", id("expr"), lit("name")))),
                    let_("sVal", TFnState, call("compile_expr", call("json_field", id("expr"), lit("value")), id("ctx"), id("st"), lit(false))),
                    let_("hasAnn", TBool, call("json_has", id("expr"), lit("type"))),
                    let_("wt", TInt, if_(id("hasAnn"), [call("type_to_wasm", call("json_field", id("expr"), lit("type")))], [acc(id("sVal"), "lastWasm")])),
                    let_("et", TStr, if_(id("hasAnn"), [call("type_to_edict", call("json_field", id("expr"), lit("type")))], [acc(id("sVal"), "lastEdict")])),
                    let_("lIdx", TInt, acc(id("sVal"), "nextLocal")),
                    let_("sA", TFnState, call("alloc_local", id("sVal"), id("wt"))),
                    updateFnState("sA", {
                        code: call("emit_local_set", acc(id("sA"), "code"), id("lIdx")),
                        locals: call("map_set", acc(id("sA"), "locals"), id("lname"), id("lIdx")),
                        localWasm: call("map_set", acc(id("sA"), "localWasm"), id("lname"), id("wt")),
                        localEdict: call("map_set", acc(id("sA"), "localEdict"), id("lname"), id("et")),
                        lastWasm: lit(0x40),
                        lastEdict: id("et"),
                    }),
                )),

                // ── block ─────────────────────────────────────────────
                arm(litPat("block"), blk(
                    let_("bd", TInt, call("json_field", id("expr"), lit("body"))),
                    let_("sB", TFnState, call("compile_expr_list", id("bd"), lit(0), call("json_len", id("bd")), id("ctx"), id("st"), id("inTail"))),
                    updateFnState("sB", {
                        locals: acc(id("st"), "locals"),
                        localWasm: acc(id("st"), "localWasm"),
                        localEdict: acc(id("st"), "localEdict"),
                    }),
                )),

                // ── if ────────────────────────────────────────────────
                arm(litPat("if"), blk(
                    let_("sCond", TFnState, call("compile_expr", call("json_field", id("expr"), lit("condition")), id("ctx"), id("st"), lit(false))),
                    let_("th", TInt, call("json_field", id("expr"), lit("then"))),
                    let_("hasElse", TBool, bin("and",
                        call("json_has", id("expr"), lit("else")),
                        bin(">", call("json_len", call("json_field", id("expr"), lit("else"))), lit(0)),
                    )),
                    if_(
                        id("hasElse"),
                        [
                            let_("el", TInt, call("json_field", id("expr"), lit("else"))),
                            let_("sThBase", TFnState, updateFnState("sCond", {
                                code: call("bytes_new"),
                                tcoDepth: bin("+", acc(id("sCond"), "tcoDepth"), lit(1)),
                            })),
                            let_("sTh", TFnState, call("compile_expr_list", id("th"), lit(0), call("json_len", id("th")), id("ctx"), id("sThBase"), id("inTail"))),
                            let_("sElBase", TFnState, updateFnState("sCond", {
                                code: call("bytes_new"),
                                varTypes: acc(id("sTh"), "varTypes"),
                                nextLocal: acc(id("sTh"), "nextLocal"),
                                tcoDepth: bin("+", acc(id("sCond"), "tcoDepth"), lit(1)),
                                err: acc(id("sTh"), "err"),
                            })),
                            let_("sEl", TFnState, call("compile_expr_list", id("el"), lit(0), call("json_len", id("el")), id("ctx"), id("sElBase"), id("inTail"))),
                            let_("resW", TInt, if_(id("inTail"), [acc(id("st"), "fnRetWasm")], [acc(id("sTh"), "lastWasm")])),
                            let_("resE", TStr, if_(id("inTail"), [acc(id("st"), "fnRetEdict")], [acc(id("sTh"), "lastEdict")])),
                            let_("c1", TInt, call("bytes_push", call("bytes_push", acc(id("sCond"), "code"), lit(0x04)), id("resW"))),
                            let_("c2", TInt, call("bytes_concat", id("c1"), acc(id("sTh"), "code"))),
                            let_("c3", TInt, call("bytes_push", id("c2"), lit(0x05))),
                            let_("c4", TInt, call("bytes_concat", id("c3"), acc(id("sEl"), "code"))),
                            let_("c5", TInt, call("bytes_push", id("c4"), lit(0x0B))),
                            updateFnState("sCond", {
                                code: id("c5"),
                                varTypes: acc(id("sEl"), "varTypes"),
                                nextLocal: acc(id("sEl"), "nextLocal"),
                                lastWasm: id("resW"),
                                lastEdict: id("resE"),
                                err: acc(id("sEl"), "err"),
                            }),
                        ],
                        [
                            // if without else -> Option<T> (Some=tag 1, None=tag 0, 16 bytes)
                            let_("optIdx", TInt, acc(id("sCond"), "nextLocal")),
                            let_("sA", TFnState, call("alloc_local", id("sCond"), lit(0x7F))),
                            let_("sThBase2", TFnState, updateFnState("sA", { code: call("bytes_new") })),
                            let_("sTh2", TFnState, call("compile_expr_list", id("th"), lit(0), call("json_len", id("th")), id("ctx"), id("sThBase2"), lit(false))),
                            let_("c1", TInt, pushBytes(acc(id("sA"), "code"), 0x04, 0x40)),
                            let_("c2", TInt, call("emit_local_set", call("emit_call_op", call("emit_i32_const", id("c1"), lit(16)), acc(id("ctx"), "allocFnIdx")), id("optIdx"))),
                            let_("c3", TInt, call("emit_store", call("emit_i32_const", call("emit_local_get", id("c2"), id("optIdx")), lit(1)), lit(0x7F), lit(0))),
                            let_("c4", TInt, call("emit_store", call("bytes_concat", call("emit_local_get", id("c3"), id("optIdx")), acc(id("sTh2"), "code")), acc(id("sTh2"), "lastWasm"), lit(8))),
                            let_("c5", TInt, call("bytes_push", id("c4"), lit(0x05))),
                            let_("c6", TInt, call("emit_local_set", call("emit_call_op", call("emit_i32_const", id("c5"), lit(16)), acc(id("ctx"), "allocFnIdx")), id("optIdx"))),
                            let_("c7", TInt, call("emit_store", call("emit_i32_const", call("emit_local_get", id("c6"), id("optIdx")), lit(0)), lit(0x7F), lit(0))),
                            let_("c8", TInt, call("emit_local_get", call("bytes_push", id("c7"), lit(0x0B)), id("optIdx"))),
                            updateFnState("sA", {
                                code: id("c8"),
                                varTypes: acc(id("sTh2"), "varTypes"),
                                nextLocal: acc(id("sTh2"), "nextLocal"),
                                lastWasm: lit(0x7F),
                                lastEdict: lit("Option"),
                                err: acc(id("sTh2"), "err"),
                            }),
                        ],
                    ),
                )),

                // ── call ──────────────────────────────────────────────
                arm(litPat("call"), blk(
                    let_("fnode", TInt, call("json_field", id("expr"), lit("fn"))),
                    let_("fname", TStr, call("json_str", call("json_field", id("fnode"), lit("name")))),
                    let_("args", TInt, call("json_field", id("expr"), lit("args"))),
                    let_("alen", TInt, call("json_len", id("args"))),
                    if_(
                        un("not", call("map_has", acc(id("ctx"), "fnIdx"), id("fname"))),
                        [updateFnState("st", {
                            err: bin("+", bin("+", lit("{\"error\":\"undefined_reference\",\"name\":\""), id("fname")), lit("\"}")),
                        })],
                        [
                            let_("pstr", TStr, call("map_get", acc(id("ctx"), "fnParams"), id("fname"), lit(""))),
                            let_("retW", TInt, call("map_get", acc(id("ctx"), "fnRetWasm"), id("fname"), lit(0x7F))),
                            let_("retE", TStr, call("map_get", acc(id("ctx"), "fnRetEdict"), id("fname"), lit("Int"))),
                            if_(
                                bin("and",
                                    id("inTail"),
                                    bin("and",
                                        bin("==", id("fname"), acc(id("st"), "tcoFnName")),
                                        bin("==", id("alen"), acc(id("st"), "tcoParamCount")),
                                    ),
                                ),
                                [
                                    // Self-tail call! Eval into temps, copy to params 0..n-1, br tcoDepth!
                                    let_("sT1", TFnState, call("compile_tco_args", id("args"), lit(0), id("alen"), id("pstr"), id("ctx"), id("st"))),
                                    let_("cT1", TInt, call("copy_tco_temps", acc(id("sT1"), "code"), lit(0), id("alen"), acc(id("sT1"), "tcoTempBase"))),
                                    let_("cT2", TInt, call("encode_u32", call("bytes_push", id("cT1"), lit(0x0C)), acc(id("sT1"), "tcoDepth"))),
                                    updateFnState("sT1", { code: id("cT2"), lastWasm: id("retW"), lastEdict: id("retE") }),
                                ],
                                [
                                    let_("isPr", TBool, bin("or", bin("==", id("fname"), lit("print")), bin("==", id("fname"), lit("println")))),
                                    let_("sArgs", TFnState, call("compile_call_args", id("args"), lit(0), id("alen"), id("pstr"), id("isPr"), id("ctx"), id("st"))),
                                    let_("fIdx", TInt, call("map_get", acc(id("ctx"), "fnIdx"), id("fname"), lit(0))),
                                    updateFnState("sArgs", {
                                        code: call("emit_call_op", acc(id("sArgs"), "code"), id("fIdx")),
                                        lastWasm: id("retW"),
                                        lastEdict: id("retE"),
                                    }),
                                ],
                            ),
                        ],
                    ),
                )),

                // ── record_expr ───────────────────────────────────────
                arm(litPat("record_expr"), blk(
                    let_("rname", TStr, call("json_str", call("json_field", id("expr"), lit("name")))),
                    let_("sz", TInt, call("map_get", acc(id("ctx"), "recSize"), id("rname"), lit(8))),
                    let_("ptrIdx", TInt, acc(id("st"), "nextLocal")),
                    let_("sA", TFnState, call("alloc_local", id("st"), lit(0x7F))),
                    let_("c1", TInt, call("emit_local_set", call("emit_call_op", call("emit_i32_const", acc(id("sA"), "code"), id("sz")), acc(id("ctx"), "allocFnIdx")), id("ptrIdx"))),
                    let_("fs", TInt, call("json_field", id("expr"), lit("fields"))),
                    let_("sF", TFnState, call("compile_rec_fields", id("rname"), id("fs"), lit(0), call("json_len", id("fs")), id("ptrIdx"), id("ctx"), updateFnState("sA", { code: id("c1") }))),
                    updateFnState("sF", {
                        code: call("emit_local_get", acc(id("sF"), "code"), id("ptrIdx")),
                        lastWasm: lit(0x7F),
                        lastEdict: id("rname"),
                    }),
                )),

                // ── access ────────────────────────────────────────────
                arm(litPat("access"), blk(
                    let_("sT", TFnState, call("compile_expr", call("json_field", id("expr"), lit("target")), id("ctx"), id("st"), lit(false))),
                    let_("fname", TStr, call("json_str", call("json_field", id("expr"), lit("field")))),
                    let_("rname", TStr, acc(id("sT"), "lastEdict")),
                    let_("key", TStr, bin("+", bin("+", id("rname"), lit(".")), id("fname"))),
                    let_("off", TInt, call("map_get", acc(id("ctx"), "recFieldOff"), id("key"), lit(0))),
                    let_("wt", TInt, call("map_get", acc(id("ctx"), "recFieldWasm"), id("key"), lit(0x7F))),
                    let_("et", TStr, call("map_get", acc(id("ctx"), "recFieldEdict"), id("key"), lit("Int"))),
                    updateFnState("sT", {
                        code: call("emit_load", acc(id("sT"), "code"), id("wt"), id("off")),
                        lastWasm: id("wt"),
                        lastEdict: id("et"),
                    }),
                )),

                // ── enum_constructor ──────────────────────────────────
                arm(litPat("enum_constructor"), blk(
                    let_("ename", TStr, call("json_str", call("json_field", id("expr"), lit("enumName")))),
                    let_("vname", TStr, call("json_str", call("json_field", id("expr"), lit("variant")))),
                    let_("prefix", TStr, bin("+", bin("+", id("ename"), lit(".")), id("vname"))),
                    let_("tag", TInt, call("map_get", acc(id("ctx"), "enumTag"), id("prefix"), lit(0))),
                    let_("sz", TInt, call("map_get", acc(id("ctx"), "enumSize"), id("prefix"), lit(8))),
                    let_("ptrIdx", TInt, acc(id("st"), "nextLocal")),
                    let_("sA", TFnState, call("alloc_local", id("st"), lit(0x7F))),
                    let_("c1", TInt, call("emit_local_set", call("emit_call_op", call("emit_i32_const", acc(id("sA"), "code"), id("sz")), acc(id("ctx"), "allocFnIdx")), id("ptrIdx"))),
                    let_("c2", TInt, call("emit_store", call("emit_i32_const", call("emit_local_get", id("c1"), id("ptrIdx")), id("tag")), lit(0x7F), lit(0))),
                    let_("fs", TInt, call("json_field", id("expr"), lit("fields"))),
                    let_("sF", TFnState, call("compile_enum_fields", id("prefix"), id("fs"), lit(0), call("json_len", id("fs")), id("ptrIdx"), id("ctx"), updateFnState("sA", { code: id("c2") }))),
                    updateFnState("sF", {
                        code: call("emit_local_get", acc(id("sF"), "code"), id("ptrIdx")),
                        lastWasm: lit(0x7F),
                        lastEdict: id("ename"),
                    }),
                )),

                // ── match ─────────────────────────────────────────────
                arm(litPat("match"), blk(
                    let_("sT", TFnState, call("compile_expr", call("json_field", id("expr"), lit("target")), id("ctx"), id("st"), lit(false))),
                    let_("tW", TInt, acc(id("sT"), "lastWasm")),
                    let_("tE", TStr, acc(id("sT"), "lastEdict")),
                    let_("tIdx", TInt, acc(id("sT"), "nextLocal")),
                    let_("sA", TFnState, call("alloc_local", id("sT"), id("tW"))),
                    let_("cSet", TInt, call("emit_local_set", acc(id("sA"), "code"), id("tIdx"))),
                    let_("arms", TInt, call("json_field", id("expr"), lit("arms"))),
                    let_("sM", TFnState, call("compile_match_arms", id("arms"), lit(0), call("json_len", id("arms")), id("tIdx"), id("tW"), id("tE"), id("ctx"), updateFnState("sA", { code: call("bytes_new") }), id("inTail"))),
                    updateFnState("sM", {
                        code: call("bytes_concat", id("cSet"), acc(id("sM"), "code")),
                    }),
                )),

                // ── array ─────────────────────────────────────────────
                arm(litPat("array"), blk(
                    let_("els", TInt, call("json_field", id("expr"), lit("elements"))),
                    let_("alen", TInt, call("json_len", id("els"))),
                    let_("sz", TInt, bin("+", lit(4), bin("*", id("alen"), lit(4)))),
                    let_("ptrIdx", TInt, acc(id("st"), "nextLocal")),
                    let_("sA", TFnState, call("alloc_local", id("st"), lit(0x7F))),
                    let_("c1", TInt, call("emit_local_set", call("emit_call_op", call("emit_i32_const", acc(id("sA"), "code"), id("sz")), acc(id("ctx"), "allocFnIdx")), id("ptrIdx"))),
                    let_("c2", TInt, call("emit_store", call("emit_i32_const", call("emit_local_get", id("c1"), id("ptrIdx")), id("alen")), lit(0x7F), lit(0))),
                    let_("sE", TFnState, call("compile_arr_elems", id("els"), lit(0), id("alen"), id("ptrIdx"), id("ctx"), updateFnState("sA", { code: id("c2") }))),
                    updateFnState("sE", {
                        code: call("emit_local_get", acc(id("sE"), "code"), id("ptrIdx")),
                        lastWasm: lit(0x7F),
                        lastEdict: lit("Array"),
                    }),
                )),

                // ── tuple_expr ────────────────────────────────────────
                arm(litPat("tuple_expr"), blk(
                    let_("els", TInt, call("json_field", id("expr"), lit("elements"))),
                    let_("tlen", TInt, call("json_len", id("els"))),
                    let_("sz", TInt, bin("*", id("tlen"), lit(8))),
                    let_("ptrIdx", TInt, acc(id("st"), "nextLocal")),
                    let_("sA", TFnState, call("alloc_local", id("st"), lit(0x7F))),
                    let_("c1", TInt, call("emit_local_set", call("emit_call_op", call("emit_i32_const", acc(id("sA"), "code"), id("sz")), acc(id("ctx"), "allocFnIdx")), id("ptrIdx"))),
                    let_("sE", TFnState, call("compile_tuple_elems", id("els"), lit(0), id("tlen"), id("ptrIdx"), id("ctx"), updateFnState("sA", { code: id("c1") }))),
                    updateFnState("sE", {
                        code: call("emit_local_get", acc(id("sE"), "code"), id("ptrIdx")),
                        lastWasm: lit(0x7F),
                        lastEdict: lit("__tuple"),
                    }),
                )),

                // ── string_interp ─────────────────────────────────────
                arm(litPat("string_interp"), blk(
                    let_("parts", TInt, call("json_field", id("expr"), lit("parts"))),
                    let_("plen", TInt, call("json_len", id("parts"))),
                    if_(
                        bin("==", id("plen"), lit(0)),
                        [updateFnState("st", {
                            code: call("emit_i32_const", acc(id("st"), "code"), call("map_get", acc(id("ctx"), "strOffsets"), lit(""), lit(0))),
                            lastWasm: lit(0x7F),
                            lastEdict: lit("String"),
                        })],
                        [call("compile_interp_parts", id("parts"), lit(0), id("plen"), id("ctx"), id("st"))],
                    ),
                )),

                arm(wildPat(), updateFnState("st", {
                    err: bin("+", bin("+", lit("{\"error\":\"unsupported_expr\",\"kind\":\""), id("k")), lit("\"}")),
                })),
            ),
        ],
    ),
]);

// =============================================================================
// 8. Function Compilation & Local Run Compression
// =============================================================================

const FN_BIND_PARAMS = fnDef("bind_params", [
    ["ps", TInt], ["idx", TInt], ["len", TInt], ["st", TFnState],
], TFnState, [
    if_(
        bin(">=", id("idx"), id("len")),
        [id("st")],
        [
            let_("p", TInt, call("json_at", id("ps"), id("idx"))),
            let_("pname", TStr, call("json_str", call("json_field", id("p"), lit("name")))),
            let_("pt", TInt, call("json_field", id("p"), lit("type"))),
            let_("wt", TInt, call("type_to_wasm", id("pt"))),
            let_("et", TStr, call("type_to_edict", id("pt"))),
            let_("sNext", TFnState, updateFnState("st", {
                locals: call("map_set", acc(id("st"), "locals"), id("pname"), id("idx")),
                localWasm: call("map_set", acc(id("st"), "localWasm"), id("pname"), id("wt")),
                localEdict: call("map_set", acc(id("st"), "localEdict"), id("pname"), id("et")),
                nextLocal: bin("+", id("idx"), lit(1)),
            })),
            call("bind_params", id("ps"), bin("+", id("idx"), lit(1)), id("len"), id("sNext")),
        ],
    ),
]);

const FN_ALLOC_TCO_TEMPS = fnDef("alloc_tco_temps", [
    ["pstr", TStr], ["idx", TInt], ["len", TInt], ["st", TFnState],
], TFnState, [
    if_(
        bin(">=", id("idx"), id("len")),
        [id("st")],
        [
            let_("ch", TInt, call("string_charCodeAt", id("pstr"), id("idx"))),
            let_("wt", TInt, if_(bin("==", id("ch"), lit(102)), [lit(0x7C)], [lit(0x7F)])),
            call("alloc_tco_temps", id("pstr"), bin("+", id("idx"), lit(1)), id("len"), call("alloc_local", id("st"), id("wt"))),
        ],
    ),
]);

// Emit local declarations (one run per local or simple 1-entry-per-local encoding,
// wait: compressing consecutive runs keeps WASM compact and matches Stage 0!)
const FN_ENCODE_LOCAL_DECLS = fnDef("encode_local_decls", [
    ["varTypes", TInt], ["idx", TInt], ["len", TInt], ["curType", TInt], ["curCnt", TInt],
    ["runCount", TInt], ["buf", TInt],
], TInt, [
    if_(
        bin(">=", id("idx"), id("len")),
        [if_(
            bin("==", id("curCnt"), lit(0)),
            [call("bytes_push", call("bytes_new"), lit(0))],
            [
                let_("b1", TInt, call("bytes_push", call("encode_u32", id("buf"), id("curCnt")), id("curType"))),
                let_("hdr", TInt, call("encode_u32", call("bytes_new"), bin("+", id("runCount"), lit(1)))),
                call("bytes_concat", id("hdr"), id("b1")),
            ],
        )],
        [
            let_("t", TInt, call("bytes_get", id("varTypes"), id("idx"))),
            if_(
                bin("==", id("curCnt"), lit(0)),
                [call("encode_local_decls", id("varTypes"), bin("+", id("idx"), lit(1)), id("len"), id("t"), lit(1), id("runCount"), id("buf"))],
                [if_(
                    bin("==", id("t"), id("curType")),
                    [call("encode_local_decls", id("varTypes"), bin("+", id("idx"), lit(1)), id("len"), id("curType"), bin("+", id("curCnt"), lit(1)), id("runCount"), id("buf"))],
                    [
                        let_("b1", TInt, call("bytes_push", call("encode_u32", id("buf"), id("curCnt")), id("curType"))),
                        call("encode_local_decls", id("varTypes"), bin("+", id("idx"), lit(1)), id("len"), id("t"), lit(1), bin("+", id("runCount"), lit(1)), id("b1")),
                    ],
                )],
            ),
        ],
    ),
]);

const FN_COMPILE_USER_FN = fnDef("compile_user_fn", [["def", TInt], ["ctx", TModCtx]], TCompileOut, [
    let_("fname", TStr, call("json_str", call("json_field", id("def"), lit("name")))),
    let_("ps", TInt, call("json_field", id("def"), lit("params"))),
    let_("plen", TInt, call("json_len", id("ps"))),
    let_("pstr", TStr, call("map_get", acc(id("ctx"), "fnParams"), id("fname"), lit(""))),
    let_("retW", TInt, call("map_get", acc(id("ctx"), "fnRetWasm"), id("fname"), lit(0x7F))),
    let_("retE", TStr, call("map_get", acc(id("ctx"), "fnRetEdict"), id("fname"), lit("Int"))),
    let_("body", TInt, call("json_field", id("def"), lit("body"))),
    let_("blen", TInt, call("json_len", id("body"))),
    let_("useTco", TBool, call("has_tco_body", id("body"), id("fname"))),
    let_("s0", TFnState, recExpr("FnState", {
        code: call("bytes_new"),
        locals: call("map_new"),
        localWasm: call("map_new"),
        localEdict: call("map_new"),
        varTypes: call("bytes_new"),
        nextLocal: lit(0),
        lastWasm: id("retW"),
        lastEdict: id("retE"),
        fnRetWasm: id("retW"),
        fnRetEdict: id("retE"),
        tcoFnName: if_(id("useTco"), [id("fname")], [lit("")]),
        tcoParamCount: id("plen"),
        tcoTempBase: id("plen"),
        tcoDepth: lit(0),
        err: lit(""),
    })),
    let_("s1", TFnState, call("bind_params", id("ps"), lit(0), id("plen"), id("s0"))),
    let_("s2", TFnState, if_(
        id("useTco"),
        [call("alloc_tco_temps", id("pstr"), lit(0), id("plen"), id("s1"))],
        [id("s1")],
    )),
    let_("s3", TFnState, call("compile_expr_list", id("body"), lit(0), id("blen"), id("ctx"), id("s2"), id("useTco"))),
    if_(
        bin("!=", acc(id("s3"), "err"), lit("")),
        [recExpr("CompileOut", { ok: lit(false), wasmBytes: call("bytes_new"), err: acc(id("s3"), "err") })],
        [
            let_("locDecls", TInt, call("encode_local_decls", acc(id("s3"), "varTypes"), lit(0), call("bytes_len", acc(id("s3"), "varTypes")), lit(0), lit(0), lit(0), call("bytes_new"))),
            let_("fnCode", TInt, if_(
                id("useTco"),
                [call("bytes_push", call("bytes_concat", call("bytes_push", call("bytes_push", call("bytes_new"), lit(0x03)), id("retW")), acc(id("s3"), "code")), lit(0x0B))],
                [acc(id("s3"), "code")],
            )),
            let_("fullBody", TInt, call("bytes_push", call("bytes_concat", id("locDecls"), id("fnCode")), lit(0x0B))),
            recExpr("CompileOut", { ok: lit(true), wasmBytes: call("wrap_func_body", id("fullBody")), err: lit("") }),
        ],
    ),
]);

const FN_COMPILE_ALL_FNS = fnDef("compile_all_fns", [
    ["defs", TInt], ["idx", TInt], ["len", TInt], ["ctx", TModCtx], ["accBytes", TInt],
], TCompileOut, [
    if_(
        bin(">=", id("idx"), id("len")),
        [recExpr("CompileOut", { ok: lit(true), wasmBytes: id("accBytes"), err: lit("") })],
        [
            let_("d", TInt, call("json_at", id("defs"), id("idx"))),
            let_("k", TStr, call("json_str", call("json_field", id("d"), lit("kind")))),
            if_(
                bin("==", id("k"), lit("fn")),
                [
                    let_("out", TCompileOut, call("compile_user_fn", id("d"), id("ctx"))),
                    if_(
                        un("not", acc(id("out"), "ok")),
                        [id("out")],
                        [call("compile_all_fns", id("defs"), bin("+", id("idx"), lit(1)), id("len"), id("ctx"), call("bytes_concat", id("accBytes"), acc(id("out"), "wasmBytes")))],
                    ),
                ],
                [call("compile_all_fns", id("defs"), bin("+", id("idx"), lit(1)), id("len"), id("ctx"), id("accBytes"))],
            ),
        ],
    ),
]);

// =============================================================================
// 9. Top-Level Module Compiler & Entry Point
// =============================================================================

const FN_ADD_EXPORT = fnDef("add_export", [
    ["b", TInt], ["name", TStr], ["kind", TInt], ["idx", TInt],
], TInt, [
    let_("b1", TInt, call("encode_str", id("b"), id("name"))),
    let_("b2", TInt, call("bytes_push", id("b1"), id("kind"))),
    call("encode_u32", id("b2"), id("idx")),
]);

const FN_COMPILE_MODULE = fnDef("compile_module", [["jsonStr", TStr]], TCompileOut, [
    let_("parsed", { kind: "result", ok: TInt, err: TStr }, call("json_parse", id("jsonStr"))),
    if_(
        un("not", call("isOk", id("parsed"))),
        [recExpr("CompileOut", {
            ok: lit(false),
            wasmBytes: call("bytes_new"),
            err: bin("+", bin("+", lit("{\"error\":\"invalid_json\",\"detail\":\""), call("unwrapErrOr", id("parsed"), lit("parse error"))), lit("\"}")),
        })],
        [
            let_("modNode", TInt, call("unwrapOkOr", id("parsed"), lit(-1))),
            if_(
                bin("!=", call("json_str", call("json_field", id("modNode"), lit("kind"))), lit("module")),
                [recExpr("CompileOut", { ok: lit(false), wasmBytes: call("bytes_new"), err: lit("{\"error\":\"invalid_module\",\"expected\":\"module\"}") })],
                [
                    let_("defs", TInt, call("json_field", id("modNode"), lit("definitions"))),
                    let_("dlen", TInt, call("json_len", id("defs"))),
                    // Pass 1: Scan IDs, strings, builtins (string data starts at offset 8)
                    let_("stInit", TStrTable, recExpr("StrTable", {
                        offsets: call("map_new"),
                        data: call("pad_zero", call("bytes_new"), lit(8)),
                        nextOff: lit(8),
                    })),
                    let_("scan0", TScanRes, call("scan_id", recExpr("ScanRes", {
                        strTable: id("stInit"),
                        seenIds: call("map_new"),
                        builtins: call("map_new"),
                        builtinList: call("map_new"),
                        builtinCount: lit(0),
                        err: lit(""),
                    }), id("modNode"))),
                    let_("scan1", TScanRes, call("scan_defs", id("scan0"), id("defs"), lit(0), id("dlen"))),
                    if_(
                        bin("!=", acc(id("scan1"), "err"), lit("")),
                        [recExpr("CompileOut", { ok: lit(false), wasmBytes: call("bytes_new"), err: acc(id("scan1"), "err") })],
                        [
                            // Pass 2: Build ModCtx with built-in Option/Result enums, imported builtins, internal helpers, and user defs
                            let_("eTag0", TInt, call("map_set", call("map_set", call("map_set", call("map_set", call("map_new"),
                                lit("Option.None"), lit(0)), lit("Option.Some"), lit(1)), lit("Result.Ok"), lit(0)), lit("Result.Err"), lit(1))),
                            let_("eSz0", TInt, call("map_set", call("map_set", call("map_set", call("map_set", call("map_new"),
                                lit("Option.None"), lit(8)), lit("Option.Some"), lit(16)), lit("Result.Ok"), lit(16)), lit("Result.Err"), lit(16))),
                            let_("eOff0", TInt, call("map_set", call("map_set", call("map_set", call("map_new"),
                                lit("Option.Some.value"), lit(8)), lit("Result.Ok.value"), lit(8)), lit("Result.Err.error"), lit(8))),
                            let_("eIOff0", TInt, call("map_set", call("map_set", call("map_set", call("map_new"),
                                lit("Option.Some#0"), lit(8)), lit("Result.Ok#0"), lit(8)), lit("Result.Err#0"), lit(8))),
                            let_("ctx0", TModCtx, recExpr("ModCtx", {
                                fnIdx: call("map_new"),
                                fnRetWasm: call("map_new"),
                                fnRetEdict: call("map_new"),
                                fnParams: call("map_new"),
                                fnIsIo: call("map_new"),
                                constIdx: call("map_new"),
                                constWasm: call("map_new"),
                                constEdict: call("map_new"),
                                recSize: call("map_new"),
                                recFieldOff: call("map_new"),
                                recFieldWasm: call("map_new"),
                                recFieldEdict: call("map_new"),
                                enumTag: id("eTag0"),
                                enumSize: id("eSz0"),
                                enumFieldOff: id("eOff0"),
                                enumFieldWasm: call("map_new"),
                                enumIdxOff: id("eIOff0"),
                                enumIdxWasm: call("map_new"),
                                enumIdxEdict: call("map_new"),
                                strOffsets: acc(acc(id("scan1"), "strTable"), "offsets"),
                                allocFnIdx: lit(0),
                                strEqFnIdx: lit(1),
                                strConcatFnIdx: lit(-1),
                                intToStrFnIdx: lit(-1),
                                floatToStrFnIdx: lit(-1),
                                boolToStrFnIdx: lit(-1),
                                nextFnIdx: lit(0),
                                nextGlobalIdx: lit(2), // 0 = __heap_start, 1 = __heap_ptr
                                err: lit(""),
                            })),
                            let_("bCount", TInt, acc(id("scan1"), "builtinCount")),
                            let_("ctx1", TModCtx, call("reg_builtins", id("ctx0"), id("scan1"), lit(0), id("bCount"))),
                            // Reserve 6 internal helper functions right after imports:
                            // bCount+0: __alloc, bCount+1: __string_eq, bCount+2..5: heap export getters/setters
                            let_("ctx2", TModCtx, updateModCtx("ctx1", {
                                allocFnIdx: id("bCount"),
                                strEqFnIdx: bin("+", id("bCount"), lit(1)),
                                nextFnIdx: bin("+", id("bCount"), lit(6)),
                            })),
                            let_("ctx3", TModCtx, call("reg_defs", id("ctx2"), id("defs"), lit(0), id("dlen"))),

                            // Pass 3: Type Pool
                            let_("pool0", TTypePool, recExpr("TypePool", { sigMap: call("map_new"), entries: call("bytes_new"), count: lit(0) })),
                            let_("pool1", TTypePool, call("pool_add_builtins", id("pool0"), id("scan1"), id("ctx3"), lit(0), id("bCount"))),
                            // Add helper sigs: (i)->i, (ii)->i, ()->i, (i)->void, ()->void
                            let_("pool2", TTypePool, call("type_pool_add", call("type_pool_add", call("type_pool_add", call("type_pool_add", call("type_pool_add",
                                id("pool1"), lit("i"), lit(0x7F)), lit("ii"), lit(0x7F)), lit(""), lit(0x7F)), lit("i"), lit(0x40)), lit(""), lit(0x40))),
                            let_("pool3", TTypePool, call("pool_add_user_fns", id("pool2"), id("defs"), id("ctx3"), lit(0), id("dlen"))),

                            // Pass 4: Compile all user function bodies
                            let_("userBodies", TCompileOut, call("compile_all_fns", id("defs"), lit(0), id("dlen"), id("ctx3"), call("bytes_new"))),
                            if_(
                                un("not", acc(id("userBodies"), "ok")),
                                [id("userBodies")],
                                [
                                    // Assemble complete WASM binary!
                                    let_("w0", TInt, pushBytes(call("bytes_new"), 0x00, 0x61, 0x73, 0x6D, 0x01, 0x00, 0x00, 0x00)),

                                    // Section 1: Type
                                    let_("secType", TInt, call("bytes_concat", call("encode_u32", call("bytes_new"), acc(id("pool3"), "count")), acc(id("pool3"), "entries"))),
                                    let_("w1", TInt, call("encode_section", id("w0"), lit(1), id("secType"))),

                                    // Section 2: Import (only if bCount > 0)
                                    let_("w2", TInt, if_(
                                        bin(">", id("bCount"), lit(0)),
                                        [
                                            let_("impContent", TInt, call("build_import_entries", call("encode_u32", call("bytes_new"), id("bCount")), id("scan1"), id("ctx3"), id("pool3"), lit(0), id("bCount"))),
                                            call("encode_section", id("w1"), lit(2), id("impContent")),
                                        ],
                                        [id("w1")],
                                    )),

                                    // Section 3: Function (6 helpers + userFns)
                                    let_("userFnCnt", TInt, call("count_kind", id("defs"), lit("fn"), lit(0), id("dlen"), lit(0))),
                                    let_("totLocalFns", TInt, bin("+", lit(6), id("userFnCnt"))),
                                    let_("fs0", TInt, call("encode_u32", call("bytes_new"), id("totLocalFns"))),
                                    let_("fs1", TInt, call("encode_u32", id("fs0"), call("type_pool_get", id("pool3"), lit("i"), lit(0x7F)))),  // __alloc
                                    let_("fs2", TInt, call("encode_u32", id("fs1"), call("type_pool_get", id("pool3"), lit("ii"), lit(0x7F)))), // __string_eq
                                    let_("fs3", TInt, call("encode_u32", id("fs2"), call("type_pool_get", id("pool3"), lit(""), lit(0x7F)))),   // __get_heap_ptr
                                    let_("fs4", TInt, call("encode_u32", id("fs3"), call("type_pool_get", id("pool3"), lit("i"), lit(0x40)))),  // __set_heap_ptr
                                    let_("fs5", TInt, call("encode_u32", id("fs4"), call("type_pool_get", id("pool3"), lit(""), lit(0x40)))),   // __heap_reset
                                    let_("fs6", TInt, call("encode_u32", id("fs5"), call("type_pool_get", id("pool3"), lit(""), lit(0x7F)))),   // __get_heap_start
                                    let_("fs7", TInt, call("build_fn_sec_user", id("fs6"), id("defs"), id("ctx3"), id("pool3"), lit(0), id("dlen"))),
                                    let_("w3", TInt, call("encode_section", id("w2"), lit(3), id("fs7"))),

                                    // Section 5: Memory (initial pages covering data segment, max 256 pages = 16MB)
                                    let_("dataBytes", TInt, acc(acc(id("scan1"), "strTable"), "data")),
                                    let_("dataLen", TInt, call("bytes_len", id("dataBytes"))),
                                    let_("initPages", TInt, bin("+", bin("/", bin("+", id("dataLen"), lit(65535)), lit(65536)), lit(0))),
                                    let_("memPages", TInt, if_(bin("<", id("initPages"), lit(1)), [lit(1)], [id("initPages")])),
                                    let_("memSec", TInt, call("encode_u32", call("encode_u32", pushBytes(call("bytes_new"), 0x01, 0x01), id("memPages")), lit(256))),
                                    let_("w5", TInt, call("encode_section", id("w3"), lit(5), id("memSec"))),

                                    // Section 6: Global (__heap_start, __heap_ptr, + user consts)
                                    let_("heapStart", TInt, call("bit_and", bin("+", id("dataLen"), lit(7)), lit(-8))),
                                    let_("constCnt", TInt, call("count_kind", id("defs"), lit("const"), lit(0), id("dlen"), lit(0))),
                                    let_("gs0", TInt, call("encode_u32", call("bytes_new"), bin("+", lit(2), id("constCnt")))),
                                    let_("gs1", TInt, call("bytes_push", call("encode_i32", pushBytes(id("gs0"), 0x7F, 0x00, 0x41), id("heapStart")), lit(0x0B))),
                                    let_("gs2", TInt, call("bytes_push", call("encode_i32", pushBytes(id("gs1"), 0x7F, 0x01, 0x41), id("heapStart")), lit(0x0B))),
                                    let_("gs3", TInt, call("build_const_globals", id("gs2"), id("defs"), id("ctx3"), lit(0), id("dlen"))),
                                    let_("w6", TInt, call("encode_section", id("w5"), lit(6), id("gs3"))),

                                    // Section 7: Export (memory, __get_heap_ptr, __set_heap_ptr, __heap_reset, __get_heap_start, + main if present)
                                    let_("hasMain", TBool, call("map_has", acc(id("ctx3"), "fnIdx"), lit("main"))),
                                    let_("expCnt", TInt, if_(id("hasMain"), [lit(6)], [lit(5)])),
                                    let_("es0", TInt, call("encode_u32", call("bytes_new"), id("expCnt"))),
                                    let_("es1", TInt, call("add_export", id("es0"), lit("memory"), lit(2), lit(0))),
                                    let_("es2", TInt, call("add_export", id("es1"), lit("__get_heap_ptr"), lit(0), bin("+", id("bCount"), lit(2)))),
                                    let_("es3", TInt, call("add_export", id("es2"), lit("__set_heap_ptr"), lit(0), bin("+", id("bCount"), lit(3)))),
                                    let_("es4", TInt, call("add_export", id("es3"), lit("__heap_reset"), lit(0), bin("+", id("bCount"), lit(4)))),
                                    let_("es5", TInt, call("add_export", id("es4"), lit("__get_heap_start"), lit(0), bin("+", id("bCount"), lit(5)))),
                                    let_("es6", TInt, if_(
                                        id("hasMain"),
                                        [call("add_export", id("es5"), lit("main"), lit(0), call("map_get", acc(id("ctx3"), "fnIdx"), lit("main"), lit(0)))],
                                        [id("es5")],
                                    )),
                                    let_("w7", TInt, call("encode_section", id("w6"), lit(7), id("es6"))),

                                    // Section 10: Code
                                    let_("cs0", TInt, call("encode_u32", call("bytes_new"), id("totLocalFns"))),
                                    let_("cs1", TInt, call("bytes_concat", id("cs0"), call("emit_alloc_body"))),
                                    let_("cs2", TInt, call("bytes_concat", id("cs1"), call("emit_string_eq_body"))),
                                    let_("cs3", TInt, call("bytes_concat", id("cs2"), call("emit_heap_helpers"))),
                                    let_("cs4", TInt, call("bytes_concat", id("cs3"), acc(id("userBodies"), "wasmBytes"))),
                                    let_("w10", TInt, call("encode_section", id("w7"), lit(10), id("cs4"))),

                                    // Section 11: Data (active segment at offset 0)
                                    let_("ds0", TInt, pushBytes(call("bytes_new"), 0x01, 0x00, 0x41, 0x00, 0x0B)),
                                    let_("ds1", TInt, call("bytes_concat", call("encode_u32", id("ds0"), id("dataLen")), id("dataBytes"))),
                                    let_("w11", TInt, call("encode_section", id("w10"), lit(11), id("ds1"))),

                                    recExpr("CompileOut", { ok: lit(true), wasmBytes: id("w11"), err: lit("") }),
                                ],
                            ),
                        ],
                    ),
                ],
            ),
        ],
    ),
]);

const FN_MAIN = fnDef("main", [], TInt, [
    let_("srcRes", { kind: "result", ok: TStr, err: TStr }, call("readFile", lit("input.edict.json"))),
    if_(
        un("not", call("isOk", id("srcRes"))),
        [
            call("print", bin("+", bin("+", lit("{\"error\":\"io_error\",\"detail\":\""), call("unwrapErrOr", id("srcRes"), lit("read failed"))), lit("\"}"))),
            lit(1),
        ],
        [
            let_("src", TStr, call("unwrapOkOr", id("srcRes"), lit(""))),
            let_("out", TCompileOut, call("compile_module", id("src"))),
            if_(
                acc(id("out"), "ok"),
                [
                    call("print", call("bytes_to_base64", acc(id("out"), "wasmBytes"))),
                    lit(0),
                ],
                [
                    call("print", acc(id("out"), "err")),
                    lit(1),
                ],
            ),
        ],
    ),
], ["io"]);

// =============================================================================
// Assemble & Write bootstrap/compiler.edict.json
// =============================================================================

const ALL_DEFINITIONS: Definition[] = [
    ...RECORDS,
    FN_ENCODE_U32,
    FN_ENCODE_I32,
    FN_ENCODE_I32_LE4,
    FN_ENCODE_STR,
    FN_ENCODE_SECTION,
    FN_PAD_ZERO,
    FN_STR_INTERN,
    FN_TYPE_TO_WASM,
    FN_TYPE_TO_EDICT,
    FN_BUILTIN_SIG,
    FN_SCAN_ID,
    FN_SCAN_ADD_BUILTIN,
    FN_SCAN_INTERN,
    FN_SCAN_EXPR_LIST,
    FN_SCAN_FIELD_INITS,
    FN_SCAN_MATCH_ARMS,
    FN_SCAN_EXPR,
    FN_SCAN_PARAMS_OR_FIELDS,
    FN_SCAN_VARIANTS,
    FN_SCAN_DEFS,
    FN_BUILD_PARAM_STR,
    FN_HAS_IO_EFFECT,
    FN_REG_BUILTINS,
    FN_REG_REC_FIELDS,
    FN_REG_VAR_FIELDS,
    FN_REG_ENUM_VARIANTS,
    FN_REG_DEFS,
    FN_ENCODE_PARAM_STR,
    FN_TYPE_POOL_ADD,
    FN_TYPE_POOL_GET,
    FN_POOL_ADD_BUILTINS,
    FN_POOL_ADD_USER_FNS,
    FN_BUILD_IMPORT_ENTRIES,
    FN_BUILD_FN_SEC_USER,
    FN_COUNT_KIND,
    FN_BUILD_CONST_GLOBALS,
    FN_WRAP_FUNC_BODY,
    FN_EMIT_ALLOC_BODY,
    FN_EMIT_STRING_EQ_BODY,
    FN_EMIT_HEAP_HELPERS,
    FN_HAS_TCO_ARMS,
    FN_HAS_TCO_BODY,
    FN_ALLOC_LOCAL,
    FN_EMIT_CALL_OP,
    FN_EMIT_LOCAL_GET,
    FN_EMIT_LOCAL_SET,
    FN_EMIT_I32_CONST,
    FN_EMIT_LOAD,
    FN_EMIT_STORE,
    FN_COMPILE_EXPR_LIST,
    FN_COMPILE_CALL_ARGS,
    FN_COMPILE_TCO_ARGS,
    FN_COPY_TCO_TEMPS,
    FN_COMPILE_REC_FIELDS,
    FN_COMPILE_ENUM_FIELDS,
    FN_COMPILE_ARR_ELEMS,
    FN_COMPILE_TUPLE_ELEMS,
    FN_COMPILE_INTERP_PARTS,
    FN_BIND_PAT_FIELDS,
    FN_COMPILE_MATCH_ARMS,
    FN_COMPILE_EXPR,
    FN_BIND_PARAMS,
    FN_ALLOC_TCO_TEMPS,
    FN_ENCODE_LOCAL_DECLS,
    FN_COMPILE_USER_FN,
    FN_COMPILE_ALL_FNS,
    FN_ADD_EXPORT,
    FN_COMPILE_MODULE,
    FN_MAIN,
];

const compilerModule: EdictModule = {
    kind: "module",
    id: "mod-self-hosted-compiler-001",
    name: "edict_compiler",
    schemaVersion: "1.1",
    imports: [],
    definitions: ALL_DEFINITIONS,
};

const outPath = resolve(process.cwd(), "bootstrap/compiler.edict.json");
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, JSON.stringify(compilerModule) + "\n", "utf8");
console.log(`Wrote ${outPath} (${ALL_DEFINITIONS.length} definitions, ${idSeq} AST nodes)`);

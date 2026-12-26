// =============================================================================
// Pure-Edict WASM-to-WAT Disassembler Builder
// =============================================================================
// Emits bootstrap/wat-disassembler.edict.json — a standalone, zero-import
// pure-Edict WebAssembly binary-to-WAT disassembler compiled by Stage 2
// (dist/compiler.wasm).
//
// Exports: disassemble_wasm(wasm: Bytes) -> String
//
// Fidelity matches src/codegen/wasm-disassembler.ts:
//   - Validates magic (\0asm) & version (1)
//   - Parses Sections 0 (custom "name"), 1 (Type), 2 (Import), 3 (Function),
//     4 (Table), 5 (Memory), 6 (Global), 7 (Export), 8 (Start), 9 (Element),
//     10 (Code), 11 (Data), 12 (DataCount)
//   - Full WASM 1.0 instructions + sign-extension (0xC0..0xC4) + reference ops
//     (0xD0..0xD2) + saturating trunc & bulk-memory/table ops (0xFC 0..17)
//   - Structured control flow indentation (block/loop/if/else/end)
//   - Name resolution (name section -> imports -> exports/trampolines/getters
//     -> Edict runtime helpers -> fallback func_N / global_N)
//   - O(1) bytes_byte_at + O(1) opcode/indent lookup tables + O(N) TCO COW
//     string & array accumulation
//
// Usage: npx tsx scripts/build-wat-disassembler.ts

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
    BinaryOperator,
    UnaryOperator,
} from "../src/ast/nodes.js";
import type { TypeExpr } from "../src/ast/types.js";

// =============================================================================
// AST Constructor Helpers (deterministic compact node IDs)
// =============================================================================

let idSeq = 0;
function nid(): string {
    return `w${(++idSeq).toString(36)}`;
}

const TInt: TypeExpr = { kind: "basic", name: "Int" };
const TInt64: TypeExpr = { kind: "basic", name: "Int64" };
const TFloat: TypeExpr = { kind: "basic", name: "Float" };
const TBool: TypeExpr = { kind: "basic", name: "Bool" };
const TStr: TypeExpr = { kind: "basic", name: "String" };
const TBytes: TypeExpr = { kind: "basic", name: "Bytes" };
const TArrInt: TypeExpr = { kind: "array", element: TInt };
const TArrStr: TypeExpr = { kind: "array", element: TStr };
const TNamed = (name: string): TypeExpr => ({ kind: "named", name });

const lit = (value: number | string | boolean): Expression => ({
    kind: "literal",
    id: nid(),
    value,
});

const id = (name: string): Expression => ({
    kind: "ident",
    id: nid(),
    name,
});

const bin = (op: BinaryOperator, left: Expression, right: Expression): Expression => ({
    kind: "binop",
    id: nid(),
    op,
    left,
    right,
});

const un = (op: UnaryOperator, operand: Expression): Expression => ({
    kind: "unop",
    id: nid(),
    op,
    operand,
});

const call = (fnName: string, ...args: Expression[]): Expression => ({
    kind: "call",
    id: nid(),
    fn: id(fnName),
    args,
});

const let_ = (name: string, type: TypeExpr, value: Expression): Expression => ({
    kind: "let",
    id: nid(),
    name,
    type,
    value,
});

const if_ = (condition: Expression, thenBody: Expression[], elseBody: Expression[]): Expression => ({
    kind: "if",
    id: nid(),
    condition,
    then: thenBody,
    else: elseBody,
});

const blk = (...body: Expression[]): Expression => ({
    kind: "block",
    id: nid(),
    body,
});

const arrLit = (...elements: Expression[]): Expression => ({
    kind: "array",
    id: nid(),
    elements,
});

const recExpr = (name: string, fields: Record<string, Expression>): Expression => ({
    kind: "record_expr",
    id: nid(),
    name,
    fields: Object.entries(fields).map(([k, v]): FieldInit => ({
        kind: "field_init",
        name: k,
        value: v,
    })),
});

const acc = (target: Expression, field: string): Expression => ({
    kind: "access",
    id: nid(),
    target,
    field,
});

const arm = (pattern: Pattern, ...body: Expression[]): MatchArm => ({
    kind: "arm",
    id: nid(),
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
    id: nid(),
    target,
    arms,
});

const recDef = (name: string, fields: [string, TypeExpr][]): RecordDef => ({
    kind: "record",
    id: nid(),
    name,
    fields: fields.map(([fname, ftype]): RecordField => ({
        kind: "field",
        id: nid(),
        name: fname,
        type: ftype,
    })),
});

const fnDef = (
    name: string,
    params: [string, TypeExpr][],
    returnType: TypeExpr,
    body: Expression[],
    isExport = false,
): FunctionDef => ({
    kind: "fn",
    id: nid(),
    name,
    ...(isExport ? { export: true } : {}),
    params: params.map(([pname, ptype]): Param => ({
        kind: "param",
        id: nid(),
        name: pname,
        type: ptype,
    })),
    effects: ["pure"],
    returnType,
    contracts: [],
    body,
});

const cat = (...parts: Expression[]): Expression =>
    parts.reduce((a, b) => bin("+", a, b));

const andAll = (...conds: Expression[]): Expression =>
    conds.reduce((a, b) => bin("and", a, b));

const orAll = (...conds: Expression[]): Expression =>
    conds.reduce((a, b) => bin("or", a, b));

// =============================================================================
// Record Types
// =============================================================================

const TReadI32 = TNamed("ReadI32");
const TReadI64 = TNamed("ReadI64");
const TReadStr = TNamed("ReadStr");
const TNameMaps = TNamed("NameMaps");
const TSecTypes = TNamed("SecTypes");
const TSecImports = TNamed("SecImports");
const TSecGlobals = TNamed("SecGlobals");
const TSecExports = TNamed("SecExports");
const TSecElems = TNamed("SecElems");
const TSecBodies = TNamed("SecBodies");
const TSecData = TNamed("SecData");
const TParsedMod = TNamed("ParsedMod");
const TAssignState = TNamed("AssignState");
const TResolvedNames = TNamed("ResolvedNames");
const TTables = TNamed("Tables");
const TInstrStep = TNamed("InstrStep");
const TBoundsScan = TNamed("BoundsScan");
const TElemFuncsRes = TNamed("ElemFuncsRes");
const TLocalsRes = TNamed("LocalsRes");
const TIntListRes = TNamed("IntListRes");
const TStrPosRes = TNamed("StrPosRes");

const RECORD_DEFS: RecordDef[] = [
    recDef("ReadI32", [["val", TInt], ["pos", TInt]]),
    recDef("ReadI64", [["val", TInt64], ["pos", TInt]]),
    recDef("ReadStr", [["val", TStr], ["pos", TInt]]),
    recDef("NameMaps", [["funcMap", TInt], ["globalMap", TInt]]),
    recDef("SecTypes", [
        ["sigs", TArrStr],
        ["paramCounts", TArrInt],
        ["p0s", TArrInt],
        ["p1s", TArrInt],
        ["resCounts", TArrInt],
        ["r0s", TArrInt],
    ]),
    recDef("SecImports", [
        ["mods", TArrStr],
        ["names", TArrStr],
        ["kinds", TArrInt],
        ["typeIdxs", TArrInt],
        ["extras", TArrStr],
        ["funcCount", TInt],
        ["globalCount", TInt],
    ]),
    recDef("SecGlobals", [
        ["valTypes", TArrInt],
        ["muts", TArrInt],
        ["initStarts", TArrInt],
        ["initEnds", TArrInt],
    ]),
    recDef("SecExports", [
        ["names", TArrStr],
        ["kinds", TArrInt],
        ["idxs", TArrInt],
    ]),
    recDef("SecElems", [
        ["modes", TArrInt],
        ["tableIdxs", TArrInt],
        ["offStarts", TArrInt],
        ["offEnds", TArrInt],
        ["fnStarts", TArrInt],
        ["fnCounts", TArrInt],
        ["funcs", TArrInt],
        ["fnSet", TInt],
    ]),
    recDef("SecBodies", [
        ["localsStrs", TArrStr],
        ["localCounts", TArrInt],
        ["codeStarts", TArrInt],
        ["codeEnds", TArrInt],
    ]),
    recDef("SecData", [
        ["modes", TArrInt],
        ["memIdxs", TArrInt],
        ["offStarts", TArrInt],
        ["offEnds", TArrInt],
        ["starts", TArrInt],
        ["ends", TArrInt],
    ]),
    recDef("ParsedMod", [
        ["types", TSecTypes],
        ["imports", TSecImports],
        ["funcTypes", TArrInt],
        ["tables", TArrStr],
        ["mems", TArrStr],
        ["globals", TSecGlobals],
        ["exports", TSecExports],
        ["startFunc", TInt],
        ["elems", TSecElems],
        ["bodies", TSecBodies],
        ["dataSegs", TSecData],
        ["customFuncNames", TInt],
        ["customGlobalNames", TInt],
        ["err", TStr],
    ]),
    recDef("AssignState", [["nameMap", TInt], ["usedMap", TInt]]),
    recDef("ResolvedNames", [["funcNames", TArrStr], ["globalNames", TArrStr]]),
    recDef("Tables", [
        ["simpleOps", TArrStr],
        ["memNames", TArrStr],
        ["memAligns", TArrInt],
        ["indents", TArrStr],
        ["hexDigits", TArrStr],
    ]),
    recDef("InstrStep", [
        ["line", TStr],
        ["nextPos", TInt],
        ["nextDepth", TInt],
        ["done", TBool],
    ]),
    recDef("BoundsScan", [
        ["hasCall", TBool],
        ["loadOff4", TBool],
        ["load8Off4", TBool],
        ["load8Off5", TBool],
        ["load8Off6", TBool],
        ["load8Off7", TBool],
        ["load16Off4", TBool],
        ["load64Off4", TBool],
        ["hasShl2", TBool],
        ["hasNegOneI32", TBool],
        ["hasNegOneI64", TBool],
        ["hasZeroI32", TBool],
        ["shl8BeforeOff5", TBool],
        ["lastConstI32", TInt],
        ["hasLastConst", TBool],
        ["bad", TBool],
    ]),
    recDef("ElemFuncsRes", [["funcs", TArrInt], ["fnSet", TInt], ["pos", TInt]]),
    recDef("LocalsRes", [["str", TStr], ["count", TInt], ["pos", TInt]]),
    recDef("IntListRes", [["str", TStr], ["first", TInt], ["second", TInt], ["pos", TInt]]),
    recDef("StrPosRes", [["str", TStr], ["pos", TInt]]),
];

// =============================================================================
// Constant Opcode & Lookup Tables (built once per disassemble_wasm call)
// =============================================================================

const SIMPLE_OPS_ARRAY: string[] = [
    // 0x45..0x4f (i32 comparisons)
    "i32.eqz", "i32.eq", "i32.ne", "i32.lt_s", "i32.lt_u", "i32.gt_s", "i32.gt_u",
    "i32.le_s", "i32.le_u", "i32.ge_s", "i32.ge_u",
    // 0x50..0x5a (i64 comparisons)
    "i64.eqz", "i64.eq", "i64.ne", "i64.lt_s", "i64.lt_u", "i64.gt_s", "i64.gt_u",
    "i64.le_s", "i64.le_u", "i64.ge_s", "i64.ge_u",
    // 0x5b..0x60 (f32 comparisons)
    "f32.eq", "f32.ne", "f32.lt", "f32.gt", "f32.le", "f32.ge",
    // 0x61..0x66 (f64 comparisons)
    "f64.eq", "f64.ne", "f64.lt", "f64.gt", "f64.le", "f64.ge",
    // 0x67..0x78 (i32 arithmetic/bitwise)
    "i32.clz", "i32.ctz", "i32.popcnt", "i32.add", "i32.sub", "i32.mul",
    "i32.div_s", "i32.div_u", "i32.rem_s", "i32.rem_u", "i32.and", "i32.or",
    "i32.xor", "i32.shl", "i32.shr_s", "i32.shr_u", "i32.rotl", "i32.rotr",
    // 0x79..0x8a (i64 arithmetic/bitwise)
    "i64.clz", "i64.ctz", "i64.popcnt", "i64.add", "i64.sub", "i64.mul",
    "i64.div_s", "i64.div_u", "i64.rem_s", "i64.rem_u", "i64.and", "i64.or",
    "i64.xor", "i64.shl", "i64.shr_s", "i64.shr_u", "i64.rotl", "i64.rotr",
    // 0x8b..0x98 (f32 arithmetic)
    "f32.abs", "f32.neg", "f32.ceil", "f32.floor", "f32.trunc", "f32.nearest",
    "f32.sqrt", "f32.add", "f32.sub", "f32.mul", "f32.div", "f32.min",
    "f32.max", "f32.copysign",
    // 0x99..0xa6 (f64 arithmetic)
    "f64.abs", "f64.neg", "f64.ceil", "f64.floor", "f64.trunc", "f64.nearest",
    "f64.sqrt", "f64.add", "f64.sub", "f64.mul", "f64.div", "f64.min",
    "f64.max", "f64.copysign",
    // 0xa7..0xbf (conversions & reinterprets)
    "i32.wrap_i64", "i32.trunc_f32_s", "i32.trunc_f32_u", "i32.trunc_f64_s", "i32.trunc_f64_u",
    "i64.extend_i32_s", "i64.extend_i32_u", "i64.trunc_f32_s", "i64.trunc_f32_u",
    "i64.trunc_f64_s", "i64.trunc_f64_u", "f32.convert_i32_s", "f32.convert_i32_u",
    "f32.convert_i64_s", "f32.convert_i64_u", "f32.demote_f64", "f64.convert_i32_s",
    "f64.convert_i32_u", "f64.convert_i64_s", "f64.convert_i64_u", "f64.promote_f32",
    "i32.reinterpret_f32", "i64.reinterpret_f64", "f32.reinterpret_i32", "f64.reinterpret_i64",
    // 0xc0..0xc4 (sign-extension ops)
    "i32.extend8_s", "i32.extend16_s", "i64.extend8_s", "i64.extend16_s", "i64.extend32_s",
];

const MEM_OP_NAMES: string[] = [
    "i32.load", "i64.load", "f32.load", "f64.load",
    "i32.load8_s", "i32.load8_u", "i32.load16_s", "i32.load16_u",
    "i64.load8_s", "i64.load8_u", "i64.load16_s", "i64.load16_u",
    "i64.load32_s", "i64.load32_u",
    "i32.store", "i64.store", "f32.store", "f64.store",
    "i32.store8", "i32.store16", "i64.store8", "i64.store16", "i64.store32",
];

const MEM_OP_ALIGNS: number[] = [
    2, 3, 2, 3,
    0, 0, 1, 1,
    0, 0, 1, 1,
    2, 2,
    2, 3, 2, 3,
    0, 1, 0, 1, 2,
];

const INDENT_STRS: string[] = Array.from({ length: 32 }, (_, i) => "  ".repeat(i));
const HEX_DIGITS: string[] = "0123456789abcdef".split("");

// =============================================================================
// Empty Array & Init Helpers
// =============================================================================

const FN_EMPTY_INT_ARR = fnDef("empty_int_arr", [], TArrInt, [arrLit()]);
const FN_EMPTY_STR_ARR = fnDef("empty_str_arr", [], TArrStr, [arrLit()]);

const FN_MAKE_TABLES = fnDef("make_tables", [], TTables, [
    recExpr("Tables", {
        simpleOps: arrLit(...SIMPLE_OPS_ARRAY.map(s => lit(s))),
        memNames: arrLit(...MEM_OP_NAMES.map(s => lit(s))),
        memAligns: arrLit(...MEM_OP_ALIGNS.map(n => lit(n))),
        indents: arrLit(...INDENT_STRS.map(s => lit(s))),
        hexDigits: arrLit(...HEX_DIGITS.map(s => lit(s))),
    }),
]);

const FN_EMPTY_MOD = fnDef("empty_mod", [], TParsedMod, [
    recExpr("ParsedMod", {
        types: recExpr("SecTypes", {
            sigs: call("empty_str_arr"),
            paramCounts: call("empty_int_arr"),
            p0s: call("empty_int_arr"),
            p1s: call("empty_int_arr"),
            resCounts: call("empty_int_arr"),
            r0s: call("empty_int_arr"),
        }),
        imports: recExpr("SecImports", {
            mods: call("empty_str_arr"),
            names: call("empty_str_arr"),
            kinds: call("empty_int_arr"),
            typeIdxs: call("empty_int_arr"),
            extras: call("empty_str_arr"),
            funcCount: lit(0),
            globalCount: lit(0),
        }),
        funcTypes: call("empty_int_arr"),
        tables: call("empty_str_arr"),
        mems: call("empty_str_arr"),
        globals: recExpr("SecGlobals", {
            valTypes: call("empty_int_arr"),
            muts: call("empty_int_arr"),
            initStarts: call("empty_int_arr"),
            initEnds: call("empty_int_arr"),
        }),
        exports: recExpr("SecExports", {
            names: call("empty_str_arr"),
            kinds: call("empty_int_arr"),
            idxs: call("empty_int_arr"),
        }),
        startFunc: lit(-1),
        elems: recExpr("SecElems", {
            modes: call("empty_int_arr"),
            tableIdxs: call("empty_int_arr"),
            offStarts: call("empty_int_arr"),
            offEnds: call("empty_int_arr"),
            fnStarts: call("empty_int_arr"),
            fnCounts: call("empty_int_arr"),
            funcs: call("empty_int_arr"),
            fnSet: call("map_new"),
        }),
        bodies: recExpr("SecBodies", {
            localsStrs: call("empty_str_arr"),
            localCounts: call("empty_int_arr"),
            codeStarts: call("empty_int_arr"),
            codeEnds: call("empty_int_arr"),
        }),
        dataSegs: recExpr("SecData", {
            modes: call("empty_int_arr"),
            memIdxs: call("empty_int_arr"),
            offStarts: call("empty_int_arr"),
            offEnds: call("empty_int_arr"),
            starts: call("empty_int_arr"),
            ends: call("empty_int_arr"),
        }),
        customFuncNames: call("map_new"),
        customGlobalNames: call("map_new"),
        err: lit(""),
    }),
]);

function updateParsedMod(baseVar: string, overrides: Record<string, Expression>): Expression {
    const fields = [
        "types", "imports", "funcTypes", "tables", "mems", "globals", "exports",
        "startFunc", "elems", "bodies", "dataSegs", "customFuncNames", "customGlobalNames", "err",
    ];
    const map: Record<string, Expression> = {};
    for (const f of fields) {
        map[f] = overrides[f] ?? acc(id(baseVar), f);
    }
    return recExpr("ParsedMod", map);
}

// =============================================================================
// Formatting & Binary Primitive Helpers
// =============================================================================

const FN_HEX_BYTE = fnDef("hex_byte", [["b", TInt], ["hexDigits", TArrStr]], TStr, [
    let_("hi", TInt, call("bit_and", call("bit_ushr", id("b"), lit(4)), lit(15))),
    let_("lo", TInt, call("bit_and", id("b"), lit(15))),
    bin("+", call("array_get", id("hexDigits"), id("hi")), call("array_get", id("hexDigits"), id("lo"))),
]);

const FN_U32_TO_STR = fnDef("u32_to_str", [["v", TInt]], TStr, [
    if_(bin(">=", id("v"), lit(0)), [
        call("intToString", id("v")),
    ], [
        let_("base", TInt64, bin("*", call("intToInt64", lit(65536)), call("intToInt64", lit(65536)))),
        call("int64ToString", bin("+", id("base"), call("intToInt64", id("v")))),
    ]),
]);

const FN_VAL_TYPE_NAME = fnDef("val_type_name", [["t", TInt], ["hexDigits", TArrStr]], TStr, [
    match_(id("t"),
        arm(litPat(0x7f), lit("i32")),
        arm(litPat(0x7e), lit("i64")),
        arm(litPat(0x7d), lit("f32")),
        arm(litPat(0x7c), lit("f64")),
        arm(litPat(0x7b), lit("v128")),
        arm(litPat(0x70), lit("funcref")),
        arm(litPat(0x6f), lit("externref")),
        arm(wildPat(), bin("+", lit("0x"), call("hex_byte", id("t"), id("hexDigits")))),
    ),
]);

const FN_FORMAT_BLOCK_TYPE = fnDef("format_block_type", [["bt", TInt]], TStr, [
    if_(bin("==", id("bt"), lit(-64)), [lit("")], [
        if_(bin("==", id("bt"), lit(-1)), [lit(" (result i32)")], [
            if_(bin("==", id("bt"), lit(-2)), [lit(" (result i64)")], [
                if_(bin("==", id("bt"), lit(-3)), [lit(" (result f32)")], [
                    if_(bin("==", id("bt"), lit(-4)), [lit(" (result f64)")], [
                        if_(bin(">=", id("bt"), lit(0)), [
                            cat(lit(" (type "), call("intToString", id("bt")), lit(")")),
                        ], [lit("")]),
                    ]),
                ]),
            ]),
        ]),
    ]),
]);

const FN_INDENT_FALLBACK = fnDef("indent_fallback", [["n", TInt], ["acc", TStr]], TStr, [
    if_(bin("<=", id("n"), lit(0)), [id("acc")], [
        call("indent_fallback", bin("-", id("n"), lit(1)), bin("+", id("acc"), lit("  "))),
    ]),
]);

const FN_INDENT_STR = fnDef("indent_str", [["depth", TInt], ["indents", TArrStr]], TStr, [
    if_(bin("<", id("depth"), lit(0)), [lit("")], [
        if_(bin("<", id("depth"), lit(32)), [
            call("array_get", id("indents"), id("depth")),
        ], [
            call("indent_fallback", bin("-", id("depth"), lit(31)), call("array_get", id("indents"), lit(31))),
        ]),
    ]),
]);

// Scan run of unescaped printable ASCII chars in a String for fast bulk escaping
const FN_SCAN_CLEAN_STR = fnDef("scan_clean_str", [["s", TStr], ["i", TInt], ["len", TInt]], TInt, [
    if_(bin(">=", id("i"), id("len")), [id("i")], [
        let_("ch", TInt, call("string_charCodeAt", id("s"), id("i"))),
        if_(andAll(
            bin(">=", id("ch"), lit(0x20)),
            bin("<", id("ch"), lit(0x7f)),
            bin("!=", id("ch"), lit(0x22)),
            bin("!=", id("ch"), lit(0x5c)),
        ), [
            call("scan_clean_str", id("s"), bin("+", id("i"), lit(1)), id("len")),
        ], [
            id("i"),
        ]),
    ]),
]);

const FN_ESCAPE_WAT_STR_LOOP = fnDef("escape_wat_str_loop", [
    ["s", TStr], ["i", TInt], ["len", TInt], ["hexDigits", TArrStr], ["acc", TStr],
], TStr, [
    if_(bin(">=", id("i"), id("len")), [id("acc")], [
        let_("runEnd", TInt, call("scan_clean_str", id("s"), id("i"), id("len"))),
        if_(bin(">", id("runEnd"), id("i")), [
            call(
                "escape_wat_str_loop",
                id("s"),
                id("runEnd"),
                id("len"),
                id("hexDigits"),
                bin("+", id("acc"), call("substring", id("s"), id("i"), id("runEnd"))),
            ),
        ], [
            let_("ch", TInt, call("string_charCodeAt", id("s"), id("i"))),
            let_("esc", TStr, match_(id("ch"),
                arm(litPat(0x22), lit('\\"')),
                arm(litPat(0x5c), lit("\\\\")),
                arm(litPat(0x0a), lit("\\n")),
                arm(litPat(0x0d), lit("\\r")),
                arm(litPat(0x09), lit("\\t")),
                arm(wildPat(), bin("+", lit("\\"), call("hex_byte", id("ch"), id("hexDigits")))),
            )),
            call(
                "escape_wat_str_loop",
                id("s"),
                bin("+", id("i"), lit(1)),
                id("len"),
                id("hexDigits"),
                bin("+", id("acc"), id("esc")),
            ),
        ]),
    ]),
]);

const FN_ESCAPE_WAT_STR = fnDef("escape_wat_str", [["s", TStr], ["hexDigits", TArrStr]], TStr, [
    let_("len", TInt, call("string_length", id("s"))),
    if_(bin("==", call("scan_clean_str", id("s"), lit(0), id("len")), id("len")), [
        id("s"),
    ], [
        call("escape_wat_str_loop", id("s"), lit(0), id("len"), id("hexDigits"), lit("")),
    ]),
]);

// Scan run of unescaped printable ASCII bytes in wasm Bytes for fast bulk data-segment escaping
const FN_SCAN_CLEAN_BYTES = fnDef("scan_clean_bytes", [["wasm", TBytes], ["pos", TInt], ["end", TInt]], TInt, [
    if_(bin(">=", id("pos"), id("end")), [id("pos")], [
        let_("b", TInt, call("bytes_byte_at", id("wasm"), id("pos"))),
        if_(andAll(
            bin(">=", id("b"), lit(0x20)),
            bin("<=", id("b"), lit(0x7e)),
            bin("!=", id("b"), lit(0x22)),
            bin("!=", id("b"), lit(0x5c)),
        ), [
            call("scan_clean_bytes", id("wasm"), bin("+", id("pos"), lit(1)), id("end")),
        ], [
            id("pos"),
        ]),
    ]),
]);

const FN_ESCAPE_WAT_BYTES_LOOP = fnDef("escape_wat_bytes_loop", [
    ["wasm", TBytes], ["pos", TInt], ["end", TInt], ["hexDigits", TArrStr], ["acc", TStr],
], TStr, [
    if_(bin(">=", id("pos"), id("end")), [id("acc")], [
        let_("runEnd", TInt, call("scan_clean_bytes", id("wasm"), id("pos"), id("end"))),
        if_(bin(">", id("runEnd"), id("pos")), [
            call(
                "escape_wat_bytes_loop",
                id("wasm"),
                id("runEnd"),
                id("end"),
                id("hexDigits"),
                bin("+", id("acc"), call("bytes_to_string", call("bytes_slice", id("wasm"), id("pos"), id("runEnd")))),
            ),
        ], [
            let_("b", TInt, call("bytes_byte_at", id("wasm"), id("pos"))),
            let_("esc", TStr, if_(bin("==", id("b"), lit(0x22)), [lit('\\"')], [
                if_(bin("==", id("b"), lit(0x5c)), [lit("\\\\")], [
                    bin("+", lit("\\"), call("hex_byte", id("b"), id("hexDigits"))),
                ]),
            ])),
            call(
                "escape_wat_bytes_loop",
                id("wasm"),
                bin("+", id("pos"), lit(1)),
                id("end"),
                id("hexDigits"),
                bin("+", id("acc"), id("esc")),
            ),
        ]),
    ]),
]);

const FN_IS_WAT_ID_CHAR = fnDef("is_wat_id_char", [["ch", TInt]], TBool, [
    orAll(
        andAll(bin(">=", id("ch"), lit(48)), bin("<=", id("ch"), lit(57))), // 0-9
        andAll(bin(">=", id("ch"), lit(65)), bin("<=", id("ch"), lit(90))), // A-Z
        andAll(bin(">=", id("ch"), lit(97)), bin("<=", id("ch"), lit(122))), // a-z
        bin("==", id("ch"), lit(95)),  // _
        bin("==", id("ch"), lit(33)),  // !
        andAll(bin(">=", id("ch"), lit(35)), bin("<=", id("ch"), lit(39))), // #$%&'
        bin("==", id("ch"), lit(42)),  // *
        bin("==", id("ch"), lit(43)),  // +
        andAll(bin(">=", id("ch"), lit(45)), bin("<=", id("ch"), lit(47))), // -./
        bin("==", id("ch"), lit(58)),  // :
        andAll(bin(">=", id("ch"), lit(60)), bin("<=", id("ch"), lit(64))), // <=>?@
        bin("==", id("ch"), lit(92)),  // \
        bin("==", id("ch"), lit(94)),  // ^
        bin("==", id("ch"), lit(96)),  // `
        bin("==", id("ch"), lit(124)), // |
        bin("==", id("ch"), lit(126)), // ~
    ),
]);

const FN_SCAN_VALID_ID = fnDef("scan_valid_id", [["s", TStr], ["i", TInt], ["len", TInt]], TInt, [
    if_(bin(">=", id("i"), id("len")), [id("i")], [
        if_(call("is_wat_id_char", call("string_charCodeAt", id("s"), id("i"))), [
            call("scan_valid_id", id("s"), bin("+", id("i"), lit(1)), id("len")),
        ], [id("i")]),
    ]),
]);

const FN_SANITIZE_ID_LOOP = fnDef("sanitize_id_loop", [["s", TStr], ["i", TInt], ["len", TInt], ["acc", TStr]], TStr, [
    if_(bin(">=", id("i"), id("len")), [id("acc")], [
        let_("runEnd", TInt, call("scan_valid_id", id("s"), id("i"), id("len"))),
        if_(bin(">", id("runEnd"), id("i")), [
            call("sanitize_id_loop", id("s"), id("runEnd"), id("len"), bin("+", id("acc"), call("substring", id("s"), id("i"), id("runEnd")))),
        ], [
            call("sanitize_id_loop", id("s"), bin("+", id("i"), lit(1)), id("len"), bin("+", id("acc"), lit("_"))),
        ]),
    ]),
]);

const FN_SANITIZE_WAT_ID = fnDef("sanitize_wat_id", [["s", TStr]], TStr, [
    let_("len", TInt, call("string_length", id("s"))),
    if_(bin("==", id("len"), lit(0)), [lit("unnamed")], [
        if_(bin("==", call("scan_valid_id", id("s"), lit(0), id("len")), id("len")), [
            id("s"),
        ], [
            call("sanitize_id_loop", id("s"), lit(0), id("len"), lit("")),
        ]),
    ]),
]);

// =============================================================================
// Binary Readers (LEB128 u32/i32/i64, UTF-8 Name, Limits, Exact IEEE-754 f32/f64)
// =============================================================================

const FN_READ_U32_LOOP = fnDef("read_u32_loop", [
    ["wasm", TBytes], ["pos", TInt], ["end", TInt], ["res", TInt], ["shift", TInt],
], TReadI32, [
    if_(orAll(bin(">=", id("pos"), id("end")), bin(">=", id("shift"), lit(35))), [
        recExpr("ReadI32", { val: lit(0), pos: lit(-1) }),
    ], [
        let_("b", TInt, call("bytes_byte_at", id("wasm"), id("pos"))),
        let_("nextRes", TInt, call("bit_or", id("res"), call("bit_shl", call("bit_and", id("b"), lit(0x7f)), id("shift")))),
        if_(bin("==", call("bit_and", id("b"), lit(0x80)), lit(0)), [
            recExpr("ReadI32", { val: id("nextRes"), pos: bin("+", id("pos"), lit(1)) }),
        ], [
            call("read_u32_loop", id("wasm"), bin("+", id("pos"), lit(1)), id("end"), id("nextRes"), bin("+", id("shift"), lit(7))),
        ]),
    ]),
]);

const FN_READ_U32 = fnDef("read_u32", [["wasm", TBytes], ["pos", TInt], ["end", TInt]], TReadI32, [
    if_(bin(">=", id("pos"), id("end")), [
        recExpr("ReadI32", { val: lit(0), pos: lit(-1) }),
    ], [
        // Fast path: 1-byte LEB128 (< 128), covers >95% of all WASM indices & counts
        let_("b0", TInt, call("bytes_byte_at", id("wasm"), id("pos"))),
        if_(bin("<", id("b0"), lit(0x80)), [
            recExpr("ReadI32", { val: id("b0"), pos: bin("+", id("pos"), lit(1)) }),
        ], [
            call("read_u32_loop", id("wasm"), bin("+", id("pos"), lit(1)), id("end"), call("bit_and", id("b0"), lit(0x7f)), lit(7)),
        ]),
    ]),
]);

const FN_READ_I32_LOOP = fnDef("read_i32_loop", [
    ["wasm", TBytes], ["pos", TInt], ["end", TInt], ["res", TInt], ["shift", TInt],
], TReadI32, [
    if_(orAll(bin(">=", id("pos"), id("end")), bin(">=", id("shift"), lit(35))), [
        recExpr("ReadI32", { val: lit(0), pos: lit(-1) }),
    ], [
        let_("b", TInt, call("bytes_byte_at", id("wasm"), id("pos"))),
        let_("nextRes", TInt, call("bit_or", id("res"), call("bit_shl", call("bit_and", id("b"), lit(0x7f)), id("shift")))),
        let_("nextShift", TInt, bin("+", id("shift"), lit(7))),
        if_(bin("==", call("bit_and", id("b"), lit(0x80)), lit(0)), [
            let_("signed", TInt, if_(andAll(bin("<", id("nextShift"), lit(32)), bin("!=", call("bit_and", id("b"), lit(0x40)), lit(0))), [
                call("bit_or", id("nextRes"), bin("-", lit(0), call("bit_shl", lit(1), id("nextShift")))),
            ], [id("nextRes")])),
            recExpr("ReadI32", { val: id("signed"), pos: bin("+", id("pos"), lit(1)) }),
        ], [
            call("read_i32_loop", id("wasm"), bin("+", id("pos"), lit(1)), id("end"), id("nextRes"), id("nextShift")),
        ]),
    ]),
]);

const FN_READ_I32 = fnDef("read_i32", [["wasm", TBytes], ["pos", TInt], ["end", TInt]], TReadI32, [
    if_(bin(">=", id("pos"), id("end")), [
        recExpr("ReadI32", { val: lit(0), pos: lit(-1) }),
    ], [
        let_("b0", TInt, call("bytes_byte_at", id("wasm"), id("pos"))),
        if_(bin("<", id("b0"), lit(0x80)), [
            let_("v", TInt, if_(bin("!=", call("bit_and", id("b0"), lit(0x40)), lit(0)), [
                bin("-", id("b0"), lit(128)),
            ], [id("b0")])),
            recExpr("ReadI32", { val: id("v"), pos: bin("+", id("pos"), lit(1)) }),
        ], [
            call("read_i32_loop", id("wasm"), bin("+", id("pos"), lit(1)), id("end"), call("bit_and", id("b0"), lit(0x7f)), lit(7)),
        ]),
    ]),
]);

// Exact signed 64-bit LEB128 using two's complement Int64 multiplication by 128
const FN_READ_I64_LOOP = fnDef("read_i64_loop", [
    ["wasm", TBytes], ["pos", TInt], ["end", TInt], ["res", TInt64], ["mult", TInt64], ["step", TInt],
], TReadI64, [
    if_(orAll(bin(">=", id("pos"), id("end")), bin(">=", id("step"), lit(10))), [
        recExpr("ReadI64", { val: call("intToInt64", lit(0)), pos: lit(-1) }),
    ], [
        let_("b", TInt, call("bytes_byte_at", id("wasm"), id("pos"))),
        let_("low", TInt, if_(bin("==", id("step"), lit(9)), [
            call("bit_and", id("b"), lit(1)),
        ], [
            call("bit_and", id("b"), lit(0x7f)),
        ])),
        let_("nextRes", TInt64, bin("+", id("res"), bin("*", call("intToInt64", id("low")), id("mult")))),
        let_("nextMult", TInt64, bin("*", id("mult"), call("intToInt64", lit(128)))),
        if_(bin("==", call("bit_and", id("b"), lit(0x80)), lit(0)), [
            let_("finalVal", TInt64, if_(andAll(bin("<", id("step"), lit(9)), bin("!=", call("bit_and", id("b"), lit(0x40)), lit(0))), [
                bin("-", id("nextRes"), id("nextMult")),
            ], [id("nextRes")])),
            recExpr("ReadI64", { val: id("finalVal"), pos: bin("+", id("pos"), lit(1)) }),
        ], [
            call("read_i64_loop", id("wasm"), bin("+", id("pos"), lit(1)), id("end"), id("nextRes"), id("nextMult"), bin("+", id("step"), lit(1))),
        ]),
    ]),
]);

const FN_READ_I64 = fnDef("read_i64", [["wasm", TBytes], ["pos", TInt], ["end", TInt]], TReadI64, [
    call("read_i64_loop", id("wasm"), id("pos"), id("end"), call("intToInt64", lit(0)), call("intToInt64", lit(1)), lit(0)),
]);

const FN_READ_NAME = fnDef("read_name", [["wasm", TBytes], ["pos", TInt], ["end", TInt]], TReadStr, [
    let_("rLen", TReadI32, call("read_u32", id("wasm"), id("pos"), id("end"))),
    let_("p1", TInt, acc(id("rLen"), "pos")),
    let_("n", TInt, acc(id("rLen"), "val")),
    if_(orAll(bin("<", id("p1"), lit(0)), bin("<", id("n"), lit(0)), bin(">", bin("+", id("p1"), id("n")), id("end"))), [
        recExpr("ReadStr", { val: lit(""), pos: lit(-1) }),
    ], [
        let_("s", TStr, if_(bin("==", id("n"), lit(0)), [lit("")], [
            call("bytes_to_string", call("bytes_slice", id("wasm"), id("p1"), bin("+", id("p1"), id("n")))),
        ])),
        recExpr("ReadStr", { val: id("s"), pos: bin("+", id("p1"), id("n")) }),
    ]),
]);

const FN_READ_LIMITS_STR = fnDef("read_limits_str", [["wasm", TBytes], ["pos", TInt], ["end", TInt]], TReadStr, [
    if_(bin(">=", id("pos"), id("end")), [
        recExpr("ReadStr", { val: lit(""), pos: lit(-1) }),
    ], [
        let_("flags", TInt, call("bytes_byte_at", id("wasm"), id("pos"))),
        let_("rMin", TReadI32, call("read_u32", id("wasm"), bin("+", id("pos"), lit(1)), id("end"))),
        if_(bin("<", acc(id("rMin"), "pos"), lit(0)), [
            recExpr("ReadStr", { val: lit(""), pos: lit(-1) }),
        ], [
            let_("minStr", TStr, call("u32_to_str", acc(id("rMin"), "val"))),
            let_("hasMax", TBool, bin("!=", call("bit_and", id("flags"), lit(1)), lit(0))),
            let_("shared", TBool, bin("!=", call("bit_and", id("flags"), lit(2)), lit(0))),
            let_("shSuf", TStr, if_(id("shared"), [lit(" shared")], [lit("")])),
            if_(id("hasMax"), [
                let_("rMax", TReadI32, call("read_u32", id("wasm"), acc(id("rMin"), "pos"), id("end"))),
                if_(bin("<", acc(id("rMax"), "pos"), lit(0)), [
                    recExpr("ReadStr", { val: lit(""), pos: lit(-1) }),
                ], [
                    recExpr("ReadStr", {
                        val: cat(id("minStr"), lit(" "), call("u32_to_str", acc(id("rMax"), "val")), id("shSuf")),
                        pos: acc(id("rMax"), "pos"),
                    }),
                ]),
            ], [
                recExpr("ReadStr", {
                    val: bin("+", id("minStr"), id("shSuf")),
                    pos: acc(id("rMin"), "pos"),
                }),
            ]),
        ]),
    ]),
]);

// Exact IEEE-754 binary power-of-2 scaling (zero ULP rounding error)
const FN_POW2_POS_LOOP = fnDef("pow2_pos_loop", [["e", TInt], ["base", TFloat], ["acc", TFloat]], TFloat, [
    if_(bin("<=", id("e"), lit(0)), [id("acc")], [
        let_("nextAcc", TFloat, if_(bin("!=", call("bit_and", id("e"), lit(1)), lit(0)), [
            bin("*", id("acc"), id("base")),
        ], [id("acc")])),
        call("pow2_pos_loop", call("bit_ushr", id("e"), lit(1)), bin("*", id("base"), id("base")), id("nextAcc")),
    ]),
]);

const FN_POW2_F64 = fnDef("pow2_f64", [["e", TInt]], TFloat, [
    if_(bin("==", id("e"), lit(0)), [lit(1.0)], [
        if_(bin(">", id("e"), lit(0)), [
            call("pow2_pos_loop", id("e"), lit(2.0), lit(1.0)),
        ], [
            call("pow2_pos_loop", bin("-", lit(0), id("e")), lit(0.5), lit(1.0)),
        ]),
    ]),
]);

const FN_FORMAT_F32_AT = fnDef("format_f32_at", [["wasm", TBytes], ["pos", TInt]], TStr, [
    let_("b0", TInt, call("bytes_byte_at", id("wasm"), id("pos"))),
    let_("b1", TInt, call("bytes_byte_at", id("wasm"), bin("+", id("pos"), lit(1)))),
    let_("b2", TInt, call("bytes_byte_at", id("wasm"), bin("+", id("pos"), lit(2)))),
    let_("b3", TInt, call("bytes_byte_at", id("wasm"), bin("+", id("pos"), lit(3)))),
    let_("sign", TInt, call("bit_ushr", id("b3"), lit(7))),
    let_("exp", TInt, call("bit_or", call("bit_shl", call("bit_and", id("b3"), lit(0x7f)), lit(1)), call("bit_ushr", id("b2"), lit(7)))),
    let_("frac", TInt, call("bit_or", call("bit_or", call("bit_shl", call("bit_and", id("b2"), lit(0x7f)), lit(16)), call("bit_shl", id("b1"), lit(8))), id("b0"))),
    if_(bin("==", id("exp"), lit(255)), [
        if_(bin("!=", id("frac"), lit(0)), [lit("nan")], [
            if_(bin("==", id("sign"), lit(1)), [lit("-inf")], [lit("inf")]),
        ]),
    ], [
        if_(andAll(bin("==", id("exp"), lit(0)), bin("==", id("frac"), lit(0))), [
            if_(bin("==", id("sign"), lit(1)), [lit("-0.0")], [lit("0")]),
        ], [
            let_("mag", TFloat, if_(bin("==", id("exp"), lit(0)), [
                bin("*", call("intToFloat", id("frac")), call("pow2_f64", lit(-149))),
            ], [
                bin("*", call("intToFloat", bin("+", lit(8388608), id("frac"))), call("pow2_f64", bin("-", id("exp"), lit(150)))),
            ])),
            let_("val", TFloat, if_(bin("==", id("sign"), lit(1)), [bin("-", lit(0.0), id("mag"))], [id("mag")])),
            call("floatToString", id("val")),
        ]),
    ]),
]);

const FN_FORMAT_F64_AT = fnDef("format_f64_at", [["wasm", TBytes], ["pos", TInt]], TStr, [
    let_("b0", TInt, call("bytes_byte_at", id("wasm"), id("pos"))),
    let_("b1", TInt, call("bytes_byte_at", id("wasm"), bin("+", id("pos"), lit(1)))),
    let_("b2", TInt, call("bytes_byte_at", id("wasm"), bin("+", id("pos"), lit(2)))),
    let_("b3", TInt, call("bytes_byte_at", id("wasm"), bin("+", id("pos"), lit(3)))),
    let_("b4", TInt, call("bytes_byte_at", id("wasm"), bin("+", id("pos"), lit(4)))),
    let_("b5", TInt, call("bytes_byte_at", id("wasm"), bin("+", id("pos"), lit(5)))),
    let_("b6", TInt, call("bytes_byte_at", id("wasm"), bin("+", id("pos"), lit(6)))),
    let_("b7", TInt, call("bytes_byte_at", id("wasm"), bin("+", id("pos"), lit(7)))),
    let_("sign", TInt, call("bit_ushr", id("b7"), lit(7))),
    let_("exp", TInt, call("bit_or", call("bit_shl", call("bit_and", id("b7"), lit(0x7f)), lit(4)), call("bit_ushr", id("b6"), lit(4)))),
    let_("hi20", TInt, call("bit_or", call("bit_or", call("bit_shl", call("bit_and", id("b6"), lit(0x0f)), lit(16)), call("bit_shl", id("b5"), lit(8))), id("b4"))),
    let_("mid16", TInt, call("bit_or", call("bit_shl", id("b3"), lit(8)), id("b2"))),
    let_("lo16", TInt, call("bit_or", call("bit_shl", id("b1"), lit(8)), id("b0"))),
    if_(bin("==", id("exp"), lit(2047)), [
        if_(orAll(bin("!=", id("hi20"), lit(0)), bin("!=", id("mid16"), lit(0)), bin("!=", id("lo16"), lit(0))), [
            lit("nan"),
        ], [
            if_(bin("==", id("sign"), lit(1)), [lit("-inf")], [lit("inf")]),
        ]),
    ], [
        if_(andAll(bin("==", id("exp"), lit(2046)), bin("==", id("hi20"), lit(0x0fffff)), bin("==", id("mid16"), lit(0xffff)), bin("==", id("lo16"), lit(0xffff))), [
            if_(bin("==", id("sign"), lit(1)), [lit("-1.7976931348623157e+308")], [lit("1.7976931348623157e+308")]),
        ], [
            if_(andAll(bin("==", id("exp"), lit(0)), bin("==", id("hi20"), lit(0)), bin("==", id("mid16"), lit(0)), bin("==", id("lo16"), lit(0))), [
                if_(bin("==", id("sign"), lit(1)), [lit("-0.0")], [lit("0")]),
            ], [
                let_("loPart", TFloat, bin("+", bin("*", call("intToFloat", id("mid16")), lit(65536.0)), call("intToFloat", id("lo16")))),
                let_("mag", TFloat, if_(bin("==", id("exp"), lit(0)), [
                    let_("mantSub", TFloat, bin("+", bin("*", call("intToFloat", id("hi20")), lit(4294967296.0)), id("loPart"))),
                    bin("*", bin("*", id("mantSub"), call("pow2_f64", lit(-522))), call("pow2_f64", lit(-552))),
                ], [
                    let_("mantNorm", TFloat, bin("+", bin("*", call("intToFloat", bin("+", lit(1048576), id("hi20"))), lit(4294967296.0)), id("loPart"))),
                    let_("e", TInt, bin("-", id("exp"), lit(1075))),
                    if_(bin("<", id("e"), lit(-1022)), [
                        bin("*", bin("*", id("mantNorm"), call("pow2_f64", lit(-52))), call("pow2_f64", bin("+", id("e"), lit(52)))),
                    ], [
                        bin("*", id("mantNorm"), call("pow2_f64", id("e"))),
                    ]),
                ])),
                let_("val", TFloat, if_(bin("==", id("sign"), lit(1)), [bin("-", lit(0.0), id("mag"))], [id("mag")])),
                call("floatToString", id("val")),
            ]),
        ]),
    ]),
]);

// =============================================================================
// Constant-Expression Scanner (for Globals, Elements, Data)
// =============================================================================

const FN_SKIP_CONST_EXPR_LOOP = fnDef("skip_const_expr_loop", [
    ["wasm", TBytes], ["pos", TInt], ["end", TInt], ["depth", TInt],
], TInt, [
    if_(bin(">=", id("pos"), id("end")), [lit(-1)], [
        let_("op", TInt, call("bytes_byte_at", id("wasm"), id("pos"))),
        let_("p1", TInt, bin("+", id("pos"), lit(1))),
        if_(bin("==", id("op"), lit(0x0b)), [
            if_(bin("==", id("depth"), lit(0)), [id("p1")], [
                call("skip_const_expr_loop", id("wasm"), id("p1"), id("end"), bin("-", id("depth"), lit(1))),
            ]),
        ], [
            let_("nextPos", TInt, match_(id("op"),
                arm(litPat(0x41), acc(call("read_i32", id("wasm"), id("p1"), id("end")), "pos")),
                arm(litPat(0x42), acc(call("read_i64", id("wasm"), id("p1"), id("end")), "pos")),
                arm(litPat(0x43), if_(bin("<=", bin("+", id("p1"), lit(4)), id("end")), [bin("+", id("p1"), lit(4))], [lit(-1)])),
                arm(litPat(0x44), if_(bin("<=", bin("+", id("p1"), lit(8)), id("end")), [bin("+", id("p1"), lit(8))], [lit(-1)])),
                arm(litPat(0x23), acc(call("read_u32", id("wasm"), id("p1"), id("end")), "pos")),
                arm(litPat(0xd0), if_(bin("<", id("p1"), id("end")), [bin("+", id("p1"), lit(1))], [lit(-1)])),
                arm(litPat(0xd2), acc(call("read_u32", id("wasm"), id("p1"), id("end")), "pos")),
                arm(litPat(0x6a), id("p1")),
                arm(litPat(0x6b), id("p1")),
                arm(litPat(0x6c), id("p1")),
                arm(litPat(0x7c), id("p1")),
                arm(litPat(0x7d), id("p1")),
                arm(litPat(0x7e), id("p1")),
                arm(wildPat(), lit(-1)),
            )),
            if_(bin("<", id("nextPos"), lit(0)), [lit(-1)], [
                call("skip_const_expr_loop", id("wasm"), id("nextPos"), id("end"), id("depth")),
            ]),
        ]),
    ]),
]);

// =============================================================================
// Section Parsers
// =============================================================================

// Section 0: Custom "name" section
const FN_PARSE_NAME_ENTRIES = fnDef("parse_name_entries", [
    ["wasm", TBytes], ["pos", TInt], ["subEnd", TInt], ["i", TInt], ["count", TInt], ["targetMap", TInt],
], TInt, [
    if_(orAll(bin(">=", id("i"), id("count")), bin(">=", id("pos"), id("subEnd")), bin("<", id("pos"), lit(0))), [
        id("targetMap"),
    ], [
        let_("rIdx", TReadI32, call("read_u32", id("wasm"), id("pos"), id("subEnd"))),
        if_(bin("<", acc(id("rIdx"), "pos"), lit(0)), [id("targetMap")], [
            let_("rName", TReadStr, call("read_name", id("wasm"), acc(id("rIdx"), "pos"), id("subEnd"))),
            if_(bin("<", acc(id("rName"), "pos"), lit(0)), [id("targetMap")], [
                let_("m1", TInt, call("map_set", id("targetMap"), call("intToString", acc(id("rIdx"), "val")), acc(id("rName"), "val"))),
                call("parse_name_entries", id("wasm"), acc(id("rName"), "pos"), id("subEnd"), bin("+", id("i"), lit(1)), id("count"), id("m1")),
            ]),
        ]),
    ]),
]);

const FN_PARSE_NAME_SECTION = fnDef("parse_name_section", [
    ["wasm", TBytes], ["pos", TInt], ["end", TInt], ["funcMap", TInt], ["globalMap", TInt],
], TNameMaps, [
    if_(orAll(bin(">=", id("pos"), id("end")), bin("<", id("pos"), lit(0))), [
        recExpr("NameMaps", { funcMap: id("funcMap"), globalMap: id("globalMap") }),
    ], [
        let_("subId", TInt, call("bytes_byte_at", id("wasm"), id("pos"))),
        let_("rLen", TReadI32, call("read_u32", id("wasm"), bin("+", id("pos"), lit(1)), id("end"))),
        let_("p1", TInt, acc(id("rLen"), "pos")),
        let_("subEnd", TInt, bin("+", id("p1"), acc(id("rLen"), "val"))),
        if_(orAll(bin("<", id("p1"), lit(0)), bin("<", acc(id("rLen"), "val"), lit(0)), bin(">", id("subEnd"), id("end"))), [
            recExpr("NameMaps", { funcMap: id("funcMap"), globalMap: id("globalMap") }),
        ], [
            if_(bin("==", id("subId"), lit(1)), [
                let_("rCnt", TReadI32, call("read_u32", id("wasm"), id("p1"), id("subEnd"))),
                let_("nextFm", TInt, if_(bin("<", acc(id("rCnt"), "pos"), lit(0)), [id("funcMap")], [
                    call("parse_name_entries", id("wasm"), acc(id("rCnt"), "pos"), id("subEnd"), lit(0), acc(id("rCnt"), "val"), id("funcMap")),
                ])),
                call("parse_name_section", id("wasm"), id("subEnd"), id("end"), id("nextFm"), id("globalMap")),
            ], [
                if_(bin("==", id("subId"), lit(7)), [
                    let_("rCnt", TReadI32, call("read_u32", id("wasm"), id("p1"), id("subEnd"))),
                    let_("nextGm", TInt, if_(bin("<", acc(id("rCnt"), "pos"), lit(0)), [id("globalMap")], [
                        call("parse_name_entries", id("wasm"), acc(id("rCnt"), "pos"), id("subEnd"), lit(0), acc(id("rCnt"), "val"), id("globalMap")),
                    ])),
                    call("parse_name_section", id("wasm"), id("subEnd"), id("end"), id("funcMap"), id("nextGm")),
                ], [
                    call("parse_name_section", id("wasm"), id("subEnd"), id("end"), id("funcMap"), id("globalMap")),
                ]),
            ]),
        ]),
    ]),
]);

// Section 1: Type section
const FN_READ_VALTYPE_LIST = fnDef("read_valtype_list", [
    ["wasm", TBytes], ["pos", TInt], ["end", TInt], ["i", TInt], ["count", TInt],
    ["first", TInt], ["second", TInt], ["hexDigits", TArrStr], ["acc", TStr],
], TIntListRes, [
    if_(orAll(bin(">=", id("i"), id("count")), bin(">=", id("pos"), id("end"))), [
        recExpr("IntListRes", { str: id("acc"), first: id("first"), second: id("second"), pos: id("pos") }),
    ], [
        let_("t", TInt, call("bytes_byte_at", id("wasm"), id("pos"))),
        let_("tName", TStr, call("val_type_name", id("t"), id("hexDigits"))),
        let_("piece", TStr, if_(bin("==", id("i"), lit(0)), [id("tName")], [bin("+", lit(" "), id("tName"))])),
        let_("f1", TInt, if_(bin("==", id("i"), lit(0)), [id("t")], [id("first")])),
        let_("s1", TInt, if_(bin("==", id("i"), lit(1)), [id("t")], [id("second")])),
        call("read_valtype_list", id("wasm"), bin("+", id("pos"), lit(1)), id("end"), bin("+", id("i"), lit(1)), id("count"), id("f1"), id("s1"), id("hexDigits"), bin("+", id("acc"), id("piece"))),
    ]),
]);

const FN_PARSE_TYPE_LOOP = fnDef("parse_type_loop", [
    ["wasm", TBytes], ["pos", TInt], ["end", TInt], ["i", TInt], ["count", TInt],
    ["sigs", TArrStr], ["pCounts", TArrInt], ["p0s", TArrInt], ["p1s", TArrInt], ["rCounts", TArrInt], ["r0s", TArrInt],
    ["hexDigits", TArrStr],
], TSecTypes, [
    if_(orAll(bin(">=", id("i"), id("count")), bin(">=", id("pos"), id("end")), bin("<", id("pos"), lit(0))), [
        recExpr("SecTypes", {
            sigs: id("sigs"),
            paramCounts: id("pCounts"),
            p0s: id("p0s"),
            p1s: id("p1s"),
            resCounts: id("rCounts"),
            r0s: id("r0s"),
        }),
    ], [
        let_("form", TInt, call("bytes_byte_at", id("wasm"), id("pos"))),
        if_(bin("!=", id("form"), lit(0x60)), [
            recExpr("SecTypes", {
                sigs: id("sigs"),
                paramCounts: id("pCounts"),
                p0s: id("p0s"),
                p1s: id("p1s"),
                resCounts: id("rCounts"),
                r0s: id("r0s"),
            }),
        ], [
            let_("rPCnt", TReadI32, call("read_u32", id("wasm"), bin("+", id("pos"), lit(1)), id("end"))),
            let_("pCnt", TInt, acc(id("rPCnt"), "val")),
            let_("pRes", TIntListRes, call("read_valtype_list", id("wasm"), acc(id("rPCnt"), "pos"), id("end"), lit(0), id("pCnt"), lit(0), lit(0), id("hexDigits"), lit(""))),
            let_("rRCnt", TReadI32, call("read_u32", id("wasm"), acc(id("pRes"), "pos"), id("end"))),
            let_("rCnt", TInt, acc(id("rRCnt"), "val")),
            let_("rRes", TIntListRes, call("read_valtype_list", id("wasm"), acc(id("rRCnt"), "pos"), id("end"), lit(0), id("rCnt"), lit(0), lit(0), id("hexDigits"), lit(""))),
            let_("pPart", TStr, if_(bin(">", id("pCnt"), lit(0)), [cat(lit("(param "), acc(id("pRes"), "str"), lit(")"))], [lit("")])),
            let_("rPart", TStr, if_(bin(">", id("rCnt"), lit(0)), [cat(lit("(result "), acc(id("rRes"), "str"), lit(")"))], [lit("")])),
            let_("sig", TStr, if_(andAll(bin(">", id("pCnt"), lit(0)), bin(">", id("rCnt"), lit(0))), [
                cat(id("pPart"), lit(" "), id("rPart")),
            ], [
                bin("+", id("pPart"), id("rPart")),
            ])),
            call(
                "parse_type_loop",
                id("wasm"),
                acc(id("rRes"), "pos"),
                id("end"),
                bin("+", id("i"), lit(1)),
                id("count"),
                call("array_push", id("sigs"), id("sig")),
                call("array_push", id("pCounts"), id("pCnt")),
                call("array_push", id("p0s"), acc(id("pRes"), "first")),
                call("array_push", id("p1s"), acc(id("pRes"), "second")),
                call("array_push", id("rCounts"), id("rCnt")),
                call("array_push", id("r0s"), acc(id("rRes"), "first")),
                id("hexDigits"),
            ),
        ]),
    ]),
]);

// Section 2: Import section
const FN_PARSE_IMPORT_LOOP = fnDef("parse_import_loop", [
    ["wasm", TBytes], ["pos", TInt], ["end", TInt], ["i", TInt], ["count", TInt],
    ["mods", TArrStr], ["names", TArrStr], ["kinds", TArrInt], ["typeIdxs", TArrInt], ["extras", TArrStr],
    ["funcCount", TInt], ["globalCount", TInt], ["hexDigits", TArrStr],
], TSecImports, [
    if_(orAll(bin(">=", id("i"), id("count")), bin(">=", id("pos"), id("end")), bin("<", id("pos"), lit(0))), [
        recExpr("SecImports", {
            mods: id("mods"),
            names: id("names"),
            kinds: id("kinds"),
            typeIdxs: id("typeIdxs"),
            extras: id("extras"),
            funcCount: id("funcCount"),
            globalCount: id("globalCount"),
        }),
    ], [
        let_("rMod", TReadStr, call("read_name", id("wasm"), id("pos"), id("end"))),
        let_("rName", TReadStr, call("read_name", id("wasm"), acc(id("rMod"), "pos"), id("end"))),
        let_("pKind", TInt, acc(id("rName"), "pos")),
        if_(orAll(bin("<", id("pKind"), lit(0)), bin(">=", id("pKind"), id("end"))), [
            recExpr("SecImports", {
                mods: id("mods"),
                names: id("names"),
                kinds: id("kinds"),
                typeIdxs: id("typeIdxs"),
                extras: id("extras"),
                funcCount: id("funcCount"),
                globalCount: id("globalCount"),
            }),
        ], [
            let_("kind", TInt, call("bytes_byte_at", id("wasm"), id("pKind"))),
            let_("pAfterKind", TInt, bin("+", id("pKind"), lit(1))),
            if_(bin("==", id("kind"), lit(0)), [
                let_("rTIdx", TReadI32, call("read_u32", id("wasm"), id("pAfterKind"), id("end"))),
                call(
                    "parse_import_loop", id("wasm"), acc(id("rTIdx"), "pos"), id("end"), bin("+", id("i"), lit(1)), id("count"),
                    call("array_push", id("mods"), acc(id("rMod"), "val")),
                    call("array_push", id("names"), acc(id("rName"), "val")),
                    call("array_push", id("kinds"), lit(0)),
                    call("array_push", id("typeIdxs"), acc(id("rTIdx"), "val")),
                    call("array_push", id("extras"), lit("")),
                    bin("+", id("funcCount"), lit(1)), id("globalCount"), id("hexDigits"),
                ),
            ], [
                if_(bin("==", id("kind"), lit(1)), [
                    let_("elemType", TInt, call("bytes_byte_at", id("wasm"), id("pAfterKind"))),
                    let_("rLim", TReadStr, call("read_limits_str", id("wasm"), bin("+", id("pAfterKind"), lit(1)), id("end"))),
                    call(
                        "parse_import_loop", id("wasm"), acc(id("rLim"), "pos"), id("end"), bin("+", id("i"), lit(1)), id("count"),
                        call("array_push", id("mods"), acc(id("rMod"), "val")),
                        call("array_push", id("names"), acc(id("rName"), "val")),
                        call("array_push", id("kinds"), lit(1)),
                        call("array_push", id("typeIdxs"), id("elemType")),
                        call("array_push", id("extras"), acc(id("rLim"), "val")),
                        id("funcCount"), id("globalCount"), id("hexDigits"),
                    ),
                ], [
                    if_(bin("==", id("kind"), lit(2)), [
                        let_("rLim", TReadStr, call("read_limits_str", id("wasm"), id("pAfterKind"), id("end"))),
                        call(
                            "parse_import_loop", id("wasm"), acc(id("rLim"), "pos"), id("end"), bin("+", id("i"), lit(1)), id("count"),
                            call("array_push", id("mods"), acc(id("rMod"), "val")),
                            call("array_push", id("names"), acc(id("rName"), "val")),
                            call("array_push", id("kinds"), lit(2)),
                            call("array_push", id("typeIdxs"), lit(0)),
                            call("array_push", id("extras"), acc(id("rLim"), "val")),
                            id("funcCount"), id("globalCount"), id("hexDigits"),
                        ),
                    ], [
                        let_("gType", TInt, call("bytes_byte_at", id("wasm"), id("pAfterKind"))),
                        let_("gMut", TInt, call("bytes_byte_at", id("wasm"), bin("+", id("pAfterKind"), lit(1)))),
                        let_("gTypeStr", TStr, if_(bin("==", id("gMut"), lit(1)), [
                            cat(lit("(mut "), call("val_type_name", id("gType"), id("hexDigits")), lit(")")),
                        ], [
                            call("val_type_name", id("gType"), id("hexDigits")),
                        ])),
                        call(
                            "parse_import_loop", id("wasm"), bin("+", id("pAfterKind"), lit(2)), id("end"), bin("+", id("i"), lit(1)), id("count"),
                            call("array_push", id("mods"), acc(id("rMod"), "val")),
                            call("array_push", id("names"), acc(id("rName"), "val")),
                            call("array_push", id("kinds"), lit(3)),
                            call("array_push", id("typeIdxs"), id("gType")),
                            call("array_push", id("extras"), id("gTypeStr")),
                            id("funcCount"), bin("+", id("globalCount"), lit(1)), id("hexDigits"),
                        ),
                    ]),
                ]),
            ]),
        ]),
    ]),
]);

// Section 3: Function section
const FN_PARSE_FUNC_LOOP = fnDef("parse_func_loop", [
    ["wasm", TBytes], ["pos", TInt], ["end", TInt], ["i", TInt], ["count", TInt], ["acc", TArrInt],
], TArrInt, [
    if_(orAll(bin(">=", id("i"), id("count")), bin(">=", id("pos"), id("end")), bin("<", id("pos"), lit(0))), [
        id("acc"),
    ], [
        let_("rIdx", TReadI32, call("read_u32", id("wasm"), id("pos"), id("end"))),
        call("parse_func_loop", id("wasm"), acc(id("rIdx"), "pos"), id("end"), bin("+", id("i"), lit(1)), id("count"), call("array_push", id("acc"), acc(id("rIdx"), "val"))),
    ]),
]);

// Section 4: Table section
const FN_PARSE_TABLE_LOOP = fnDef("parse_table_loop", [
    ["wasm", TBytes], ["pos", TInt], ["end", TInt], ["i", TInt], ["count", TInt], ["baseIdx", TInt], ["hexDigits", TArrStr], ["acc", TArrStr],
], TArrStr, [
    if_(orAll(bin(">=", id("i"), id("count")), bin(">=", id("pos"), id("end")), bin("<", id("pos"), lit(0))), [
        id("acc"),
    ], [
        let_("elemType", TInt, call("bytes_byte_at", id("wasm"), id("pos"))),
        let_("rLim", TReadStr, call("read_limits_str", id("wasm"), bin("+", id("pos"), lit(1)), id("end"))),
        let_("line", TStr, cat(
            lit("  (table (;"),
            call("intToString", bin("+", id("baseIdx"), id("i"))),
            lit(";) "),
            acc(id("rLim"), "val"),
            lit(" "),
            call("val_type_name", id("elemType"), id("hexDigits")),
            lit(")"),
        )),
        call("parse_table_loop", id("wasm"), acc(id("rLim"), "pos"), id("end"), bin("+", id("i"), lit(1)), id("count"), id("baseIdx"), id("hexDigits"), call("array_push", id("acc"), id("line"))),
    ]),
]);

// Section 5: Memory section
const FN_PARSE_MEM_LOOP = fnDef("parse_mem_loop", [
    ["wasm", TBytes], ["pos", TInt], ["end", TInt], ["i", TInt], ["count", TInt], ["baseIdx", TInt], ["acc", TArrStr],
], TArrStr, [
    if_(orAll(bin(">=", id("i"), id("count")), bin(">=", id("pos"), id("end")), bin("<", id("pos"), lit(0))), [
        id("acc"),
    ], [
        let_("rLim", TReadStr, call("read_limits_str", id("wasm"), id("pos"), id("end"))),
        let_("line", TStr, cat(
            lit("  (memory (;"),
            call("intToString", bin("+", id("baseIdx"), id("i"))),
            lit(";) "),
            acc(id("rLim"), "val"),
            lit(")"),
        )),
        call("parse_mem_loop", id("wasm"), acc(id("rLim"), "pos"), id("end"), bin("+", id("i"), lit(1)), id("count"), id("baseIdx"), call("array_push", id("acc"), id("line"))),
    ]),
]);

// Section 6: Global section
const FN_PARSE_GLOBAL_LOOP = fnDef("parse_global_loop", [
    ["wasm", TBytes], ["pos", TInt], ["end", TInt], ["i", TInt], ["count", TInt],
    ["valTypes", TArrInt], ["muts", TArrInt], ["initStarts", TArrInt], ["initEnds", TArrInt],
], TSecGlobals, [
    if_(orAll(bin(">=", id("i"), id("count")), bin(">=", bin("+", id("pos"), lit(1)), id("end")), bin("<", id("pos"), lit(0))), [
        recExpr("SecGlobals", { valTypes: id("valTypes"), muts: id("muts"), initStarts: id("initStarts"), initEnds: id("initEnds") }),
    ], [
        let_("vt", TInt, call("bytes_byte_at", id("wasm"), id("pos"))),
        let_("m", TInt, call("bytes_byte_at", id("wasm"), bin("+", id("pos"), lit(1)))),
        let_("initStart", TInt, bin("+", id("pos"), lit(2))),
        let_("initEnd", TInt, call("skip_const_expr_loop", id("wasm"), id("initStart"), id("end"), lit(0))),
        if_(bin("<", id("initEnd"), lit(0)), [
            recExpr("SecGlobals", { valTypes: id("valTypes"), muts: id("muts"), initStarts: id("initStarts"), initEnds: id("initEnds") }),
        ], [
            call(
                "parse_global_loop", id("wasm"), id("initEnd"), id("end"), bin("+", id("i"), lit(1)), id("count"),
                call("array_push", id("valTypes"), id("vt")),
                call("array_push", id("muts"), id("m")),
                call("array_push", id("initStarts"), id("initStart")),
                call("array_push", id("initEnds"), id("initEnd")),
            ),
        ]),
    ]),
]);

// Section 7: Export section
const FN_PARSE_EXPORT_LOOP = fnDef("parse_export_loop", [
    ["wasm", TBytes], ["pos", TInt], ["end", TInt], ["i", TInt], ["count", TInt],
    ["names", TArrStr], ["kinds", TArrInt], ["idxs", TArrInt],
], TSecExports, [
    if_(orAll(bin(">=", id("i"), id("count")), bin(">=", id("pos"), id("end")), bin("<", id("pos"), lit(0))), [
        recExpr("SecExports", { names: id("names"), kinds: id("kinds"), idxs: id("idxs") }),
    ], [
        let_("rName", TReadStr, call("read_name", id("wasm"), id("pos"), id("end"))),
        let_("pKind", TInt, acc(id("rName"), "pos")),
        if_(orAll(bin("<", id("pKind"), lit(0)), bin(">=", id("pKind"), id("end"))), [
            recExpr("SecExports", { names: id("names"), kinds: id("kinds"), idxs: id("idxs") }),
        ], [
            let_("kind", TInt, call("bytes_byte_at", id("wasm"), id("pKind"))),
            let_("rIdx", TReadI32, call("read_u32", id("wasm"), bin("+", id("pKind"), lit(1)), id("end"))),
            call(
                "parse_export_loop", id("wasm"), acc(id("rIdx"), "pos"), id("end"), bin("+", id("i"), lit(1)), id("count"),
                call("array_push", id("names"), acc(id("rName"), "val")),
                call("array_push", id("kinds"), id("kind")),
                call("array_push", id("idxs"), acc(id("rIdx"), "val")),
            ),
        ]),
    ]),
]);

// Section 9: Element section
const FN_PARSE_ELEM_FUNCS = fnDef("parse_elem_funcs", [
    ["wasm", TBytes], ["pos", TInt], ["end", TInt], ["j", TInt], ["count", TInt], ["funcs", TArrInt], ["fnSet", TInt],
], TElemFuncsRes, [
    if_(orAll(bin(">=", id("j"), id("count")), bin(">=", id("pos"), id("end")), bin("<", id("pos"), lit(0))), [
        recExpr("ElemFuncsRes", { funcs: id("funcs"), fnSet: id("fnSet"), pos: id("pos") }),
    ], [
        let_("rFn", TReadI32, call("read_u32", id("wasm"), id("pos"), id("end"))),
        let_("fnIdx", TInt, acc(id("rFn"), "val")),
        let_("s1", TInt, call("map_set", id("fnSet"), call("intToString", id("fnIdx")), lit(1))),
        call("parse_elem_funcs", id("wasm"), acc(id("rFn"), "pos"), id("end"), bin("+", id("j"), lit(1)), id("count"), call("array_push", id("funcs"), id("fnIdx")), id("s1")),
    ]),
]);

const FN_PARSE_ELEM_LOOP = fnDef("parse_elem_loop", [
    ["wasm", TBytes], ["pos", TInt], ["end", TInt], ["i", TInt], ["count", TInt],
    ["modes", TArrInt], ["tableIdxs", TArrInt], ["offStarts", TArrInt], ["offEnds", TArrInt],
    ["fnStarts", TArrInt], ["fnCounts", TArrInt], ["funcs", TArrInt], ["fnSet", TInt],
], TSecElems, [
    if_(orAll(bin(">=", id("i"), id("count")), bin(">=", id("pos"), id("end")), bin("<", id("pos"), lit(0))), [
        recExpr("SecElems", {
            modes: id("modes"), tableIdxs: id("tableIdxs"), offStarts: id("offStarts"), offEnds: id("offEnds"),
            fnStarts: id("fnStarts"), fnCounts: id("fnCounts"), funcs: id("funcs"), fnSet: id("fnSet"),
        }),
    ], [
        let_("rFlags", TReadI32, call("read_u32", id("wasm"), id("pos"), id("end"))),
        let_("flags", TInt, acc(id("rFlags"), "val")),
        let_("p1", TInt, acc(id("rFlags"), "pos")),
        if_(bin("==", id("flags"), lit(0)), [
            let_("offEnd", TInt, call("skip_const_expr_loop", id("wasm"), id("p1"), id("end"), lit(0))),
            let_("rFnCnt", TReadI32, call("read_u32", id("wasm"), id("offEnd"), id("end"))),
            let_("fnStart", TInt, call("array_length", id("funcs"))),
            let_("ef", TElemFuncsRes, call("parse_elem_funcs", id("wasm"), acc(id("rFnCnt"), "pos"), id("end"), lit(0), acc(id("rFnCnt"), "val"), id("funcs"), id("fnSet"))),
            call(
                "parse_elem_loop", id("wasm"), acc(id("ef"), "pos"), id("end"), bin("+", id("i"), lit(1)), id("count"),
                call("array_push", id("modes"), lit(0)),
                call("array_push", id("tableIdxs"), lit(0)),
                call("array_push", id("offStarts"), id("p1")),
                call("array_push", id("offEnds"), id("offEnd")),
                call("array_push", id("fnStarts"), id("fnStart")),
                call("array_push", id("fnCounts"), acc(id("rFnCnt"), "val")),
                acc(id("ef"), "funcs"),
                acc(id("ef"), "fnSet"),
            ),
        ], [
            if_(bin("==", id("flags"), lit(2)), [
                let_("rTbl", TReadI32, call("read_u32", id("wasm"), id("p1"), id("end"))),
                let_("offStart", TInt, acc(id("rTbl"), "pos")),
                let_("offEnd", TInt, call("skip_const_expr_loop", id("wasm"), id("offStart"), id("end"), lit(0))),
                let_("rFnCnt", TReadI32, call("read_u32", id("wasm"), bin("+", id("offEnd"), lit(1)), id("end"))), // skip elemkind byte
                let_("fnStart", TInt, call("array_length", id("funcs"))),
                let_("ef", TElemFuncsRes, call("parse_elem_funcs", id("wasm"), acc(id("rFnCnt"), "pos"), id("end"), lit(0), acc(id("rFnCnt"), "val"), id("funcs"), id("fnSet"))),
                call(
                    "parse_elem_loop", id("wasm"), acc(id("ef"), "pos"), id("end"), bin("+", id("i"), lit(1)), id("count"),
                    call("array_push", id("modes"), lit(0)),
                    call("array_push", id("tableIdxs"), acc(id("rTbl"), "val")),
                    call("array_push", id("offStarts"), id("offStart")),
                    call("array_push", id("offEnds"), id("offEnd")),
                    call("array_push", id("fnStarts"), id("fnStart")),
                    call("array_push", id("fnCounts"), acc(id("rFnCnt"), "val")),
                    acc(id("ef"), "funcs"),
                    acc(id("ef"), "fnSet"),
                ),
            ], [
                if_(orAll(bin("==", id("flags"), lit(1)), bin("==", id("flags"), lit(3))), [
                    let_("rFnCnt", TReadI32, call("read_u32", id("wasm"), bin("+", id("p1"), lit(1)), id("end"))),
                    let_("fnStart", TInt, call("array_length", id("funcs"))),
                    let_("ef", TElemFuncsRes, call("parse_elem_funcs", id("wasm"), acc(id("rFnCnt"), "pos"), id("end"), lit(0), acc(id("rFnCnt"), "val"), id("funcs"), id("fnSet"))),
                    let_("m", TInt, if_(bin("==", id("flags"), lit(1)), [lit(1)], [lit(2)])),
                    call(
                        "parse_elem_loop", id("wasm"), acc(id("ef"), "pos"), id("end"), bin("+", id("i"), lit(1)), id("count"),
                        call("array_push", id("modes"), id("m")),
                        call("array_push", id("tableIdxs"), lit(0)),
                        call("array_push", id("offStarts"), lit(0)),
                        call("array_push", id("offEnds"), lit(0)),
                        call("array_push", id("fnStarts"), id("fnStart")),
                        call("array_push", id("fnCounts"), acc(id("rFnCnt"), "val")),
                        acc(id("ef"), "funcs"),
                        acc(id("ef"), "fnSet"),
                    ),
                ], [
                    // Extended expression-based element segments: stop cleanly
                    recExpr("SecElems", {
                        modes: id("modes"), tableIdxs: id("tableIdxs"), offStarts: id("offStarts"), offEnds: id("offEnds"),
                        fnStarts: id("fnStarts"), fnCounts: id("fnCounts"), funcs: id("funcs"), fnSet: id("fnSet"),
                    }),
                ]),
            ]),
        ]),
    ]),
]);

// Section 10: Code section (parse local declarations + record zero-copy code range)
const FN_REPEAT_TYPE_STR = fnDef("repeat_type_str", [["tName", TStr], ["n", TInt], ["hasPrev", TBool], ["acc", TStr]], TStr, [
    if_(bin("<=", id("n"), lit(0)), [id("acc")], [
        let_("piece", TStr, if_(id("hasPrev"), [bin("+", lit(" "), id("tName"))], [id("tName")])),
        call("repeat_type_str", id("tName"), bin("-", id("n"), lit(1)), lit(true), bin("+", id("acc"), id("piece"))),
    ]),
]);

const FN_PARSE_LOCALS_LOOP = fnDef("parse_locals_loop", [
    ["wasm", TBytes], ["pos", TInt], ["bodyEnd", TInt], ["j", TInt], ["declCount", TInt],
    ["totalLocals", TInt], ["hexDigits", TArrStr], ["acc", TStr],
], TLocalsRes, [
    if_(orAll(bin(">=", id("j"), id("declCount")), bin(">=", id("pos"), id("bodyEnd")), bin("<", id("pos"), lit(0))), [
        recExpr("LocalsRes", { str: id("acc"), count: id("totalLocals"), pos: id("pos") }),
    ], [
        let_("rN", TReadI32, call("read_u32", id("wasm"), id("pos"), id("bodyEnd"))),
        let_("n", TInt, acc(id("rN"), "val")),
        let_("pT", TInt, acc(id("rN"), "pos")),
        if_(orAll(bin("<", id("pT"), lit(0)), bin(">=", id("pT"), id("bodyEnd"))), [
            recExpr("LocalsRes", { str: id("acc"), count: id("totalLocals"), pos: lit(-1) }),
        ], [
            let_("tName", TStr, call("val_type_name", call("bytes_byte_at", id("wasm"), id("pT")), id("hexDigits"))),
            let_("chunk", TStr, call("repeat_type_str", id("tName"), id("n"), bin(">", id("totalLocals"), lit(0)), lit(""))),
            call(
                "parse_locals_loop", id("wasm"), bin("+", id("pT"), lit(1)), id("bodyEnd"),
                bin("+", id("j"), lit(1)), id("declCount"), bin("+", id("totalLocals"), id("n")), id("hexDigits"),
                bin("+", id("acc"), id("chunk")),
            ),
        ]),
    ]),
]);

const FN_PARSE_CODE_LOOP = fnDef("parse_code_loop", [
    ["wasm", TBytes], ["pos", TInt], ["end", TInt], ["i", TInt], ["count", TInt],
    ["localsStrs", TArrStr], ["localCounts", TArrInt], ["codeStarts", TArrInt], ["codeEnds", TArrInt],
    ["hexDigits", TArrStr],
], TSecBodies, [
    if_(orAll(bin(">=", id("i"), id("count")), bin(">=", id("pos"), id("end")), bin("<", id("pos"), lit(0))), [
        recExpr("SecBodies", { localsStrs: id("localsStrs"), localCounts: id("localCounts"), codeStarts: id("codeStarts"), codeEnds: id("codeEnds") }),
    ], [
        let_("rSize", TReadI32, call("read_u32", id("wasm"), id("pos"), id("end"))),
        let_("bodyStart", TInt, acc(id("rSize"), "pos")),
        let_("bodyEnd", TInt, bin("+", id("bodyStart"), acc(id("rSize"), "val"))),
        if_(orAll(bin("<", id("bodyStart"), lit(0)), bin(">", id("bodyEnd"), id("end"))), [
            recExpr("SecBodies", { localsStrs: id("localsStrs"), localCounts: id("localCounts"), codeStarts: id("codeStarts"), codeEnds: id("codeEnds") }),
        ], [
            let_("rDeclCnt", TReadI32, call("read_u32", id("wasm"), id("bodyStart"), id("bodyEnd"))),
            let_("locRes", TLocalsRes, call("parse_locals_loop", id("wasm"), acc(id("rDeclCnt"), "pos"), id("bodyEnd"), lit(0), acc(id("rDeclCnt"), "val"), lit(0), id("hexDigits"), lit(""))),
            call(
                "parse_code_loop", id("wasm"), id("bodyEnd"), id("end"), bin("+", id("i"), lit(1)), id("count"),
                call("array_push", id("localsStrs"), acc(id("locRes"), "str")),
                call("array_push", id("localCounts"), acc(id("locRes"), "count")),
                call("array_push", id("codeStarts"), acc(id("locRes"), "pos")),
                call("array_push", id("codeEnds"), id("bodyEnd")),
                id("hexDigits"),
            ),
        ]),
    ]),
]);

// Section 11: Data section
const FN_PARSE_DATA_LOOP = fnDef("parse_data_loop", [
    ["wasm", TBytes], ["pos", TInt], ["end", TInt], ["i", TInt], ["count", TInt],
    ["modes", TArrInt], ["memIdxs", TArrInt], ["offStarts", TArrInt], ["offEnds", TArrInt], ["starts", TArrInt], ["ends", TArrInt],
], TSecData, [
    if_(orAll(bin(">=", id("i"), id("count")), bin(">=", id("pos"), id("end")), bin("<", id("pos"), lit(0))), [
        recExpr("SecData", { modes: id("modes"), memIdxs: id("memIdxs"), offStarts: id("offStarts"), offEnds: id("offEnds"), starts: id("starts"), ends: id("ends") }),
    ], [
        let_("rFlags", TReadI32, call("read_u32", id("wasm"), id("pos"), id("end"))),
        let_("flags", TInt, acc(id("rFlags"), "val")),
        let_("p1", TInt, acc(id("rFlags"), "pos")),
        if_(bin("==", id("flags"), lit(0)), [
            let_("offEnd", TInt, call("skip_const_expr_loop", id("wasm"), id("p1"), id("end"), lit(0))),
            let_("rLen", TReadI32, call("read_u32", id("wasm"), id("offEnd"), id("end"))),
            let_("dStart", TInt, acc(id("rLen"), "pos")),
            let_("dEnd", TInt, bin("+", id("dStart"), acc(id("rLen"), "val"))),
            call(
                "parse_data_loop", id("wasm"), id("dEnd"), id("end"), bin("+", id("i"), lit(1)), id("count"),
                call("array_push", id("modes"), lit(0)),
                call("array_push", id("memIdxs"), lit(0)),
                call("array_push", id("offStarts"), id("p1")),
                call("array_push", id("offEnds"), id("offEnd")),
                call("array_push", id("starts"), id("dStart")),
                call("array_push", id("ends"), id("dEnd")),
            ),
        ], [
            if_(bin("==", id("flags"), lit(1)), [
                let_("rLen", TReadI32, call("read_u32", id("wasm"), id("p1"), id("end"))),
                let_("dStart", TInt, acc(id("rLen"), "pos")),
                let_("dEnd", TInt, bin("+", id("dStart"), acc(id("rLen"), "val"))),
                call(
                    "parse_data_loop", id("wasm"), id("dEnd"), id("end"), bin("+", id("i"), lit(1)), id("count"),
                    call("array_push", id("modes"), lit(1)),
                    call("array_push", id("memIdxs"), lit(0)),
                    call("array_push", id("offStarts"), lit(0)),
                    call("array_push", id("offEnds"), lit(0)),
                    call("array_push", id("starts"), id("dStart")),
                    call("array_push", id("ends"), id("dEnd")),
                ),
            ], [
                let_("rMem", TReadI32, call("read_u32", id("wasm"), id("p1"), id("end"))),
                let_("offStart", TInt, acc(id("rMem"), "pos")),
                let_("offEnd", TInt, call("skip_const_expr_loop", id("wasm"), id("offStart"), id("end"), lit(0))),
                let_("rLen", TReadI32, call("read_u32", id("wasm"), id("offEnd"), id("end"))),
                let_("dStart", TInt, acc(id("rLen"), "pos")),
                let_("dEnd", TInt, bin("+", id("dStart"), acc(id("rLen"), "val"))),
                call(
                    "parse_data_loop", id("wasm"), id("dEnd"), id("end"), bin("+", id("i"), lit(1)), id("count"),
                    call("array_push", id("modes"), lit(0)),
                    call("array_push", id("memIdxs"), acc(id("rMem"), "val")),
                    call("array_push", id("offStarts"), id("offStart")),
                    call("array_push", id("offEnds"), id("offEnd")),
                    call("array_push", id("starts"), id("dStart")),
                    call("array_push", id("ends"), id("dEnd")),
                ),
            ]),
        ]),
    ]),
]);

// Top-level binary section dispatcher
const FN_PARSE_SECTIONS = fnDef("parse_sections", [
    ["wasm", TBytes], ["pos", TInt], ["len", TInt], ["mod", TParsedMod], ["hexDigits", TArrStr],
], TParsedMod, [
    if_(orAll(bin(">=", id("pos"), id("len")), bin("!=", acc(id("mod"), "err"), lit(""))), [
        id("mod"),
    ], [
        let_("secId", TInt, call("bytes_byte_at", id("wasm"), id("pos"))),
        let_("rSize", TReadI32, call("read_u32", id("wasm"), bin("+", id("pos"), lit(1)), id("len"))),
        let_("secStart", TInt, acc(id("rSize"), "pos")),
        let_("secEnd", TInt, bin("+", id("secStart"), acc(id("rSize"), "val"))),
        if_(orAll(bin("<", id("secStart"), lit(0)), bin("<", acc(id("rSize"), "val"), lit(0)), bin(">", id("secEnd"), id("len"))), [
            updateParsedMod("mod", { err: lit("wasm_disassemble: unexpected end of binary") }),
        ], [
            let_("nextMod", TParsedMod, match_(id("secId"),
                arm(litPat(0), blk(
                    let_("rSecName", TReadStr, call("read_name", id("wasm"), id("secStart"), id("secEnd"))),
                    if_(andAll(bin(">=", acc(id("rSecName"), "pos"), lit(0)), bin("==", acc(id("rSecName"), "val"), lit("name"))), [
                        let_("nm", TNameMaps, call("parse_name_section", id("wasm"), acc(id("rSecName"), "pos"), id("secEnd"), acc(id("mod"), "customFuncNames"), acc(id("mod"), "customGlobalNames"))),
                        updateParsedMod("mod", { customFuncNames: acc(id("nm"), "funcMap"), customGlobalNames: acc(id("nm"), "globalMap") }),
                    ], [id("mod")]),
                )),
                arm(litPat(1), blk(
                    let_("rCnt", TReadI32, call("read_u32", id("wasm"), id("secStart"), id("secEnd"))),
                    let_("prev", TSecTypes, acc(id("mod"), "types")),
                    let_("nextT", TSecTypes, call(
                        "parse_type_loop", id("wasm"), acc(id("rCnt"), "pos"), id("secEnd"), lit(0), acc(id("rCnt"), "val"),
                        acc(id("prev"), "sigs"), acc(id("prev"), "paramCounts"), acc(id("prev"), "p0s"),
                        acc(id("prev"), "p1s"), acc(id("prev"), "resCounts"), acc(id("prev"), "r0s"), id("hexDigits"),
                    )),
                    updateParsedMod("mod", { types: id("nextT") }),
                )),
                arm(litPat(2), blk(
                    let_("rCnt", TReadI32, call("read_u32", id("wasm"), id("secStart"), id("secEnd"))),
                    let_("prev", TSecImports, acc(id("mod"), "imports")),
                    let_("nextI", TSecImports, call(
                        "parse_import_loop", id("wasm"), acc(id("rCnt"), "pos"), id("secEnd"), lit(0), acc(id("rCnt"), "val"),
                        acc(id("prev"), "mods"), acc(id("prev"), "names"), acc(id("prev"), "kinds"),
                        acc(id("prev"), "typeIdxs"), acc(id("prev"), "extras"),
                        acc(id("prev"), "funcCount"), acc(id("prev"), "globalCount"), id("hexDigits"),
                    )),
                    updateParsedMod("mod", { imports: id("nextI") }),
                )),
                arm(litPat(3), blk(
                    let_("rCnt", TReadI32, call("read_u32", id("wasm"), id("secStart"), id("secEnd"))),
                    let_("nextF", TArrInt, call("parse_func_loop", id("wasm"), acc(id("rCnt"), "pos"), id("secEnd"), lit(0), acc(id("rCnt"), "val"), acc(id("mod"), "funcTypes"))),
                    updateParsedMod("mod", { funcTypes: id("nextF") }),
                )),
                arm(litPat(4), blk(
                    let_("rCnt", TReadI32, call("read_u32", id("wasm"), id("secStart"), id("secEnd"))),
                    let_("prev", TArrStr, acc(id("mod"), "tables")),
                    let_("nextTbl", TArrStr, call("parse_table_loop", id("wasm"), acc(id("rCnt"), "pos"), id("secEnd"), lit(0), acc(id("rCnt"), "val"), call("array_length", id("prev")), id("hexDigits"), id("prev"))),
                    updateParsedMod("mod", { tables: id("nextTbl") }),
                )),
                arm(litPat(5), blk(
                    let_("rCnt", TReadI32, call("read_u32", id("wasm"), id("secStart"), id("secEnd"))),
                    let_("prev", TArrStr, acc(id("mod"), "mems")),
                    let_("nextMem", TArrStr, call("parse_mem_loop", id("wasm"), acc(id("rCnt"), "pos"), id("secEnd"), lit(0), acc(id("rCnt"), "val"), call("array_length", id("prev")), id("prev"))),
                    updateParsedMod("mod", { mems: id("nextMem") }),
                )),
                arm(litPat(6), blk(
                    let_("rCnt", TReadI32, call("read_u32", id("wasm"), id("secStart"), id("secEnd"))),
                    let_("prev", TSecGlobals, acc(id("mod"), "globals")),
                    let_("nextG", TSecGlobals, call(
                        "parse_global_loop", id("wasm"), acc(id("rCnt"), "pos"), id("secEnd"), lit(0), acc(id("rCnt"), "val"),
                        acc(id("prev"), "valTypes"), acc(id("prev"), "muts"), acc(id("prev"), "initStarts"), acc(id("prev"), "initEnds"),
                    )),
                    updateParsedMod("mod", { globals: id("nextG") }),
                )),
                arm(litPat(7), blk(
                    let_("rCnt", TReadI32, call("read_u32", id("wasm"), id("secStart"), id("secEnd"))),
                    let_("prev", TSecExports, acc(id("mod"), "exports")),
                    let_("nextE", TSecExports, call(
                        "parse_export_loop", id("wasm"), acc(id("rCnt"), "pos"), id("secEnd"), lit(0), acc(id("rCnt"), "val"),
                        acc(id("prev"), "names"), acc(id("prev"), "kinds"), acc(id("prev"), "idxs"),
                    )),
                    updateParsedMod("mod", { exports: id("nextE") }),
                )),
                arm(litPat(8), blk(
                    let_("rStart", TReadI32, call("read_u32", id("wasm"), id("secStart"), id("secEnd"))),
                    updateParsedMod("mod", { startFunc: acc(id("rStart"), "val") }),
                )),
                arm(litPat(9), blk(
                    let_("rCnt", TReadI32, call("read_u32", id("wasm"), id("secStart"), id("secEnd"))),
                    let_("prev", TSecElems, acc(id("mod"), "elems")),
                    let_("nextEl", TSecElems, call(
                        "parse_elem_loop", id("wasm"), acc(id("rCnt"), "pos"), id("secEnd"), lit(0), acc(id("rCnt"), "val"),
                        acc(id("prev"), "modes"), acc(id("prev"), "tableIdxs"), acc(id("prev"), "offStarts"), acc(id("prev"), "offEnds"),
                        acc(id("prev"), "fnStarts"), acc(id("prev"), "fnCounts"), acc(id("prev"), "funcs"), acc(id("prev"), "fnSet"),
                    )),
                    updateParsedMod("mod", { elems: id("nextEl") }),
                )),
                arm(litPat(10), blk(
                    let_("rCnt", TReadI32, call("read_u32", id("wasm"), id("secStart"), id("secEnd"))),
                    let_("prev", TSecBodies, acc(id("mod"), "bodies")),
                    let_("nextB", TSecBodies, call(
                        "parse_code_loop", id("wasm"), acc(id("rCnt"), "pos"), id("secEnd"), lit(0), acc(id("rCnt"), "val"),
                        acc(id("prev"), "localsStrs"), acc(id("prev"), "localCounts"), acc(id("prev"), "codeStarts"), acc(id("prev"), "codeEnds"), id("hexDigits"),
                    )),
                    updateParsedMod("mod", { bodies: id("nextB") }),
                )),
                arm(litPat(11), blk(
                    let_("rCnt", TReadI32, call("read_u32", id("wasm"), id("secStart"), id("secEnd"))),
                    let_("prev", TSecData, acc(id("mod"), "dataSegs")),
                    let_("nextD", TSecData, call(
                        "parse_data_loop", id("wasm"), acc(id("rCnt"), "pos"), id("secEnd"), lit(0), acc(id("rCnt"), "val"),
                        acc(id("prev"), "modes"), acc(id("prev"), "memIdxs"), acc(id("prev"), "offStarts"),
                        acc(id("prev"), "offEnds"), acc(id("prev"), "starts"), acc(id("prev"), "ends"),
                    )),
                    updateParsedMod("mod", { dataSegs: id("nextD") }),
                )),
                arm(wildPat(), id("mod")),
            )),
            call("parse_sections", id("wasm"), id("secEnd"), id("len"), id("nextMod"), id("hexDigits")),
        ]),
    ]),
]);

// =============================================================================
// Name Resolution (100% parity with TS wasm-disassembler.ts)
// =============================================================================

const FN_FIND_UNIQUE_NAME = fnDef("find_unique_name", [
    ["base", TStr], ["suffix", TInt], ["usedMap", TInt],
], TStr, [
    let_("cand", TStr, if_(bin("==", id("suffix"), lit(0)), [id("base")], [
        cat(id("base"), lit("_"), call("intToString", id("suffix"))),
    ])),
    if_(call("map_has", id("usedMap"), id("cand")), [
        call("find_unique_name", id("base"), bin("+", id("suffix"), lit(1)), id("usedMap")),
    ], [id("cand")]),
]);

const FN_ASSIGN_NAME = fnDef("assign_name", [
    ["st", TAssignState], ["idx", TInt], ["rawName", TStr],
], TAssignState, [
    let_("key", TStr, call("intToString", id("idx"))),
    if_(call("map_has", acc(id("st"), "nameMap"), id("key")), [id("st")], [
        let_("base", TStr, call("sanitize_wat_id", id("rawName"))),
        let_("chosen", TStr, call("find_unique_name", id("base"), lit(0), acc(id("st"), "usedMap"))),
        recExpr("AssignState", {
            nameMap: call("map_set", acc(id("st"), "nameMap"), id("key"), id("chosen")),
            usedMap: call("map_set", acc(id("st"), "usedMap"), id("chosen"), lit(1)),
        }),
    ]),
]);

const FN_MATCH_GLOBAL_GETTER = fnDef("match_global_getter", [
    ["wasm", TBytes], ["cStart", TInt], ["cEnd", TInt], ["locCount", TInt],
], TInt, [
    if_(orAll(bin("!=", id("locCount"), lit(0)), bin("<", bin("-", id("cEnd"), id("cStart")), lit(3))), [
        lit(-1),
    ], [
        if_(bin("!=", call("bytes_byte_at", id("wasm"), id("cStart")), lit(0x23)), [lit(-1)], [
            let_("rG", TReadI32, call("read_u32", id("wasm"), bin("+", id("cStart"), lit(1)), id("cEnd"))),
            let_("p1", TInt, acc(id("rG"), "pos")),
            if_(andAll(bin("==", bin("-", id("cEnd"), id("p1")), lit(1)), bin("==", call("bytes_byte_at", id("wasm"), id("p1")), lit(0x0b))), [
                acc(id("rG"), "val"),
            ], [lit(-1)]),
        ]),
    ]),
]);

const FN_MATCH_TRAMP_PARAMS = fnDef("match_tramp_params", [
    ["wasm", TBytes], ["pos", TInt], ["cEnd", TInt], ["i", TInt], ["pCount", TInt],
], TInt, [
    if_(bin(">=", id("i"), id("pCount")), [id("pos")], [
        if_(orAll(bin("<", bin("-", id("cEnd"), id("pos")), lit(2)), bin("!=", call("bytes_byte_at", id("wasm"), id("pos")), lit(0x20))), [
            lit(-1),
        ], [
            let_("rIdx", TReadI32, call("read_u32", id("wasm"), bin("+", id("pos"), lit(1)), id("cEnd"))),
            if_(orAll(bin("<", acc(id("rIdx"), "pos"), lit(0)), bin("!=", acc(id("rIdx"), "val"), id("i"))), [
                lit(-1),
            ], [
                call("match_tramp_params", id("wasm"), acc(id("rIdx"), "pos"), id("cEnd"), bin("+", id("i"), lit(1)), id("pCount")),
            ]),
        ]),
    ]),
]);

const FN_MATCH_EXPORT_TRAMPOLINE = fnDef("match_export_trampoline", [
    ["wasm", TBytes], ["cStart", TInt], ["cEnd", TInt], ["locCount", TInt], ["pCount", TInt],
], TInt, [
    if_(orAll(bin("!=", id("locCount"), lit(0)), bin("<", bin("-", id("cEnd"), id("cStart")), lit(4))), [
        lit(-1),
    ], [
        if_(bin("!=", call("bytes_byte_at", id("wasm"), id("cStart")), lit(0x41)), [lit(-1)], [
            let_("rZero", TReadI32, call("read_i32", id("wasm"), bin("+", id("cStart"), lit(1)), id("cEnd"))),
            if_(orAll(bin("<", acc(id("rZero"), "pos"), lit(0)), bin("!=", acc(id("rZero"), "val"), lit(0))), [
                lit(-1),
            ], [
                let_("pAfter", TInt, call("match_tramp_params", id("wasm"), acc(id("rZero"), "pos"), id("cEnd"), lit(0), id("pCount"))),
                if_(orAll(bin("<", id("pAfter"), lit(0)), bin("<", bin("-", id("cEnd"), id("pAfter")), lit(2)), bin("!=", call("bytes_byte_at", id("wasm"), id("pAfter")), lit(0x10))), [
                    lit(-1),
                ], [
                    let_("rTgt", TReadI32, call("read_u32", id("wasm"), bin("+", id("pAfter"), lit(1)), id("cEnd"))),
                    let_("pEnd", TInt, acc(id("rTgt"), "pos")),
                    if_(andAll(bin("==", bin("-", id("cEnd"), id("pEnd")), lit(1)), bin("==", call("bytes_byte_at", id("wasm"), id("pEnd")), lit(0x0b))), [
                        acc(id("rTgt"), "val"),
                    ], [lit(-1)]),
                ]),
            ]),
        ]),
    ]),
]);

function updateBoundsScan(baseVar: string, overrides: Record<string, Expression>): Expression {
    const fields = [
        "hasCall", "loadOff4", "load8Off4", "load8Off5", "load8Off6", "load8Off7",
        "load16Off4", "load64Off4", "hasShl2", "hasNegOneI32", "hasNegOneI64",
        "hasZeroI32", "shl8BeforeOff5", "lastConstI32", "hasLastConst", "bad",
    ];
    const map: Record<string, Expression> = {};
    for (const f of fields) {
        map[f] = overrides[f] ?? acc(id(baseVar), f);
    }
    return recExpr("BoundsScan", map);
}

const FN_SCAN_BOUNDS_HELPER = fnDef("scan_bounds_helper", [
    ["wasm", TBytes], ["pos", TInt], ["cEnd", TInt], ["depth", TInt], ["sc", TBoundsScan],
], TBoundsScan, [
    if_(orAll(bin(">=", id("pos"), id("cEnd")), bin("<", id("pos"), lit(0)), acc(id("sc"), "hasCall"), acc(id("sc"), "bad")), [
        id("sc"),
    ], [
        let_("op", TInt, call("bytes_byte_at", id("wasm"), id("pos"))),
        let_("p1", TInt, bin("+", id("pos"), lit(1))),
        if_(bin("==", id("op"), lit(0x0b)), [
            if_(bin("==", id("depth"), lit(0)), [id("sc")], [
                call("scan_bounds_helper", id("wasm"), id("p1"), id("cEnd"), bin("-", id("depth"), lit(1)), id("sc")),
            ]),
        ], [
            if_(orAll(bin("==", id("op"), lit(0x02)), bin("==", id("op"), lit(0x03)), bin("==", id("op"), lit(0x04))), [
                let_("rBt", TReadI32, call("read_i32", id("wasm"), id("p1"), id("cEnd"))),
                call("scan_bounds_helper", id("wasm"), acc(id("rBt"), "pos"), id("cEnd"), bin("+", id("depth"), lit(1)), id("sc")),
            ], [
                if_(orAll(bin("==", id("op"), lit(0x10)), bin("==", id("op"), lit(0x11))), [
                    updateBoundsScan("sc", { hasCall: lit(true) }),
                ], [
                    if_(bin("==", id("op"), lit(0x41)), [
                        let_("rV", TReadI32, call("read_i32", id("wasm"), id("p1"), id("cEnd"))),
                        let_("v", TInt, acc(id("rV"), "val")),
                        let_("sc1", TBoundsScan, updateBoundsScan("sc", {
                            lastConstI32: id("v"),
                            hasLastConst: lit(true),
                            hasNegOneI32: bin("or", acc(id("sc"), "hasNegOneI32"), bin("==", id("v"), lit(-1))),
                            hasZeroI32: bin("or", acc(id("sc"), "hasZeroI32"), bin("==", id("v"), lit(0))),
                        })),
                        call("scan_bounds_helper", id("wasm"), acc(id("rV"), "pos"), id("cEnd"), id("depth"), id("sc1")),
                    ], [
                        if_(bin("==", id("op"), lit(0x42)), [
                            let_("rV", TReadI64, call("read_i64", id("wasm"), id("p1"), id("cEnd"))),
                            let_("sc1", TBoundsScan, updateBoundsScan("sc", {
                                hasNegOneI64: bin("or", acc(id("sc"), "hasNegOneI64"), bin("==", acc(id("rV"), "val"), call("intToInt64", lit(-1)))),
                            })),
                            call("scan_bounds_helper", id("wasm"), acc(id("rV"), "pos"), id("cEnd"), id("depth"), id("sc1")),
                        ], [
                            if_(bin("==", id("op"), lit(0x74)), [
                                let_("sc1", TBoundsScan, updateBoundsScan("sc", {
                                    hasShl2: bin("or", acc(id("sc"), "hasShl2"), andAll(acc(id("sc"), "hasLastConst"), bin("==", acc(id("sc"), "lastConstI32"), lit(2)))),
                                    shl8BeforeOff5: bin("or", acc(id("sc"), "shl8BeforeOff5"), andAll(acc(id("sc"), "hasLastConst"), bin("==", acc(id("sc"), "lastConstI32"), lit(8)), un("not", acc(id("sc"), "load8Off5")))),
                                })),
                                call("scan_bounds_helper", id("wasm"), id("p1"), id("cEnd"), id("depth"), id("sc1")),
                            ], [
                                if_(andAll(bin(">=", id("op"), lit(0x28)), bin("<=", id("op"), lit(0x3e))), [
                                    let_("rAl", TReadI32, call("read_u32", id("wasm"), id("p1"), id("cEnd"))),
                                    let_("rOff", TReadI32, call("read_u32", id("wasm"), acc(id("rAl"), "pos"), id("cEnd"))),
                                    let_("off", TInt, acc(id("rOff"), "val")),
                                    let_("sc1", TBoundsScan, updateBoundsScan("sc", {
                                        loadOff4: bin("or", acc(id("sc"), "loadOff4"), andAll(bin("==", id("op"), lit(0x28)), bin("==", id("off"), lit(4)))),
                                        load8Off4: bin("or", acc(id("sc"), "load8Off4"), andAll(bin("==", id("op"), lit(0x2d)), bin("==", id("off"), lit(4)))),
                                        load8Off5: bin("or", acc(id("sc"), "load8Off5"), andAll(bin("==", id("op"), lit(0x2d)), bin("==", id("off"), lit(5)))),
                                        load8Off6: bin("or", acc(id("sc"), "load8Off6"), andAll(bin("==", id("op"), lit(0x2d)), bin("==", id("off"), lit(6)))),
                                        load8Off7: bin("or", acc(id("sc"), "load8Off7"), andAll(bin("==", id("op"), lit(0x2d)), bin("==", id("off"), lit(7)))),
                                        load16Off4: bin("or", acc(id("sc"), "load16Off4"), andAll(bin("==", id("op"), lit(0x2f)), bin("==", id("off"), lit(4)))),
                                        load64Off4: bin("or", acc(id("sc"), "load64Off4"), andAll(bin("==", id("op"), lit(0x35)), bin("==", id("off"), lit(4)))),
                                    })),
                                    call("scan_bounds_helper", id("wasm"), acc(id("rOff"), "pos"), id("cEnd"), id("depth"), id("sc1")),
                                ], [
                                    // Skip remaining opcodes with immediates cleanly
                                    let_("np", TInt, match_(id("op"),
                                        arm(litPat(0x0c), acc(call("read_u32", id("wasm"), id("p1"), id("cEnd")), "pos")),
                                        arm(litPat(0x0d), acc(call("read_u32", id("wasm"), id("p1"), id("cEnd")), "pos")),
                                        arm(litPat(0x20), acc(call("read_u32", id("wasm"), id("p1"), id("cEnd")), "pos")),
                                        arm(litPat(0x21), acc(call("read_u32", id("wasm"), id("p1"), id("cEnd")), "pos")),
                                        arm(litPat(0x22), acc(call("read_u32", id("wasm"), id("p1"), id("cEnd")), "pos")),
                                        arm(litPat(0x23), acc(call("read_u32", id("wasm"), id("p1"), id("cEnd")), "pos")),
                                        arm(litPat(0x24), acc(call("read_u32", id("wasm"), id("p1"), id("cEnd")), "pos")),
                                        arm(litPat(0x3f), bin("+", id("p1"), lit(1))),
                                        arm(litPat(0x40), bin("+", id("p1"), lit(1))),
                                        arm(litPat(0x43), bin("+", id("p1"), lit(4))),
                                        arm(litPat(0x44), bin("+", id("p1"), lit(8))),
                                        arm(litPat(0xfc), blk(
                                            let_("rSub", TReadI32, call("read_u32", id("wasm"), id("p1"), id("cEnd"))),
                                            let_("sub", TInt, acc(id("rSub"), "val")),
                                            if_(bin("==", id("sub"), lit(10)), [bin("+", acc(id("rSub"), "pos"), lit(2))], [
                                                if_(bin("==", id("sub"), lit(11)), [bin("+", acc(id("rSub"), "pos"), lit(1))], [acc(id("rSub"), "pos")]),
                                            ]),
                                        )),
                                        arm(wildPat(), id("p1")),
                                    )),
                                    call("scan_bounds_helper", id("wasm"), id("np"), id("cEnd"), id("depth"), id("sc")),
                                ]),
                            ]),
                        ]),
                    ]),
                ]),
            ]),
        ]),
    ]),
]);

const FN_MATCH_BOUNDS_HELPER = fnDef("match_bounds_helper", [
    ["wasm", TBytes], ["cStart", TInt], ["cEnd", TInt],
    ["pCnt", TInt], ["p0", TInt], ["p1", TInt], ["rCnt", TInt], ["r0", TInt],
], TStr, [
    if_(orAll(
        bin("!=", id("pCnt"), lit(2)),
        bin("!=", id("p0"), lit(0x7f)),
        bin("!=", id("p1"), lit(0x7f)),
        bin("!=", id("rCnt"), lit(1)),
        andAll(bin("!=", id("r0"), lit(0x7f)), bin("!=", id("r0"), lit(0x7e))),
        bin(">", bin("-", id("cEnd"), id("cStart")), lit(110)),
    ), [lit("")], [
        let_("initSc", TBoundsScan, recExpr("BoundsScan", {
            hasCall: lit(false), loadOff4: lit(false), load8Off4: lit(false), load8Off5: lit(false),
            load8Off6: lit(false), load8Off7: lit(false), load16Off4: lit(false), load64Off4: lit(false),
            hasShl2: lit(false), hasNegOneI32: lit(false), hasNegOneI64: lit(false), hasZeroI32: lit(false),
            shl8BeforeOff5: lit(false), lastConstI32: lit(0), hasLastConst: lit(false), bad: lit(false),
        })),
        let_("sc", TBoundsScan, call("scan_bounds_helper", id("wasm"), id("cStart"), id("cEnd"), lit(0), id("initSc"))),
        if_(orAll(acc(id("sc"), "hasCall"), acc(id("sc"), "bad")), [lit("")], [
            if_(bin("==", id("r0"), lit(0x7f)), [
                if_(andAll(acc(id("sc"), "loadOff4"), acc(id("sc"), "hasShl2"), acc(id("sc"), "hasZeroI32"), un("not", acc(id("sc"), "hasNegOneI32"))), [
                    lit("array_get"),
                ], [
                    if_(andAll(acc(id("sc"), "hasNegOneI32"), acc(id("sc"), "load8Off4"), un("not", acc(id("sc"), "load8Off5"))), [
                        lit("bytes_byte_at"),
                    ], [
                        if_(andAll(acc(id("sc"), "hasNegOneI32"), acc(id("sc"), "load16Off4"), un("not", acc(id("sc"), "load8Off4"))), [
                            lit("bytes_u16_le_at"),
                        ], [
                            if_(andAll(acc(id("sc"), "hasNegOneI32"), acc(id("sc"), "load8Off4"), acc(id("sc"), "load8Off5"), un("not", acc(id("sc"), "load8Off6"))), [
                                if_(acc(id("sc"), "shl8BeforeOff5"), [lit("bytes_u16_be_at")], [lit("bytes_u16_le_at")]),
                            ], [lit("")]),
                        ]),
                    ]),
                ]),
            ], [
                if_(andAll(bin("==", id("r0"), lit(0x7e)), acc(id("sc"), "hasNegOneI64")), [
                    if_(andAll(bin("or", acc(id("sc"), "loadOff4"), acc(id("sc"), "load64Off4")), un("not", acc(id("sc"), "load8Off5"))), [
                        lit("bytes_u32_le_at"),
                    ], [
                        if_(andAll(acc(id("sc"), "load8Off4"), acc(id("sc"), "load8Off5"), acc(id("sc"), "load8Off6"), acc(id("sc"), "load8Off7")), [
                            lit("bytes_u32_be_at"),
                        ], [lit("")]),
                    ]),
                ], [lit("")]),
            ]),
        ]),
    ]),
]);

// Name resolution phases 1..5
const FN_APPLY_CUSTOM_NAMES = fnDef("apply_custom_names", [
    ["customMap", TInt], ["i", TInt], ["total", TInt], ["st", TAssignState],
], TAssignState, [
    if_(bin(">=", id("i"), id("total")), [id("st")], [
        let_("k", TStr, call("intToString", id("i"))),
        let_("st1", TAssignState, if_(call("map_has", id("customMap"), id("k")), [
            call("assign_name", id("st"), id("i"), call("map_get", id("customMap"), id("k"), lit(""))),
        ], [id("st")])),
        call("apply_custom_names", id("customMap"), bin("+", id("i"), lit(1)), id("total"), id("st1")),
    ]),
]);

const FN_APPLY_IMPORT_FUNCS = fnDef("apply_import_funcs", [
    ["imps", TSecImports], ["i", TInt], ["count", TInt], ["fIdx", TInt], ["st", TAssignState],
], TAssignState, [
    if_(bin(">=", id("i"), id("count")), [id("st")], [
        if_(bin("==", call("array_get", acc(id("imps"), "kinds"), id("i")), lit(0)), [
            let_("st1", TAssignState, call("assign_name", id("st"), id("fIdx"), call("array_get", acc(id("imps"), "names"), id("i")))),
            call("apply_import_funcs", id("imps"), bin("+", id("i"), lit(1)), id("count"), bin("+", id("fIdx"), lit(1)), id("st1")),
        ], [
            call("apply_import_funcs", id("imps"), bin("+", id("i"), lit(1)), id("count"), id("fIdx"), id("st")),
        ]),
    ]),
]);

const FN_APPLY_IMPORT_GLOBALS = fnDef("apply_import_globals", [
    ["imps", TSecImports], ["i", TInt], ["count", TInt], ["gIdx", TInt], ["st", TAssignState],
], TAssignState, [
    if_(bin(">=", id("i"), id("count")), [id("st")], [
        if_(bin("==", call("array_get", acc(id("imps"), "kinds"), id("i")), lit(3)), [
            let_("st1", TAssignState, call("assign_name", id("st"), id("gIdx"), call("array_get", acc(id("imps"), "names"), id("i")))),
            call("apply_import_globals", id("imps"), bin("+", id("i"), lit(1)), id("count"), bin("+", id("gIdx"), lit(1)), id("st1")),
        ], [
            call("apply_import_globals", id("imps"), bin("+", id("i"), lit(1)), id("count"), id("gIdx"), id("st")),
        ]),
    ]),
]);

const FN_APPLY_EXPORT_FUNCS = fnDef("apply_export_funcs", [
    ["wasm", TBytes], ["mod", TParsedMod], ["i", TInt], ["count", TInt], ["st", TAssignState],
], TAssignState, [
    if_(bin(">=", id("i"), id("count")), [id("st")], [
        let_("exps", TSecExports, acc(id("mod"), "exports")),
        if_(bin("!=", call("array_get", acc(id("exps"), "kinds"), id("i")), lit(0)), [
            call("apply_export_funcs", id("wasm"), id("mod"), bin("+", id("i"), lit(1)), id("count"), id("st")),
        ], [
            let_("eName", TStr, call("array_get", acc(id("exps"), "names"), id("i"))),
            let_("eIdx", TInt, call("array_get", acc(id("exps"), "idxs"), id("i"))),
            let_("impFC", TInt, acc(acc(id("mod"), "imports"), "funcCount")),
            let_("locIdx", TInt, bin("-", id("eIdx"), id("impFC"))),
            let_("bodies", TSecBodies, acc(id("mod"), "bodies")),
            let_("nBodies", TInt, call("array_length", acc(id("bodies"), "codeStarts"))),
            if_(andAll(bin(">=", id("locIdx"), lit(0)), bin("<", id("locIdx"), id("nBodies"))), [
                let_("cStart", TInt, call("array_get", acc(id("bodies"), "codeStarts"), id("locIdx"))),
                let_("cEnd", TInt, call("array_get", acc(id("bodies"), "codeEnds"), id("locIdx"))),
                let_("lCnt", TInt, call("array_get", acc(id("bodies"), "localCounts"), id("locIdx"))),
                let_("tIdx", TInt, call("array_get", acc(id("mod"), "funcTypes"), id("locIdx"))),
                let_("pCnt", TInt, call("array_get", acc(acc(id("mod"), "types"), "paramCounts"), id("tIdx"))),
                let_("tgtIdx", TInt, call("match_export_trampoline", id("wasm"), id("cStart"), id("cEnd"), id("lCnt"), id("pCnt"))),
                if_(andAll(
                    bin(">=", id("tgtIdx"), id("impFC")),
                    un("not", call("map_has", acc(id("st"), "nameMap"), call("intToString", id("tgtIdx")))),
                ), [
                    let_("st1", TAssignState, call("assign_name", id("st"), id("eIdx"), bin("+", lit("__export_"), id("eName")))),
                    let_("st2", TAssignState, call("assign_name", id("st1"), id("tgtIdx"), id("eName"))),
                    call("apply_export_funcs", id("wasm"), id("mod"), bin("+", id("i"), lit(1)), id("count"), id("st2")),
                ], [
                    let_("st1", TAssignState, call("assign_name", id("st"), id("eIdx"), id("eName"))),
                    call("apply_export_funcs", id("wasm"), id("mod"), bin("+", id("i"), lit(1)), id("count"), id("st1")),
                ]),
            ], [
                let_("st1", TAssignState, call("assign_name", id("st"), id("eIdx"), id("eName"))),
                call("apply_export_funcs", id("wasm"), id("mod"), bin("+", id("i"), lit(1)), id("count"), id("st1")),
            ]),
        ]),
    ]),
]);

const FN_APPLY_EXPORT_GLOBALS = fnDef("apply_export_globals", [
    ["wasm", TBytes], ["mod", TParsedMod], ["i", TInt], ["count", TInt], ["st", TAssignState],
], TAssignState, [
    if_(bin(">=", id("i"), id("count")), [id("st")], [
        let_("exps", TSecExports, acc(id("mod"), "exports")),
        let_("kind", TInt, call("array_get", acc(id("exps"), "kinds"), id("i"))),
        let_("eName", TStr, call("array_get", acc(id("exps"), "names"), id("i"))),
        let_("eIdx", TInt, call("array_get", acc(id("exps"), "idxs"), id("i"))),
        if_(bin("==", id("kind"), lit(3)), [
            let_("st1", TAssignState, call("assign_name", id("st"), id("eIdx"), id("eName"))),
            call("apply_export_globals", id("wasm"), id("mod"), bin("+", id("i"), lit(1)), id("count"), id("st1")),
        ], [
            if_(andAll(bin("==", id("kind"), lit(0)), call("string_startsWith", id("eName"), lit("__get_"))), [
                let_("impFC", TInt, acc(acc(id("mod"), "imports"), "funcCount")),
                let_("locIdx", TInt, bin("-", id("eIdx"), id("impFC"))),
                let_("bodies", TSecBodies, acc(id("mod"), "bodies")),
                let_("nBodies", TInt, call("array_length", acc(id("bodies"), "codeStarts"))),
                if_(andAll(bin(">=", id("locIdx"), lit(0)), bin("<", id("locIdx"), id("nBodies"))), [
                    let_("gIdx", TInt, call(
                        "match_global_getter", id("wasm"),
                        call("array_get", acc(id("bodies"), "codeStarts"), id("locIdx")),
                        call("array_get", acc(id("bodies"), "codeEnds"), id("locIdx")),
                        call("array_get", acc(id("bodies"), "localCounts"), id("locIdx")),
                    )),
                    let_("st1", TAssignState, if_(bin(">=", id("gIdx"), lit(0)), [
                        call("assign_name", id("st"), id("gIdx"), bin("+", lit("__"), call("substring", id("eName"), lit(6), call("string_length", id("eName"))))),
                    ], [id("st")])),
                    call("apply_export_globals", id("wasm"), id("mod"), bin("+", id("i"), lit(1)), id("count"), id("st1")),
                ], [
                    call("apply_export_globals", id("wasm"), id("mod"), bin("+", id("i"), lit(1)), id("count"), id("st")),
                ]),
            ], [
                call("apply_export_globals", id("wasm"), id("mod"), bin("+", id("i"), lit(1)), id("count"), id("st")),
            ]),
        ]),
    ]),
]);

const FN_APPLY_BOUNDS_HELPERS = fnDef("apply_bounds_helpers", [
    ["wasm", TBytes], ["mod", TParsedMod], ["i", TInt], ["nBodies", TInt], ["st", TAssignState],
], TAssignState, [
    if_(bin(">=", id("i"), id("nBodies")), [id("st")], [
        let_("impFC", TInt, acc(acc(id("mod"), "imports"), "funcCount")),
        let_("fnIdx", TInt, bin("+", id("impFC"), id("i"))),
        let_("key", TStr, call("intToString", id("fnIdx"))),
        if_(orAll(call("map_has", acc(id("st"), "nameMap"), id("key")), call("map_has", acc(acc(id("mod"), "elems"), "fnSet"), id("key"))), [
            call("apply_bounds_helpers", id("wasm"), id("mod"), bin("+", id("i"), lit(1)), id("nBodies"), id("st")),
        ], [
            let_("tIdx", TInt, call("array_get", acc(id("mod"), "funcTypes"), id("i"))),
            let_("types", TSecTypes, acc(id("mod"), "types")),
            let_("bodies", TSecBodies, acc(id("mod"), "bodies")),
            let_("hName", TStr, call(
                "match_bounds_helper", id("wasm"),
                call("array_get", acc(id("bodies"), "codeStarts"), id("i")),
                call("array_get", acc(id("bodies"), "codeEnds"), id("i")),
                call("array_get", acc(id("types"), "paramCounts"), id("tIdx")),
                call("array_get", acc(id("types"), "p0s"), id("tIdx")),
                call("array_get", acc(id("types"), "p1s"), id("tIdx")),
                call("array_get", acc(id("types"), "resCounts"), id("tIdx")),
                call("array_get", acc(id("types"), "r0s"), id("tIdx")),
            )),
            let_("st1", TAssignState, if_(bin("!=", id("hName"), lit("")), [
                call("assign_name", id("st"), id("fnIdx"), id("hName")),
            ], [id("st")])),
            call("apply_bounds_helpers", id("wasm"), id("mod"), bin("+", id("i"), lit(1)), id("nBodies"), id("st1")),
        ]),
    ]),
]);

const FN_MATERIALIZE_NAMES = fnDef("materialize_names", [
    ["prefix", TStr], ["i", TInt], ["total", TInt], ["st", TAssignState], ["acc", TArrStr],
], TArrStr, [
    if_(bin(">=", id("i"), id("total")), [id("acc")], [
        let_("k", TStr, call("intToString", id("i"))),
        if_(call("map_has", acc(id("st"), "nameMap"), id("k")), [
            call("materialize_names", id("prefix"), bin("+", id("i"), lit(1)), id("total"), id("st"), call("array_push", id("acc"), call("map_get", acc(id("st"), "nameMap"), id("k"), lit("")))),
        ], [
            let_("st1", TAssignState, call("assign_name", id("st"), id("i"), bin("+", id("prefix"), id("k")))),
            let_("nm", TStr, call("map_get", acc(id("st1"), "nameMap"), id("k"), lit(""))),
            call("materialize_names", id("prefix"), bin("+", id("i"), lit(1)), id("total"), id("st1"), call("array_push", id("acc"), id("nm"))),
        ]),
    ]),
]);

const FN_RESOLVE_NAMES = fnDef("resolve_names", [["wasm", TBytes], ["mod", TParsedMod]], TResolvedNames, [
    let_("impFC", TInt, acc(acc(id("mod"), "imports"), "funcCount")),
    let_("impGC", TInt, acc(acc(id("mod"), "imports"), "globalCount")),
    let_("nBodies", TInt, call("array_length", acc(acc(id("mod"), "bodies"), "codeStarts"))),
    let_("nGlobs", TInt, call("array_length", acc(acc(id("mod"), "globals"), "valTypes"))),
    let_("totalF", TInt, bin("+", id("impFC"), id("nBodies"))),
    let_("totalG", TInt, bin("+", id("impGC"), id("nGlobs"))),
    let_("nImps", TInt, call("array_length", acc(acc(id("mod"), "imports"), "kinds"))),
    let_("nExps", TInt, call("array_length", acc(acc(id("mod"), "exports"), "kinds"))),

    let_("fSt0", TAssignState, recExpr("AssignState", { nameMap: call("map_new"), usedMap: call("map_new") })),
    let_("gSt0", TAssignState, recExpr("AssignState", { nameMap: call("map_new"), usedMap: call("map_new") })),

    // 1. Custom name section
    let_("fSt1", TAssignState, call("apply_custom_names", acc(id("mod"), "customFuncNames"), lit(0), id("totalF"), id("fSt0"))),
    let_("gSt1", TAssignState, call("apply_custom_names", acc(id("mod"), "customGlobalNames"), lit(0), id("totalG"), id("gSt0"))),

    // 2. Imported functions and globals
    let_("fSt2", TAssignState, call("apply_import_funcs", acc(id("mod"), "imports"), lit(0), id("nImps"), lit(0), id("fSt1"))),
    let_("gSt2", TAssignState, call("apply_import_globals", acc(id("mod"), "imports"), lit(0), id("nImps"), lit(0), id("gSt1"))),

    // 3. Exported functions & globals (including trampolines and global getters)
    let_("fSt3", TAssignState, call("apply_export_funcs", id("wasm"), id("mod"), lit(0), id("nExps"), id("fSt2"))),
    let_("gSt3", TAssignState, call("apply_export_globals", id("wasm"), id("mod"), lit(0), id("nExps"), id("gSt2"))),

    // 4a. Detect __string_eq between __alloc and __get_heap_ptr
    let_("fSt4a", TAssignState, if_(andAll(
        bin(">=", id("nBodies"), lit(3)),
        bin("==", call("map_get", acc(id("fSt3"), "nameMap"), call("intToString", id("impFC")), lit("")), lit("__alloc")),
        bin("==", call("map_get", acc(id("fSt3"), "nameMap"), call("intToString", bin("+", id("impFC"), lit(2))), lit("")), lit("__get_heap_ptr")),
        un("not", call("map_has", acc(id("fSt3"), "nameMap"), call("intToString", bin("+", id("impFC"), lit(1))))),
    ), [
        let_("tIdx1", TInt, call("array_get", acc(id("mod"), "funcTypes"), lit(1))),
        let_("types", TSecTypes, acc(id("mod"), "types")),
        if_(andAll(
            bin("==", call("array_get", acc(id("types"), "paramCounts"), id("tIdx1")), lit(2)),
            bin("==", call("array_get", acc(id("types"), "resCounts"), id("tIdx1")), lit(1)),
            bin("==", call("array_get", acc(id("types"), "r0s"), id("tIdx1")), lit(0x7f)),
        ), [
            call("assign_name", id("fSt3"), bin("+", id("impFC"), lit(1)), lit("__string_eq")),
        ], [id("fSt3")]),
    ], [id("fSt3")])),

    // 4b. Detect unnamed Edict bounds helpers
    let_("fSt4", TAssignState, call("apply_bounds_helpers", id("wasm"), id("mod"), lit(0), id("nBodies"), id("fSt4a"))),

    // 5. Materialize dense O(1) lookup arrays
    recExpr("ResolvedNames", {
        funcNames: call("materialize_names", lit("func_"), lit(0), id("totalF"), id("fSt4"), call("empty_str_arr")),
        globalNames: call("materialize_names", lit("global_"), lit(0), id("totalG"), id("gSt3"), call("empty_str_arr")),
    }),
]);

// =============================================================================
// Instruction Disassembler (O(1) table lookup + O(N) TCO COW accumulation)
// =============================================================================

const FN_FUNC_REF = fnDef("func_ref", [["fnIdx", TInt], ["funcNames", TArrStr]], TStr, [
    if_(andAll(bin(">=", id("fnIdx"), lit(0)), bin("<", id("fnIdx"), call("array_length", id("funcNames")))), [
        bin("+", lit("$"), call("array_get", id("funcNames"), id("fnIdx"))),
    ], [call("intToString", id("fnIdx"))]),
]);

const FN_GLOBAL_REF = fnDef("global_ref", [["gIdx", TInt], ["globalNames", TArrStr]], TStr, [
    if_(andAll(bin(">=", id("gIdx"), lit(0)), bin("<", id("gIdx"), call("array_length", id("globalNames")))), [
        bin("+", lit("$"), call("array_get", id("globalNames"), id("gIdx"))),
    ], [call("intToString", id("gIdx"))]),
]);

const FN_READ_BR_TABLE = fnDef("read_br_table", [
    ["wasm", TBytes], ["pos", TInt], ["end", TInt], ["i", TInt], ["count", TInt], ["acc", TStr],
], TStrPosRes, [
    if_(orAll(bin(">", id("i"), id("count")), bin("<", id("pos"), lit(0))), [
        recExpr("StrPosRes", { str: id("acc"), pos: id("pos") }),
    ], [
        let_("rT", TReadI32, call("read_u32", id("wasm"), id("pos"), id("end"))),
        call("read_br_table", id("wasm"), acc(id("rT"), "pos"), id("end"), bin("+", id("i"), lit(1)), id("count"), bin("+", id("acc"), bin("+", lit(" "), call("u32_to_str", acc(id("rT"), "val"))))),
    ]),
]);

const FN_READ_SELECT_TYPES = fnDef("read_select_types", [
    ["wasm", TBytes], ["pos", TInt], ["end", TInt], ["i", TInt], ["count", TInt], ["hexDigits", TArrStr], ["acc", TStr],
], TStrPosRes, [
    if_(orAll(bin(">=", id("i"), id("count")), bin(">=", id("pos"), id("end"))), [
        recExpr("StrPosRes", { str: id("acc"), pos: id("pos") }),
    ], [
        let_("tName", TStr, call("val_type_name", call("bytes_byte_at", id("wasm"), id("pos")), id("hexDigits"))),
        let_("piece", TStr, if_(bin("==", id("i"), lit(0)), [id("tName")], [bin("+", lit(" "), id("tName"))])),
        call("read_select_types", id("wasm"), bin("+", id("pos"), lit(1)), id("end"), bin("+", id("i"), lit(1)), id("count"), id("hexDigits"), bin("+", id("acc"), id("piece"))),
    ]),
]);

const FN_DECODE_FC_OP = fnDef("decode_fc_op", [
    ["wasm", TBytes], ["p1", TInt], ["end", TInt], ["depth", TInt], ["pad", TStr],
], TInstrStep, [
    let_("rSub", TReadI32, call("read_u32", id("wasm"), id("p1"), id("end"))),
    let_("sub", TInt, acc(id("rSub"), "val")),
    let_("p2", TInt, acc(id("rSub"), "pos")),
    match_(id("sub"),
        arm(litPat(0), recExpr("InstrStep", { line: bin("+", id("pad"), lit("i32.trunc_sat_f32_s")), nextPos: id("p2"), nextDepth: id("depth"), done: lit(false) })),
        arm(litPat(1), recExpr("InstrStep", { line: bin("+", id("pad"), lit("i32.trunc_sat_f32_u")), nextPos: id("p2"), nextDepth: id("depth"), done: lit(false) })),
        arm(litPat(2), recExpr("InstrStep", { line: bin("+", id("pad"), lit("i32.trunc_sat_f64_s")), nextPos: id("p2"), nextDepth: id("depth"), done: lit(false) })),
        arm(litPat(3), recExpr("InstrStep", { line: bin("+", id("pad"), lit("i32.trunc_sat_f64_u")), nextPos: id("p2"), nextDepth: id("depth"), done: lit(false) })),
        arm(litPat(4), recExpr("InstrStep", { line: bin("+", id("pad"), lit("i64.trunc_sat_f32_s")), nextPos: id("p2"), nextDepth: id("depth"), done: lit(false) })),
        arm(litPat(5), recExpr("InstrStep", { line: bin("+", id("pad"), lit("i64.trunc_sat_f32_u")), nextPos: id("p2"), nextDepth: id("depth"), done: lit(false) })),
        arm(litPat(6), recExpr("InstrStep", { line: bin("+", id("pad"), lit("i64.trunc_sat_f64_s")), nextPos: id("p2"), nextDepth: id("depth"), done: lit(false) })),
        arm(litPat(7), recExpr("InstrStep", { line: bin("+", id("pad"), lit("i64.trunc_sat_f64_u")), nextPos: id("p2"), nextDepth: id("depth"), done: lit(false) })),
        arm(litPat(8), blk(
            let_("rData", TReadI32, call("read_u32", id("wasm"), id("p2"), id("end"))),
            let_("memIdx", TInt, call("bytes_byte_at", id("wasm"), acc(id("rData"), "pos"))),
            let_("mPart", TStr, if_(bin("!=", id("memIdx"), lit(0)), [bin("+", lit(" "), call("intToString", id("memIdx")))], [lit("")])),
            recExpr("InstrStep", {
                line: cat(id("pad"), lit("memory.init"), id("mPart"), lit(" "), call("u32_to_str", acc(id("rData"), "val"))),
                nextPos: bin("+", acc(id("rData"), "pos"), lit(1)),
                nextDepth: id("depth"),
                done: lit(false),
            }),
        )),
        arm(litPat(9), blk(
            let_("rData", TReadI32, call("read_u32", id("wasm"), id("p2"), id("end"))),
            recExpr("InstrStep", {
                line: cat(id("pad"), lit("data.drop "), call("u32_to_str", acc(id("rData"), "val"))),
                nextPos: acc(id("rData"), "pos"),
                nextDepth: id("depth"),
                done: lit(false),
            }),
        )),
        arm(litPat(10), blk(
            let_("dstM", TInt, call("bytes_byte_at", id("wasm"), id("p2"))),
            let_("srcM", TInt, call("bytes_byte_at", id("wasm"), bin("+", id("p2"), lit(1)))),
            let_("mPart", TStr, if_(orAll(bin("!=", id("dstM"), lit(0)), bin("!=", id("srcM"), lit(0))), [
                cat(lit(" "), call("intToString", id("dstM")), lit(" "), call("intToString", id("srcM"))),
            ], [lit("")])),
            recExpr("InstrStep", {
                line: cat(id("pad"), lit("memory.copy"), id("mPart")),
                nextPos: bin("+", id("p2"), lit(2)),
                nextDepth: id("depth"),
                done: lit(false),
            }),
        )),
        arm(litPat(11), blk(
            let_("memIdx", TInt, call("bytes_byte_at", id("wasm"), id("p2"))),
            let_("mPart", TStr, if_(bin("!=", id("memIdx"), lit(0)), [bin("+", lit(" "), call("intToString", id("memIdx")))], [lit("")])),
            recExpr("InstrStep", {
                line: cat(id("pad"), lit("memory.fill"), id("mPart")),
                nextPos: bin("+", id("p2"), lit(1)),
                nextDepth: id("depth"),
                done: lit(false),
            }),
        )),
        arm(litPat(12), blk(
            let_("rEl", TReadI32, call("read_u32", id("wasm"), id("p2"), id("end"))),
            let_("rTbl", TReadI32, call("read_u32", id("wasm"), acc(id("rEl"), "pos"), id("end"))),
            let_("tPart", TStr, if_(bin("!=", acc(id("rTbl"), "val"), lit(0)), [bin("+", lit(" "), call("u32_to_str", acc(id("rTbl"), "val")))], [lit("")])),
            recExpr("InstrStep", {
                line: cat(id("pad"), lit("table.init"), id("tPart"), lit(" "), call("u32_to_str", acc(id("rEl"), "val"))),
                nextPos: acc(id("rTbl"), "pos"),
                nextDepth: id("depth"),
                done: lit(false),
            }),
        )),
        arm(litPat(13), blk(
            let_("rEl", TReadI32, call("read_u32", id("wasm"), id("p2"), id("end"))),
            recExpr("InstrStep", {
                line: cat(id("pad"), lit("elem.drop "), call("u32_to_str", acc(id("rEl"), "val"))),
                nextPos: acc(id("rEl"), "pos"),
                nextDepth: id("depth"),
                done: lit(false),
            }),
        )),
        arm(litPat(14), blk(
            let_("rDst", TReadI32, call("read_u32", id("wasm"), id("p2"), id("end"))),
            let_("rSrc", TReadI32, call("read_u32", id("wasm"), acc(id("rDst"), "pos"), id("end"))),
            let_("tPart", TStr, if_(orAll(bin("!=", acc(id("rDst"), "val"), lit(0)), bin("!=", acc(id("rSrc"), "val"), lit(0))), [
                cat(lit(" "), call("u32_to_str", acc(id("rDst"), "val")), lit(" "), call("u32_to_str", acc(id("rSrc"), "val"))),
            ], [lit("")])),
            recExpr("InstrStep", {
                line: cat(id("pad"), lit("table.copy"), id("tPart")),
                nextPos: acc(id("rSrc"), "pos"),
                nextDepth: id("depth"),
                done: lit(false),
            }),
        )),
        arm(litPat(15), blk(
            let_("rTbl", TReadI32, call("read_u32", id("wasm"), id("p2"), id("end"))),
            recExpr("InstrStep", { line: cat(id("pad"), lit("table.grow "), call("u32_to_str", acc(id("rTbl"), "val"))), nextPos: acc(id("rTbl"), "pos"), nextDepth: id("depth"), done: lit(false) }),
        )),
        arm(litPat(16), blk(
            let_("rTbl", TReadI32, call("read_u32", id("wasm"), id("p2"), id("end"))),
            recExpr("InstrStep", { line: cat(id("pad"), lit("table.size "), call("u32_to_str", acc(id("rTbl"), "val"))), nextPos: acc(id("rTbl"), "pos"), nextDepth: id("depth"), done: lit(false) }),
        )),
        arm(litPat(17), blk(
            let_("rTbl", TReadI32, call("read_u32", id("wasm"), id("p2"), id("end"))),
            recExpr("InstrStep", { line: cat(id("pad"), lit("table.fill "), call("u32_to_str", acc(id("rTbl"), "val"))), nextPos: acc(id("rTbl"), "pos"), nextDepth: id("depth"), done: lit(false) }),
        )),
        arm(wildPat(), recExpr("InstrStep", {
            line: cat(id("pad"), lit(";; unknown_opcode 0xfc "), call("u32_to_str", id("sub"))),
            nextPos: id("p2"),
            nextDepth: id("depth"),
            done: lit(false),
        })),
    ),
]);

const FN_DECODE_ONE_INSTR = fnDef("decode_one_instr", [
    ["wasm", TBytes], ["pos", TInt], ["end", TInt], ["depth", TInt], ["baseIndent", TInt],
    ["names", TResolvedNames], ["tbl", TTables],
], TInstrStep, [
    let_("op", TInt, call("bytes_byte_at", id("wasm"), id("pos"))),
    let_("p1", TInt, bin("+", id("pos"), lit(1))),
    let_("indents", TArrStr, acc(id("tbl"), "indents")),

    // Fast path 1: 0x45..0xc4 (128 simple numeric/comparison/conversion/sign-ext ops via O(1) array lookup)
    if_(andAll(bin(">=", id("op"), lit(0x45)), bin("<=", id("op"), lit(0xc4))), [
        let_("pad", TStr, call("indent_str", bin("+", id("baseIndent"), id("depth")), id("indents"))),
        recExpr("InstrStep", {
            line: bin("+", id("pad"), call("array_get", acc(id("tbl"), "simpleOps"), bin("-", id("op"), lit(0x45)))),
            nextPos: id("p1"),
            nextDepth: id("depth"),
            done: lit(false),
        }),
    ], [
        // Fast path 2: 0x20..0x22 (local.get / local.set / local.tee)
        if_(andAll(bin(">=", id("op"), lit(0x20)), bin("<=", id("op"), lit(0x22))), [
            let_("rIdx", TReadI32, call("read_u32", id("wasm"), id("p1"), id("end"))),
            let_("pad", TStr, call("indent_str", bin("+", id("baseIndent"), id("depth")), id("indents"))),
            let_("kw", TStr, if_(bin("==", id("op"), lit(0x20)), [lit("local.get ")], [
                if_(bin("==", id("op"), lit(0x21)), [lit("local.set ")], [lit("local.tee ")]),
            ])),
            recExpr("InstrStep", {
                line: cat(id("pad"), id("kw"), call("u32_to_str", acc(id("rIdx"), "val"))),
                nextPos: acc(id("rIdx"), "pos"),
                nextDepth: id("depth"),
                done: lit(false),
            }),
        ], [
            // Fast path 3: 0x41 (i32.const)
            if_(bin("==", id("op"), lit(0x41)), [
                let_("rV", TReadI32, call("read_i32", id("wasm"), id("p1"), id("end"))),
                let_("pad", TStr, call("indent_str", bin("+", id("baseIndent"), id("depth")), id("indents"))),
                recExpr("InstrStep", {
                    line: cat(id("pad"), lit("i32.const "), call("intToString", acc(id("rV"), "val"))),
                    nextPos: acc(id("rV"), "pos"),
                    nextDepth: id("depth"),
                    done: lit(false),
                }),
            ], [
                // Fast path 4: 0x28..0x3e (23 memory load/store ops via O(1) array lookup)
                if_(andAll(bin(">=", id("op"), lit(0x28)), bin("<=", id("op"), lit(0x3e))), [
                    let_("idx", TInt, bin("-", id("op"), lit(0x28))),
                    let_("rAl", TReadI32, call("read_u32", id("wasm"), id("p1"), id("end"))),
                    let_("rOff", TReadI32, call("read_u32", id("wasm"), acc(id("rAl"), "pos"), id("end"))),
                    let_("al", TInt, acc(id("rAl"), "val")),
                    let_("off", TInt, acc(id("rOff"), "val")),
                    let_("natAl", TInt, call("array_get", acc(id("tbl"), "memAligns"), id("idx"))),
                    let_("pad", TStr, call("indent_str", bin("+", id("baseIndent"), id("depth")), id("indents"))),
                    let_("offS", TStr, if_(bin("!=", id("off"), lit(0)), [bin("+", lit(" offset="), call("u32_to_str", id("off")))], [lit("")])),
                    let_("alS", TStr, if_(bin("!=", id("al"), id("natAl")), [bin("+", lit(" align="), call("u32_to_str", call("bit_shl", lit(1), id("al"))))], [lit("")])),
                    recExpr("InstrStep", {
                        line: cat(id("pad"), call("array_get", acc(id("tbl"), "memNames"), id("idx")), id("offS"), id("alS")),
                        nextPos: acc(id("rOff"), "pos"),
                        nextDepth: id("depth"),
                        done: lit(false),
                    }),
                ], [
                    // Control flow, calls, globals, constants, refs, 0xfc
                    let_("pad", TStr, call("indent_str", bin("+", id("baseIndent"), id("depth")), id("indents"))),
                    match_(id("op"),
                        arm(litPat(0x0b), if_(bin("==", id("depth"), lit(0)), [
                            recExpr("InstrStep", { line: lit(""), nextPos: id("p1"), nextDepth: lit(0), done: lit(true) }),
                        ], [
                            let_("d1", TInt, bin("-", id("depth"), lit(1))),
                            recExpr("InstrStep", {
                                line: bin("+", call("indent_str", bin("+", id("baseIndent"), id("d1")), id("indents")), lit("end")),
                                nextPos: id("p1"),
                                nextDepth: id("d1"),
                                done: lit(false),
                            }),
                        ])),
                        arm(litPat(0x05), blk(
                            let_("d1", TInt, if_(bin(">", id("depth"), lit(0)), [bin("-", id("depth"), lit(1))], [lit(0)])),
                            recExpr("InstrStep", {
                                line: bin("+", call("indent_str", bin("+", id("baseIndent"), id("d1")), id("indents")), lit("else")),
                                nextPos: id("p1"),
                                nextDepth: id("depth"),
                                done: lit(false),
                            }),
                        )),
                        arm(litPat(0x02), blk(
                            let_("rBt", TReadI32, call("read_i32", id("wasm"), id("p1"), id("end"))),
                            recExpr("InstrStep", {
                                line: cat(id("pad"), lit("block"), call("format_block_type", acc(id("rBt"), "val"))),
                                nextPos: acc(id("rBt"), "pos"),
                                nextDepth: bin("+", id("depth"), lit(1)),
                                done: lit(false),
                            }),
                        )),
                        arm(litPat(0x03), blk(
                            let_("rBt", TReadI32, call("read_i32", id("wasm"), id("p1"), id("end"))),
                            recExpr("InstrStep", {
                                line: cat(id("pad"), lit("loop"), call("format_block_type", acc(id("rBt"), "val"))),
                                nextPos: acc(id("rBt"), "pos"),
                                nextDepth: bin("+", id("depth"), lit(1)),
                                done: lit(false),
                            }),
                        )),
                        arm(litPat(0x04), blk(
                            let_("rBt", TReadI32, call("read_i32", id("wasm"), id("p1"), id("end"))),
                            recExpr("InstrStep", {
                                line: cat(id("pad"), lit("if"), call("format_block_type", acc(id("rBt"), "val"))),
                                nextPos: acc(id("rBt"), "pos"),
                                nextDepth: bin("+", id("depth"), lit(1)),
                                done: lit(false),
                            }),
                        )),
                        arm(litPat(0x00), recExpr("InstrStep", { line: bin("+", id("pad"), lit("unreachable")), nextPos: id("p1"), nextDepth: id("depth"), done: lit(false) })),
                        arm(litPat(0x01), recExpr("InstrStep", { line: bin("+", id("pad"), lit("nop")), nextPos: id("p1"), nextDepth: id("depth"), done: lit(false) })),
                        arm(litPat(0x0c), blk(
                            let_("rD", TReadI32, call("read_u32", id("wasm"), id("p1"), id("end"))),
                            recExpr("InstrStep", { line: cat(id("pad"), lit("br "), call("u32_to_str", acc(id("rD"), "val"))), nextPos: acc(id("rD"), "pos"), nextDepth: id("depth"), done: lit(false) }),
                        )),
                        arm(litPat(0x0d), blk(
                            let_("rD", TReadI32, call("read_u32", id("wasm"), id("p1"), id("end"))),
                            recExpr("InstrStep", { line: cat(id("pad"), lit("br_if "), call("u32_to_str", acc(id("rD"), "val"))), nextPos: acc(id("rD"), "pos"), nextDepth: id("depth"), done: lit(false) }),
                        )),
                        arm(litPat(0x0e), blk(
                            let_("rCnt", TReadI32, call("read_u32", id("wasm"), id("p1"), id("end"))),
                            let_("btRes", TStrPosRes, call("read_br_table", id("wasm"), acc(id("rCnt"), "pos"), id("end"), lit(0), acc(id("rCnt"), "val"), lit(""))),
                            recExpr("InstrStep", { line: cat(id("pad"), lit("br_table"), acc(id("btRes"), "str")), nextPos: acc(id("btRes"), "pos"), nextDepth: id("depth"), done: lit(false) }),
                        )),
                        arm(litPat(0x0f), recExpr("InstrStep", { line: bin("+", id("pad"), lit("return")), nextPos: id("p1"), nextDepth: id("depth"), done: lit(false) })),
                        arm(litPat(0x10), blk(
                            let_("rFn", TReadI32, call("read_u32", id("wasm"), id("p1"), id("end"))),
                            recExpr("InstrStep", {
                                line: cat(id("pad"), lit("call "), call("func_ref", acc(id("rFn"), "val"), acc(id("names"), "funcNames"))),
                                nextPos: acc(id("rFn"), "pos"),
                                nextDepth: id("depth"),
                                done: lit(false),
                            }),
                        )),
                        arm(litPat(0x11), blk(
                            let_("rT", TReadI32, call("read_u32", id("wasm"), id("p1"), id("end"))),
                            let_("rTbl", TReadI32, call("read_u32", id("wasm"), acc(id("rT"), "pos"), id("end"))),
                            let_("tblS", TStr, if_(bin("!=", acc(id("rTbl"), "val"), lit(0)), [bin("+", lit(" "), call("u32_to_str", acc(id("rTbl"), "val")))], [lit("")])),
                            recExpr("InstrStep", {
                                line: cat(id("pad"), lit("call_indirect"), id("tblS"), lit(" (type "), call("u32_to_str", acc(id("rT"), "val")), lit(")")),
                                nextPos: acc(id("rTbl"), "pos"),
                                nextDepth: id("depth"),
                                done: lit(false),
                            }),
                        )),
                        arm(litPat(0x1a), recExpr("InstrStep", { line: bin("+", id("pad"), lit("drop")), nextPos: id("p1"), nextDepth: id("depth"), done: lit(false) })),
                        arm(litPat(0x1b), recExpr("InstrStep", { line: bin("+", id("pad"), lit("select")), nextPos: id("p1"), nextDepth: id("depth"), done: lit(false) })),
                        arm(litPat(0x1c), blk(
                            let_("rCnt", TReadI32, call("read_u32", id("wasm"), id("p1"), id("end"))),
                            let_("tsRes", TStrPosRes, call("read_select_types", id("wasm"), acc(id("rCnt"), "pos"), id("end"), lit(0), acc(id("rCnt"), "val"), acc(id("tbl"), "hexDigits"), lit(""))),
                            recExpr("InstrStep", {
                                line: cat(id("pad"), lit("select (result "), acc(id("tsRes"), "str"), lit(")")),
                                nextPos: acc(id("tsRes"), "pos"),
                                nextDepth: id("depth"),
                                done: lit(false),
                            }),
                        )),
                        arm(litPat(0x23), blk(
                            let_("rG", TReadI32, call("read_u32", id("wasm"), id("p1"), id("end"))),
                            recExpr("InstrStep", {
                                line: cat(id("pad"), lit("global.get "), call("global_ref", acc(id("rG"), "val"), acc(id("names"), "globalNames"))),
                                nextPos: acc(id("rG"), "pos"),
                                nextDepth: id("depth"),
                                done: lit(false),
                            }),
                        )),
                        arm(litPat(0x24), blk(
                            let_("rG", TReadI32, call("read_u32", id("wasm"), id("p1"), id("end"))),
                            recExpr("InstrStep", {
                                line: cat(id("pad"), lit("global.set "), call("global_ref", acc(id("rG"), "val"), acc(id("names"), "globalNames"))),
                                nextPos: acc(id("rG"), "pos"),
                                nextDepth: id("depth"),
                                done: lit(false),
                            }),
                        )),
                        arm(litPat(0x25), blk(
                            let_("rT", TReadI32, call("read_u32", id("wasm"), id("p1"), id("end"))),
                            recExpr("InstrStep", { line: cat(id("pad"), lit("table.get "), call("u32_to_str", acc(id("rT"), "val"))), nextPos: acc(id("rT"), "pos"), nextDepth: id("depth"), done: lit(false) }),
                        )),
                        arm(litPat(0x26), blk(
                            let_("rT", TReadI32, call("read_u32", id("wasm"), id("p1"), id("end"))),
                            recExpr("InstrStep", { line: cat(id("pad"), lit("table.set "), call("u32_to_str", acc(id("rT"), "val"))), nextPos: acc(id("rT"), "pos"), nextDepth: id("depth"), done: lit(false) }),
                        )),
                        arm(litPat(0x3f), blk(
                            let_("mIdx", TInt, call("bytes_byte_at", id("wasm"), id("p1"))),
                            let_("mS", TStr, if_(bin("!=", id("mIdx"), lit(0)), [bin("+", lit(" "), call("intToString", id("mIdx")))], [lit("")])),
                            recExpr("InstrStep", { line: cat(id("pad"), lit("memory.size"), id("mS")), nextPos: bin("+", id("p1"), lit(1)), nextDepth: id("depth"), done: lit(false) }),
                        )),
                        arm(litPat(0x40), blk(
                            let_("mIdx", TInt, call("bytes_byte_at", id("wasm"), id("p1"))),
                            let_("mS", TStr, if_(bin("!=", id("mIdx"), lit(0)), [bin("+", lit(" "), call("intToString", id("mIdx")))], [lit("")])),
                            recExpr("InstrStep", { line: cat(id("pad"), lit("memory.grow"), id("mS")), nextPos: bin("+", id("p1"), lit(1)), nextDepth: id("depth"), done: lit(false) }),
                        )),
                        arm(litPat(0x42), blk(
                            let_("rV", TReadI64, call("read_i64", id("wasm"), id("p1"), id("end"))),
                            recExpr("InstrStep", { line: cat(id("pad"), lit("i64.const "), call("int64ToString", acc(id("rV"), "val"))), nextPos: acc(id("rV"), "pos"), nextDepth: id("depth"), done: lit(false) }),
                        )),
                        arm(litPat(0x43), recExpr("InstrStep", {
                            line: cat(id("pad"), lit("f32.const "), call("format_f32_at", id("wasm"), id("p1"))),
                            nextPos: bin("+", id("p1"), lit(4)),
                            nextDepth: id("depth"),
                            done: lit(false),
                        })),
                        arm(litPat(0x44), recExpr("InstrStep", {
                            line: cat(id("pad"), lit("f64.const "), call("format_f64_at", id("wasm"), id("p1"))),
                            nextPos: bin("+", id("p1"), lit(8)),
                            nextDepth: id("depth"),
                            done: lit(false),
                        })),
                        arm(litPat(0xd0), blk(
                            let_("rt", TInt, call("bytes_byte_at", id("wasm"), id("p1"))),
                            let_("rtS", TStr, if_(bin("==", id("rt"), lit(0x70)), [lit("func")], [
                                if_(bin("==", id("rt"), lit(0x6f)), [lit("extern")], [call("val_type_name", id("rt"), acc(id("tbl"), "hexDigits"))]),
                            ])),
                            recExpr("InstrStep", { line: cat(id("pad"), lit("ref.null "), id("rtS")), nextPos: bin("+", id("p1"), lit(1)), nextDepth: id("depth"), done: lit(false) }),
                        )),
                        arm(litPat(0xd1), recExpr("InstrStep", { line: bin("+", id("pad"), lit("ref.is_null")), nextPos: id("p1"), nextDepth: id("depth"), done: lit(false) })),
                        arm(litPat(0xd2), blk(
                            let_("rFn", TReadI32, call("read_u32", id("wasm"), id("p1"), id("end"))),
                            recExpr("InstrStep", {
                                line: cat(id("pad"), lit("ref.func "), call("func_ref", acc(id("rFn"), "val"), acc(id("names"), "funcNames"))),
                                nextPos: acc(id("rFn"), "pos"),
                                nextDepth: id("depth"),
                                done: lit(false),
                            }),
                        )),
                        arm(litPat(0xfc), call("decode_fc_op", id("wasm"), id("p1"), id("end"), id("depth"), id("pad"))),
                        arm(wildPat(), recExpr("InstrStep", {
                            line: cat(id("pad"), lit(";; unknown_opcode 0x"), call("hex_byte", id("op"), acc(id("tbl"), "hexDigits"))),
                            nextPos: id("p1"),
                            nextDepth: id("depth"),
                            done: lit(false),
                        })),
                    ),
                ]),
            ]),
        ]),
    ]),
]);

// Hot TCO COW instruction loop (single tail call with acc + chunk -> __string_concat_cow!)
const FN_DISASM_BODY_LOOP = fnDef("disasm_body_loop", [
    ["wasm", TBytes], ["pos", TInt], ["end", TInt], ["depth", TInt],
    ["names", TResolvedNames], ["tbl", TTables], ["acc", TStr],
], TStr, [
    if_(orAll(bin(">=", id("pos"), id("end")), bin("<", id("pos"), lit(0))), [
        id("acc"),
    ], [
        let_("step", TInstrStep, call("decode_one_instr", id("wasm"), id("pos"), id("end"), id("depth"), lit(2), id("names"), id("tbl"))),
        if_(acc(id("step"), "done"), [
            id("acc"),
        ], [
            call(
                "disasm_body_loop",
                id("wasm"),
                acc(id("step"), "nextPos"),
                id("end"),
                acc(id("step"), "nextDepth"),
                id("names"),
                id("tbl"),
                bin("+", id("acc"), bin("+", acc(id("step"), "line"), lit("\n"))),
            ),
        ]),
    ]),
]);

const FN_DISASM_CONST_LOOP = fnDef("disasm_const_loop", [
    ["wasm", TBytes], ["pos", TInt], ["end", TInt], ["count", TInt],
    ["names", TResolvedNames], ["tbl", TTables], ["acc", TStr],
], TStr, [
    if_(orAll(bin(">=", id("pos"), id("end")), bin("<", id("pos"), lit(0))), [
        id("acc"),
    ], [
        let_("step", TInstrStep, call("decode_one_instr", id("wasm"), id("pos"), id("end"), lit(0), lit(0), id("names"), id("tbl"))),
        if_(acc(id("step"), "done"), [
            id("acc"),
        ], [
            let_("chunk", TStr, if_(bin("==", id("count"), lit(0)), [
                cat(lit("("), acc(id("step"), "line"), lit(")")),
            ], [
                cat(lit(" ("), acc(id("step"), "line"), lit(")")),
            ])),
            call(
                "disasm_const_loop",
                id("wasm"),
                acc(id("step"), "nextPos"),
                id("end"),
                bin("+", id("count"), lit(1)),
                id("names"),
                id("tbl"),
                bin("+", id("acc"), id("chunk")),
            ),
        ]),
    ]),
]);

// =============================================================================
// WAT Section Emitters (all TCO COW loops!)
// =============================================================================

const FN_EMIT_TYPES = fnDef("emit_types", [
    ["sigs", TArrStr], ["i", TInt], ["len", TInt], ["acc", TStr],
], TStr, [
    if_(bin(">=", id("i"), id("len")), [id("acc")], [
        let_("sig", TStr, call("array_get", id("sigs"), id("i"))),
        let_("sigPart", TStr, if_(bin("!=", id("sig"), lit("")), [bin("+", lit(" "), id("sig"))], [lit("")])),
        let_("line", TStr, cat(lit("  (type (;"), call("intToString", id("i")), lit(";) (func"), id("sigPart"), lit("))\n"))),
        call("emit_types", id("sigs"), bin("+", id("i"), lit(1)), id("len"), bin("+", id("acc"), id("line"))),
    ]),
]);

const FN_EMIT_IMPORTS = fnDef("emit_imports", [
    ["mod", TParsedMod], ["names", TResolvedNames], ["hexDigits", TArrStr],
    ["i", TInt], ["len", TInt], ["fIdx", TInt], ["gIdx", TInt], ["acc", TStr],
], TStr, [
    if_(bin(">=", id("i"), id("len")), [id("acc")], [
        let_("imps", TSecImports, acc(id("mod"), "imports")),
        let_("mStr", TStr, call("escape_wat_str", call("array_get", acc(id("imps"), "mods"), id("i")), id("hexDigits"))),
        let_("nStr", TStr, call("escape_wat_str", call("array_get", acc(id("imps"), "names"), id("i")), id("hexDigits"))),
        let_("kind", TInt, call("array_get", acc(id("imps"), "kinds"), id("i"))),
        let_("tIdx", TInt, call("array_get", acc(id("imps"), "typeIdxs"), id("i"))),
        let_("extra", TStr, call("array_get", acc(id("imps"), "extras"), id("i"))),
        let_("nextF", TInt, if_(bin("==", id("kind"), lit(0)), [bin("+", id("fIdx"), lit(1))], [id("fIdx")])),
        let_("nextG", TInt, if_(bin("==", id("kind"), lit(3)), [bin("+", id("gIdx"), lit(1))], [id("gIdx")])),
        let_("desc", TStr, match_(id("kind"),
            arm(litPat(0), blk(
                let_("fnName", TStr, call("array_get", acc(id("names"), "funcNames"), id("fIdx"))),
                let_("sig", TStr, call("array_get", acc(acc(id("mod"), "types"), "sigs"), id("tIdx"))),
                let_("sigPart", TStr, if_(bin("!=", id("sig"), lit("")), [bin("+", lit(" "), id("sig"))], [lit("")])),
                cat(lit("(func $"), id("fnName"), id("sigPart"), lit(")")),
            )),
            arm(litPat(1), cat(lit("(table "), id("extra"), lit(" "), call("val_type_name", id("tIdx"), id("hexDigits")), lit(")"))),
            arm(litPat(2), cat(lit("(memory "), id("extra"), lit(")"))),
            arm(litPat(3), cat(lit("(global $"), call("array_get", acc(id("names"), "globalNames"), id("gIdx")), lit(" "), id("extra"), lit(")"))),
            arm(wildPat(), lit("")),
        )),
        let_("line", TStr, cat(lit('  (import "'), id("mStr"), lit('" "'), id("nStr"), lit('" '), id("desc"), lit(")\n"))),
        call("emit_imports", id("mod"), id("names"), id("hexDigits"), bin("+", id("i"), lit(1)), id("len"), id("nextF"), id("nextG"), bin("+", id("acc"), id("line"))),
    ]),
]);

const FN_EMIT_STR_LINES = fnDef("emit_str_lines", [
    ["arr", TArrStr], ["i", TInt], ["len", TInt], ["acc", TStr],
], TStr, [
    if_(bin(">=", id("i"), id("len")), [id("acc")], [
        call("emit_str_lines", id("arr"), bin("+", id("i"), lit(1)), id("len"), bin("+", id("acc"), bin("+", call("array_get", id("arr"), id("i")), lit("\n")))),
    ]),
]);

const FN_EMIT_GLOBALS = fnDef("emit_globals", [
    ["wasm", TBytes], ["mod", TParsedMod], ["names", TResolvedNames], ["tbl", TTables],
    ["i", TInt], ["len", TInt], ["acc", TStr],
], TStr, [
    if_(bin(">=", id("i"), id("len")), [id("acc")], [
        let_("globs", TSecGlobals, acc(id("mod"), "globals")),
        let_("gIdx", TInt, bin("+", acc(acc(id("mod"), "imports"), "globalCount"), id("i"))),
        let_("gName", TStr, call("array_get", acc(id("names"), "globalNames"), id("gIdx"))),
        let_("vtS", TStr, call("val_type_name", call("array_get", acc(id("globs"), "valTypes"), id("i")), acc(id("tbl"), "hexDigits"))),
        let_("gType", TStr, if_(bin("==", call("array_get", acc(id("globs"), "muts"), id("i")), lit(1)), [
            cat(lit("(mut "), id("vtS"), lit(")")),
        ], [id("vtS")])),
        let_("initS", TStr, call(
            "disasm_const_loop", id("wasm"),
            call("array_get", acc(id("globs"), "initStarts"), id("i")),
            call("array_get", acc(id("globs"), "initEnds"), id("i")),
            lit(0), id("names"), id("tbl"), lit(""),
        )),
        let_("line", TStr, cat(lit("  (global $"), id("gName"), lit(" "), id("gType"), lit(" "), id("initS"), lit(")\n"))),
        call("emit_globals", id("wasm"), id("mod"), id("names"), id("tbl"), bin("+", id("i"), lit(1)), id("len"), bin("+", id("acc"), id("line"))),
    ]),
]);

const FN_EMIT_EXPORTS = fnDef("emit_exports", [
    ["exps", TSecExports], ["names", TResolvedNames], ["hexDigits", TArrStr],
    ["i", TInt], ["len", TInt], ["acc", TStr],
], TStr, [
    if_(bin(">=", id("i"), id("len")), [id("acc")], [
        let_("nStr", TStr, call("escape_wat_str", call("array_get", acc(id("exps"), "names"), id("i")), id("hexDigits"))),
        let_("kind", TInt, call("array_get", acc(id("exps"), "kinds"), id("i"))),
        let_("idx", TInt, call("array_get", acc(id("exps"), "idxs"), id("i"))),
        let_("desc", TStr, match_(id("kind"),
            arm(litPat(0), cat(lit("(func "), call("func_ref", id("idx"), acc(id("names"), "funcNames")), lit(")"))),
            arm(litPat(1), cat(lit("(table "), call("intToString", id("idx")), lit(")"))),
            arm(litPat(2), cat(lit("(memory "), call("intToString", id("idx")), lit(")"))),
            arm(litPat(3), cat(lit("(global "), call("global_ref", id("idx"), acc(id("names"), "globalNames")), lit(")"))),
            arm(wildPat(), lit("")),
        )),
        let_("line", TStr, cat(lit('  (export "'), id("nStr"), lit('" '), id("desc"), lit(")\n"))),
        call("emit_exports", id("exps"), id("names"), id("hexDigits"), bin("+", id("i"), lit(1)), id("len"), bin("+", id("acc"), id("line"))),
    ]),
]);

const FN_FORMAT_ELEM_REFS = fnDef("format_elem_refs", [
    ["funcs", TArrInt], ["funcNames", TArrStr], ["i", TInt], ["end", TInt], ["acc", TStr],
], TStr, [
    if_(bin(">=", id("i"), id("end")), [id("acc")], [
        let_("refS", TStr, call("func_ref", call("array_get", id("funcs"), id("i")), id("funcNames"))),
        call("format_elem_refs", id("funcs"), id("funcNames"), bin("+", id("i"), lit(1)), id("end"), bin("+", id("acc"), bin("+", lit(" "), id("refS")))),
    ]),
]);

const FN_EMIT_ELEMS = fnDef("emit_elems", [
    ["wasm", TBytes], ["elems", TSecElems], ["names", TResolvedNames], ["tbl", TTables],
    ["i", TInt], ["len", TInt], ["acc", TStr],
], TStr, [
    if_(bin(">=", id("i"), id("len")), [id("acc")], [
        let_("fStart", TInt, call("array_get", acc(id("elems"), "fnStarts"), id("i"))),
        let_("fCnt", TInt, call("array_get", acc(id("elems"), "fnCounts"), id("i"))),
        let_("refs", TStr, call("format_elem_refs", acc(id("elems"), "funcs"), acc(id("names"), "funcNames"), id("fStart"), bin("+", id("fStart"), id("fCnt")), lit(""))),
        let_("line", TStr, if_(bin("==", call("array_get", acc(id("elems"), "modes"), id("i")), lit(0)), [
            let_("offS", TStr, call(
                "disasm_const_loop", id("wasm"),
                call("array_get", acc(id("elems"), "offStarts"), id("i")),
                call("array_get", acc(id("elems"), "offEnds"), id("i")),
                lit(0), id("names"), id("tbl"), lit(""),
            )),
            let_("tIdx", TInt, call("array_get", acc(id("elems"), "tableIdxs"), id("i"))),
            let_("tblS", TStr, if_(bin("!=", id("tIdx"), lit(0)), [cat(lit("(table "), call("intToString", id("tIdx")), lit(") "))], [lit("")])),
            cat(lit("  (elem "), id("tblS"), id("offS"), lit(" func"), id("refs"), lit(")\n")),
        ], [
            cat(lit("  (elem func"), id("refs"), lit(")\n")),
        ])),
        call("emit_elems", id("wasm"), id("elems"), id("names"), id("tbl"), bin("+", id("i"), lit(1)), id("len"), bin("+", id("acc"), id("line"))),
    ]),
]);

const FN_EMIT_FUNCS = fnDef("emit_funcs", [
    ["wasm", TBytes], ["mod", TParsedMod], ["names", TResolvedNames], ["tbl", TTables],
    ["i", TInt], ["len", TInt], ["acc", TStr],
], TStr, [
    if_(bin(">=", id("i"), id("len")), [id("acc")], [
        let_("fnIdx", TInt, bin("+", acc(acc(id("mod"), "imports"), "funcCount"), id("i"))),
        let_("fnName", TStr, call("array_get", acc(id("names"), "funcNames"), id("fnIdx"))),
        let_("tIdx", TInt, call("array_get", acc(id("mod"), "funcTypes"), id("i"))),
        let_("sig", TStr, call("array_get", acc(acc(id("mod"), "types"), "sigs"), id("tIdx"))),
        let_("sigPart", TStr, if_(bin("!=", id("sig"), lit("")), [bin("+", lit(" "), id("sig"))], [lit("")])),
        let_("bodies", TSecBodies, acc(id("mod"), "bodies")),
        let_("locStr", TStr, call("array_get", acc(id("bodies"), "localsStrs"), id("i"))),
        let_("locLine", TStr, if_(bin("!=", id("locStr"), lit("")), [cat(lit("    (local "), id("locStr"), lit(")\n"))], [lit("")])),
        let_("bodyRaw", TStr, call(
            "disasm_body_loop", id("wasm"),
            call("array_get", acc(id("bodies"), "codeStarts"), id("i")),
            call("array_get", acc(id("bodies"), "codeEnds"), id("i")),
            lit(0), id("names"), id("tbl"), lit(""),
        )),
        let_("bodyWat", TStr, if_(bin("==", id("bodyRaw"), lit("")), [lit("    nop\n")], [id("bodyRaw")])),
        let_("fnBlock", TStr, cat(lit("  (func $"), id("fnName"), id("sigPart"), lit("\n"), id("locLine"), id("bodyWat"), lit("  )\n"))),
        call("emit_funcs", id("wasm"), id("mod"), id("names"), id("tbl"), bin("+", id("i"), lit(1)), id("len"), bin("+", id("acc"), id("fnBlock"))),
    ]),
]);

const FN_EMIT_DATA = fnDef("emit_data", [
    ["wasm", TBytes], ["dataSegs", TSecData], ["names", TResolvedNames], ["tbl", TTables],
    ["i", TInt], ["len", TInt], ["acc", TStr],
], TStr, [
    if_(bin(">=", id("i"), id("len")), [id("acc")], [
        let_("litBytes", TStr, call(
            "escape_wat_bytes_loop", id("wasm"),
            call("array_get", acc(id("dataSegs"), "starts"), id("i")),
            call("array_get", acc(id("dataSegs"), "ends"), id("i")),
            acc(id("tbl"), "hexDigits"), lit(""),
        )),
        let_("line", TStr, if_(bin("==", call("array_get", acc(id("dataSegs"), "modes"), id("i")), lit(0)), [
            let_("offS", TStr, call(
                "disasm_const_loop", id("wasm"),
                call("array_get", acc(id("dataSegs"), "offStarts"), id("i")),
                call("array_get", acc(id("dataSegs"), "offEnds"), id("i")),
                lit(0), id("names"), id("tbl"), lit(""),
            )),
            let_("mIdx", TInt, call("array_get", acc(id("dataSegs"), "memIdxs"), id("i"))),
            let_("memS", TStr, if_(bin("!=", id("mIdx"), lit(0)), [cat(lit("(memory "), call("intToString", id("mIdx")), lit(") "))], [lit("")])),
            cat(lit("  (data "), id("memS"), id("offS"), lit(' "'), id("litBytes"), lit('")\n')),
        ], [
            cat(lit('  (data "'), id("litBytes"), lit('")\n')),
        ])),
        call("emit_data", id("wasm"), id("dataSegs"), id("names"), id("tbl"), bin("+", id("i"), lit(1)), id("len"), bin("+", id("acc"), id("line"))),
    ]),
]);

// =============================================================================
// Public Export: disassemble_wasm(wasm: Bytes) -> String
// =============================================================================

const FN_DISASSEMBLE_WASM = fnDef("disassemble_wasm", [["wasm", TBytes]], TStr, [
    let_("len", TInt, call("bytes_length", id("wasm"))),
    if_(bin("<", id("len"), lit(8)), [
        lit(";; error: wasm_disassemble: binary too short"),
    ], [
        let_("magicOk", TBool, andAll(
            bin("==", call("bytes_byte_at", id("wasm"), lit(0)), lit(0x00)),
            bin("==", call("bytes_byte_at", id("wasm"), lit(1)), lit(0x61)),
            bin("==", call("bytes_byte_at", id("wasm"), lit(2)), lit(0x73)),
            bin("==", call("bytes_byte_at", id("wasm"), lit(3)), lit(0x6d)),
        )),
        if_(un("not", id("magicOk")), [
            lit(";; error: wasm_disassemble: invalid WASM magic header"),
        ], [
            let_("verOk", TBool, andAll(
                bin("==", call("bytes_byte_at", id("wasm"), lit(4)), lit(1)),
                bin("==", call("bytes_byte_at", id("wasm"), lit(5)), lit(0)),
                bin("==", call("bytes_byte_at", id("wasm"), lit(6)), lit(0)),
                bin("==", call("bytes_byte_at", id("wasm"), lit(7)), lit(0)),
            )),
            if_(un("not", id("verOk")), [
                lit(";; error: wasm_disassemble: unsupported WASM binary version"),
            ], [
                let_("tbl", TTables, call("make_tables")),
                let_("hexDigits", TArrStr, acc(id("tbl"), "hexDigits")),
                let_("mod", TParsedMod, call("parse_sections", id("wasm"), lit(8), id("len"), call("empty_mod"), id("hexDigits"))),
                if_(bin("!=", acc(id("mod"), "err"), lit("")), [
                    bin("+", lit(";; error: "), acc(id("mod"), "err")),
                ], [
                    let_("names", TResolvedNames, call("resolve_names", id("wasm"), id("mod"))),
                    let_("s0", TStr, lit("(module\n")),
                    let_("s1", TStr, call("emit_types", acc(acc(id("mod"), "types"), "sigs"), lit(0), call("array_length", acc(acc(id("mod"), "types"), "sigs")), id("s0"))),
                    let_("s2", TStr, call("emit_imports", id("mod"), id("names"), id("hexDigits"), lit(0), call("array_length", acc(acc(id("mod"), "imports"), "kinds")), lit(0), lit(0), id("s1"))),
                    let_("s3", TStr, call("emit_str_lines", acc(id("mod"), "tables"), lit(0), call("array_length", acc(id("mod"), "tables")), id("s2"))),
                    let_("s4", TStr, call("emit_str_lines", acc(id("mod"), "mems"), lit(0), call("array_length", acc(id("mod"), "mems")), id("s3"))),
                    let_("s5", TStr, call("emit_globals", id("wasm"), id("mod"), id("names"), id("tbl"), lit(0), call("array_length", acc(acc(id("mod"), "globals"), "valTypes")), id("s4"))),
                    let_("s6", TStr, call("emit_exports", acc(id("mod"), "exports"), id("names"), id("hexDigits"), lit(0), call("array_length", acc(acc(id("mod"), "exports"), "kinds")), id("s5"))),
                    let_("s7", TStr, if_(bin(">=", acc(id("mod"), "startFunc"), lit(0)), [
                        cat(id("s6"), lit("  (start "), call("func_ref", acc(id("mod"), "startFunc"), acc(id("names"), "funcNames")), lit(")\n")),
                    ], [id("s6")])),
                    let_("s8", TStr, call("emit_elems", id("wasm"), acc(id("mod"), "elems"), id("names"), id("tbl"), lit(0), call("array_length", acc(acc(id("mod"), "elems"), "modes")), id("s7"))),
                    let_("s9", TStr, call("emit_funcs", id("wasm"), id("mod"), id("names"), id("tbl"), lit(0), call("array_length", acc(acc(id("mod"), "bodies"), "codeStarts")), id("s8"))),
                    let_("s10", TStr, call("emit_data", id("wasm"), acc(id("mod"), "dataSegs"), id("names"), id("tbl"), lit(0), call("array_length", acc(acc(id("mod"), "dataSegs"), "modes")), id("s9"))),
                    bin("+", id("s10"), lit(")")),
                ]),
            ]),
        ]),
    ]),
], true);

// =============================================================================
// Assemble & Write bootstrap/wat-disassembler.edict.json
// =============================================================================

export function buildWatDisassemblerModule(): EdictModule {
    idSeq = 0;
    const definitions: Definition[] = [
        ...RECORD_DEFS,
        FN_EMPTY_INT_ARR,
        FN_EMPTY_STR_ARR,
        FN_MAKE_TABLES,
        FN_EMPTY_MOD,
        FN_HEX_BYTE,
        FN_U32_TO_STR,
        FN_VAL_TYPE_NAME,
        FN_FORMAT_BLOCK_TYPE,
        FN_INDENT_FALLBACK,
        FN_INDENT_STR,
        FN_SCAN_CLEAN_STR,
        FN_ESCAPE_WAT_STR_LOOP,
        FN_ESCAPE_WAT_STR,
        FN_SCAN_CLEAN_BYTES,
        FN_ESCAPE_WAT_BYTES_LOOP,
        FN_IS_WAT_ID_CHAR,
        FN_SCAN_VALID_ID,
        FN_SANITIZE_ID_LOOP,
        FN_SANITIZE_WAT_ID,
        FN_READ_U32_LOOP,
        FN_READ_U32,
        FN_READ_I32_LOOP,
        FN_READ_I32,
        FN_READ_I64_LOOP,
        FN_READ_I64,
        FN_READ_NAME,
        FN_READ_LIMITS_STR,
        FN_POW2_POS_LOOP,
        FN_POW2_F64,
        FN_FORMAT_F32_AT,
        FN_FORMAT_F64_AT,
        FN_SKIP_CONST_EXPR_LOOP,
        FN_PARSE_NAME_ENTRIES,
        FN_PARSE_NAME_SECTION,
        FN_READ_VALTYPE_LIST,
        FN_PARSE_TYPE_LOOP,
        FN_PARSE_IMPORT_LOOP,
        FN_PARSE_FUNC_LOOP,
        FN_PARSE_TABLE_LOOP,
        FN_PARSE_MEM_LOOP,
        FN_PARSE_GLOBAL_LOOP,
        FN_PARSE_EXPORT_LOOP,
        FN_PARSE_ELEM_FUNCS,
        FN_PARSE_ELEM_LOOP,
        FN_REPEAT_TYPE_STR,
        FN_PARSE_LOCALS_LOOP,
        FN_PARSE_CODE_LOOP,
        FN_PARSE_DATA_LOOP,
        FN_PARSE_SECTIONS,
        FN_FIND_UNIQUE_NAME,
        FN_ASSIGN_NAME,
        FN_MATCH_GLOBAL_GETTER,
        FN_MATCH_TRAMP_PARAMS,
        FN_MATCH_EXPORT_TRAMPOLINE,
        FN_SCAN_BOUNDS_HELPER,
        FN_MATCH_BOUNDS_HELPER,
        FN_APPLY_CUSTOM_NAMES,
        FN_APPLY_IMPORT_FUNCS,
        FN_APPLY_IMPORT_GLOBALS,
        FN_APPLY_EXPORT_FUNCS,
        FN_APPLY_EXPORT_GLOBALS,
        FN_APPLY_BOUNDS_HELPERS,
        FN_MATERIALIZE_NAMES,
        FN_RESOLVE_NAMES,
        FN_FUNC_REF,
        FN_GLOBAL_REF,
        FN_READ_BR_TABLE,
        FN_READ_SELECT_TYPES,
        FN_DECODE_FC_OP,
        FN_DECODE_ONE_INSTR,
        FN_DISASM_BODY_LOOP,
        FN_DISASM_CONST_LOOP,
        FN_EMIT_TYPES,
        FN_EMIT_IMPORTS,
        FN_EMIT_STR_LINES,
        FN_EMIT_GLOBALS,
        FN_EMIT_EXPORTS,
        FN_FORMAT_ELEM_REFS,
        FN_EMIT_ELEMS,
        FN_EMIT_FUNCS,
        FN_EMIT_DATA,
        FN_DISASSEMBLE_WASM,
    ];

    return {
        kind: "module",
        id: "mod-wat-disassembler",
        name: "wat_disassembler",
        imports: [],
        definitions,
    };
}

// Run when invoked directly via `npx tsx scripts/build-wat-disassembler.ts`
const isMain = process.argv[1] && resolve(process.argv[1]).endsWith("build-wat-disassembler.ts");
if (isMain) {
    const mod = buildWatDisassemblerModule();
    const outPath = resolve(process.cwd(), "bootstrap/wat-disassembler.edict.json");
    mkdirSync(dirname(outPath), { recursive: true });
    const json = JSON.stringify(mod);
    writeFileSync(outPath, json, "utf8");
    console.log(
        `Built ${outPath} (${mod.definitions.length} definitions, ${(json.length / 1024).toFixed(1)} KB AST JSON)`,
    );
}

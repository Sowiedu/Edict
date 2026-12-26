// =============================================================================
// Pure-Edict TypeScript/JS WASM Bridge Generator Builder
// =============================================================================
// Emits bootstrap/edict-bridge-gen.edict.json — a standalone, zero-import
// pure-Edict WASM module compiled by Stage 2 (dist/compiler.wasm) with 0 host
// imports.
//
// Exported function:
//   emit_bridge(moduleJson: String, target: String) -> String
//
// Supported targets:
//   - "default" (or ""): Node.js, browsers, Deno, Bun, edge runtimes;
//     loadBridge(wasm: WebAssembly.Module | Uint8Array, ...) and
//     loadBridgeSync(wasm: WebAssembly.Module | Uint8Array, ...)
//   - "workers": Cloudflare Workers (workerd) strict static-module target;
//     loadBridge(wasmModule: WebAssembly.Module, ...) and
//     loadBridgeSync(wasmModule: WebAssembly.Module, ...) ONLY, with ZERO
//     Node Buffer references and ZERO runtime WebAssembly compilation.
//
// Usage: npx tsx scripts/build-edict-bridge-gen.ts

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
    return `b${(++idSeq).toString(36)}`;
}

const TInt: TypeExpr = { kind: "basic", name: "Int" };
const TBool: TypeExpr = { kind: "basic", name: "Bool" };
const TStr: TypeExpr = { kind: "basic", name: "String" };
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

const TModIndex = TNamed("ModIndex");
const TUsage = TNamed("Usage");

const ARRAY_MAGIC_INT = 0x45444152; // 1162101074 ("EDAR")

/** Build the pure-Edict AST for `bootstrap/edict-bridge-gen.edict.json`. */
export function buildEdictBridgeGenModule(): EdictModule {
    idSeq = 0;

    const RECORD_DEFS: RecordDef[] = [
        recDef("ModIndex", [
            ["modName", TStr],
            ["records", TArrInt],
            ["enums", TArrInt],
            ["aliases", TArrInt],
            ["exportedFns", TArrInt],
            ["recMap", TInt],
            ["enumMap", TInt],
            ["aliasMap", TInt],
            ["fnMap", TInt],
            ["defaultIntNode", TInt],
        ]),
        recDef("Usage", [
            ["needsResultType", TBool],
            ["needsAlloc", TBool],
            ["needsViews", TBool],
            ["needsDV", TBool],
            ["needsU8", TBool],
            ["needsReadStr", TBool],
            ["needsWriteStr", TBool],
            ["needsReadBytes", TBool],
            ["needsWriteBytes", TBool],
            ["readRecords", TInt],
            ["writeRecords", TInt],
            ["readEnums", TInt],
            ["writeEnums", TInt],
        ]),
    ];

    // =========================================================================
    // 1. JSON, String, Identifier & Sorting Utilities
    // =========================================================================

    const FN_MAKE_ERR = fnDef(
        "make_err",
        [["code", TStr], ["detail", TStr]],
        TStr,
        [
            let_("o0", TInt, call("json_obj_new")),
            let_("o1", TInt, call("json_obj_set", id("o0"), lit("error"), call("json_from_str", id("code")))),
            let_("o2", TInt, call("json_obj_set", id("o1"), lit("detail"), call("json_from_str", id("detail")))),
            call("json_to_string", id("o2")),
        ],
    );

    const FN_QUOTE_STR = fnDef(
        "quote_str",
        [["s", TStr]],
        TStr,
        [call("json_to_string", call("json_from_str", id("s")))],
    );

    const FN_GET_STR = fnDef(
        "get_str",
        [["obj", TInt], ["key", TStr], ["fallback", TStr]],
        TStr,
        [
            if_(
                andAll(
                    bin(">", id("obj"), lit(0)),
                    call("json_has", id("obj"), id("key")),
                    bin("==", call("json_kind", call("json_field", id("obj"), id("key"))), lit("string")),
                ),
                [call("json_field_str", id("obj"), id("key"))],
                [id("fallback")],
            ),
        ],
    );

    const FN_GET_OBJ = fnDef(
        "get_obj",
        [["obj", TInt], ["key", TStr]],
        TInt,
        [
            if_(
                andAll(
                    bin(">", id("obj"), lit(0)),
                    call("json_has", id("obj"), id("key")),
                    bin("==", call("json_kind", call("json_field", id("obj"), id("key"))), lit("object")),
                ),
                [call("json_field", id("obj"), id("key"))],
                [lit(-1)],
            ),
        ],
    );

    const FN_GET_ARR = fnDef(
        "get_arr",
        [["obj", TInt], ["key", TStr]],
        TInt,
        [
            if_(
                andAll(
                    bin(">", id("obj"), lit(0)),
                    call("json_has", id("obj"), id("key")),
                    bin("==", call("json_kind", call("json_field", id("obj"), id("key"))), lit("array")),
                ),
                [call("json_field", id("obj"), id("key"))],
                [lit(-1)],
            ),
        ],
    );

    const FN_GET_BOOL = fnDef(
        "get_bool",
        [["obj", TInt], ["key", TStr], ["fallback", TBool]],
        TBool,
        [
            if_(
                andAll(
                    bin(">", id("obj"), lit(0)),
                    call("json_has", id("obj"), id("key")),
                    bin("==", call("json_kind", call("json_field", id("obj"), id("key"))), lit("bool")),
                ),
                [call("json_bool", call("json_field", id("obj"), id("key")))],
                [id("fallback")],
            ),
        ],
    );

    // Divide-and-conquer O(N log N) join of Array<String> with separator
    const FN_JOIN_RANGE = fnDef(
        "join_range",
        [["arr", TArrStr], ["sep", TStr], ["lo", TInt], ["hi", TInt]],
        TStr,
        [
            let_("cnt", TInt, bin("-", id("hi"), id("lo"))),
            if_(
                bin("<=", id("cnt"), lit(0)),
                [lit("")],
                [
                    if_(
                        bin("==", id("cnt"), lit(1)),
                        [call("array_get", id("arr"), id("lo"))],
                        [
                            if_(
                                bin("==", id("cnt"), lit(2)),
                                [cat(call("array_get", id("arr"), id("lo")), id("sep"), call("array_get", id("arr"), bin("+", id("lo"), lit(1))))],
                                [
                                    let_("mid", TInt, bin("+", id("lo"), bin("/", id("cnt"), lit(2)))),
                                    cat(
                                        call("join_range", id("arr"), id("sep"), id("lo"), id("mid")),
                                        id("sep"),
                                        call("join_range", id("arr"), id("sep"), id("mid"), id("hi")),
                                    ),
                                ],
                            ),
                        ],
                    ),
                ],
            ),
        ],
    );

    const FN_JOIN_STR = fnDef(
        "join_str",
        [["arr", TArrStr], ["sep", TStr]],
        TStr,
        [call("join_range", id("arr"), id("sep"), lit(0), call("array_length", id("arr")))],
    );

    const FN_IS_IDENT_START = fnDef(
        "is_ident_start",
        [["c", TInt]],
        TBool,
        [
            orAll(
                bin("and", bin(">=", id("c"), lit(65)), bin("<=", id("c"), lit(90))),
                bin("and", bin(">=", id("c"), lit(97)), bin("<=", id("c"), lit(122))),
                bin("==", id("c"), lit(95)),
                bin("==", id("c"), lit(36)),
            ),
        ],
    );

    const FN_IS_IDENT_CONT = fnDef(
        "is_ident_cont",
        [["c", TInt]],
        TBool,
        [
            orAll(
                call("is_ident_start", id("c")),
                bin("and", bin(">=", id("c"), lit(48)), bin("<=", id("c"), lit(57))),
            ),
        ],
    );

    const FN_IS_VALID_IDENT_LOOP = fnDef(
        "is_valid_ident_loop",
        [["s", TStr], ["i", TInt], ["len", TInt]],
        TBool,
        [
            if_(
                bin(">=", id("i"), id("len")),
                [lit(true)],
                [
                    if_(
                        call("is_ident_cont", call("string_byte_at", id("s"), id("i"))),
                        [call("is_valid_ident_loop", id("s"), bin("+", id("i"), lit(1)), id("len"))],
                        [lit(false)],
                    ),
                ],
            ),
        ],
    );

    const FN_IS_VALID_JS_IDENT = fnDef(
        "is_valid_js_ident",
        [["s", TStr]],
        TBool,
        [
            let_("len", TInt, call("string_byte_length", id("s"))),
            if_(
                bin("<=", id("len"), lit(0)),
                [lit(false)],
                [
                    if_(
                        call("is_ident_start", call("string_byte_at", id("s"), lit(0))),
                        [call("is_valid_ident_loop", id("s"), lit(1), id("len"))],
                        [lit(false)],
                    ),
                ],
            ),
        ],
    );

    const JS_RESERVED = [
        "break", "case", "catch", "class", "const", "continue", "debugger", "default",
        "delete", "do", "else", "enum", "export", "extends", "false", "finally", "for",
        "function", "if", "import", "in", "instanceof", "new", "null", "return", "super",
        "switch", "this", "throw", "true", "try", "typeof", "var", "void", "while",
        "with", "yield", "let", "static", "implements", "interface", "package", "private",
        "protected", "public", "await",
    ];

    const FN_IS_JS_RESERVED = fnDef(
        "is_js_reserved",
        [["s", TStr]],
        TBool,
        [
            match_(
                id("s"),
                ...JS_RESERVED.map((w) => arm(litPat(w), lit(true))),
                arm(wildPat(), lit(false)),
            ),
        ],
    );

    const FN_SANITIZE_IDENT_LOOP = fnDef(
        "sanitize_ident_loop",
        [["s", TStr], ["i", TInt], ["len", TInt], ["acc", TStr]],
        TStr,
        [
            if_(
                bin(">=", id("i"), id("len")),
                [id("acc")],
                [
                    let_("c", TInt, call("string_byte_at", id("s"), id("i"))),
                    let_("ch", TStr, if_(call("is_ident_cont", id("c")), [call("string_fromCharCode", id("c"))], [lit("_")])),
                    call("sanitize_ident_loop", id("s"), bin("+", id("i"), lit(1)), id("len"), bin("+", id("acc"), id("ch"))),
                ],
            ),
        ],
    );

    const FN_SAFE_PARAM_IDENT = fnDef(
        "safe_param_ident",
        [["name", TStr], ["index", TInt]],
        TStr,
        [
            if_(
                bin("and", call("is_valid_js_ident", id("name")), un("not", call("is_js_reserved", id("name")))),
                [id("name")],
                [
                    let_("san", TStr, call("sanitize_ident_loop", id("name"), lit(0), call("string_byte_length", id("name")), lit(""))),
                    if_(
                        bin("==", id("san"), lit("")),
                        [bin("+", lit("_arg"), call("intToString", id("index")))],
                        [bin("+", lit("_"), id("san"))],
                    ),
                ],
            ),
        ],
    );

    const FN_FORMAT_PROP_KEY = fnDef(
        "format_prop_key",
        [["name", TStr]],
        TStr,
        [
            if_(
                call("is_valid_js_ident", id("name")),
                [id("name")],
                [call("quote_str", id("name"))],
            ),
        ],
    );

    const FN_FORMAT_PROP_ACCESS = fnDef(
        "format_prop_access",
        [["objExpr", TStr], ["name", TStr]],
        TStr,
        [
            if_(
                call("is_valid_js_ident", id("name")),
                [cat(id("objExpr"), lit("."), id("name"))],
                [cat(id("objExpr"), lit("["), call("quote_str", id("name")), lit("]"))],
            ),
        ],
    );

    const FN_HOISTED_FN_IDENT = fnDef(
        "hoisted_fn_ident",
        [["name", TStr], ["idx", TInt]],
        TStr,
        [
            if_(
                call("is_valid_js_ident", id("name")),
                [bin("+", lit("__fn_"), id("name"))],
                [bin("+", lit("__fn_"), call("intToString", id("idx")))],
            ),
        ],
    );

    // Bytewise lexicographic string comparison (matches JS `<` on UTF-8/ASCII identifiers)
    const FN_STR_LT_LOOP = fnDef(
        "str_lt_loop",
        [["a", TStr], ["b", TStr], ["i", TInt], ["la", TInt], ["lb", TInt]],
        TBool,
        [
            if_(
                bin("or", bin(">=", id("i"), id("la")), bin(">=", id("i"), id("lb"))),
                [bin("<", id("la"), id("lb"))],
                [
                    let_("ca", TInt, call("string_byte_at", id("a"), id("i"))),
                    let_("cb", TInt, call("string_byte_at", id("b"), id("i"))),
                    if_(
                        bin("!=", id("ca"), id("cb")),
                        [bin("<", id("ca"), id("cb"))],
                        [call("str_lt_loop", id("a"), id("b"), bin("+", id("i"), lit(1)), id("la"), id("lb"))],
                    ),
                ],
            ),
        ],
    );

    const FN_STR_LT = fnDef(
        "str_lt",
        [["a", TStr], ["b", TStr]],
        TBool,
        [call("str_lt_loop", id("a"), id("b"), lit(0), call("string_byte_length", id("a")), call("string_byte_length", id("b")))],
    );

    // FNV-1a 32-bit hash over UTF-8 bytes of a string (exact match with computeAbiHash)
    const FN_FNV1A_LOOP = fnDef(
        "fnv1a_loop",
        [["s", TStr], ["i", TInt], ["len", TInt], ["h", TInt]],
        TInt,
        [
            if_(
                bin(">=", id("i"), id("len")),
                [id("h")],
                [
                    let_("b", TInt, call("string_byte_at", id("s"), id("i"))),
                    let_("h1", TInt, bin("*", call("bit_xor", id("h"), id("b")), lit(16777619))),
                    call("fnv1a_loop", id("s"), bin("+", id("i"), lit(1)), id("len"), id("h1")),
                ],
            ),
        ],
    );

    const FN_FNV1A_32 = fnDef(
        "fnv1a_32",
        [["s", TStr]],
        TInt,
        [call("fnv1a_loop", id("s"), lit(0), call("string_byte_length", id("s")), lit(-2128831035))],
    );

    // =========================================================================
    // 2. Module Indexing
    // =========================================================================

    const FN_IS_EXPORTED_FN = fnDef(
        "is_exported_fn",
        [["defNode", TInt]],
        TBool,
        [
            let_("nm", TStr, call("get_str", id("defNode"), lit("name"), lit(""))),
            if_(
                bin("==", id("nm"), lit("main")),
                [lit(true)],
                [call("get_bool", id("defNode"), lit("export"), lit(false))],
            ),
        ],
    );

    const FN_INDEX_DEFS_LOOP = fnDef(
        "index_defs_loop",
        [["defsArr", TInt], ["i", TInt], ["len", TInt], ["idx", TModIndex], ["seenExp", TInt]],
        TModIndex,
        [
            if_(
                bin(">=", id("i"), id("len")),
                [id("idx")],
                [
                    let_("defNode", TInt, call("json_at", id("defsArr"), id("i"))),
                    let_("k", TStr, call("get_str", id("defNode"), lit("kind"), lit(""))),
                    let_("nm", TStr, call("get_str", id("defNode"), lit("name"), lit(""))),
                    match_(
                        id("k"),
                        arm(
                            litPat("record"),
                            let_("nextIdx", TModIndex, recExpr("ModIndex", {
                                modName: acc(id("idx"), "modName"),
                                records: call("array_push", acc(id("idx"), "records"), id("defNode")),
                                enums: acc(id("idx"), "enums"),
                                aliases: acc(id("idx"), "aliases"),
                                exportedFns: acc(id("idx"), "exportedFns"),
                                recMap: call("map_set", acc(id("idx"), "recMap"), id("nm"), id("defNode")),
                                enumMap: acc(id("idx"), "enumMap"),
                                aliasMap: acc(id("idx"), "aliasMap"),
                                fnMap: acc(id("idx"), "fnMap"),
                                defaultIntNode: acc(id("idx"), "defaultIntNode"),
                            })),
                            call("index_defs_loop", id("defsArr"), bin("+", id("i"), lit(1)), id("len"), id("nextIdx"), id("seenExp")),
                        ),
                        arm(
                            litPat("enum"),
                            let_("nextIdx", TModIndex, recExpr("ModIndex", {
                                modName: acc(id("idx"), "modName"),
                                records: acc(id("idx"), "records"),
                                enums: call("array_push", acc(id("idx"), "enums"), id("defNode")),
                                aliases: acc(id("idx"), "aliases"),
                                exportedFns: acc(id("idx"), "exportedFns"),
                                recMap: acc(id("idx"), "recMap"),
                                enumMap: call("map_set", acc(id("idx"), "enumMap"), id("nm"), id("defNode")),
                                aliasMap: acc(id("idx"), "aliasMap"),
                                fnMap: acc(id("idx"), "fnMap"),
                                defaultIntNode: acc(id("idx"), "defaultIntNode"),
                            })),
                            call("index_defs_loop", id("defsArr"), bin("+", id("i"), lit(1)), id("len"), id("nextIdx"), id("seenExp")),
                        ),
                        arm(
                            litPat("type"),
                            let_("nextIdx", TModIndex, recExpr("ModIndex", {
                                modName: acc(id("idx"), "modName"),
                                records: acc(id("idx"), "records"),
                                enums: acc(id("idx"), "enums"),
                                aliases: call("array_push", acc(id("idx"), "aliases"), id("defNode")),
                                exportedFns: acc(id("idx"), "exportedFns"),
                                recMap: acc(id("idx"), "recMap"),
                                enumMap: acc(id("idx"), "enumMap"),
                                aliasMap: call("map_set", acc(id("idx"), "aliasMap"), id("nm"), id("defNode")),
                                fnMap: acc(id("idx"), "fnMap"),
                                defaultIntNode: acc(id("idx"), "defaultIntNode"),
                            })),
                            call("index_defs_loop", id("defsArr"), bin("+", id("i"), lit(1)), id("len"), id("nextIdx"), id("seenExp")),
                        ),
                        arm(
                            litPat("fn"),
                            let_("newFnMap", TInt, call("map_set", acc(id("idx"), "fnMap"), id("nm"), id("defNode"))),
                            let_("addExp", TBool, bin("and", call("is_exported_fn", id("defNode")), un("not", call("map_has", id("seenExp"), id("nm"))))),
                            let_("newExps", TArrInt, if_(id("addExp"), [call("array_push", acc(id("idx"), "exportedFns"), id("defNode"))], [acc(id("idx"), "exportedFns")])),
                            let_("newSeen", TInt, if_(id("addExp"), [call("map_set", id("seenExp"), id("nm"), lit(1))], [id("seenExp")])),
                            let_("nextIdx", TModIndex, recExpr("ModIndex", {
                                modName: acc(id("idx"), "modName"),
                                records: acc(id("idx"), "records"),
                                enums: acc(id("idx"), "enums"),
                                aliases: acc(id("idx"), "aliases"),
                                exportedFns: id("newExps"),
                                recMap: acc(id("idx"), "recMap"),
                                enumMap: acc(id("idx"), "enumMap"),
                                aliasMap: acc(id("idx"), "aliasMap"),
                                fnMap: id("newFnMap"),
                                defaultIntNode: acc(id("idx"), "defaultIntNode"),
                            })),
                            call("index_defs_loop", id("defsArr"), bin("+", id("i"), lit(1)), id("len"), id("nextIdx"), id("newSeen")),
                        ),
                        arm(
                            wildPat(),
                            call("index_defs_loop", id("defsArr"), bin("+", id("i"), lit(1)), id("len"), id("idx"), id("seenExp")),
                        ),
                    ),
                ],
            ),
        ],
    );

    const FN_BUILD_MOD_INDEX = fnDef(
        "build_mod_index",
        [["root", TInt]],
        TModIndex,
        [
            let_("modName", TStr, call("get_str", id("root"), lit("name"), lit("module"))),
            let_("d0", TInt, call("json_obj_new")),
            let_("d1", TInt, call("json_obj_set", id("d0"), lit("kind"), call("json_from_str", lit("basic")))),
            let_("defaultIntNode", TInt, call("json_obj_set", id("d1"), lit("name"), call("json_from_str", lit("Int")))),
            let_("emptyRecs", TArrInt, arrLit()),
            let_("emptyEnums", TArrInt, arrLit()),
            let_("emptyAliases", TArrInt, arrLit()),
            let_("emptyFns", TArrInt, arrLit()),
            let_("initIdx", TModIndex, recExpr("ModIndex", {
                modName: id("modName"),
                records: id("emptyRecs"),
                enums: id("emptyEnums"),
                aliases: id("emptyAliases"),
                exportedFns: id("emptyFns"),
                recMap: call("map_new"),
                enumMap: call("map_new"),
                aliasMap: call("map_new"),
                fnMap: call("map_new"),
                defaultIntNode: id("defaultIntNode"),
            })),
            let_("defsArr", TInt, call("get_arr", id("root"), lit("definitions"))),
            if_(
                bin(">", id("defsArr"), lit(0)),
                [call("index_defs_loop", id("defsArr"), lit(0), call("json_len", id("defsArr")), id("initIdx"), call("map_new"))],
                [id("initIdx")],
            ),
        ],
    );

    // =========================================================================
    // 3. Type Resolution, TS Type Formatting & ABI Hash
    // =========================================================================

    const FN_RESOLVE_RT = fnDef(
        "resolve_rt",
        [["tNode", TInt], ["idx", TModIndex], ["depth", TInt]],
        TInt,
        [
            if_(
                bin("or", bin("<=", id("tNode"), lit(0)), bin(">", id("depth"), lit(16))),
                [id("tNode")],
                [
                    let_("k", TStr, call("get_str", id("tNode"), lit("kind"), lit(""))),
                    match_(
                        id("k"),
                        arm(litPat("refined"), call("resolve_rt", call("get_obj", id("tNode"), lit("base")), id("idx"), bin("+", id("depth"), lit(1)))),
                        arm(litPat("confidence"), call("resolve_rt", call("get_obj", id("tNode"), lit("base")), id("idx"), bin("+", id("depth"), lit(1)))),
                        arm(litPat("provenance"), call("resolve_rt", call("get_obj", id("tNode"), lit("base")), id("idx"), bin("+", id("depth"), lit(1)))),
                        arm(litPat("fresh"), call("resolve_rt", call("get_obj", id("tNode"), lit("base")), id("idx"), bin("+", id("depth"), lit(1)))),
                        arm(
                            litPat("named"),
                            let_("nm", TStr, call("get_str", id("tNode"), lit("name"), lit(""))),
                            if_(
                                call("map_has", acc(id("idx"), "aliasMap"), id("nm")),
                                [
                                    let_("aliasNode", TInt, call("map_get", acc(id("idx"), "aliasMap"), id("nm"), lit(-1))),
                                    call("resolve_rt", call("get_obj", id("aliasNode"), lit("definition")), id("idx"), bin("+", id("depth"), lit(1))),
                                ],
                                [id("tNode")],
                            ),
                        ),
                        arm(wildPat(), id("tNode")),
                    ),
                ],
            ),
        ],
    );

    const FN_SLOT_WASM_KIND = fnDef(
        "slot_wasm_kind",
        [["tNode", TInt], ["idx", TModIndex]],
        TStr,
        [
            let_("rt", TInt, call("resolve_rt", id("tNode"), id("idx"), lit(0))),
            let_("k", TStr, call("get_str", id("rt"), lit("kind"), lit(""))),
            if_(
                bin("==", id("k"), lit("basic")),
                [
                    let_("bn", TStr, call("get_str", id("rt"), lit("name"), lit(""))),
                    if_(
                        bin("==", id("bn"), lit("Float")),
                        [lit("f64")],
                        [if_(bin("==", id("bn"), lit("Int64")), [lit("i64")], [lit("i32")])],
                    ),
                ],
                [
                    if_(
                        bin("and", bin("==", id("k"), lit("unit_type")), bin("==", call("get_str", id("rt"), lit("base"), lit("")), lit("Float"))),
                        [lit("f64")],
                        [lit("i32")],
                    ),
                ],
            ),
        ],
    );

    const FN_WASM_TS_TYPE = fnDef(
        "wasm_ts_type",
        [["tNode", TInt], ["idx", TModIndex]],
        TStr,
        [if_(bin("==", call("slot_wasm_kind", id("tNode"), id("idx")), lit("i64")), [lit("bigint")], [lit("number")])],
    );

    const FN_IS_VOID_TYPE = fnDef(
        "is_void_type",
        [["tNode", TInt], ["idx", TModIndex]],
        TBool,
        [
            if_(
                bin("<=", id("tNode"), lit(0)),
                [lit(false)],
                [
                    let_("rt", TInt, call("resolve_rt", id("tNode"), id("idx"), lit(0))),
                    bin("and", bin("==", call("get_str", id("rt"), lit("kind"), lit("")), lit("basic")), bin("==", call("get_str", id("rt"), lit("name"), lit("")), lit("Void"))),
                ],
            ),
        ],
    );

    const FN_IS_VOID_RETURN = fnDef(
        "is_void_return",
        [["fnNode", TInt], ["idx", TModIndex]],
        TBool,
        [
            let_("rtNode", TInt, call("get_obj", id("fnNode"), lit("returnType"))),
            if_(
                bin("<=", id("rtNode"), lit(0)),
                [
                    let_("bodyArr", TInt, call("get_arr", id("fnNode"), lit("body"))),
                    bin("or", bin("<=", id("bodyArr"), lit(0)), bin("==", call("json_len", id("bodyArr")), lit(0))),
                ],
                [call("is_void_type", id("rtNode"), id("idx"))],
            ),
        ],
    );

    const FN_FN_RETURN_TYPE = fnDef(
        "fn_return_type",
        [["fnNode", TInt], ["idx", TModIndex]],
        TInt,
        [
            let_("rtNode", TInt, call("get_obj", id("fnNode"), lit("returnType"))),
            if_(bin(">", id("rtNode"), lit(0)), [id("rtNode")], [acc(id("idx"), "defaultIntNode")]),
        ],
    );

    const FN_PARAM_TYPE = fnDef(
        "param_type",
        [["pNode", TInt], ["idx", TModIndex]],
        TInt,
        [
            let_("tNode", TInt, call("get_obj", id("pNode"), lit("type"))),
            if_(bin(">", id("tNode"), lit(0)), [id("tNode")], [acc(id("idx"), "defaultIntNode")]),
        ],
    );

    const FN_IS_HEAP_TYPE = fnDef(
        "is_heap_type",
        [["tNode", TInt], ["idx", TModIndex]],
        TBool,
        [
            let_("rt", TInt, call("resolve_rt", id("tNode"), id("idx"), lit(0))),
            let_("k", TStr, call("get_str", id("rt"), lit("kind"), lit(""))),
            match_(
                id("k"),
                arm(
                    litPat("basic"),
                    let_("bn", TStr, call("get_str", id("rt"), lit("name"), lit(""))),
                    bin("or", bin("==", id("bn"), lit("String")), bin("==", id("bn"), lit("Bytes"))),
                ),
                arm(
                    litPat("named"),
                    let_("nm", TStr, call("get_str", id("rt"), lit("name"), lit(""))),
                    bin("or", call("map_has", acc(id("idx"), "recMap"), id("nm")), call("map_has", acc(id("idx"), "enumMap"), id("nm"))),
                ),
                arm(litPat("array"), lit(true)),
                arm(litPat("option"), lit(true)),
                arm(litPat("result"), lit(true)),
                arm(litPat("tuple"), lit(true)),
                arm(wildPat(), lit(false)),
            ),
        ],
    );

    const FN_TUPLE_ELEMS_TO_TS = fnDef(
        "tuple_elems_to_ts",
        [["elemsArr", TInt], ["i", TInt], ["len", TInt], ["idx", TModIndex], ["depth", TInt], ["acc", TArrStr]],
        TArrStr,
        [
            if_(
                bin(">=", id("i"), id("len")),
                [id("acc")],
                [
                    let_("ts", TStr, call("type_to_ts", call("json_at", id("elemsArr"), id("i")), id("idx"), bin("+", id("depth"), lit(1)))),
                    call("tuple_elems_to_ts", id("elemsArr"), bin("+", id("i"), lit(1)), id("len"), id("idx"), id("depth"), call("array_push", id("acc"), id("ts"))),
                ],
            ),
        ],
    );

    const FN_TYPE_TO_TS = fnDef(
        "type_to_ts",
        [["tNode", TInt], ["idx", TModIndex], ["depth", TInt]],
        TStr,
        [
            if_(
                bin("or", bin("<=", id("tNode"), lit(0)), bin(">", id("depth"), lit(32))),
                [lit("number")],
                [
                    let_("k", TStr, call("get_str", id("tNode"), lit("kind"), lit(""))),
                    match_(
                        id("k"),
                        arm(
                            litPat("basic"),
                            match_(
                                call("get_str", id("tNode"), lit("name"), lit("Int")),
                                arm(litPat("Int"), lit("number")),
                                arm(litPat("Float"), lit("number")),
                                arm(litPat("Int64"), lit("bigint")),
                                arm(litPat("Bool"), lit("boolean")),
                                arm(litPat("String"), lit("string")),
                                arm(litPat("Bytes"), lit("Uint8Array")),
                                arm(litPat("Void"), lit("void")),
                                arm(wildPat(), lit("number")),
                            ),
                        ),
                        arm(litPat("named"), call("get_str", id("tNode"), lit("name"), lit("number"))),
                        arm(
                            litPat("array"),
                            cat(lit("Array<"), call("type_to_ts", call("get_obj", id("tNode"), lit("element")), id("idx"), bin("+", id("depth"), lit(1))), lit(">")),
                        ),
                        arm(
                            litPat("option"),
                            cat(lit("("), call("type_to_ts", call("get_obj", id("tNode"), lit("inner")), id("idx"), bin("+", id("depth"), lit(1))), lit(") | null")),
                        ),
                        arm(
                            litPat("result"),
                            cat(
                                lit("EdictResult<"),
                                call("type_to_ts", call("get_obj", id("tNode"), lit("ok")), id("idx"), bin("+", id("depth"), lit(1))),
                                lit(", "),
                                call("type_to_ts", call("get_obj", id("tNode"), lit("err")), id("idx"), bin("+", id("depth"), lit(1))),
                                lit(">"),
                            ),
                        ),
                        arm(
                            litPat("tuple"),
                            let_("elems", TInt, call("get_arr", id("tNode"), lit("elements"))),
                            if_(
                                bin("<=", id("elems"), lit(0)),
                                [lit("[]")],
                                [
                                    let_("emptyParts", TArrStr, arrLit()),
                                    let_("parts", TArrStr, call("tuple_elems_to_ts", id("elems"), lit(0), call("json_len", id("elems")), id("idx"), id("depth"), id("emptyParts"))),
                                    cat(lit("["), call("join_str", id("parts"), lit(", ")), lit("]")),
                                ],
                            ),
                        ),
                        arm(litPat("unit_type"), lit("number")),
                        arm(litPat("refined"), call("type_to_ts", call("get_obj", id("tNode"), lit("base")), id("idx"), bin("+", id("depth"), lit(1)))),
                        arm(litPat("confidence"), call("type_to_ts", call("get_obj", id("tNode"), lit("base")), id("idx"), bin("+", id("depth"), lit(1)))),
                        arm(litPat("provenance"), call("type_to_ts", call("get_obj", id("tNode"), lit("base")), id("idx"), bin("+", id("depth"), lit(1)))),
                        arm(litPat("fresh"), call("type_to_ts", call("get_obj", id("tNode"), lit("base")), id("idx"), bin("+", id("depth"), lit(1)))),
                        arm(wildPat(), lit("number")),
                    ),
                ],
            ),
        ],
    );

    // Sort exported function nodes lexicographically by name (insertion sort)
    const FN_INSERT_SORTED_FN = fnDef(
        "insert_sorted_fn",
        [["sorted", TArrInt], ["fnNode", TInt], ["fnName", TStr], ["i", TInt], ["len", TInt], ["inserted", TBool], ["acc", TArrInt]],
        TArrInt,
        [
            if_(
                bin(">=", id("i"), id("len")),
                [if_(id("inserted"), [id("acc")], [call("array_push", id("acc"), id("fnNode"))])],
                [
                    let_("cur", TInt, call("array_get", id("sorted"), id("i"))),
                    let_("curName", TStr, call("get_str", id("cur"), lit("name"), lit(""))),
                    if_(
                        bin("and", un("not", id("inserted")), call("str_lt", id("fnName"), id("curName"))),
                        [
                            let_("a1", TArrInt, call("array_push", call("array_push", id("acc"), id("fnNode")), id("cur"))),
                            call("insert_sorted_fn", id("sorted"), id("fnNode"), id("fnName"), bin("+", id("i"), lit(1)), id("len"), lit(true), id("a1")),
                        ],
                        [
                            call("insert_sorted_fn", id("sorted"), id("fnNode"), id("fnName"), bin("+", id("i"), lit(1)), id("len"), id("inserted"), call("array_push", id("acc"), id("cur"))),
                        ],
                    ),
                ],
            ),
        ],
    );

    const FN_SORT_FNS_LOOP = fnDef(
        "sort_fns_loop",
        [["fns", TArrInt], ["i", TInt], ["len", TInt], ["sorted", TArrInt]],
        TArrInt,
        [
            if_(
                bin(">=", id("i"), id("len")),
                [id("sorted")],
                [
                    let_("fnNode", TInt, call("array_get", id("fns"), id("i"))),
                    let_("nm", TStr, call("get_str", id("fnNode"), lit("name"), lit(""))),
                    let_("emptyAcc", TArrInt, arrLit()),
                    let_("nextSorted", TArrInt, call("insert_sorted_fn", id("sorted"), id("fnNode"), id("nm"), lit(0), call("array_length", id("sorted")), lit(false), id("emptyAcc"))),
                    call("sort_fns_loop", id("fns"), bin("+", id("i"), lit(1)), id("len"), id("nextSorted")),
                ],
            ),
        ],
    );

    const FN_ABI_PARAMS_LOOP = fnDef(
        "abi_params_loop",
        [["paramsArr", TInt], ["i", TInt], ["len", TInt], ["idx", TModIndex], ["acc", TArrStr]],
        TArrStr,
        [
            if_(
                bin(">=", id("i"), id("len")),
                [id("acc")],
                [
                    let_("p", TInt, call("json_at", id("paramsArr"), id("i"))),
                    let_("kindStr", TStr, call("slot_wasm_kind", call("param_type", id("p"), id("idx")), id("idx"))),
                    call("abi_params_loop", id("paramsArr"), bin("+", id("i"), lit(1)), id("len"), id("idx"), call("array_push", id("acc"), id("kindStr"))),
                ],
            ),
        ],
    );

    const FN_BUILD_ABI_CANONICAL_LOOP = fnDef(
        "build_abi_canonical_loop",
        [["sortedFns", TArrInt], ["i", TInt], ["len", TInt], ["idx", TModIndex], ["acc", TStr]],
        TStr,
        [
            if_(
                bin(">=", id("i"), id("len")),
                [id("acc")],
                [
                    let_("fnNode", TInt, call("array_get", id("sortedFns"), id("i"))),
                    let_("nm", TStr, call("get_str", id("fnNode"), lit("name"), lit(""))),
                    let_("paramsArr", TInt, call("get_arr", id("fnNode"), lit("params"))),
                    let_("pStr", TStr, if_(
                        bin(">", id("paramsArr"), lit(0)),
                        [
                            let_("emptyPs", TArrStr, arrLit()),
                            call("join_str", call("abi_params_loop", id("paramsArr"), lit(0), call("json_len", id("paramsArr")), id("idx"), id("emptyPs")), lit(",")),
                        ],
                        [lit("")],
                    )),
                    let_("retStr", TStr, if_(
                        call("is_void_return", id("fnNode"), id("idx")),
                        [lit("void")],
                        [call("slot_wasm_kind", call("fn_return_type", id("fnNode"), id("idx")), id("idx"))],
                    )),
                    let_("entry", TStr, cat(call("quote_str", id("nm")), lit("("), id("pStr"), lit(")->"), id("retStr"), lit(";"))),
                    call("build_abi_canonical_loop", id("sortedFns"), bin("+", id("i"), lit(1)), id("len"), id("idx"), bin("+", id("acc"), id("entry"))),
                ],
            ),
        ],
    );

    const FN_COLLECT_SORTED_EXPORT_NAMES = fnDef(
        "collect_sorted_export_names",
        [["sortedFns", TArrInt], ["i", TInt], ["len", TInt], ["acc", TArrStr]],
        TArrStr,
        [
            if_(
                bin(">=", id("i"), id("len")),
                [id("acc")],
                [
                    let_("fnNode", TInt, call("array_get", id("sortedFns"), id("i"))),
                    let_("q", TStr, call("quote_str", call("get_str", id("fnNode"), lit("name"), lit("")))),
                    call("collect_sorted_export_names", id("sortedFns"), bin("+", id("i"), lit(1)), id("len"), call("array_push", id("acc"), id("q"))),
                ],
            ),
        ],
    );

    // =========================================================================
    // 4. Heap-Allocation & Helper Usage Analysis
    // =========================================================================

    const ZERO_ALLOC_BUILTINS = [
        "abs", "min", "max", "pow", "sqrt", "floor", "ceil", "round",
        "floorFloat", "ceilFloat", "roundFloat", "float_exp", "float_log", "float_pow",
        "intToFloat", "floatToInt", "floatToInt64", "intToInt64", "int64ToInt", "int64ToFloat",
        "bit_and", "bit_or", "bit_xor", "bit_not", "bit_shl", "bit_shr", "bit_ushr",
        "string_length", "string_byte_length", "string_byte_at", "string_charCodeAt",
        "string_indexOf", "string_startsWith", "string_endsWith", "string_contains",
        "string_contains_ci", "string_glob_match", "string_compare_locale",
        "array_length", "array_get", "array_isEmpty", "array_contains",
        "bytes_length", "bytes_byte_at", "bytes_is_valid_base64", "bytes_is_valid_base64_strict",
        "bytes_u16_le_at", "bytes_u32_le_at", "bytes_u16_be_at", "bytes_u32_be_at",
        "bytes_ct_eq", "bytes_zero",
        "json_bool", "json_int", "json_float", "json_is_int", "json_len", "json_at", "json_has", "json_field",
        "map_get", "map_has", "map_size",
        "diffMs", "datetime_week_start",
    ];

    const FN_IS_ZERO_ALLOC_BUILTIN = fnDef(
        "is_zero_alloc_builtin",
        [["name", TStr]],
        TBool,
        [
            match_(
                id("name"),
                ...ZERO_ALLOC_BUILTINS.map((b) => arm(litPat(b), lit(true))),
                arm(wildPat(), lit(false)),
            ),
        ],
    );

    const FN_EXPR_LIST_MAY_ALLOC = fnDef(
        "expr_list_may_alloc",
        [["arrNode", TInt], ["i", TInt], ["len", TInt], ["idx", TModIndex], ["visited", TInt]],
        TBool,
        [
            if_(
                bin(">=", id("i"), id("len")),
                [lit(false)],
                [
                    if_(
                        call("expr_may_alloc", call("json_at", id("arrNode"), id("i")), id("idx"), id("visited")),
                        [lit(true)],
                        [call("expr_list_may_alloc", id("arrNode"), bin("+", id("i"), lit(1)), id("len"), id("idx"), id("visited"))],
                    ),
                ],
            ),
        ],
    );

    const FN_ARMS_MAY_ALLOC = fnDef(
        "arms_may_alloc",
        [["armsArr", TInt], ["i", TInt], ["len", TInt], ["idx", TModIndex], ["visited", TInt]],
        TBool,
        [
            if_(
                bin(">=", id("i"), id("len")),
                [lit(false)],
                [
                    let_("armNode", TInt, call("json_at", id("armsArr"), id("i"))),
                    let_("bodyArr", TInt, call("get_arr", id("armNode"), lit("body"))),
                    if_(
                        bin("and", bin(">", id("bodyArr"), lit(0)), call("expr_list_may_alloc", id("bodyArr"), lit(0), call("json_len", id("bodyArr")), id("idx"), id("visited"))),
                        [lit(true)],
                        [call("arms_may_alloc", id("armsArr"), bin("+", id("i"), lit(1)), id("len"), id("idx"), id("visited"))],
                    ),
                ],
            ),
        ],
    );

    const FN_IS_STR_LITERAL = fnDef(
        "is_str_literal",
        [["eNode", TInt]],
        TBool,
        [
            andAll(
                bin(">", id("eNode"), lit(0)),
                bin("==", call("get_str", id("eNode"), lit("kind"), lit("")), lit("literal")),
                call("json_has", id("eNode"), lit("value")),
                bin("==", call("json_kind", call("json_field", id("eNode"), lit("value"))), lit("string")),
            ),
        ],
    );

    const FN_EXPR_MAY_ALLOC = fnDef(
        "expr_may_alloc",
        [["eNode", TInt], ["idx", TModIndex], ["visited", TInt]],
        TBool,
        [
            if_(
                bin("<=", id("eNode"), lit(0)),
                [lit(false)],
                [
                    let_("k", TStr, call("get_str", id("eNode"), lit("kind"), lit(""))),
                    match_(
                        id("k"),
                        arm(litPat("literal"), lit(false)),
                        arm(litPat("ident"), call("map_has", acc(id("idx"), "fnMap"), call("get_str", id("eNode"), lit("name"), lit("")))),
                        arm(litPat("unop"), call("expr_may_alloc", call("get_obj", id("eNode"), lit("operand")), id("idx"), id("visited"))),
                        arm(litPat("access"), call("expr_may_alloc", call("get_obj", id("eNode"), lit("target")), id("idx"), id("visited"))),
                        arm(litPat("let"), call("expr_may_alloc", call("get_obj", id("eNode"), lit("value")), id("idx"), id("visited"))),
                        arm(
                            litPat("binop"),
                            let_("l", TInt, call("get_obj", id("eNode"), lit("left"))),
                            let_("r", TInt, call("get_obj", id("eNode"), lit("right"))),
                            let_("op", TStr, call("get_str", id("eNode"), lit("op"), lit(""))),
                            orAll(
                                bin("and", bin("==", id("op"), lit("+")), bin("or", call("is_str_literal", id("l")), call("is_str_literal", id("r")))),
                                call("expr_may_alloc", id("l"), id("idx"), id("visited")),
                                call("expr_may_alloc", id("r"), id("idx"), id("visited")),
                            ),
                        ),
                        arm(
                            litPat("block"),
                            let_("b", TInt, call("get_arr", id("eNode"), lit("body"))),
                            if_(bin(">", id("b"), lit(0)), [call("expr_list_may_alloc", id("b"), lit(0), call("json_len", id("b")), id("idx"), id("visited"))], [lit(false)]),
                        ),
                        arm(
                            litPat("if"),
                            let_("elseArr", TInt, call("get_arr", id("eNode"), lit("else"))),
                            if_(
                                bin("or", bin("<=", id("elseArr"), lit(0)), bin("==", call("json_len", id("elseArr")), lit(0))),
                                [lit(true)],
                                [
                                    let_("thenArr", TInt, call("get_arr", id("eNode"), lit("then"))),
                                    orAll(
                                        call("expr_may_alloc", call("get_obj", id("eNode"), lit("condition")), id("idx"), id("visited")),
                                        bin("and", bin(">", id("thenArr"), lit(0)), call("expr_list_may_alloc", id("thenArr"), lit(0), call("json_len", id("thenArr")), id("idx"), id("visited"))),
                                        call("expr_list_may_alloc", id("elseArr"), lit(0), call("json_len", id("elseArr")), id("idx"), id("visited")),
                                    ),
                                ],
                            ),
                        ),
                        arm(
                            litPat("match"),
                            let_("armsArr", TInt, call("get_arr", id("eNode"), lit("arms"))),
                            bin(
                                "or",
                                call("expr_may_alloc", call("get_obj", id("eNode"), lit("target")), id("idx"), id("visited")),
                                bin("and", bin(">", id("armsArr"), lit(0)), call("arms_may_alloc", id("armsArr"), lit(0), call("json_len", id("armsArr")), id("idx"), id("visited"))),
                            ),
                        ),
                        arm(
                            litPat("call"),
                            let_("argsArr", TInt, call("get_arr", id("eNode"), lit("args"))),
                            if_(
                                bin("and", bin(">", id("argsArr"), lit(0)), call("expr_list_may_alloc", id("argsArr"), lit(0), call("json_len", id("argsArr")), id("idx"), id("visited"))),
                                [lit(true)],
                                [
                                    let_("fnExpr", TInt, call("get_obj", id("eNode"), lit("fn"))),
                                    if_(
                                        bin("==", call("get_str", id("fnExpr"), lit("kind"), lit("")), lit("ident")),
                                        [
                                            let_("callee", TStr, call("get_str", id("fnExpr"), lit("name"), lit(""))),
                                            if_(
                                                call("map_has", acc(id("idx"), "fnMap"), id("callee")),
                                                [
                                                    if_(
                                                        call("map_has", id("visited"), id("callee")),
                                                        [lit(false)],
                                                        [
                                                            let_("calleeNode", TInt, call("map_get", acc(id("idx"), "fnMap"), id("callee"), lit(-1))),
                                                            let_("calleeBody", TInt, call("get_arr", id("calleeNode"), lit("body"))),
                                                            bin("and", bin(">", id("calleeBody"), lit(0)), call("expr_list_may_alloc", id("calleeBody"), lit(0), call("json_len", id("calleeBody")), id("idx"), call("map_set", id("visited"), id("callee"), lit(1)))),
                                                        ],
                                                    ),
                                                ],
                                                [un("not", call("is_zero_alloc_builtin", id("callee")))],
                                            ),
                                        ],
                                        [lit(true)],
                                    ),
                                ],
                            ),
                        ),
                        arm(wildPat(), lit(true)),
                    ),
                ],
            ),
        ],
    );

    const FN_PARAMS_USE_HEAP = fnDef(
        "params_use_heap",
        [["paramsArr", TInt], ["i", TInt], ["len", TInt], ["idx", TModIndex]],
        TBool,
        [
            if_(
                bin(">=", id("i"), id("len")),
                [lit(false)],
                [
                    if_(
                        call("is_heap_type", call("param_type", call("json_at", id("paramsArr"), id("i")), id("idx")), id("idx")),
                        [lit(true)],
                        [call("params_use_heap", id("paramsArr"), bin("+", id("i"), lit(1)), id("len"), id("idx"))],
                    ),
                ],
            ),
        ],
    );

    const FN_NEEDS_HEAP_RESET = fnDef(
        "fn_needs_heap_reset",
        [["fnNode", TInt], ["idx", TModIndex]],
        TBool,
        [
            let_("paramsArr", TInt, call("get_arr", id("fnNode"), lit("params"))),
            let_("pHeap", TBool, bin("and", bin(">", id("paramsArr"), lit(0)), call("params_use_heap", id("paramsArr"), lit(0), call("json_len", id("paramsArr")), id("idx")))),
            let_("rHeap", TBool, bin("and", un("not", call("is_void_return", id("fnNode"), id("idx"))), call("is_heap_type", call("fn_return_type", id("fnNode"), id("idx")), id("idx")))),
            if_(
                bin("or", id("pHeap"), id("rHeap")),
                [lit(true)],
                [
                    let_("bodyArr", TInt, call("get_arr", id("fnNode"), lit("body"))),
                    let_("nm", TStr, call("get_str", id("fnNode"), lit("name"), lit(""))),
                    bin("and", bin(">", id("bodyArr"), lit(0)), call("expr_list_may_alloc", id("bodyArr"), lit(0), call("json_len", id("bodyArr")), id("idx"), call("map_set", call("map_new"), id("nm"), lit(1)))),
                ],
            ),
        ],
    );

    const FN_ANY_FN_NEEDS_HEAP_RESET = fnDef(
        "any_fn_needs_heap_reset",
        [["fns", TArrInt], ["i", TInt], ["len", TInt], ["idx", TModIndex]],
        TBool,
        [
            if_(
                bin(">=", id("i"), id("len")),
                [lit(false)],
                [
                    if_(
                        call("fn_needs_heap_reset", call("array_get", id("fns"), id("i")), id("idx")),
                        [lit(true)],
                        [call("any_fn_needs_heap_reset", id("fns"), bin("+", id("i"), lit(1)), id("len"), id("idx"))],
                    ),
                ],
            ),
        ],
    );

    // Helper usage marking
    const FN_EMPTY_USAGE = fnDef(
        "empty_usage",
        [],
        TUsage,
        [
            recExpr("Usage", {
                needsResultType: lit(false),
                needsAlloc: lit(false),
                needsViews: lit(false),
                needsDV: lit(false),
                needsU8: lit(false),
                needsReadStr: lit(false),
                needsWriteStr: lit(false),
                needsReadBytes: lit(false),
                needsWriteBytes: lit(false),
                readRecords: call("map_new"),
                writeRecords: call("map_new"),
                readEnums: call("map_new"),
                writeEnums: call("map_new"),
            }),
        ],
    );

    const FN_MARK_RESULT_IN_ARR = fnDef(
        "mark_result_in_arr",
        [["arrNode", TInt], ["i", TInt], ["len", TInt], ["u", TUsage]],
        TUsage,
        [
            if_(
                bin(">=", id("i"), id("len")),
                [id("u")],
                [
                    let_("u1", TUsage, call("mark_result_type", call("json_at", id("arrNode"), id("i")), id("u"))),
                    call("mark_result_in_arr", id("arrNode"), bin("+", id("i"), lit(1)), id("len"), id("u1")),
                ],
            ),
        ],
    );

    const FN_MARK_RESULT_TYPE = fnDef(
        "mark_result_type",
        [["tNode", TInt], ["u", TUsage]],
        TUsage,
        [
            if_(
                bin("<=", id("tNode"), lit(0)),
                [id("u")],
                [
                    let_("k", TStr, call("get_str", id("tNode"), lit("kind"), lit(""))),
                    match_(
                        id("k"),
                        arm(
                            litPat("result"),
                            let_("u1", TUsage, recExpr("Usage", {
                                needsResultType: lit(true),
                                needsAlloc: acc(id("u"), "needsAlloc"),
                                needsViews: acc(id("u"), "needsViews"),
                                needsDV: acc(id("u"), "needsDV"),
                                needsU8: acc(id("u"), "needsU8"),
                                needsReadStr: acc(id("u"), "needsReadStr"),
                                needsWriteStr: acc(id("u"), "needsWriteStr"),
                                needsReadBytes: acc(id("u"), "needsReadBytes"),
                                needsWriteBytes: acc(id("u"), "needsWriteBytes"),
                                readRecords: acc(id("u"), "readRecords"),
                                writeRecords: acc(id("u"), "writeRecords"),
                                readEnums: acc(id("u"), "readEnums"),
                                writeEnums: acc(id("u"), "writeEnums"),
                            })),
                            let_("u2", TUsage, call("mark_result_type", call("get_obj", id("tNode"), lit("ok")), id("u1"))),
                            call("mark_result_type", call("get_obj", id("tNode"), lit("err")), id("u2")),
                        ),
                        arm(litPat("array"), call("mark_result_type", call("get_obj", id("tNode"), lit("element")), id("u"))),
                        arm(litPat("option"), call("mark_result_type", call("get_obj", id("tNode"), lit("inner")), id("u"))),
                        arm(
                            litPat("tuple"),
                            let_("els", TInt, call("get_arr", id("tNode"), lit("elements"))),
                            if_(bin(">", id("els"), lit(0)), [call("mark_result_in_arr", id("els"), lit(0), call("json_len", id("els")), id("u"))], [id("u")]),
                        ),
                        arm(litPat("refined"), call("mark_result_type", call("get_obj", id("tNode"), lit("base")), id("u"))),
                        arm(litPat("confidence"), call("mark_result_type", call("get_obj", id("tNode"), lit("base")), id("u"))),
                        arm(litPat("provenance"), call("mark_result_type", call("get_obj", id("tNode"), lit("base")), id("u"))),
                        arm(litPat("fresh"), call("mark_result_type", call("get_obj", id("tNode"), lit("base")), id("u"))),
                        arm(wildPat(), id("u")),
                    ),
                ],
            ),
        ],
    );

    const FN_MARK_FIELDS_USAGE = fnDef(
        "mark_fields_usage",
        [["fieldsArr", TInt], ["i", TInt], ["len", TInt], ["isWrite", TBool], ["idx", TModIndex], ["u", TUsage]],
        TUsage,
        [
            if_(
                bin(">=", id("i"), id("len")),
                [id("u")],
                [
                    let_("f", TInt, call("json_at", id("fieldsArr"), id("i"))),
                    let_("u1", TUsage, call("mark_type_usage", call("get_obj", id("f"), lit("type")), id("isWrite"), id("idx"), id("u"))),
                    call("mark_fields_usage", id("fieldsArr"), bin("+", id("i"), lit(1)), id("len"), id("isWrite"), id("idx"), id("u1")),
                ],
            ),
        ],
    );

    const FN_MARK_VARIANTS_USAGE = fnDef(
        "mark_variants_usage",
        [["varsArr", TInt], ["i", TInt], ["len", TInt], ["isWrite", TBool], ["idx", TModIndex], ["u", TUsage]],
        TUsage,
        [
            if_(
                bin(">=", id("i"), id("len")),
                [id("u")],
                [
                    let_("v", TInt, call("json_at", id("varsArr"), id("i"))),
                    let_("fArr", TInt, call("get_arr", id("v"), lit("fields"))),
                    let_("u1", TUsage, if_(bin(">", id("fArr"), lit(0)), [call("mark_fields_usage", id("fArr"), lit(0), call("json_len", id("fArr")), id("isWrite"), id("idx"), id("u"))], [id("u")])),
                    call("mark_variants_usage", id("varsArr"), bin("+", id("i"), lit(1)), id("len"), id("isWrite"), id("idx"), id("u1")),
                ],
            ),
        ],
    );

    const FN_MARK_TUPLE_USAGE = fnDef(
        "mark_tuple_usage",
        [["elsArr", TInt], ["i", TInt], ["len", TInt], ["isWrite", TBool], ["idx", TModIndex], ["u", TUsage]],
        TUsage,
        [
            if_(
                bin(">=", id("i"), id("len")),
                [id("u")],
                [
                    let_("u1", TUsage, call("mark_type_usage", call("json_at", id("elsArr"), id("i")), id("isWrite"), id("idx"), id("u"))),
                    call("mark_tuple_usage", id("elsArr"), bin("+", id("i"), lit(1)), id("len"), id("isWrite"), id("idx"), id("u1")),
                ],
            ),
        ],
    );

    const FN_MARK_TYPE_USAGE = fnDef(
        "mark_type_usage",
        [["tNode", TInt], ["isWrite", TBool], ["idx", TModIndex], ["u", TUsage]],
        TUsage,
        [
            if_(
                bin("<=", id("tNode"), lit(0)),
                [id("u")],
                [
                    let_("rt", TInt, call("resolve_rt", id("tNode"), id("idx"), lit(0))),
                    let_("k", TStr, call("get_str", id("rt"), lit("kind"), lit(""))),
                    match_(
                        id("k"),
                        arm(
                            litPat("basic"),
                            let_("bn", TStr, call("get_str", id("rt"), lit("name"), lit(""))),
                            if_(
                                bin("==", id("bn"), lit("String")),
                                [
                                    recExpr("Usage", {
                                        needsResultType: acc(id("u"), "needsResultType"),
                                        needsAlloc: bin("or", acc(id("u"), "needsAlloc"), id("isWrite")),
                                        needsViews: lit(true),
                                        needsDV: acc(id("u"), "needsDV"),
                                        needsU8: lit(true),
                                        needsReadStr: bin("or", acc(id("u"), "needsReadStr"), un("not", id("isWrite"))),
                                        needsWriteStr: bin("or", acc(id("u"), "needsWriteStr"), id("isWrite")),
                                        needsReadBytes: acc(id("u"), "needsReadBytes"),
                                        needsWriteBytes: acc(id("u"), "needsWriteBytes"),
                                        readRecords: acc(id("u"), "readRecords"),
                                        writeRecords: acc(id("u"), "writeRecords"),
                                        readEnums: acc(id("u"), "readEnums"),
                                        writeEnums: acc(id("u"), "writeEnums"),
                                    }),
                                ],
                                [
                                    if_(
                                        bin("==", id("bn"), lit("Bytes")),
                                        [
                                            recExpr("Usage", {
                                                needsResultType: acc(id("u"), "needsResultType"),
                                                needsAlloc: bin("or", acc(id("u"), "needsAlloc"), id("isWrite")),
                                                needsViews: lit(true),
                                                needsDV: acc(id("u"), "needsDV"),
                                                needsU8: lit(true),
                                                needsReadStr: acc(id("u"), "needsReadStr"),
                                                needsWriteStr: acc(id("u"), "needsWriteStr"),
                                                needsReadBytes: bin("or", acc(id("u"), "needsReadBytes"), un("not", id("isWrite"))),
                                                needsWriteBytes: bin("or", acc(id("u"), "needsWriteBytes"), id("isWrite")),
                                                readRecords: acc(id("u"), "readRecords"),
                                                writeRecords: acc(id("u"), "writeRecords"),
                                                readEnums: acc(id("u"), "readEnums"),
                                                writeEnums: acc(id("u"), "writeEnums"),
                                            }),
                                        ],
                                        [id("u")],
                                    ),
                                ],
                            ),
                        ),
                        arm(
                            litPat("named"),
                            let_("nm", TStr, call("get_str", id("rt"), lit("name"), lit(""))),
                            if_(
                                call("map_has", acc(id("idx"), "recMap"), id("nm")),
                                [
                                    let_("already", TBool, if_(id("isWrite"), [call("map_has", acc(id("u"), "writeRecords"), id("nm"))], [call("map_has", acc(id("u"), "readRecords"), id("nm"))])),
                                    if_(
                                        id("already"),
                                        [id("u")],
                                        [
                                            let_("recNode", TInt, call("map_get", acc(id("idx"), "recMap"), id("nm"), lit(-1))),
                                            let_("fArr", TInt, call("get_arr", id("recNode"), lit("fields"))),
                                            let_("fLen", TInt, if_(bin(">", id("fArr"), lit(0)), [call("json_len", id("fArr"))], [lit(0)])),
                                            let_("u1", TUsage, recExpr("Usage", {
                                                needsResultType: acc(id("u"), "needsResultType"),
                                                needsAlloc: bin("or", acc(id("u"), "needsAlloc"), id("isWrite")),
                                                needsViews: bin("or", acc(id("u"), "needsViews"), bin(">", id("fLen"), lit(0))),
                                                needsDV: acc(id("u"), "needsDV"),
                                                needsU8: acc(id("u"), "needsU8"),
                                                needsReadStr: acc(id("u"), "needsReadStr"),
                                                needsWriteStr: acc(id("u"), "needsWriteStr"),
                                                needsReadBytes: acc(id("u"), "needsReadBytes"),
                                                needsWriteBytes: acc(id("u"), "needsWriteBytes"),
                                                readRecords: if_(id("isWrite"), [acc(id("u"), "readRecords")], [call("map_set", acc(id("u"), "readRecords"), id("nm"), lit(1))]),
                                                writeRecords: if_(id("isWrite"), [call("map_set", acc(id("u"), "writeRecords"), id("nm"), lit(1))], [acc(id("u"), "writeRecords")]),
                                                readEnums: acc(id("u"), "readEnums"),
                                                writeEnums: acc(id("u"), "writeEnums"),
                                            })),
                                            if_(bin(">", id("fLen"), lit(0)), [call("mark_fields_usage", id("fArr"), lit(0), id("fLen"), id("isWrite"), id("idx"), id("u1"))], [id("u1")]),
                                        ],
                                    ),
                                ],
                                [
                                    if_(
                                        call("map_has", acc(id("idx"), "enumMap"), id("nm")),
                                        [
                                            let_("already", TBool, if_(id("isWrite"), [call("map_has", acc(id("u"), "writeEnums"), id("nm"))], [call("map_has", acc(id("u"), "readEnums"), id("nm"))])),
                                            if_(
                                                id("already"),
                                                [id("u")],
                                                [
                                                    let_("enNode", TInt, call("map_get", acc(id("idx"), "enumMap"), id("nm"), lit(-1))),
                                                    let_("vArr", TInt, call("get_arr", id("enNode"), lit("variants"))),
                                                    let_("vLen", TInt, if_(bin(">", id("vArr"), lit(0)), [call("json_len", id("vArr"))], [lit(0)])),
                                                    let_("u1", TUsage, recExpr("Usage", {
                                                        needsResultType: acc(id("u"), "needsResultType"),
                                                        needsAlloc: bin("or", acc(id("u"), "needsAlloc"), bin("and", id("isWrite"), bin(">", id("vLen"), lit(0)))),
                                                        needsViews: bin("or", acc(id("u"), "needsViews"), bin("or", un("not", id("isWrite")), bin(">", id("vLen"), lit(0)))),
                                                        needsDV: acc(id("u"), "needsDV"),
                                                        needsU8: acc(id("u"), "needsU8"),
                                                        needsReadStr: acc(id("u"), "needsReadStr"),
                                                        needsWriteStr: acc(id("u"), "needsWriteStr"),
                                                        needsReadBytes: acc(id("u"), "needsReadBytes"),
                                                        needsWriteBytes: acc(id("u"), "needsWriteBytes"),
                                                        readRecords: acc(id("u"), "readRecords"),
                                                        writeRecords: acc(id("u"), "writeRecords"),
                                                        readEnums: if_(id("isWrite"), [acc(id("u"), "readEnums")], [call("map_set", acc(id("u"), "readEnums"), id("nm"), lit(1))]),
                                                        writeEnums: if_(id("isWrite"), [call("map_set", acc(id("u"), "writeEnums"), id("nm"), lit(1))], [acc(id("u"), "writeEnums")]),
                                                    })),
                                                    if_(bin(">", id("vLen"), lit(0)), [call("mark_variants_usage", id("vArr"), lit(0), id("vLen"), id("isWrite"), id("idx"), id("u1"))], [id("u1")]),
                                                ],
                                            ),
                                        ],
                                        [id("u")],
                                    ),
                                ],
                            ),
                        ),
                        arm(
                            litPat("array"),
                            let_("u1", TUsage, recExpr("Usage", {
                                needsResultType: acc(id("u"), "needsResultType"),
                                needsAlloc: bin("or", acc(id("u"), "needsAlloc"), id("isWrite")),
                                needsViews: lit(true),
                                needsDV: lit(true),
                                needsU8: acc(id("u"), "needsU8"),
                                needsReadStr: acc(id("u"), "needsReadStr"),
                                needsWriteStr: acc(id("u"), "needsWriteStr"),
                                needsReadBytes: acc(id("u"), "needsReadBytes"),
                                needsWriteBytes: acc(id("u"), "needsWriteBytes"),
                                readRecords: acc(id("u"), "readRecords"),
                                writeRecords: acc(id("u"), "writeRecords"),
                                readEnums: acc(id("u"), "readEnums"),
                                writeEnums: acc(id("u"), "writeEnums"),
                            })),
                            call("mark_type_usage", call("get_obj", id("rt"), lit("element")), id("isWrite"), id("idx"), id("u1")),
                        ),
                        arm(
                            litPat("option"),
                            let_("u1", TUsage, recExpr("Usage", {
                                needsResultType: acc(id("u"), "needsResultType"),
                                needsAlloc: bin("or", acc(id("u"), "needsAlloc"), id("isWrite")),
                                needsViews: lit(true),
                                needsDV: lit(true),
                                needsU8: acc(id("u"), "needsU8"),
                                needsReadStr: acc(id("u"), "needsReadStr"),
                                needsWriteStr: acc(id("u"), "needsWriteStr"),
                                needsReadBytes: acc(id("u"), "needsReadBytes"),
                                needsWriteBytes: acc(id("u"), "needsWriteBytes"),
                                readRecords: acc(id("u"), "readRecords"),
                                writeRecords: acc(id("u"), "writeRecords"),
                                readEnums: acc(id("u"), "readEnums"),
                                writeEnums: acc(id("u"), "writeEnums"),
                            })),
                            call("mark_type_usage", call("get_obj", id("rt"), lit("inner")), id("isWrite"), id("idx"), id("u1")),
                        ),
                        arm(
                            litPat("result"),
                            let_("u1", TUsage, recExpr("Usage", {
                                needsResultType: lit(true),
                                needsAlloc: bin("or", acc(id("u"), "needsAlloc"), id("isWrite")),
                                needsViews: lit(true),
                                needsDV: lit(true),
                                needsU8: acc(id("u"), "needsU8"),
                                needsReadStr: acc(id("u"), "needsReadStr"),
                                needsWriteStr: acc(id("u"), "needsWriteStr"),
                                needsReadBytes: acc(id("u"), "needsReadBytes"),
                                needsWriteBytes: acc(id("u"), "needsWriteBytes"),
                                readRecords: acc(id("u"), "readRecords"),
                                writeRecords: acc(id("u"), "writeRecords"),
                                readEnums: acc(id("u"), "readEnums"),
                                writeEnums: acc(id("u"), "writeEnums"),
                            })),
                            let_("u2", TUsage, call("mark_type_usage", call("get_obj", id("rt"), lit("ok")), id("isWrite"), id("idx"), id("u1"))),
                            call("mark_type_usage", call("get_obj", id("rt"), lit("err")), id("isWrite"), id("idx"), id("u2")),
                        ),
                        arm(
                            litPat("tuple"),
                            let_("els", TInt, call("get_arr", id("rt"), lit("elements"))),
                            let_("eLen", TInt, if_(bin(">", id("els"), lit(0)), [call("json_len", id("els"))], [lit(0)])),
                            let_("u1", TUsage, recExpr("Usage", {
                                needsResultType: acc(id("u"), "needsResultType"),
                                needsAlloc: bin("or", acc(id("u"), "needsAlloc"), id("isWrite")),
                                needsViews: bin("or", acc(id("u"), "needsViews"), bin(">", id("eLen"), lit(0))),
                                needsDV: bin("or", acc(id("u"), "needsDV"), bin(">", id("eLen"), lit(0))),
                                needsU8: acc(id("u"), "needsU8"),
                                needsReadStr: acc(id("u"), "needsReadStr"),
                                needsWriteStr: acc(id("u"), "needsWriteStr"),
                                needsReadBytes: acc(id("u"), "needsReadBytes"),
                                needsWriteBytes: acc(id("u"), "needsWriteBytes"),
                                readRecords: acc(id("u"), "readRecords"),
                                writeRecords: acc(id("u"), "writeRecords"),
                                readEnums: acc(id("u"), "readEnums"),
                                writeEnums: acc(id("u"), "writeEnums"),
                            })),
                            if_(bin(">", id("eLen"), lit(0)), [call("mark_tuple_usage", id("els"), lit(0), id("eLen"), id("isWrite"), id("idx"), id("u1"))], [id("u1")]),
                        ),
                        arm(wildPat(), id("u")),
                    ),
                ],
            ),
        ],
    );

    const FN_SCAN_ALIAS_RESULTS = fnDef(
        "scan_alias_results",
        [["aliases", TArrInt], ["i", TInt], ["len", TInt], ["u", TUsage]],
        TUsage,
        [
            if_(
                bin(">=", id("i"), id("len")),
                [id("u")],
                [
                    let_("a", TInt, call("array_get", id("aliases"), id("i"))),
                    let_("u1", TUsage, call("mark_result_type", call("get_obj", id("a"), lit("definition")), id("u"))),
                    call("scan_alias_results", id("aliases"), bin("+", id("i"), lit(1)), id("len"), id("u1")),
                ],
            ),
        ],
    );

    const FN_SCAN_FIELDS_RESULTS = fnDef(
        "scan_fields_results",
        [["fArr", TInt], ["i", TInt], ["len", TInt], ["u", TUsage]],
        TUsage,
        [
            if_(
                bin(">=", id("i"), id("len")),
                [id("u")],
                [
                    let_("f", TInt, call("json_at", id("fArr"), id("i"))),
                    let_("u1", TUsage, call("mark_result_type", call("get_obj", id("f"), lit("type")), id("u"))),
                    call("scan_fields_results", id("fArr"), bin("+", id("i"), lit(1)), id("len"), id("u1")),
                ],
            ),
        ],
    );

    const FN_SCAN_REC_RESULTS = fnDef(
        "scan_rec_results",
        [["recs", TArrInt], ["i", TInt], ["len", TInt], ["u", TUsage]],
        TUsage,
        [
            if_(
                bin(">=", id("i"), id("len")),
                [id("u")],
                [
                    let_("r", TInt, call("array_get", id("recs"), id("i"))),
                    let_("fArr", TInt, call("get_arr", id("r"), lit("fields"))),
                    let_("u1", TUsage, if_(bin(">", id("fArr"), lit(0)), [call("scan_fields_results", id("fArr"), lit(0), call("json_len", id("fArr")), id("u"))], [id("u")])),
                    call("scan_rec_results", id("recs"), bin("+", id("i"), lit(1)), id("len"), id("u1")),
                ],
            ),
        ],
    );

    const FN_SCAN_VAR_RESULTS = fnDef(
        "scan_var_results",
        [["vArr", TInt], ["i", TInt], ["len", TInt], ["u", TUsage]],
        TUsage,
        [
            if_(
                bin(">=", id("i"), id("len")),
                [id("u")],
                [
                    let_("v", TInt, call("json_at", id("vArr"), id("i"))),
                    let_("fArr", TInt, call("get_arr", id("v"), lit("fields"))),
                    let_("u1", TUsage, if_(bin(">", id("fArr"), lit(0)), [call("scan_fields_results", id("fArr"), lit(0), call("json_len", id("fArr")), id("u"))], [id("u")])),
                    call("scan_var_results", id("vArr"), bin("+", id("i"), lit(1)), id("len"), id("u1")),
                ],
            ),
        ],
    );

    const FN_SCAN_ENUM_RESULTS = fnDef(
        "scan_enum_results",
        [["enums", TArrInt], ["i", TInt], ["len", TInt], ["u", TUsage]],
        TUsage,
        [
            if_(
                bin(">=", id("i"), id("len")),
                [id("u")],
                [
                    let_("en", TInt, call("array_get", id("enums"), id("i"))),
                    let_("vArr", TInt, call("get_arr", id("en"), lit("variants"))),
                    let_("u1", TUsage, if_(bin(">", id("vArr"), lit(0)), [call("scan_var_results", id("vArr"), lit(0), call("json_len", id("vArr")), id("u"))], [id("u")])),
                    call("scan_enum_results", id("enums"), bin("+", id("i"), lit(1)), id("len"), id("u1")),
                ],
            ),
        ],
    );

    const FN_MARK_FN_PARAMS_USAGE = fnDef(
        "mark_fn_params_usage",
        [["pArr", TInt], ["i", TInt], ["len", TInt], ["idx", TModIndex], ["u", TUsage]],
        TUsage,
        [
            if_(
                bin(">=", id("i"), id("len")),
                [id("u")],
                [
                    let_("p", TInt, call("json_at", id("pArr"), id("i"))),
                    let_("u1", TUsage, call("mark_type_usage", call("param_type", id("p"), id("idx")), lit(true), id("idx"), id("u"))),
                    call("mark_fn_params_usage", id("pArr"), bin("+", id("i"), lit(1)), id("len"), id("idx"), id("u1")),
                ],
            ),
        ],
    );

    const FN_COLLECT_USAGE_FNS = fnDef(
        "collect_usage_fns",
        [["fns", TArrInt], ["i", TInt], ["len", TInt], ["idx", TModIndex], ["u", TUsage]],
        TUsage,
        [
            if_(
                bin(">=", id("i"), id("len")),
                [id("u")],
                [
                    let_("fnNode", TInt, call("array_get", id("fns"), id("i"))),
                    let_("pArr", TInt, call("get_arr", id("fnNode"), lit("params"))),
                    let_("u1", TUsage, if_(bin(">", id("pArr"), lit(0)), [call("mark_fn_params_usage", id("pArr"), lit(0), call("json_len", id("pArr")), id("idx"), id("u"))], [id("u")])),
                    let_("u2", TUsage, if_(
                        call("is_void_return", id("fnNode"), id("idx")),
                        [id("u1")],
                        [call("mark_type_usage", call("fn_return_type", id("fnNode"), id("idx")), lit(false), id("idx"), id("u1"))],
                    )),
                    call("collect_usage_fns", id("fns"), bin("+", id("i"), lit(1)), id("len"), id("idx"), id("u2")),
                ],
            ),
        ],
    );

    const FN_COMPUTE_USAGE = fnDef(
        "compute_usage",
        [["idx", TModIndex]],
        TUsage,
        [
            let_("u0", TUsage, call("empty_usage")),
            let_("u1", TUsage, call("scan_alias_results", acc(id("idx"), "aliases"), lit(0), call("array_length", acc(id("idx"), "aliases")), id("u0"))),
            let_("u2", TUsage, call("scan_rec_results", acc(id("idx"), "records"), lit(0), call("array_length", acc(id("idx"), "records")), id("u1"))),
            let_("u3", TUsage, call("scan_enum_results", acc(id("idx"), "enums"), lit(0), call("array_length", acc(id("idx"), "enums")), id("u2"))),
            call("collect_usage_fns", acc(id("idx"), "exportedFns"), lit(0), call("array_length", acc(id("idx"), "exportedFns")), id("idx"), id("u3")),
        ],
    );

    // =========================================================================
    // 5. Value Marshaling Emitters (Decode / Encode / LoadSlot / StoreSlot)
    // =========================================================================

    const FN_EMIT_LOAD_SLOT = fnDef(
        "emit_load_slot",
        [["dvExpr", TStr], ["ptrExpr", TStr], ["offset", TInt], ["tNode", TInt], ["idx", TModIndex]],
        TStr,
        [
            let_("addr", TStr, if_(bin("==", id("offset"), lit(0)), [id("ptrExpr")], [cat(id("ptrExpr"), lit(" + "), call("intToString", id("offset")))])),
            let_("kind", TStr, call("slot_wasm_kind", id("tNode"), id("idx"))),
            if_(
                bin("==", id("kind"), lit("f64")),
                [cat(id("dvExpr"), lit(".getFloat64("), id("addr"), lit(", true)"))],
                [
                    if_(
                        bin("==", id("kind"), lit("i64")),
                        [cat(id("dvExpr"), lit(".getBigInt64("), id("addr"), lit(", true)"))],
                        [
                            let_("rawLoad", TStr, cat(id("dvExpr"), lit(".getInt32("), id("addr"), lit(", true)"))),
                            call("emit_decode_val", id("rawLoad"), id("tNode"), id("idx")),
                        ],
                    ),
                ],
            ),
        ],
    );

    const FN_EMIT_STORE_SLOT = fnDef(
        "emit_store_slot",
        [["dvExpr", TStr], ["ptrExpr", TStr], ["offset", TInt], ["encExpr", TStr], ["tNode", TInt], ["idx", TModIndex]],
        TStr,
        [
            let_("addr", TStr, if_(bin("==", id("offset"), lit(0)), [id("ptrExpr")], [cat(id("ptrExpr"), lit(" + "), call("intToString", id("offset")))])),
            let_("kind", TStr, call("slot_wasm_kind", id("tNode"), id("idx"))),
            if_(
                bin("==", id("kind"), lit("f64")),
                [cat(id("dvExpr"), lit(".setFloat64("), id("addr"), lit(", "), id("encExpr"), lit(", true)"))],
                [
                    if_(
                        bin("==", id("kind"), lit("i64")),
                        [cat(id("dvExpr"), lit(".setBigInt64("), id("addr"), lit(", "), id("encExpr"), lit(", true)"))],
                        [cat(id("dvExpr"), lit(".setInt32("), id("addr"), lit(", "), id("encExpr"), lit(", true)"))],
                    ),
                ],
            ),
        ],
    );

    const FN_TUPLE_LOADS_LOOP = fnDef(
        "tuple_loads_loop",
        [["elsArr", TInt], ["i", TInt], ["len", TInt], ["idx", TModIndex], ["acc", TArrStr]],
        TArrStr,
        [
            if_(
                bin(">=", id("i"), id("len")),
                [id("acc")],
                [
                    let_("el", TInt, call("json_at", id("elsArr"), id("i"))),
                    let_("ld", TStr, call("emit_load_slot", lit("__dv"), lit("__tupPtr"), bin("*", id("i"), lit(8)), id("el"), id("idx"))),
                    call("tuple_loads_loop", id("elsArr"), bin("+", id("i"), lit(1)), id("len"), id("idx"), call("array_push", id("acc"), id("ld"))),
                ],
            ),
        ],
    );

    const FN_EMIT_DECODE_VAL = fnDef(
        "emit_decode_val",
        [["rawExpr", TStr], ["tNode", TInt], ["idx", TModIndex]],
        TStr,
        [
            let_("rt", TInt, call("resolve_rt", id("tNode"), id("idx"), lit(0))),
            let_("k", TStr, call("get_str", id("rt"), lit("kind"), lit(""))),
            match_(
                id("k"),
                arm(
                    litPat("basic"),
                    match_(
                        call("get_str", id("rt"), lit("name"), lit("Int")),
                        arm(litPat("Bool"), cat(lit("("), id("rawExpr"), lit(" !== 0)"))),
                        arm(litPat("String"), cat(lit("__readString("), id("rawExpr"), lit(")"))),
                        arm(litPat("Bytes"), cat(lit("__readBytes("), id("rawExpr"), lit(")"))),
                        arm(wildPat(), id("rawExpr")),
                    ),
                ),
                arm(
                    litPat("named"),
                    let_("nm", TStr, call("get_str", id("rt"), lit("name"), lit(""))),
                    if_(
                        call("map_has", acc(id("idx"), "recMap"), id("nm")),
                        [cat(lit("__readRecord_"), id("nm"), lit("("), id("rawExpr"), lit(")"))],
                        [
                            if_(
                                call("map_has", acc(id("idx"), "enumMap"), id("nm")),
                                [cat(lit("__readEnum_"), id("nm"), lit("("), id("rawExpr"), lit(")"))],
                                [id("rawExpr")],
                            ),
                        ],
                    ),
                ),
                arm(
                    litPat("array"),
                    let_("elem", TInt, call("get_obj", id("rt"), lit("element"))),
                    let_("ek", TStr, call("slot_wasm_kind", id("elem"), id("idx"))),
                    let_("tsT", TStr, call("type_to_ts", id("rt"), id("idx"), lit(0))),
                    if_(
                        bin("==", id("ek"), lit("f64")),
                        [
                            cat(
                                lit("((__arrPtr: number): "), id("tsT"), lit(" => { const __dv = __getDV(); const __len = __dv.getInt32(__arrPtr, true); const __out: "),
                                id("tsT"), lit(" = []; for (let __i = 0; __i < __len; __i++) { __out.push(__dv.getFloat64(__arrPtr + 4 + __i * 8, true)); } return __out; })("),
                                id("rawExpr"), lit(")"),
                            ),
                        ],
                        [
                            if_(
                                bin("==", id("ek"), lit("i64")),
                                [
                                    cat(
                                        lit("((__arrPtr: number): "), id("tsT"), lit(" => { const __dv = __getDV(); const __len = __dv.getInt32(__arrPtr, true); const __out: "),
                                        id("tsT"), lit(" = []; for (let __i = 0; __i < __len; __i++) { __out.push(__dv.getBigInt64(__arrPtr + 4 + __i * 8, true)); } return __out; })("),
                                        id("rawExpr"), lit(")"),
                                    ),
                                ],
                                [
                                    let_("elemDec", TStr, call("emit_decode_val", lit("__elem"), id("elem"), id("idx"))),
                                    cat(
                                        lit("((__arrPtr: number): "), id("tsT"), lit(" => { const __dv = __getDV(); const __len = __dv.getInt32(__arrPtr, true); const __out: "),
                                        id("tsT"), lit(" = []; for (let __i = 0; __i < __len; __i++) { const __elem = __dv.getInt32(__arrPtr + 4 + __i * 4, true); __out.push("),
                                        id("elemDec"), lit("); } return __out; })("),
                                        id("rawExpr"), lit(")"),
                                    ),
                                ],
                            ),
                        ],
                    ),
                ),
                arm(
                    litPat("option"),
                    let_("inner", TInt, call("get_obj", id("rt"), lit("inner"))),
                    let_("tsT", TStr, call("type_to_ts", id("rt"), id("idx"), lit(0))),
                    let_("innerLoad", TStr, call("emit_load_slot", lit("__dv"), lit("__optPtr"), lit(8), id("inner"), id("idx"))),
                    cat(
                        lit("((__optPtr: number): "), id("tsT"), lit(" => { const __dv = __getDV(); if (__dv.getInt32(__optPtr, true) === 0) return null; return "),
                        id("innerLoad"), lit("; })("), id("rawExpr"), lit(")"),
                    ),
                ),
                arm(
                    litPat("result"),
                    let_("okT", TInt, call("get_obj", id("rt"), lit("ok"))),
                    let_("errT", TInt, call("get_obj", id("rt"), lit("err"))),
                    let_("tsT", TStr, call("type_to_ts", id("rt"), id("idx"), lit(0))),
                    let_("okLoad", TStr, call("emit_load_slot", lit("__dv"), lit("__resPtr"), lit(8), id("okT"), id("idx"))),
                    let_("errLoad", TStr, call("emit_load_slot", lit("__dv"), lit("__resPtr"), lit(8), id("errT"), id("idx"))),
                    cat(
                        lit("((__resPtr: number): "), id("tsT"), lit(" => { const __dv = __getDV(); if (__dv.getInt32(__resPtr, true) === 0) { return { ok: true, value: "),
                        id("okLoad"), lit(" }; } return { ok: false, error: "), id("errLoad"), lit(" }; })("), id("rawExpr"), lit(")"),
                    ),
                ),
                arm(
                    litPat("tuple"),
                    let_("els", TInt, call("get_arr", id("rt"), lit("elements"))),
                    let_("eLen", TInt, if_(bin(">", id("els"), lit(0)), [call("json_len", id("els"))], [lit(0)])),
                    if_(
                        bin("==", id("eLen"), lit(0)),
                        [cat(lit("((__tupPtr: number): [] => { void __tupPtr; return []; })("), id("rawExpr"), lit(")"))],
                        [
                            let_("tsT", TStr, call("type_to_ts", id("rt"), id("idx"), lit(0))),
                            let_("emptyLds", TArrStr, arrLit()),
                            let_("lds", TArrStr, call("tuple_loads_loop", id("els"), lit(0), id("eLen"), id("idx"), id("emptyLds"))),
                            cat(
                                lit("((__tupPtr: number): "), id("tsT"), lit(" => { const __dv = __getDV(); return ["),
                                call("join_str", id("lds"), lit(", ")), lit("]; })("), id("rawExpr"), lit(")"),
                            ),
                        ],
                    ),
                ),
                arm(wildPat(), id("rawExpr")),
            ),
        ],
    );

    const FN_TUPLE_PREWRITES_LOOP = fnDef(
        "tuple_prewrites_loop",
        [["elsArr", TInt], ["i", TInt], ["len", TInt], ["idx", TModIndex], ["acc", TArrStr]],
        TArrStr,
        [
            if_(
                bin(">=", id("i"), id("len")),
                [id("acc")],
                [
                    let_("el", TInt, call("json_at", id("elsArr"), id("i"))),
                    let_("si", TStr, call("intToString", id("i"))),
                    let_("enc", TStr, call("emit_encode_val", cat(lit("__val["), id("si"), lit("]")), id("el"), id("idx"))),
                    let_("stmt", TStr, cat(lit("const __e"), id("si"), lit(" = "), id("enc"), lit(";"))),
                    call("tuple_prewrites_loop", id("elsArr"), bin("+", id("i"), lit(1)), id("len"), id("idx"), call("array_push", id("acc"), id("stmt"))),
                ],
            ),
        ],
    );

    const FN_TUPLE_STORES_LOOP = fnDef(
        "tuple_stores_loop",
        [["elsArr", TInt], ["i", TInt], ["len", TInt], ["idx", TModIndex], ["acc", TArrStr]],
        TArrStr,
        [
            if_(
                bin(">=", id("i"), id("len")),
                [id("acc")],
                [
                    let_("el", TInt, call("json_at", id("elsArr"), id("i"))),
                    let_("si", TStr, call("intToString", id("i"))),
                    let_("st", TStr, cat(call("emit_store_slot", lit("__dv"), lit("__ptr"), bin("*", id("i"), lit(8)), bin("+", lit("__e"), id("si")), id("el"), id("idx")), lit(";"))),
                    call("tuple_stores_loop", id("elsArr"), bin("+", id("i"), lit(1)), id("len"), id("idx"), call("array_push", id("acc"), id("st"))),
                ],
            ),
        ],
    );

    const FN_EMIT_ENCODE_VAL = fnDef(
        "emit_encode_val",
        [["valExpr", TStr], ["tNode", TInt], ["idx", TModIndex]],
        TStr,
        [
            let_("rt", TInt, call("resolve_rt", id("tNode"), id("idx"), lit(0))),
            let_("k", TStr, call("get_str", id("rt"), lit("kind"), lit(""))),
            let_("magicStr", TStr, call("intToString", lit(ARRAY_MAGIC_INT))),
            match_(
                id("k"),
                arm(
                    litPat("basic"),
                    match_(
                        call("get_str", id("rt"), lit("name"), lit("Int")),
                        arm(litPat("Int"), cat(lit("("), id("valExpr"), lit(" | 0)"))),
                        arm(litPat("Float"), id("valExpr")),
                        arm(litPat("Int64"), id("valExpr")),
                        arm(litPat("Bool"), cat(lit("("), id("valExpr"), lit(" ? 1 : 0)"))),
                        arm(litPat("String"), cat(lit("__writeString("), id("valExpr"), lit(")"))),
                        arm(litPat("Bytes"), cat(lit("__writeBytes("), id("valExpr"), lit(")"))),
                        arm(wildPat(), cat(lit("("), id("valExpr"), lit(" | 0)"))),
                    ),
                ),
                arm(
                    litPat("named"),
                    let_("nm", TStr, call("get_str", id("rt"), lit("name"), lit(""))),
                    if_(
                        call("map_has", acc(id("idx"), "recMap"), id("nm")),
                        [cat(lit("__writeRecord_"), id("nm"), lit("("), id("valExpr"), lit(")"))],
                        [
                            if_(
                                call("map_has", acc(id("idx"), "enumMap"), id("nm")),
                                [cat(lit("__writeEnum_"), id("nm"), lit("("), id("valExpr"), lit(")"))],
                                [cat(lit("("), id("valExpr"), lit(" | 0)"))],
                            ),
                        ],
                    ),
                ),
                arm(
                    litPat("array"),
                    let_("elem", TInt, call("get_obj", id("rt"), lit("element"))),
                    let_("ek", TStr, call("slot_wasm_kind", id("elem"), id("idx"))),
                    let_("tsT", TStr, call("type_to_ts", id("rt"), id("idx"), lit(0))),
                    if_(
                        bin("==", id("ek"), lit("f64")),
                        [
                            cat(
                                lit("((__items: "), id("tsT"), lit("): number => { const __base = __alloc(12 + __items.length * 8); const __dv = __getDV(); __dv.setInt32(__base, "),
                                id("magicStr"), lit(", true); __dv.setInt32(__base + 4, __items.length, true); const __ptr = __base + 8; __dv.setInt32(__ptr, __items.length, true); for (let __i = 0; __i < __items.length; __i++) { __dv.setFloat64(__ptr + 4 + __i * 8, __items[__i] ?? 0, true); } return __ptr; })("),
                                id("valExpr"), lit(")"),
                            ),
                        ],
                        [
                            if_(
                                bin("==", id("ek"), lit("i64")),
                                [
                                    cat(
                                        lit("((__items: "), id("tsT"), lit("): number => { const __base = __alloc(12 + __items.length * 8); const __dv = __getDV(); __dv.setInt32(__base, "),
                                        id("magicStr"), lit(", true); __dv.setInt32(__base + 4, __items.length, true); const __ptr = __base + 8; __dv.setInt32(__ptr, __items.length, true); for (let __i = 0; __i < __items.length; __i++) { __dv.setBigInt64(__ptr + 4 + __i * 8, __items[__i] ?? 0n, true); } return __ptr; })("),
                                        id("valExpr"), lit(")"),
                                    ),
                                ],
                                [
                                    let_("elemEnc", TStr, call("emit_encode_val", lit("__el"), id("elem"), id("idx"))),
                                    cat(
                                        lit("((__items: "), id("tsT"), lit("): number => { const __rawElems = __items.map((__el) => "),
                                        id("elemEnc"), lit("); const __base = __alloc(12 + __rawElems.length * 4); const __dv = __getDV(); __dv.setInt32(__base, "),
                                        id("magicStr"), lit(", true); __dv.setInt32(__base + 4, __rawElems.length, true); const __ptr = __base + 8; __dv.setInt32(__ptr, __rawElems.length, true); for (let __i = 0; __i < __rawElems.length; __i++) { __dv.setInt32(__ptr + 4 + __i * 4, __rawElems[__i] ?? 0, true); } return __ptr; })("),
                                        id("valExpr"), lit(")"),
                                    ),
                                ],
                            ),
                        ],
                    ),
                ),
                arm(
                    litPat("option"),
                    let_("inner", TInt, call("get_obj", id("rt"), lit("inner"))),
                    let_("tsT", TStr, call("type_to_ts", id("rt"), id("idx"), lit(0))),
                    let_("innerEnc", TStr, call("emit_encode_val", lit("__val"), id("inner"), id("idx"))),
                    let_("innerSt", TStr, call("emit_store_slot", lit("__dv"), lit("__ptr"), lit(8), lit("__inner"), id("inner"), id("idx"))),
                    cat(
                        lit("((__val: "), id("tsT"), lit("): number => { if (__val === null || __val === undefined) { const __ptr = __alloc(8); const __dv = __getDV(); __dv.setInt32(__ptr, 0, true); return __ptr; } const __inner = "),
                        id("innerEnc"), lit("; const __ptr = __alloc(16); const __dv = __getDV(); __dv.setInt32(__ptr, 1, true); "),
                        id("innerSt"), lit("; return __ptr; })("), id("valExpr"), lit(")"),
                    ),
                ),
                arm(
                    litPat("result"),
                    let_("okT", TInt, call("get_obj", id("rt"), lit("ok"))),
                    let_("errT", TInt, call("get_obj", id("rt"), lit("err"))),
                    let_("tsT", TStr, call("type_to_ts", id("rt"), id("idx"), lit(0))),
                    let_("okEnc", TStr, call("emit_encode_val", lit("__val.value"), id("okT"), id("idx"))),
                    let_("okSt", TStr, call("emit_store_slot", lit("__dv"), lit("__ptr"), lit(8), lit("__payload"), id("okT"), id("idx"))),
                    let_("errEnc", TStr, call("emit_encode_val", lit("__val.error"), id("errT"), id("idx"))),
                    let_("errSt", TStr, call("emit_store_slot", lit("__dv"), lit("__ptr"), lit(8), lit("__payload"), id("errT"), id("idx"))),
                    cat(
                        lit("((__val: "), id("tsT"), lit("): number => { if (__val.ok) { const __payload = "),
                        id("okEnc"), lit("; const __ptr = __alloc(16); const __dv = __getDV(); __dv.setInt32(__ptr, 0, true); "),
                        id("okSt"), lit("; return __ptr; } const __payload = "),
                        id("errEnc"), lit("; const __ptr = __alloc(16); const __dv = __getDV(); __dv.setInt32(__ptr, 1, true); "),
                        id("errSt"), lit("; return __ptr; })("), id("valExpr"), lit(")"),
                    ),
                ),
                arm(
                    litPat("tuple"),
                    let_("els", TInt, call("get_arr", id("rt"), lit("elements"))),
                    let_("eLen", TInt, if_(bin(">", id("els"), lit(0)), [call("json_len", id("els"))], [lit(0)])),
                    if_(
                        bin("==", id("eLen"), lit(0)),
                        [cat(lit("((__val: []): number => { void __val; return __alloc(0); })("), id("valExpr"), lit(")"))],
                        [
                            let_("tsT", TStr, call("type_to_ts", id("rt"), id("idx"), lit(0))),
                            let_("emptyP", TArrStr, arrLit()),
                            let_("emptyS", TArrStr, arrLit()),
                            let_("pre", TArrStr, call("tuple_prewrites_loop", id("els"), lit(0), id("eLen"), id("idx"), id("emptyP"))),
                            let_("sts", TArrStr, call("tuple_stores_loop", id("els"), lit(0), id("eLen"), id("idx"), id("emptyS"))),
                            cat(
                                lit("((__val: "), id("tsT"), lit("): number => { "),
                                call("join_str", id("pre"), lit(" ")),
                                lit(" const __ptr = __alloc("), call("intToString", bin("*", id("eLen"), lit(8))),
                                lit("); const __dv = __getDV(); "),
                                call("join_str", id("sts"), lit(" ")),
                                lit(" return __ptr; })("), id("valExpr"), lit(")"),
                            ),
                        ],
                    ),
                ),
                arm(wildPat(), cat(lit("("), id("valExpr"), lit(" | 0)"))),
            ),
        ],
    );

    // =========================================================================
    // 6. Type Declaration & Helper Function Emitters
    // =========================================================================

    const FN_EMIT_ALIASES_LOOP = fnDef(
        "emit_aliases_loop",
        [["aliases", TArrInt], ["i", TInt], ["len", TInt], ["idx", TModIndex], ["lines", TArrStr]],
        TArrStr,
        [
            if_(
                bin(">=", id("i"), id("len")),
                [id("lines")],
                [
                    let_("a", TInt, call("array_get", id("aliases"), id("i"))),
                    let_("nm", TStr, call("get_str", id("a"), lit("name"), lit(""))),
                    let_("tsT", TStr, call("type_to_ts", call("get_obj", id("a"), lit("definition")), id("idx"), lit(0))),
                    let_("l1", TArrStr, call("array_push", id("lines"), cat(lit("export type "), id("nm"), lit(" = "), id("tsT"), lit(";")))),
                    let_("l2", TArrStr, call("array_push", id("l1"), lit(""))),
                    call("emit_aliases_loop", id("aliases"), bin("+", id("i"), lit(1)), id("len"), id("idx"), id("l2")),
                ],
            ),
        ],
    );

    const FN_EMIT_REC_FIELDS_TS = fnDef(
        "emit_rec_fields_ts",
        [["fArr", TInt], ["i", TInt], ["len", TInt], ["idx", TModIndex], ["lines", TArrStr]],
        TArrStr,
        [
            if_(
                bin(">=", id("i"), id("len")),
                [id("lines")],
                [
                    let_("f", TInt, call("json_at", id("fArr"), id("i"))),
                    let_("fnm", TStr, call("format_prop_key", call("get_str", id("f"), lit("name"), lit("")))),
                    let_("fts", TStr, call("type_to_ts", call("get_obj", id("f"), lit("type")), id("idx"), lit(0))),
                    let_("l1", TArrStr, call("array_push", id("lines"), cat(lit("    "), id("fnm"), lit(": "), id("fts"), lit(";")))),
                    call("emit_rec_fields_ts", id("fArr"), bin("+", id("i"), lit(1)), id("len"), id("idx"), id("l1")),
                ],
            ),
        ],
    );

    const FN_EMIT_RECORDS_LOOP = fnDef(
        "emit_records_loop",
        [["recs", TArrInt], ["i", TInt], ["len", TInt], ["idx", TModIndex], ["lines", TArrStr]],
        TArrStr,
        [
            if_(
                bin(">=", id("i"), id("len")),
                [id("lines")],
                [
                    let_("r", TInt, call("array_get", id("recs"), id("i"))),
                    let_("nm", TStr, call("get_str", id("r"), lit("name"), lit(""))),
                    let_("fArr", TInt, call("get_arr", id("r"), lit("fields"))),
                    let_("l1", TArrStr, call("array_push", id("lines"), cat(lit("export interface "), id("nm"), lit(" {")))),
                    let_("l2", TArrStr, if_(bin(">", id("fArr"), lit(0)), [call("emit_rec_fields_ts", id("fArr"), lit(0), call("json_len", id("fArr")), id("idx"), id("l1"))], [id("l1")])),
                    let_("l3", TArrStr, call("array_push", call("array_push", id("l2"), lit("}")), lit(""))),
                    call("emit_records_loop", id("recs"), bin("+", id("i"), lit(1)), id("len"), id("idx"), id("l3")),
                ],
            ),
        ],
    );

    const FN_EMIT_VAR_FIELDS_INLINE = fnDef(
        "emit_var_fields_inline",
        [["fArr", TInt], ["i", TInt], ["len", TInt], ["idx", TModIndex], ["acc", TArrStr]],
        TArrStr,
        [
            if_(
                bin(">=", id("i"), id("len")),
                [id("acc")],
                [
                    let_("f", TInt, call("json_at", id("fArr"), id("i"))),
                    let_("fnm", TStr, call("format_prop_key", call("get_str", id("f"), lit("name"), lit("")))),
                    let_("fts", TStr, call("type_to_ts", call("get_obj", id("f"), lit("type")), id("idx"), lit(0))),
                    call("emit_var_fields_inline", id("fArr"), bin("+", id("i"), lit(1)), id("len"), id("idx"), call("array_push", id("acc"), cat(id("fnm"), lit(": "), id("fts")))),
                ],
            ),
        ],
    );

    const FN_EMIT_ENUM_VARIANTS_TS = fnDef(
        "emit_enum_variants_ts",
        [["vArr", TInt], ["i", TInt], ["len", TInt], ["idx", TModIndex], ["lines", TArrStr]],
        TArrStr,
        [
            if_(
                bin(">=", id("i"), id("len")),
                [id("lines")],
                [
                    let_("v", TInt, call("json_at", id("vArr"), id("i"))),
                    let_("vnm", TStr, call("quote_str", call("get_str", id("v"), lit("name"), lit("")))),
                    let_("fArr", TInt, call("get_arr", id("v"), lit("fields"))),
                    let_("fLen", TInt, if_(bin(">", id("fArr"), lit(0)), [call("json_len", id("fArr"))], [lit(0)])),
                    let_("sfx", TStr, if_(bin("==", bin("+", id("i"), lit(1)), id("len")), [lit(";")], [lit("")])),
                    let_("line", TStr, if_(
                        bin("==", id("fLen"), lit(0)),
                        [cat(lit("    | { tag: "), id("vnm"), lit(" }"), id("sfx"))],
                        [
                            let_("emptyFP", TArrStr, arrLit()),
                            let_("fp", TArrStr, call("emit_var_fields_inline", id("fArr"), lit(0), id("fLen"), id("idx"), id("emptyFP"))),
                            cat(lit("    | { tag: "), id("vnm"), lit("; "), call("join_str", id("fp"), lit("; ")), lit(" }"), id("sfx")),
                        ],
                    )),
                    call("emit_enum_variants_ts", id("vArr"), bin("+", id("i"), lit(1)), id("len"), id("idx"), call("array_push", id("lines"), id("line"))),
                ],
            ),
        ],
    );

    const FN_EMIT_ENUMS_LOOP = fnDef(
        "emit_enums_loop",
        [["enums", TArrInt], ["i", TInt], ["len", TInt], ["idx", TModIndex], ["lines", TArrStr]],
        TArrStr,
        [
            if_(
                bin(">=", id("i"), id("len")),
                [id("lines")],
                [
                    let_("en", TInt, call("array_get", id("enums"), id("i"))),
                    let_("nm", TStr, call("get_str", id("en"), lit("name"), lit(""))),
                    let_("vArr", TInt, call("get_arr", id("en"), lit("variants"))),
                    let_("vLen", TInt, if_(bin(">", id("vArr"), lit(0)), [call("json_len", id("vArr"))], [lit(0)])),
                    let_("lNext", TArrStr, if_(
                        bin("==", id("vLen"), lit(0)),
                        [call("array_push", call("array_push", id("lines"), cat(lit("export type "), id("nm"), lit(" = never;"))), lit(""))],
                        [
                            let_("l1", TArrStr, call("array_push", id("lines"), cat(lit("export type "), id("nm"), lit(" =")))),
                            let_("l2", TArrStr, call("emit_enum_variants_ts", id("vArr"), lit(0), id("vLen"), id("idx"), id("l1"))),
                            call("array_push", id("l2"), lit("")),
                        ],
                    )),
                    call("emit_enums_loop", id("enums"), bin("+", id("i"), lit(1)), id("len"), id("idx"), id("lNext")),
                ],
            ),
        ],
    );

    // Format TS parameter list for a FunctionDef
    const FN_FORMAT_TS_PARAMS_LOOP = fnDef(
        "format_ts_params_loop",
        [["pArr", TInt], ["i", TInt], ["len", TInt], ["idx", TModIndex], ["acc", TArrStr]],
        TArrStr,
        [
            if_(
                bin(">=", id("i"), id("len")),
                [id("acc")],
                [
                    let_("p", TInt, call("json_at", id("pArr"), id("i"))),
                    let_("pnm", TStr, call("safe_param_ident", call("get_str", id("p"), lit("name"), lit("")), id("i"))),
                    let_("pts", TStr, call("type_to_ts", call("param_type", id("p"), id("idx")), id("idx"), lit(0))),
                    call("format_ts_params_loop", id("pArr"), bin("+", id("i"), lit(1)), id("len"), id("idx"), call("array_push", id("acc"), cat(id("pnm"), lit(": "), id("pts")))),
                ],
            ),
        ],
    );

    const FN_FORMAT_TS_PARAMS = fnDef(
        "format_ts_params",
        [["fnNode", TInt], ["idx", TModIndex]],
        TStr,
        [
            let_("pArr", TInt, call("get_arr", id("fnNode"), lit("params"))),
            if_(
                bin("<=", id("pArr"), lit(0)),
                [lit("")],
                [
                    let_("emptyP", TArrStr, arrLit()),
                    call("join_str", call("format_ts_params_loop", id("pArr"), lit(0), call("json_len", id("pArr")), id("idx"), id("emptyP")), lit(", ")),
                ],
            ),
        ],
    );

    const FN_EMIT_BRIDGE_IFACE_FNS = fnDef(
        "emit_bridge_iface_fns",
        [["fns", TArrInt], ["i", TInt], ["len", TInt], ["idx", TModIndex], ["lines", TArrStr]],
        TArrStr,
        [
            if_(
                bin(">=", id("i"), id("len")),
                [id("lines")],
                [
                    let_("fnNode", TInt, call("array_get", id("fns"), id("i"))),
                    let_("nm", TStr, call("format_prop_key", call("get_str", id("fnNode"), lit("name"), lit("")))),
                    let_("pStr", TStr, call("format_ts_params", id("fnNode"), id("idx"))),
                    let_("rStr", TStr, if_(call("is_void_return", id("fnNode"), id("idx")), [lit("void")], [call("type_to_ts", call("fn_return_type", id("fnNode"), id("idx")), id("idx"), lit(0))])),
                    let_("l1", TArrStr, call("array_push", id("lines"), cat(lit("    "), id("nm"), lit("("), id("pStr"), lit("): "), id("rStr"), lit(";")))),
                    call("emit_bridge_iface_fns", id("fns"), bin("+", id("i"), lit(1)), id("len"), id("idx"), id("l1")),
                ],
            ),
        ],
    );

    // Record reader & writer helpers
    const FN_EMIT_REC_READ_FIELDS = fnDef(
        "emit_rec_read_fields",
        [["fArr", TInt], ["i", TInt], ["len", TInt], ["idx", TModIndex], ["lines", TArrStr]],
        TArrStr,
        [
            if_(
                bin(">=", id("i"), id("len")),
                [id("lines")],
                [
                    let_("f", TInt, call("json_at", id("fArr"), id("i"))),
                    let_("fnm", TStr, call("format_prop_key", call("get_str", id("f"), lit("name"), lit("")))),
                    let_("ld", TStr, call("emit_load_slot", lit("dv"), lit("ptr"), bin("*", id("i"), lit(8)), call("get_obj", id("f"), lit("type")), id("idx"))),
                    call("emit_rec_read_fields", id("fArr"), bin("+", id("i"), lit(1)), id("len"), id("idx"), call("array_push", id("lines"), cat(lit("            "), id("fnm"), lit(": "), id("ld"), lit(",")))),
                ],
            ),
        ],
    );

    const FN_EMIT_REC_WRITE_ENC = fnDef(
        "emit_rec_write_enc",
        [["fArr", TInt], ["i", TInt], ["len", TInt], ["idx", TModIndex], ["lines", TArrStr]],
        TArrStr,
        [
            if_(
                bin(">=", id("i"), id("len")),
                [id("lines")],
                [
                    let_("f", TInt, call("json_at", id("fArr"), id("i"))),
                    let_("accExpr", TStr, call("format_prop_access", lit("val"), call("get_str", id("f"), lit("name"), lit("")))),
                    let_("enc", TStr, call("emit_encode_val", id("accExpr"), call("get_obj", id("f"), lit("type")), id("idx"))),
                    let_("l1", TArrStr, call("array_push", id("lines"), cat(lit("        const __f"), call("intToString", id("i")), lit(" = "), id("enc"), lit(";")))),
                    call("emit_rec_write_enc", id("fArr"), bin("+", id("i"), lit(1)), id("len"), id("idx"), id("l1")),
                ],
            ),
        ],
    );

    const FN_EMIT_REC_WRITE_ST = fnDef(
        "emit_rec_write_st",
        [["fArr", TInt], ["i", TInt], ["len", TInt], ["idx", TModIndex], ["lines", TArrStr]],
        TArrStr,
        [
            if_(
                bin(">=", id("i"), id("len")),
                [id("lines")],
                [
                    let_("f", TInt, call("json_at", id("fArr"), id("i"))),
                    let_("st", TStr, call("emit_store_slot", lit("__cachedDV"), lit("ptr"), bin("*", id("i"), lit(8)), bin("+", lit("__f"), call("intToString", id("i"))), call("get_obj", id("f"), lit("type")), id("idx"))),
                    call("emit_rec_write_st", id("fArr"), bin("+", id("i"), lit(1)), id("len"), id("idx"), call("array_push", id("lines"), cat(lit("        "), id("st"), lit(";")))),
                ],
            ),
        ],
    );

    const FN_EMIT_REC_HELPERS_LOOP = fnDef(
        "emit_rec_helpers_loop",
        [["recs", TArrInt], ["i", TInt], ["len", TInt], ["idx", TModIndex], ["u", TUsage], ["lines", TArrStr]],
        TArrStr,
        [
            if_(
                bin(">=", id("i"), id("len")),
                [id("lines")],
                [
                    let_("r", TInt, call("array_get", id("recs"), id("i"))),
                    let_("nm", TStr, call("get_str", id("r"), lit("name"), lit(""))),
                    let_("fArr", TInt, call("get_arr", id("r"), lit("fields"))),
                    let_("fLen", TInt, if_(bin(">", id("fArr"), lit(0)), [call("json_len", id("fArr"))], [lit(0)])),
                    let_("lAfterRead", TArrStr, if_(
                        call("map_has", acc(id("u"), "readRecords"), id("nm")),
                        [
                            let_("lr0", TArrStr, call("array_push", call("array_push", id("lines"), lit("")), cat(lit("    function __readRecord_"), id("nm"), lit("(ptr: number): "), id("nm"), lit(" {")))),
                            if_(
                                bin("==", id("fLen"), lit(0)),
                                [call("array_push", call("array_push", call("array_push", id("lr0"), lit("        void ptr;")), lit("        return {};")), lit("    }"))],
                                [
                                    let_("lr1", TArrStr, call("array_push", call("array_push", call("array_push", id("lr0"), lit("        __syncViews();")), lit("        const dv = __cachedDV;")), lit("        return {"))),
                                    let_("lr2", TArrStr, call("emit_rec_read_fields", id("fArr"), lit(0), id("fLen"), id("idx"), id("lr1"))),
                                    call("array_push", call("array_push", id("lr2"), lit("        };")), lit("    }")),
                                ],
                            ),
                        ],
                        [id("lines")],
                    )),
                    let_("lAfterWrite", TArrStr, if_(
                        call("map_has", acc(id("u"), "writeRecords"), id("nm")),
                        [
                            let_("lw0", TArrStr, call("array_push", call("array_push", id("lAfterRead"), lit("")), cat(lit("    function __writeRecord_"), id("nm"), lit("(val: "), id("nm"), lit("): number {")))),
                            if_(
                                bin("==", id("fLen"), lit(0)),
                                [call("array_push", call("array_push", call("array_push", id("lw0"), lit("        void val;")), lit("        return __alloc(0);")), lit("    }"))],
                                [
                                    let_("lw1", TArrStr, call("emit_rec_write_enc", id("fArr"), lit(0), id("fLen"), id("idx"), id("lw0"))),
                                    let_("lw2", TArrStr, call("array_push", call("array_push", id("lw1"), cat(lit("        const ptr = __alloc("), call("intToString", bin("*", id("fLen"), lit(8))), lit(");"))), lit("        __syncViews();"))),
                                    let_("lw3", TArrStr, call("emit_rec_write_st", id("fArr"), lit(0), id("fLen"), id("idx"), id("lw2"))),
                                    call("array_push", call("array_push", id("lw3"), lit("        return ptr;")), lit("    }")),
                                ],
                            ),
                        ],
                        [id("lAfterRead")],
                    )),
                    call("emit_rec_helpers_loop", id("recs"), bin("+", id("i"), lit(1)), id("len"), id("idx"), id("u"), id("lAfterWrite")),
                ],
            ),
        ],
    );

    // Enum reader & writer helpers
    const FN_EMIT_ENUM_READ_VAR_FIELDS = fnDef(
        "emit_enum_read_var_fields",
        [["fArr", TInt], ["i", TInt], ["len", TInt], ["idx", TModIndex], ["lines", TArrStr]],
        TArrStr,
        [
            if_(
                bin(">=", id("i"), id("len")),
                [id("lines")],
                [
                    let_("f", TInt, call("json_at", id("fArr"), id("i"))),
                    let_("fnm", TStr, call("format_prop_key", call("get_str", id("f"), lit("name"), lit("")))),
                    let_("ld", TStr, call("emit_load_slot", lit("dv"), lit("ptr"), bin("+", lit(8), bin("*", id("i"), lit(8))), call("get_obj", id("f"), lit("type")), id("idx"))),
                    call("emit_enum_read_var_fields", id("fArr"), bin("+", id("i"), lit(1)), id("len"), id("idx"), call("array_push", id("lines"), cat(lit("                    "), id("fnm"), lit(": "), id("ld"), lit(",")))),
                ],
            ),
        ],
    );

    const FN_EMIT_ENUM_READ_CASES = fnDef(
        "emit_enum_read_cases",
        [["vArr", TInt], ["tag", TInt], ["len", TInt], ["idx", TModIndex], ["lines", TArrStr]],
        TArrStr,
        [
            if_(
                bin(">=", id("tag"), id("len")),
                [id("lines")],
                [
                    let_("v", TInt, call("json_at", id("vArr"), id("tag"))),
                    let_("vnm", TStr, call("quote_str", call("get_str", id("v"), lit("name"), lit("")))),
                    let_("fArr", TInt, call("get_arr", id("v"), lit("fields"))),
                    let_("fLen", TInt, if_(bin(">", id("fArr"), lit(0)), [call("json_len", id("fArr"))], [lit(0)])),
                    let_("l1", TArrStr, call("array_push", id("lines"), cat(lit("            case "), call("intToString", id("tag")), lit(":")))),
                    let_("l2", TArrStr, if_(
                        bin("==", id("fLen"), lit(0)),
                        [call("array_push", id("l1"), cat(lit("                return { tag: "), id("vnm"), lit(" };")))],
                        [
                            let_("la", TArrStr, call("array_push", call("array_push", id("l1"), lit("                return {")), cat(lit("                    tag: "), id("vnm"), lit(",")))),
                            let_("lb", TArrStr, call("emit_enum_read_var_fields", id("fArr"), lit(0), id("fLen"), id("idx"), id("la"))),
                            call("array_push", id("lb"), lit("                };")),
                        ],
                    )),
                    call("emit_enum_read_cases", id("vArr"), bin("+", id("tag"), lit(1)), id("len"), id("idx"), id("l2")),
                ],
            ),
        ],
    );

    const FN_EMIT_ENUM_WRITE_ENC = fnDef(
        "emit_enum_write_enc",
        [["fArr", TInt], ["i", TInt], ["len", TInt], ["idx", TModIndex], ["lines", TArrStr]],
        TArrStr,
        [
            if_(
                bin(">=", id("i"), id("len")),
                [id("lines")],
                [
                    let_("f", TInt, call("json_at", id("fArr"), id("i"))),
                    let_("accExpr", TStr, call("format_prop_access", lit("val"), call("get_str", id("f"), lit("name"), lit("")))),
                    let_("enc", TStr, call("emit_encode_val", id("accExpr"), call("get_obj", id("f"), lit("type")), id("idx"))),
                    call("emit_enum_write_enc", id("fArr"), bin("+", id("i"), lit(1)), id("len"), id("idx"), call("array_push", id("lines"), cat(lit("                const __f"), call("intToString", id("i")), lit(" = "), id("enc"), lit(";")))),
                ],
            ),
        ],
    );

    const FN_EMIT_ENUM_WRITE_ST = fnDef(
        "emit_enum_write_st",
        [["fArr", TInt], ["i", TInt], ["len", TInt], ["idx", TModIndex], ["lines", TArrStr]],
        TArrStr,
        [
            if_(
                bin(">=", id("i"), id("len")),
                [id("lines")],
                [
                    let_("f", TInt, call("json_at", id("fArr"), id("i"))),
                    let_("st", TStr, call("emit_store_slot", lit("__cachedDV"), lit("ptr"), bin("+", lit(8), bin("*", id("i"), lit(8))), bin("+", lit("__f"), call("intToString", id("i"))), call("get_obj", id("f"), lit("type")), id("idx"))),
                    call("emit_enum_write_st", id("fArr"), bin("+", id("i"), lit(1)), id("len"), id("idx"), call("array_push", id("lines"), cat(lit("                "), id("st"), lit(";")))),
                ],
            ),
        ],
    );

    const FN_EMIT_ENUM_WRITE_CASES = fnDef(
        "emit_enum_write_cases",
        [["vArr", TInt], ["tag", TInt], ["len", TInt], ["idx", TModIndex], ["lines", TArrStr]],
        TArrStr,
        [
            if_(
                bin(">=", id("tag"), id("len")),
                [id("lines")],
                [
                    let_("v", TInt, call("json_at", id("vArr"), id("tag"))),
                    let_("vnm", TStr, call("quote_str", call("get_str", id("v"), lit("name"), lit("")))),
                    let_("fArr", TInt, call("get_arr", id("v"), lit("fields"))),
                    let_("fLen", TInt, if_(bin(">", id("fArr"), lit(0)), [call("json_len", id("fArr"))], [lit(0)])),
                    let_("l1", TArrStr, call("array_push", id("lines"), cat(lit("            case "), id("vnm"), lit(": {")))),
                    let_("l2", TArrStr, if_(bin(">", id("fLen"), lit(0)), [call("emit_enum_write_enc", id("fArr"), lit(0), id("fLen"), id("idx"), id("l1"))], [id("l1")])),
                    let_("l3", TArrStr, call("array_push", id("l2"), cat(lit("                const ptr = __alloc("), call("intToString", bin("+", lit(8), bin("*", id("fLen"), lit(8)))), lit(");")))),
                    let_("l4", TArrStr, call("array_push", id("l3"), lit("                __syncViews();"))),
                    let_("l5", TArrStr, call("array_push", id("l4"), cat(lit("                __cachedDV.setInt32(ptr, "), call("intToString", id("tag")), lit(", true);")))),
                    let_("l6", TArrStr, if_(bin(">", id("fLen"), lit(0)), [call("emit_enum_write_st", id("fArr"), lit(0), id("fLen"), id("idx"), id("l5"))], [id("l5")])),
                    let_("l7", TArrStr, call("array_push", call("array_push", id("l6"), lit("                return ptr;")), lit("            }"))),
                    call("emit_enum_write_cases", id("vArr"), bin("+", id("tag"), lit(1)), id("len"), id("idx"), id("l7")),
                ],
            ),
        ],
    );

    const FN_EMIT_ENUM_HELPERS_LOOP = fnDef(
        "emit_enum_helpers_loop",
        [["enums", TArrInt], ["i", TInt], ["len", TInt], ["idx", TModIndex], ["u", TUsage], ["lines", TArrStr]],
        TArrStr,
        [
            if_(
                bin(">=", id("i"), id("len")),
                [id("lines")],
                [
                    let_("en", TInt, call("array_get", id("enums"), id("i"))),
                    let_("nm", TStr, call("get_str", id("en"), lit("name"), lit(""))),
                    let_("vArr", TInt, call("get_arr", id("en"), lit("variants"))),
                    let_("vLen", TInt, if_(bin(">", id("vArr"), lit(0)), [call("json_len", id("vArr"))], [lit(0)])),
                    let_("lAfterRead", TArrStr, if_(
                        call("map_has", acc(id("u"), "readEnums"), id("nm")),
                        [
                            let_("lr0", TArrStr, call("array_push", call("array_push", id("lines"), lit("")), cat(lit("    function __readEnum_"), id("nm"), lit("(ptr: number): "), id("nm"), lit(" {")))),
                            let_("lr1", TArrStr, call("array_push", call("array_push", call("array_push", call("array_push", id("lr0"), lit("        __syncViews();")), lit("        const dv = __cachedDV;")), lit("        const tag = dv.getInt32(ptr, true);")), lit("        switch (tag) {"))),
                            let_("lr2", TArrStr, if_(bin(">", id("vLen"), lit(0)), [call("emit_enum_read_cases", id("vArr"), lit(0), id("vLen"), id("idx"), id("lr1"))], [id("lr1")])),
                            let_("lr3", TArrStr, call("array_push", call("array_push", id("lr2"), lit("            default:")), cat(lit("                throw new Error(`Invalid "), id("nm"), lit(" enum tag: ${tag}`);")))),
                            call("array_push", call("array_push", id("lr3"), lit("        }")), lit("    }")),
                        ],
                        [id("lines")],
                    )),
                    let_("lAfterWrite", TArrStr, if_(
                        call("map_has", acc(id("u"), "writeEnums"), id("nm")),
                        [
                            let_("lw0", TArrStr, call("array_push", call("array_push", id("lAfterRead"), lit("")), cat(lit("    function __writeEnum_"), id("nm"), lit("(val: "), id("nm"), lit("): number {")))),
                            if_(
                                bin("==", id("vLen"), lit(0)),
                                [call("array_push", call("array_push", call("array_push", id("lw0"), lit("        void val;")), cat(lit("        throw new Error("), call("quote_str", cat(lit("Cannot encode empty enum "), id("nm"))), lit(");"))), lit("    }"))],
                                [
                                    let_("lw1", TArrStr, call("array_push", id("lw0"), lit("        switch (val.tag) {"))),
                                    let_("lw2", TArrStr, call("emit_enum_write_cases", id("vArr"), lit(0), id("vLen"), id("idx"), id("lw1"))),
                                    let_("lw3", TArrStr, call("array_push", call("array_push", id("lw2"), lit("            default:")), cat(lit("                throw new Error(`Invalid "), id("nm"), lit(" enum variant: ${String((val as { tag?: unknown }).tag)}`);")))),
                                    call("array_push", call("array_push", id("lw3"), lit("        }")), lit("    }")),
                                ],
                            ),
                        ],
                        [id("lAfterRead")],
                    )),
                    call("emit_enum_helpers_loop", id("enums"), bin("+", id("i"), lit(1)), id("len"), id("idx"), id("u"), id("lAfterWrite")),
                ],
            ),
        ],
    );

    // =========================================================================
    // 7. Exported Function Wrapper & createBridge / loadBridge Emitters
    // =========================================================================

    const FN_FORMAT_WASM_PARAM_SIG_LOOP = fnDef(
        "format_wasm_param_sig_loop",
        [["pArr", TInt], ["i", TInt], ["len", TInt], ["idx", TModIndex], ["acc", TArrStr]],
        TArrStr,
        [
            if_(
                bin(">=", id("i"), id("len")),
                [id("acc")],
                [
                    let_("p", TInt, call("json_at", id("pArr"), id("i"))),
                    let_("wt", TStr, call("wasm_ts_type", call("param_type", id("p"), id("idx")), id("idx"))),
                    call("format_wasm_param_sig_loop", id("pArr"), bin("+", id("i"), lit(1)), id("len"), id("idx"), call("array_push", id("acc"), cat(lit("a"), call("intToString", id("i")), lit(": "), id("wt")))),
                ],
            ),
        ],
    );

    const FN_EMIT_HOISTED_EXPORTS = fnDef(
        "emit_hoisted_exports",
        [["fns", TArrInt], ["i", TInt], ["len", TInt], ["idx", TModIndex], ["lines", TArrStr]],
        TArrStr,
        [
            if_(
                bin(">=", id("i"), id("len")),
                [id("lines")],
                [
                    let_("fnNode", TInt, call("array_get", id("fns"), id("i"))),
                    let_("nm", TStr, call("get_str", id("fnNode"), lit("name"), lit(""))),
                    let_("fnVar", TStr, call("hoisted_fn_ident", id("nm"), id("i"))),
                    let_("pArr", TInt, call("get_arr", id("fnNode"), lit("params"))),
                    let_("pSig", TStr, if_(
                        bin(">", id("pArr"), lit(0)),
                        [
                            let_("emptyW", TArrStr, arrLit()),
                            call("join_str", call("format_wasm_param_sig_loop", id("pArr"), lit(0), call("json_len", id("pArr")), id("idx"), id("emptyW")), lit(", ")),
                        ],
                        [lit("")],
                    )),
                    let_("rSig", TStr, if_(call("is_void_return", id("fnNode"), id("idx")), [lit("void")], [call("wasm_ts_type", call("fn_return_type", id("fnNode"), id("idx")), id("idx"))])),
                    let_("qMod", TStr, call("quote_str", acc(id("idx"), "modName"))),
                    let_("qFn", TStr, call("quote_str", id("nm"))),
                    let_("l1", TArrStr, call("array_push", id("lines"), cat(lit("    const "), id("fnVar"), lit(" = __exports["), id("qFn"), lit("] as (("), id("pSig"), lit(") => "), id("rSig"), lit(") | undefined;")))),
                    let_("l2", TArrStr, call("array_push", id("l1"), cat(lit("    if (typeof "), id("fnVar"), lit(" !== \"function\") {")))),
                    let_("l3", TArrStr, call("array_push", id("l2"), cat(lit("        throw new Error("), call("quote_str", cat(lit("ABI mismatch for module "), id("qMod"), lit(": missing required WASM export "), id("qFn"))), lit(");")))),
                    let_("l4", TArrStr, call("array_push", id("l3"), lit("    }"))),
                    call("emit_hoisted_exports", id("fns"), bin("+", id("i"), lit(1)), id("len"), id("idx"), id("l4")),
                ],
            ),
        ],
    );

    const FN_EMIT_SCALAR_ARGS_LOOP = fnDef(
        "emit_scalar_args_loop",
        [["pArr", TInt], ["i", TInt], ["len", TInt], ["idx", TModIndex], ["acc", TArrStr]],
        TArrStr,
        [
            if_(
                bin(">=", id("i"), id("len")),
                [id("acc")],
                [
                    let_("p", TInt, call("json_at", id("pArr"), id("i"))),
                    let_("pnm", TStr, call("safe_param_ident", call("get_str", id("p"), lit("name"), lit("")), id("i"))),
                    let_("enc", TStr, call("emit_encode_val", id("pnm"), call("param_type", id("p"), id("idx")), id("idx"))),
                    call("emit_scalar_args_loop", id("pArr"), bin("+", id("i"), lit(1)), id("len"), id("idx"), call("array_push", id("acc"), id("enc"))),
                ],
            ),
        ],
    );

    const FN_IS_BYTES_TYPE = fnDef(
        "is_bytes_type",
        [["tNode", TInt], ["idx", TModIndex]],
        TBool,
        [
            let_("rt", TInt, call("resolve_rt", id("tNode"), id("idx"), lit(0))),
            bin("and", bin("==", call("get_str", id("rt"), lit("kind"), lit("")), lit("basic")), bin("==", call("get_str", id("rt"), lit("name"), lit("")), lit("Bytes"))),
        ],
    );

    const FN_EXPR_LIST_PT_SAFE = fnDef(
        "expr_list_pt_safe",
        [["arr", TInt], ["i", TInt], ["len", TInt], ["pName", TStr], ["inRet", TBool]],
        TBool,
        [
            if_(
                bin(">=", id("i"), id("len")),
                [lit(true)],
                [
                    let_("e", TInt, call("json_at", id("arr"), id("i"))),
                    let_("k", TStr, call("get_str", id("e"), lit("kind"), lit(""))),
                    let_("isLast", TBool, bin("==", bin("+", id("i"), lit(1)), id("len"))),
                    if_(
                        bin("==", id("k"), lit("let")),
                        [
                            let_("valOk", TBool, call("expr_pt_safe", call("get_obj", id("e"), lit("value")), id("pName"), lit(false))),
                            if_(
                                un("not", id("valOk")),
                                [lit(false)],
                                [
                                    if_(
                                        bin("==", call("get_str", id("e"), lit("name"), lit("")), id("pName")),
                                        [lit(true)],
                                        [call("expr_list_pt_safe", id("arr"), bin("+", id("i"), lit(1)), id("len"), id("pName"), id("inRet"))],
                                    ),
                                ],
                            ),
                        ],
                        [
                            let_("eOk", TBool, call("expr_pt_safe", id("e"), id("pName"), bin("and", id("inRet"), id("isLast")))),
                            if_(
                                un("not", id("eOk")),
                                [lit(false)],
                                [call("expr_list_pt_safe", id("arr"), bin("+", id("i"), lit(1)), id("len"), id("pName"), id("inRet"))],
                            ),
                        ],
                    ),
                ],
            ),
        ],
    );

    const FN_ELEMS_PT_SAFE = fnDef(
        "elems_pt_safe",
        [["arr", TInt], ["i", TInt], ["len", TInt], ["pName", TStr], ["inRet", TBool]],
        TBool,
        [
            if_(
                bin(">=", id("i"), id("len")),
                [lit(true)],
                [
                    if_(
                        call("expr_pt_safe", call("json_at", id("arr"), id("i")), id("pName"), id("inRet")),
                        [call("elems_pt_safe", id("arr"), bin("+", id("i"), lit(1)), id("len"), id("pName"), id("inRet"))],
                        [lit(false)],
                    ),
                ],
            ),
        ],
    );

    const FN_FIELDS_PT_SAFE = fnDef(
        "fields_pt_safe",
        [["fArr", TInt], ["i", TInt], ["len", TInt], ["pName", TStr], ["inRet", TBool]],
        TBool,
        [
            if_(
                bin(">=", id("i"), id("len")),
                [lit(true)],
                [
                    let_("f", TInt, call("json_at", id("fArr"), id("i"))),
                    if_(
                        call("expr_pt_safe", call("get_obj", id("f"), lit("value")), id("pName"), id("inRet")),
                        [call("fields_pt_safe", id("fArr"), bin("+", id("i"), lit(1)), id("len"), id("pName"), id("inRet"))],
                        [lit(false)],
                    ),
                ],
            ),
        ],
    );

    const FN_EXPR_PT_SAFE = fnDef(
        "expr_pt_safe",
        [["e", TInt], ["pName", TStr], ["inRet", TBool]],
        TBool,
        [
            if_(
                bin("<=", id("e"), lit(0)),
                [lit(true)],
                [
                    let_("k", TStr, call("get_str", id("e"), lit("kind"), lit(""))),
                    match_(
                        id("k"),
                        arm(litPat("literal"), lit(true)),
                        arm(
                            litPat("ident"),
                            if_(
                                bin("==", call("get_str", id("e"), lit("name"), lit("")), id("pName")),
                                [id("inRet")],
                                [lit(true)],
                            ),
                        ),
                        arm(
                            litPat("binop"),
                            bin("and", call("expr_pt_safe", call("get_obj", id("e"), lit("left")), id("pName"), lit(false)), call("expr_pt_safe", call("get_obj", id("e"), lit("right")), id("pName"), lit(false))),
                        ),
                        arm(
                            litPat("unop"),
                            call("expr_pt_safe", call("get_obj", id("e"), lit("operand")), id("pName"), lit(false)),
                        ),
                        arm(
                            litPat("call"),
                            let_("fnObj", TInt, call("get_obj", id("e"), lit("fn"))),
                            let_("argsArr", TInt, call("get_arr", id("e"), lit("args"))),
                            let_("argsLen", TInt, if_(bin(">", id("argsArr"), lit(0)), [call("json_len", id("argsArr"))], [lit(0)])),
                            let_("isBytesLen", TBool, andAll(
                                bin(">", id("fnObj"), lit(0)),
                                bin("==", call("get_str", id("fnObj"), lit("kind"), lit("")), lit("ident")),
                                bin("==", call("get_str", id("fnObj"), lit("name"), lit("")), lit("bytes_length")),
                                bin("==", id("argsLen"), lit(1)),
                            )),
                            if_(
                                id("isBytesLen"),
                                [
                                    let_("a0", TInt, call("json_at", id("argsArr"), lit(0))),
                                    if_(
                                        andAll(
                                            bin("==", call("get_str", id("a0"), lit("kind"), lit("")), lit("ident")),
                                            bin("==", call("get_str", id("a0"), lit("name"), lit("")), id("pName")),
                                        ),
                                        [lit(true)],
                                        [call("expr_pt_safe", id("a0"), id("pName"), lit(false))],
                                    ),
                                ],
                                [
                                    bin("and",
                                        call("expr_pt_safe", id("fnObj"), id("pName"), lit(false)),
                                        if_(bin(">", id("argsArr"), lit(0)), [call("elems_pt_safe", id("argsArr"), lit(0), id("argsLen"), id("pName"), lit(false))], [lit(true)]),
                                    ),
                                ],
                            ),
                        ),
                        arm(
                            litPat("if"),
                            let_("cOk", TBool, call("expr_pt_safe", call("get_obj", id("e"), lit("condition")), id("pName"), lit(false))),
                            let_("th", TInt, call("get_arr", id("e"), lit("then"))),
                            let_("el", TInt, call("get_arr", id("e"), lit("else"))),
                            let_("tOk", TBool, if_(bin(">", id("th"), lit(0)), [call("expr_list_pt_safe", id("th"), lit(0), call("json_len", id("th")), id("pName"), id("inRet"))], [lit(true)])),
                            let_("eOk", TBool, if_(bin(">", id("el"), lit(0)), [call("expr_list_pt_safe", id("el"), lit(0), call("json_len", id("el")), id("pName"), id("inRet"))], [lit(true)])),
                            andAll(id("cOk"), id("tOk"), id("eOk")),
                        ),
                        arm(
                            litPat("block"),
                            let_("bArr", TInt, call("get_arr", id("e"), lit("body"))),
                            if_(bin(">", id("bArr"), lit(0)), [call("expr_list_pt_safe", id("bArr"), lit(0), call("json_len", id("bArr")), id("pName"), id("inRet"))], [lit(true)]),
                        ),
                        arm(
                            litPat("record_expr"),
                            let_("fArr", TInt, call("get_arr", id("e"), lit("fields"))),
                            if_(bin(">", id("fArr"), lit(0)), [call("fields_pt_safe", id("fArr"), lit(0), call("json_len", id("fArr")), id("pName"), id("inRet"))], [lit(true)]),
                        ),
                        arm(
                            litPat("enum_constructor"),
                            let_("fArr", TInt, call("get_arr", id("e"), lit("fields"))),
                            if_(bin(">", id("fArr"), lit(0)), [call("fields_pt_safe", id("fArr"), lit(0), call("json_len", id("fArr")), id("pName"), id("inRet"))], [lit(true)]),
                        ),
                        arm(
                            litPat("tuple_expr"),
                            let_("els", TInt, call("get_arr", id("e"), lit("elements"))),
                            if_(bin(">", id("els"), lit(0)), [call("elems_pt_safe", id("els"), lit(0), call("json_len", id("els")), id("pName"), id("inRet"))], [lit(true)]),
                        ),
                        arm(
                            litPat("array"),
                            let_("els", TInt, call("get_arr", id("e"), lit("elements"))),
                            if_(bin(">", id("els"), lit(0)), [call("elems_pt_safe", id("els"), lit(0), call("json_len", id("els")), id("pName"), id("inRet"))], [lit(true)]),
                        ),
                        arm(
                            litPat("string_interp"),
                            let_("parts", TInt, call("get_arr", id("e"), lit("parts"))),
                            if_(bin(">", id("parts"), lit(0)), [call("elems_pt_safe", id("parts"), lit(0), call("json_len", id("parts")), id("pName"), lit(false))], [lit(true)]),
                        ),
                        arm(wildPat(), lit(false)),
                    ),
                ],
            ),
        ],
    );

    const FN_PARAM_IS_PT_BYTES = fnDef(
        "param_is_pt_bytes",
        [["fnNode", TInt], ["pNode", TInt], ["idx", TModIndex]],
        TBool,
        [
            if_(
                un("not", call("is_bytes_type", call("param_type", id("pNode"), id("idx")), id("idx"))),
                [lit(false)],
                [
                    let_("pName", TStr, call("get_str", id("pNode"), lit("name"), lit(""))),
                    let_("bodyArr", TInt, call("get_arr", id("fnNode"), lit("body"))),
                    if_(
                        bin(">", id("bodyArr"), lit(0)),
                        [call("expr_list_pt_safe", id("bodyArr"), lit(0), call("json_len", id("bodyArr")), id("pName"), lit(true))],
                        [lit(true)],
                    ),
                ],
            ),
        ],
    );

    const FN_FN_HAS_PT_BYTES_LOOP = fnDef(
        "fn_has_pt_bytes_loop",
        [["fnNode", TInt], ["pArr", TInt], ["i", TInt], ["len", TInt], ["idx", TModIndex]],
        TBool,
        [
            if_(
                bin(">=", id("i"), id("len")),
                [lit(false)],
                [
                    if_(
                        call("param_is_pt_bytes", id("fnNode"), call("json_at", id("pArr"), id("i")), id("idx")),
                        [lit(true)],
                        [call("fn_has_pt_bytes_loop", id("fnNode"), id("pArr"), bin("+", id("i"), lit(1)), id("len"), id("idx"))],
                    ),
                ],
            ),
        ],
    );

    const FN_FN_HAS_PT_BYTES = fnDef(
        "fn_has_pt_bytes",
        [["fnNode", TInt], ["idx", TModIndex]],
        TBool,
        [
            let_("pArr", TInt, call("get_arr", id("fnNode"), lit("params"))),
            if_(
                bin(">", id("pArr"), lit(0)),
                [call("fn_has_pt_bytes_loop", id("fnNode"), id("pArr"), lit(0), call("json_len", id("pArr")), id("idx"))],
                [lit(false)],
            ),
        ],
    );

    const FN_ANY_FN_HAS_PT_BYTES = fnDef(
        "any_fn_has_pt_bytes",
        [["fns", TArrInt], ["i", TInt], ["len", TInt], ["idx", TModIndex]],
        TBool,
        [
            if_(
                bin(">=", id("i"), id("len")),
                [lit(false)],
                [
                    if_(
                        call("fn_has_pt_bytes", call("array_get", id("fns"), id("i")), id("idx")),
                        [lit(true)],
                        [call("any_fn_has_pt_bytes", id("fns"), bin("+", id("i"), lit(1)), id("len"), id("idx"))],
                    ),
                ],
            ),
        ],
    );

    const FN_EMIT_HEAP_PARAM_STMTS = fnDef(
        "emit_heap_param_stmts",
        [["fnNode", TInt], ["pArr", TInt], ["i", TInt], ["len", TInt], ["idx", TModIndex], ["lines", TArrStr]],
        TArrStr,
        [
            if_(
                bin(">=", id("i"), id("len")),
                [id("lines")],
                [
                    let_("p", TInt, call("json_at", id("pArr"), id("i"))),
                    let_("pnm", TStr, call("safe_param_ident", call("get_str", id("p"), lit("name"), lit("")), id("i"))),
                    let_("enc", TStr, if_(
                        call("param_is_pt_bytes", id("fnNode"), id("p"), id("idx")),
                        [cat(lit("__pushExtBytes("), id("pnm"), lit(")"))],
                        [call("emit_encode_val", id("pnm"), call("param_type", id("p"), id("idx")), id("idx"))],
                    )),
                    let_("l1", TArrStr, call("array_push", id("lines"), cat(lit("                const __arg"), call("intToString", id("i")), lit(" = "), id("enc"), lit(";")))),
                    call("emit_heap_param_stmts", id("fnNode"), id("pArr"), bin("+", id("i"), lit(1)), id("len"), id("idx"), id("l1")),
                ],
            ),
        ],
    );

    const FN_MAKE_ARG_NAMES = fnDef(
        "make_arg_names",
        [["i", TInt], ["len", TInt], ["acc", TArrStr]],
        TArrStr,
        [
            if_(
                bin(">=", id("i"), id("len")),
                [id("acc")],
                [call("make_arg_names", bin("+", id("i"), lit(1)), id("len"), call("array_push", id("acc"), bin("+", lit("__arg"), call("intToString", id("i")))))],
            ),
        ],
    );

    const FN_EMIT_BRIDGE_METHODS = fnDef(
        "emit_bridge_methods",
        [["fns", TArrInt], ["i", TInt], ["len", TInt], ["idx", TModIndex], ["lines", TArrStr]],
        TArrStr,
        [
            if_(
                bin(">=", id("i"), id("len")),
                [id("lines")],
                [
                    let_("fnNode", TInt, call("array_get", id("fns"), id("i"))),
                    let_("nm", TStr, call("get_str", id("fnNode"), lit("name"), lit(""))),
                    let_("fnVar", TStr, call("hoisted_fn_ident", id("nm"), id("i"))),
                    let_("pStr", TStr, call("format_ts_params", id("fnNode"), id("idx"))),
                    let_("isVoid", TBool, call("is_void_return", id("fnNode"), id("idx"))),
                    let_("retType", TInt, call("fn_return_type", id("fnNode"), id("idx"))),
                    let_("rTs", TStr, if_(id("isVoid"), [lit("void")], [call("type_to_ts", id("retType"), id("idx"), lit(0))])),
                    let_("pArr", TInt, call("get_arr", id("fnNode"), lit("params"))),
                    let_("pLen", TInt, if_(bin(">", id("pArr"), lit(0)), [call("json_len", id("pArr"))], [lit(0)])),
                    let_("needsReset", TBool, call("fn_needs_heap_reset", id("fnNode"), id("idx"))),
                    let_("l0", TArrStr, call("array_push", id("lines"), cat(lit("        "), call("format_prop_key", id("nm")), lit("("), id("pStr"), lit("): "), id("rTs"), lit(" {")))),
                    let_("lBody", TArrStr, if_(
                        un("not", id("needsReset")),
                        [
                            let_("emptyArgs", TArrStr, arrLit()),
                            let_("encArgs", TArrStr, if_(bin(">", id("pLen"), lit(0)), [call("emit_scalar_args_loop", id("pArr"), lit(0), id("pLen"), id("idx"), id("emptyArgs"))], [id("emptyArgs")])),
                            let_("callExpr", TStr, cat(id("fnVar"), lit("("), call("join_str", id("encArgs"), lit(", ")), lit(")"))),
                            if_(
                                id("isVoid"),
                                [call("array_push", id("l0"), cat(lit("            "), id("callExpr"), lit(";")))],
                                [call("array_push", id("l0"), cat(lit("            return "), call("emit_decode_val", id("callExpr"), id("retType"), id("idx")), lit(";")))],
                            ),
                        ],
                        [
                            let_("fnPt", TBool, call("fn_has_pt_bytes", id("fnNode"), id("idx"))),
                            let_("la0", TArrStr, if_(id("fnPt"), [call("array_push", id("l0"), lit("            const __extMark = __extTop;"))], [id("l0")])),
                            let_("la", TArrStr, call("array_push", id("la0"), lit("            try {"))),
                            let_("lb", TArrStr, if_(bin(">", id("pLen"), lit(0)), [call("emit_heap_param_stmts", id("fnNode"), id("pArr"), lit(0), id("pLen"), id("idx"), id("la"))], [id("la")])),
                            let_("emptyNames", TArrStr, arrLit()),
                            let_("argNames", TArrStr, call("make_arg_names", lit(0), id("pLen"), id("emptyNames"))),
                            let_("callExpr", TStr, cat(id("fnVar"), lit("("), call("join_str", id("argNames"), lit(", ")), lit(")"))),
                            let_("lc", TArrStr, if_(
                                id("isVoid"),
                                [call("array_push", id("lb"), cat(lit("                "), id("callExpr"), lit(";")))],
                                [
                                    let_("lRaw", TArrStr, call("array_push", id("lb"), cat(lit("                const __raw = "), id("callExpr"), lit(";")))),
                                    call("array_push", id("lRaw"), cat(lit("                return "), call("emit_decode_val", lit("__raw"), id("retType"), id("idx")), lit(";"))),
                                ],
                            )),
                            let_("ld", TArrStr, call("array_push", id("lc"), lit("            } finally {"))),
                            let_("ld1", TArrStr, if_(id("fnPt"), [call("array_push", id("ld"), lit("                while (__extTop > __extMark) __extRefs[--__extTop] = null;"))], [id("ld")])),
                            let_("le", TArrStr, call("array_push", id("ld1"), lit("                if (__autoResetHeap) {"))),
                            let_("lf", TArrStr, call("array_push", id("le"), lit("                    __heapReset();"))),
                            call("array_push", call("array_push", id("lf"), lit("                }")), lit("            }")),
                        ],
                    )),
                    let_("lEnd", TArrStr, call("array_push", id("lBody"), lit("        },"))),
                    call("emit_bridge_methods", id("fns"), bin("+", id("i"), lit(1)), id("len"), id("idx"), id("lEnd")),
                ],
            ),
        ],
    );

    const FN_EMIT_RUNTIME_HELPERS = fnDef(
        "emit_runtime_helpers",
        [["idx", TModIndex], ["u", TUsage], ["isWorkers", TBool], ["hasPtBytes", TBool], ["lines", TArrStr]],
        TArrStr,
        [
            let_("l0", TArrStr, if_(
                bin("or", acc(id("u"), "needsViews"), acc(id("u"), "needsAlloc")),
                [call("array_push", id("lines"), lit("    const __memory = __exports.memory as WebAssembly.Memory;"))],
                [id("lines")],
            )),
            let_("l1", TArrStr, if_(
                acc(id("u"), "needsViews"),
                [
                    let_("bufType", TStr, if_(id("isWorkers"), [lit("ArrayBuffer")], [lit("ArrayBufferLike")])),
                    let_("lv0", TArrStr, call("array_push", id("l0"), cat(lit("    let __cachedBuf: "), id("bufType"), lit(" = __memory.buffer;")))),
                    let_("lv1", TArrStr, call("array_push", id("lv0"), lit("    let __cachedDV = new DataView(__cachedBuf);"))),
                    let_("lv2", TArrStr, if_(acc(id("u"), "needsU8"), [call("array_push", id("lv1"), lit("    let __cachedU8 = new Uint8Array(__cachedBuf);"))], [id("lv1")])),
                    let_("lv3", TArrStr, call("array_push", call("array_push", call("array_push", call("array_push", call("array_push", call("array_push", id("lv2"),
                        lit("")),
                        lit("    function __syncViews(): void {")),
                        lit("        if (__cachedBuf.byteLength === 0) {")),
                        lit("            const buf = __memory.buffer;")),
                        lit("            __cachedBuf = buf;")),
                        lit("            __cachedDV = new DataView(buf);"),
                    )),
                    let_("lv4", TArrStr, if_(acc(id("u"), "needsU8"), [call("array_push", id("lv3"), lit("            __cachedU8 = new Uint8Array(buf);"))], [id("lv3")])),
                    let_("lv5", TArrStr, call("array_push", call("array_push", id("lv4"), lit("        }")), lit("    }"))),
                    if_(
                        acc(id("u"), "needsDV"),
                        [call("array_push", call("array_push", call("array_push", call("array_push", call("array_push", id("lv5"),
                            lit("")),
                            lit("    function __getDV(): DataView {")),
                            lit("        __syncViews();")),
                            lit("        return __cachedDV;")),
                            lit("    }"),
                        )],
                        [id("lv5")],
                    ),
                ],
                [id("l0")],
            )),
            let_("l2", TArrStr, if_(
                acc(id("u"), "needsAlloc"),
                [
                    call("array_concat", id("l1"), arrLit(
                        lit("    const __wasmAlloc = typeof __exports.__alloc === \"function\""),
                        lit("        ? (__exports.__alloc as (size: number) => number)"),
                        lit("        : null;"),
                        lit(""),
                        lit("    function __alloc(size: number): number {"),
                        lit("        if (__wasmAlloc) {"),
                        lit("            return __wasmAlloc(size);"),
                        lit("        }"),
                        lit("        if (!__getHeapPtr || !__setHeapPtr) {"),
                        lit("            throw new Error(\"WASM module exports neither __alloc nor __get_heap_ptr/__set_heap_ptr\");"),
                        lit("        }"),
                        lit("        const ptr = __getHeapPtr();"),
                        lit("        const aligned = (size + 7) & ~7;"),
                        lit("        const newPtr = ptr + aligned;"),
                        lit("        const memSize = __memory.buffer.byteLength;"),
                        lit("        if (newPtr > memSize) {"),
                        lit("            const curPages = memSize >>> 16;"),
                        lit("            const pagesNeeded = ((newPtr - memSize) + 65535) >>> 16;"),
                        lit("            const growPages = pagesNeeded > curPages ? pagesNeeded : curPages;"),
                        lit("            let prev = -1;"),
                        lit("            try {"),
                        lit("                prev = __memory.grow(growPages);"),
                        lit("            } catch {"),
                        lit("                prev = -1;"),
                        lit("            }"),
                        lit("            if (prev === -1 && growPages > pagesNeeded) {"),
                        lit("                try {"),
                        lit("                    prev = __memory.grow(pagesNeeded);"),
                        lit("                } catch {"),
                        lit("                    prev = -1;"),
                        lit("                }"),
                        lit("            }"),
                        lit("            if (prev === -1) {"),
                        lit("                throw new Error(`WASM out of memory: requested ${size} bytes at offset ${ptr} (limit ${memSize})`);"),
                        lit("            }"),
                        lit("        }"),
                        lit("        __setHeapPtr(newPtr);"),
                        lit("        return ptr;"),
                        lit("    }"),
                    )),
                ],
                [id("l1")],
            )),
            let_("l3", TArrStr, if_(
                acc(id("u"), "needsReadStr"),
                [
                    call("array_concat", id("l2"), arrLit(
                        lit(""),
                        lit("    const __textDecoder = new TextDecoder();"),
                        lit("    function __readString(ptr: number): string {"),
                        lit("        __syncViews();"),
                        lit("        const len = __cachedDV.getInt32(ptr, true);"),
                        lit("        if (len <= 0) return \"\";"),
                        lit("        return __textDecoder.decode(__cachedU8.subarray(ptr + 4, ptr + 4 + len));"),
                        lit("    }"),
                    )),
                ],
                [id("l2")],
            )),
            let_("l4", TArrStr, if_(
                acc(id("u"), "needsWriteStr"),
                [
                    call("array_concat", id("l3"), arrLit(
                        lit(""),
                        lit("    const __textEncoder = new TextEncoder();"),
                        lit("    function __writeString(str: string): number {"),
                        lit("        const bytes = __textEncoder.encode(str);"),
                        lit("        const ptr = __alloc(4 + bytes.length);"),
                        lit("        __syncViews();"),
                        lit("        __cachedDV.setInt32(ptr, bytes.length, true);"),
                        lit("        __cachedU8.set(bytes, ptr + 4);"),
                        lit("        return ptr;"),
                        lit("    }"),
                    )),
                ],
                [id("l3")],
            )),
            let_("l4b", TArrStr, if_(
                id("hasPtBytes"),
                [
                    call("array_concat", id("l4"), arrLit(
                        lit(""),
                        lit("    const __extRefs: (Uint8Array | null)[] = new Array(64);"),
                        lit("    let __extTop = 0;"),
                        lit("    const __extLensPtr = typeof __exports.__get_ext_lens_ptr === \"function\""),
                        lit("        ? (__exports.__get_ext_lens_ptr as () => number)()"),
                        lit("        : -1;"),
                    )),
                ],
                [id("l4")],
            )),
            let_("l5", TArrStr, if_(
                acc(id("u"), "needsReadBytes"),
                [
                    if_(
                        id("hasPtBytes"),
                        [
                            call("array_concat", id("l4b"), arrLit(
                                lit(""),
                                lit("    function __readBytes(ptr: number): Uint8Array {"),
                                lit("        if (ptr < 0) return __extRefs[(-ptr) - 1] as Uint8Array;"),
                                lit("        __syncViews();"),
                                lit("        const len = __cachedDV.getInt32(ptr, true);"),
                                lit("        if (len <= 0) return new Uint8Array(0);"),
                                lit("        return __cachedU8.slice(ptr + 4, ptr + 4 + len);"),
                                lit("    }"),
                            )),
                        ],
                        [
                            call("array_concat", id("l4b"), arrLit(
                                lit(""),
                                lit("    function __readBytes(ptr: number): Uint8Array {"),
                                lit("        __syncViews();"),
                                lit("        const len = __cachedDV.getInt32(ptr, true);"),
                                lit("        if (len <= 0) return new Uint8Array(0);"),
                                lit("        return __cachedU8.slice(ptr + 4, ptr + 4 + len);"),
                                lit("    }"),
                            )),
                        ],
                    ),
                ],
                [id("l4b")],
            )),
            let_("l6", TArrStr, if_(
                acc(id("u"), "needsWriteBytes"),
                [
                    call("array_concat", id("l5"), arrLit(
                        lit(""),
                        lit("    function __writeBytes(bytes: Uint8Array): number {"),
                        lit("        const len = bytes.byteLength;"),
                        lit("        const ptr = __alloc(4 + len);"),
                        lit("        __syncViews();"),
                        lit("        __cachedDV.setInt32(ptr, len, true);"),
                        lit("        __cachedU8.set(bytes, ptr + 4);"),
                        lit("        return ptr;"),
                        lit("    }"),
                    )),
                ],
                [id("l5")],
            )),
            let_("l6b", TArrStr, if_(
                id("hasPtBytes"),
                [
                    call("array_concat", id("l6"), arrLit(
                        lit(""),
                        lit("    function __pushExtBytes(bytes: Uint8Array): number {"),
                        lit("        if (__extLensPtr >= 0 && __extTop < 64) {"),
                        lit("            __syncViews();"),
                        lit("            const __s = __extTop++;"),
                        lit("            __extRefs[__s] = bytes;"),
                        lit("            __cachedDV.setInt32(__extLensPtr + (__s << 2), bytes.byteLength, true);"),
                        lit("            return -(__s + 1);"),
                        lit("        }"),
                        lit("        return __writeBytes(bytes);"),
                        lit("    }"),
                    )),
                ],
                [id("l6")],
            )),
            let_("l7", TArrStr, call("emit_rec_helpers_loop", acc(id("idx"), "records"), lit(0), call("array_length", acc(id("idx"), "records")), id("idx"), id("u"), id("l6b"))),
            call("emit_enum_helpers_loop", acc(id("idx"), "enums"), lit(0), call("array_length", acc(id("idx"), "enums")), id("idx"), id("u"), id("l7")),
        ],
    );

    const FN_EMIT_LOADERS = fnDef(
        "emit_loaders",
        [["isWorkers", TBool], ["lines", TArrStr]],
        TArrStr,
        [
            if_(
                id("isWorkers"),
                [
                    call("array_concat", id("lines"), arrLit(
                        lit("/**"),
                        lit(" * Instantiate a statically imported Edict WebAssembly.Module and return a typed bridge."),
                        lit(" */"),
                        lit("export async function loadBridge("),
                        lit("    wasmModule: WebAssembly.Module,"),
                        lit("    imports?: WebAssembly.Imports,"),
                        lit("    options?: BridgeOptions,"),
                        lit("): Promise<EdictBridge> {"),
                        lit("    const instance = await WebAssembly.instantiate(wasmModule, imports ?? {});"),
                        lit("    return createBridge(instance, options);"),
                        lit("}"),
                        lit(""),
                        lit("/**"),
                        lit(" * Synchronously instantiate a statically imported Edict WebAssembly.Module and return a typed bridge."),
                        lit(" */"),
                        lit("export function loadBridgeSync("),
                        lit("    wasmModule: WebAssembly.Module,"),
                        lit("    imports?: WebAssembly.Imports,"),
                        lit("    options?: BridgeOptions,"),
                        lit("): EdictBridge {"),
                        lit("    const instance = new WebAssembly.Instance(wasmModule, imports ?? {});"),
                        lit("    return createBridge(instance, options);"),
                        lit("}"),
                        lit(""),
                    )),
                ],
                [
                    call("array_concat", id("lines"), arrLit(
                        lit("/**"),
                        lit(" * Instantiate a compiled Edict WASM binary or precompiled WebAssembly.Module and return a typed bridge."),
                        lit(" */"),
                        lit("export async function loadBridge("),
                        lit("    wasm: WebAssembly.Module | Uint8Array,"),
                        lit("    imports?: WebAssembly.Imports,"),
                        lit("    options?: BridgeOptions,"),
                        lit("): Promise<EdictBridge> {"),
                        lit("    const instance = wasm instanceof WebAssembly.Module"),
                        lit("        ? await WebAssembly.instantiate(wasm, imports ?? {})"),
                        lit("        : (await WebAssembly.instantiate(wasm as unknown as BufferSource, imports ?? {})).instance;"),
                        lit("    return createBridge(instance, options);"),
                        lit("}"),
                        lit(""),
                        lit("/**"),
                        lit(" * Synchronously instantiate a compiled Edict WASM binary or precompiled WebAssembly.Module and return a typed bridge."),
                        lit(" */"),
                        lit("export function loadBridgeSync("),
                        lit("    wasm: WebAssembly.Module | Uint8Array,"),
                        lit("    imports?: WebAssembly.Imports,"),
                        lit("    options?: BridgeOptions,"),
                        lit("): EdictBridge {"),
                        lit("    const mod = wasm instanceof WebAssembly.Module"),
                        lit("        ? wasm"),
                        lit("        : new WebAssembly.Module(wasm as unknown as BufferSource);"),
                        lit("    const instance = new WebAssembly.Instance(mod, imports ?? {});"),
                        lit("    return createBridge(instance, options);"),
                        lit("}"),
                        lit(""),
                    )),
                ],
            ),
        ],
    );

    const FN_GENERATE_BRIDGE = fnDef(
        "generate_bridge",
        [["root", TInt], ["isWorkers", TBool]],
        TStr,
        [
            let_("idx", TModIndex, call("build_mod_index", id("root"))),
            let_("usage", TUsage, call("compute_usage", id("idx"))),
            let_("modName", TStr, acc(id("idx"), "modName")),
            let_("qMod", TStr, call("quote_str", id("modName"))),
            let_("expFns", TArrInt, acc(id("idx"), "exportedFns")),
            let_("expLen", TInt, call("array_length", id("expFns"))),
            let_("emptySorted", TArrInt, arrLit()),
            let_("sortedFns", TArrInt, call("sort_fns_loop", id("expFns"), lit(0), id("expLen"), id("emptySorted"))),
            let_("canonical", TStr, call("build_abi_canonical_loop", id("sortedFns"), lit(0), id("expLen"), id("idx"), lit("v2|"))),
            let_("abiHash", TInt, call("fnv1a_32", id("canonical"))),
            let_("emptyExpNames", TArrStr, arrLit()),
            let_("expNames", TArrStr, call("collect_sorted_export_names", id("sortedFns"), lit(0), id("expLen"), id("emptyExpNames"))),
            let_("hasHeapExports", TBool, call("any_fn_needs_heap_reset", id("expFns"), lit(0), id("expLen"), id("idx"))),
            let_("hasPtBytes", TBool, call("any_fn_has_pt_bytes", id("expFns"), lit(0), id("expLen"), id("idx"))),

            // Header & ABI constants
            let_("targetBanner", TStr, if_(
                id("isWorkers"),
                [lit("// Zero external dependencies - Workers target (static WebAssembly.Module only).")],
                [lit("// Zero external dependencies - safe for Node.js, browsers, Deno, Bun, and Workers.")],
            )),
            let_("l0", TArrStr, arrLit(
                cat(lit("// Auto-generated standalone TypeScript bridge for Edict module "), id("qMod")),
                id("targetBanner"),
                lit(""),
                cat(lit("/** Expected signed 32-bit FNV-1a ABI hash for module "), id("qMod"), lit(". */")),
                cat(lit("export const EXPECTED_ABI_HASH: number = "), call("intToString", id("abiHash")), lit(";")),
                cat(lit("/** Expected exported WASM function names for module "), id("qMod"), lit(". */")),
                cat(lit("export const EXPECTED_EXPORTS: readonly string[] = ["), call("join_str", id("expNames"), lit(",")), lit("];")),
                lit(""),
            )),

            // Optional EdictResult type
            let_("l1", TArrStr, if_(
                acc(id("usage"), "needsResultType"),
                [call("array_concat", id("l0"), arrLit(
                    lit("/** Discriminated union representing an Edict Result<T, E> value. */"),
                    lit("export type EdictResult<T, E> = { ok: true; value: T } | { ok: false; error: E };"),
                    lit(""),
                ))],
                [id("l0")],
            )),

            // BridgeOptions
            let_("l2", TArrStr, call("array_concat", id("l1"), arrLit(
                lit("/** Runtime options for an instantiated Edict WASM bridge. */"),
                lit("export interface BridgeOptions {"),
                lit("    /** Reset the WASM bump-allocator heap after each call (default: true). */"),
                lit("    autoResetHeap?: boolean;"),
                lit("}"),
                lit(""),
            ))),

            // Type aliases, Record interfaces, Enum unions
            let_("l3", TArrStr, call("emit_aliases_loop", acc(id("idx"), "aliases"), lit(0), call("array_length", acc(id("idx"), "aliases")), id("idx"), id("l2"))),
            let_("l4", TArrStr, call("emit_records_loop", acc(id("idx"), "records"), lit(0), call("array_length", acc(id("idx"), "records")), id("idx"), id("l3"))),
            let_("l5", TArrStr, call("emit_enums_loop", acc(id("idx"), "enums"), lit(0), call("array_length", acc(id("idx"), "enums")), id("idx"), id("l4"))),

            // EdictBridge interface
            let_("l6", TArrStr, call("array_concat", id("l5"), arrLit(
                cat(lit("/** Typed JS/TS interface for exported functions in module "), id("qMod"), lit(". */")),
                lit("export interface EdictBridge {"),
            ))),
            let_("l7", TArrStr, call("emit_bridge_iface_fns", id("expFns"), lit(0), id("expLen"), id("idx"), id("l6"))),
            let_("l8", TArrStr, call("array_concat", id("l7"), arrLit(
                lit("    /** Reset the WASM bump-allocator heap via __heap_reset (or __set_heap_ptr fallback). */"),
                lit("    resetHeap(): void;"),
                lit("}"),
                lit(""),
            ))),

            // createBridge header + ABI hash check
            let_("l9", TArrStr, call("array_concat", id("l8"), arrLit(
                lit("/**"),
                lit(" * Create a typed bridge wrapping an already-instantiated Edict WebAssembly.Instance."),
                lit(" */"),
                lit("export function createBridge("),
                lit("    instance: WebAssembly.Instance,"),
                lit("    options?: BridgeOptions,"),
                lit("): EdictBridge {"),
                lit("    const __exports = instance.exports as Record<string, unknown>;"),
                lit("    if (typeof __exports.__abi_hash === \"function\") {"),
                lit("        const __actualAbiHash = (__exports.__abi_hash as () => number)() | 0;"),
                lit("        if (__actualAbiHash !== EXPECTED_ABI_HASH) {"),
                cat(lit("            throw new Error(`ABI hash mismatch for module "), id("qMod"), lit(": expected ${EXPECTED_ABI_HASH}, got ${__actualAbiHash}`);")),
                lit("        }"),
                lit("    }"),
            ))),

            // Hoisted WASM exports
            let_("l10", TArrStr, call("emit_hoisted_exports", id("expFns"), lit(0), id("expLen"), id("idx"), id("l9"))),

            // Auto heap reset & heap pointer helpers
            let_("optLine", TStr, if_(
                id("hasHeapExports"),
                [lit("    const __autoResetHeap = options?.autoResetHeap ?? true;")],
                [lit("    void options;")],
            )),
            let_("l11", TArrStr, call("array_concat", id("l10"), arrLit(
                id("optLine"),
                lit("    const __rawHeapReset = typeof __exports.__heap_reset === \"function\""),
                lit("        ? (__exports.__heap_reset as () => void)"),
                lit("        : null;"),
                lit("    const __getHeapStart = typeof __exports.__get_heap_start === \"function\""),
                lit("        ? (__exports.__get_heap_start as () => number)"),
                lit("        : null;"),
                lit("    const __getHeapPtr = typeof __exports.__get_heap_ptr === \"function\""),
                lit("        ? (__exports.__get_heap_ptr as () => number)"),
                lit("        : null;"),
                lit("    const __setHeapPtr = typeof __exports.__set_heap_ptr === \"function\""),
                lit("        ? (__exports.__set_heap_ptr as (v: number) => void)"),
                lit("        : null;"),
                lit("    const __initialHeapPtr = __getHeapStart ? __getHeapStart() : (__getHeapPtr ? __getHeapPtr() : 0);"),
                lit("    function __heapReset(): void {"),
                lit("        if (__rawHeapReset) {"),
                lit("            __rawHeapReset();"),
                lit("        } else if (__setHeapPtr) {"),
                lit("            __setHeapPtr(__initialHeapPtr);"),
                lit("        }"),
                lit("    }"),
            ))),

            // Linear-memory & marshaling helpers
            let_("l12", TArrStr, call("emit_runtime_helpers", id("idx"), id("usage"), id("isWorkers"), id("hasPtBytes"), id("l11"))),

            // Returned bridge object
            let_("l13", TArrStr, call("array_concat", id("l12"), arrLit(
                lit(""),
                lit("    return {"),
            ))),
            let_("l14", TArrStr, call("emit_bridge_methods", id("expFns"), lit(0), id("expLen"), id("idx"), id("l13"))),
            let_("l15", TArrStr, call("array_concat", id("l14"), arrLit(
                lit("        resetHeap(): void {"),
                lit("            __heapReset();"),
                lit("        },"),
                lit("    };"),
                lit("}"),
                lit(""),
            ))),

            // loadBridge / loadBridgeSync
            let_("l16", TArrStr, call("emit_loaders", id("isWorkers"), id("l15"))),
            call("join_str", id("l16"), lit("\n")),
        ],
    );

    // =========================================================================
    // 8. Exported Entry Point: emit_bridge(moduleJson: String, target: String) -> String
    // =========================================================================

    const FN_EMIT_BRIDGE = fnDef(
        "emit_bridge",
        [["moduleJson", TStr], ["target", TStr]],
        TStr,
        [
            let_("isDefault", TBool, bin("or", bin("==", id("target"), lit("")), bin("==", id("target"), lit("default")))),
            let_("isWorkers", TBool, bin("==", id("target"), lit("workers"))),
            if_(
                un("not", bin("or", id("isDefault"), id("isWorkers"))),
                [call("make_err", lit("invalid_target"), cat(lit("Expected target \"default\" or \"workers\", got "), call("quote_str", id("target"))))],
                [
                    match_(
                        call("json_parse", id("moduleJson")),
                        arm(
                            { kind: "constructor", name: "Err", fields: [{ kind: "binding", name: "errMsg" }] },
                            call("make_err", lit("invalid_json"), id("errMsg")),
                        ),
                        arm(
                            { kind: "constructor", name: "Ok", fields: [{ kind: "binding", name: "root" }] },
                            if_(
                                andAll(
                                    bin(">", id("root"), lit(0)),
                                    bin("==", call("json_kind", id("root")), lit("object")),
                                    bin("==", call("get_str", id("root"), lit("kind"), lit("")), lit("module")),
                                ),
                                [call("generate_bridge", id("root"), id("isWorkers"))],
                                [call("make_err", lit("invalid_module"), lit("Expected an Edict module AST object with kind \"module\""))],
                            ),
                        ),
                    ),
                ],
            ),
        ],
        true,
    );

    const definitions: Definition[] = [
        ...RECORD_DEFS,
        FN_MAKE_ERR,
        FN_QUOTE_STR,
        FN_GET_STR,
        FN_GET_OBJ,
        FN_GET_ARR,
        FN_GET_BOOL,
        FN_JOIN_RANGE,
        FN_JOIN_STR,
        FN_IS_IDENT_START,
        FN_IS_IDENT_CONT,
        FN_IS_VALID_IDENT_LOOP,
        FN_IS_VALID_JS_IDENT,
        FN_IS_JS_RESERVED,
        FN_SANITIZE_IDENT_LOOP,
        FN_SAFE_PARAM_IDENT,
        FN_FORMAT_PROP_KEY,
        FN_FORMAT_PROP_ACCESS,
        FN_HOISTED_FN_IDENT,
        FN_STR_LT_LOOP,
        FN_STR_LT,
        FN_FNV1A_LOOP,
        FN_FNV1A_32,
        FN_IS_EXPORTED_FN,
        FN_INDEX_DEFS_LOOP,
        FN_BUILD_MOD_INDEX,
        FN_RESOLVE_RT,
        FN_SLOT_WASM_KIND,
        FN_WASM_TS_TYPE,
        FN_IS_VOID_TYPE,
        FN_IS_VOID_RETURN,
        FN_FN_RETURN_TYPE,
        FN_PARAM_TYPE,
        FN_IS_HEAP_TYPE,
        FN_TUPLE_ELEMS_TO_TS,
        FN_TYPE_TO_TS,
        FN_INSERT_SORTED_FN,
        FN_SORT_FNS_LOOP,
        FN_ABI_PARAMS_LOOP,
        FN_BUILD_ABI_CANONICAL_LOOP,
        FN_COLLECT_SORTED_EXPORT_NAMES,
        FN_IS_ZERO_ALLOC_BUILTIN,
        FN_EXPR_LIST_MAY_ALLOC,
        FN_ARMS_MAY_ALLOC,
        FN_IS_STR_LITERAL,
        FN_EXPR_MAY_ALLOC,
        FN_PARAMS_USE_HEAP,
        FN_NEEDS_HEAP_RESET,
        FN_ANY_FN_NEEDS_HEAP_RESET,
        FN_EMPTY_USAGE,
        FN_MARK_RESULT_IN_ARR,
        FN_MARK_RESULT_TYPE,
        FN_MARK_FIELDS_USAGE,
        FN_MARK_VARIANTS_USAGE,
        FN_MARK_TUPLE_USAGE,
        FN_MARK_TYPE_USAGE,
        FN_SCAN_ALIAS_RESULTS,
        FN_SCAN_FIELDS_RESULTS,
        FN_SCAN_REC_RESULTS,
        FN_SCAN_VAR_RESULTS,
        FN_SCAN_ENUM_RESULTS,
        FN_MARK_FN_PARAMS_USAGE,
        FN_COLLECT_USAGE_FNS,
        FN_COMPUTE_USAGE,
        FN_EMIT_LOAD_SLOT,
        FN_EMIT_STORE_SLOT,
        FN_TUPLE_LOADS_LOOP,
        FN_EMIT_DECODE_VAL,
        FN_TUPLE_PREWRITES_LOOP,
        FN_TUPLE_STORES_LOOP,
        FN_EMIT_ENCODE_VAL,
        FN_EMIT_ALIASES_LOOP,
        FN_EMIT_REC_FIELDS_TS,
        FN_EMIT_RECORDS_LOOP,
        FN_EMIT_VAR_FIELDS_INLINE,
        FN_EMIT_ENUM_VARIANTS_TS,
        FN_EMIT_ENUMS_LOOP,
        FN_FORMAT_TS_PARAMS_LOOP,
        FN_FORMAT_TS_PARAMS,
        FN_EMIT_BRIDGE_IFACE_FNS,
        FN_EMIT_REC_READ_FIELDS,
        FN_EMIT_REC_WRITE_ENC,
        FN_EMIT_REC_WRITE_ST,
        FN_EMIT_REC_HELPERS_LOOP,
        FN_EMIT_ENUM_READ_VAR_FIELDS,
        FN_EMIT_ENUM_READ_CASES,
        FN_EMIT_ENUM_WRITE_ENC,
        FN_EMIT_ENUM_WRITE_ST,
        FN_EMIT_ENUM_WRITE_CASES,
        FN_EMIT_ENUM_HELPERS_LOOP,
        FN_FORMAT_WASM_PARAM_SIG_LOOP,
        FN_EMIT_HOISTED_EXPORTS,
        FN_EMIT_SCALAR_ARGS_LOOP,
        FN_IS_BYTES_TYPE,
        FN_EXPR_LIST_PT_SAFE,
        FN_ELEMS_PT_SAFE,
        FN_FIELDS_PT_SAFE,
        FN_EXPR_PT_SAFE,
        FN_PARAM_IS_PT_BYTES,
        FN_FN_HAS_PT_BYTES_LOOP,
        FN_FN_HAS_PT_BYTES,
        FN_ANY_FN_HAS_PT_BYTES,
        FN_EMIT_HEAP_PARAM_STMTS,
        FN_MAKE_ARG_NAMES,
        FN_EMIT_BRIDGE_METHODS,
        FN_EMIT_RUNTIME_HELPERS,
        FN_EMIT_LOADERS,
        FN_GENERATE_BRIDGE,
        FN_EMIT_BRIDGE,
    ];

    return {
        kind: "module",
        id: "mod-edict-bridge-gen",
        name: "edict_bridge_gen",
        imports: [],
        definitions,
    };
}

const isMain = process.argv[1] && resolve(process.argv[1]).endsWith("build-edict-bridge-gen.ts");
if (isMain) {
    const mod = buildEdictBridgeGenModule();
    const outPath = resolve(process.cwd(), "bootstrap/edict-bridge-gen.edict.json");
    mkdirSync(dirname(outPath), { recursive: true });
    const json = JSON.stringify(mod);
    writeFileSync(outPath, json, "utf8");
    console.log(
        `Built ${outPath} (${mod.definitions.length} definitions, ${(json.length / 1024).toFixed(1)} KB AST JSON)`,
    );
}

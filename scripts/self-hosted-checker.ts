// =============================================================================
// Self-Hosted Edict Compiler v3 — Pure-Edict Full Static Checking Passes
// =============================================================================
// Generates pure Edict AST definitions for:
//   - Pass 0: Schema version & structural validator (unknown_node_kind,
//             missing_field, invalid_field_type, invalid_effect,
//             conflicting_effects, invalid_operator, invalid_basic_type_name,
//             unsupported_schema_version, duplicate_definition)
//   - Pass 1: Complexity checker (function_complexity_exceeded,
//             module_complexity_exceeded)
//   - Pass 2: Full resolver & type checker (type_mismatch, unit_mismatch,
//             arity_mismatch, not_a_function, unknown_record, unknown_enum,
//             unknown_variant, unknown_field, missing_record_fields,
//             unknown_tool, tool_arg_mismatch)
//   - Pass 3: Multi-effect & approval propagation checker (effect_in_pure,
//             effect_violation, approval_propagation_missing)
//   - Pass 4: Concrete + call-inlining contract & callsite precondition checker
//             (contract_failure, precondition_not_met)
//
// Imported by scripts/build-self-hosted-compiler.ts and compiled into
// bootstrap/compiler.edict.json (100% pure Edict, bit-for-bit fixed point).

import type {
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
import { ALL_BUILTINS } from "../src/builtins/builtin-meta.js";

// =============================================================================
// AST Builder Helpers (distinct `c` ID prefix — zero collision with codegen)
// =============================================================================

let cidSeq = 0;
function cid(): string {
    return `c${(++cidSeq).toString(36)}`;
}

const TInt: TypeExpr = { kind: "basic", name: "Int" };
const TBool: TypeExpr = { kind: "basic", name: "Bool" };
const TStr: TypeExpr = { kind: "basic", name: "String" };
const TNamed = (name: string): TypeExpr => ({ kind: "named", name });

const lit = (value: number | string | boolean): Expression => ({ kind: "literal", id: cid(), value });
const id = (name: string): Expression => ({ kind: "ident", id: cid(), name });
const bin = (op: BinaryOperator, left: Expression, right: Expression): Expression => ({ kind: "binop", id: cid(), op, left, right });
const un = (op: UnaryOperator, operand: Expression): Expression => ({ kind: "unop", id: cid(), op, operand });
const call = (fnName: string, ...args: Expression[]): Expression => ({ kind: "call", id: cid(), fn: id(fnName), args });
const let_ = (name: string, type: TypeExpr, value: Expression): Expression => ({ kind: "let", id: cid(), name, type, value });
const if_ = (condition: Expression, thenBody: Expression[], elseBody: Expression[]): Expression => ({ kind: "if", id: cid(), condition, then: thenBody, else: elseBody });
const blk = (...body: Expression[]): Expression => ({ kind: "block", id: cid(), body });
const acc = (target: Expression, field: string): Expression => ({ kind: "access", id: cid(), target, field });
const arm = (pattern: Pattern, ...body: Expression[]): MatchArm => ({ kind: "arm", id: cid(), pattern, body });
const litPat = (value: number | string | boolean): Pattern => ({ kind: "literal_pattern", value });
const wildPat = (): Pattern => ({ kind: "wildcard" });
const match_ = (target: Expression, ...arms: MatchArm[]): Expression => ({ kind: "match", id: cid(), target, arms });
const recExpr = (name: string, fields: Record<string, Expression>): Expression => ({
    kind: "record_expr",
    id: cid(),
    name,
    fields: Object.entries(fields).map(([k, v]): FieldInit => ({ kind: "field_init", name: k, value: v })),
});
const recDef = (name: string, fields: [string, TypeExpr][]): RecordDef => ({
    kind: "record",
    id: cid(),
    name,
    fields: fields.map(([fname, ftype]): RecordField => ({ kind: "field", id: cid(), name: fname, type: ftype })),
});
const fnDef = (
    name: string,
    params: [string, TypeExpr][],
    returnType: TypeExpr,
    body: Expression[],
    effects: ConcreteEffect[] = ["pure"],
): FunctionDef => ({
    kind: "fn",
    id: cid(),
    name,
    params: params.map(([pname, ptype]): Param => ({ kind: "param", id: cid(), name: pname, type: ptype })),
    effects,
    returnType,
    contracts: [],
    body,
});

function strCat(...parts: Expression[]): Expression {
    return parts.reduce((a, b) => bin("+", a, b));
}

// =============================================================================
// Auto-Derived Builtin Type-Check Metadata from ALL_BUILTINS
// =============================================================================

function deriveTcType(t: TypeExpr): string {
    switch (t.kind) {
        case "basic": return t.name;
        case "named": return `Named:${t.name}`;
        case "array": return `Arr:${deriveTcType(t.element)}`;
        case "option": return `Opt:${deriveTcType(t.inner)}`;
        case "result": return `Res:${deriveTcType(t.ok)}|${deriveTcType(t.err)}`;
        case "fn_type": return "Fn";
        case "tuple": return "Tuple";
        case "unit_type": return `Unit:${t.base}:${t.unit}`;
        case "confidence":
        case "provenance":
        case "fresh":
        case "refined":
            return deriveTcType(t.base);
        case "type_var":
        default:
            return "Any";
    }
}

function effectListToMask(effects: readonly (ConcreteEffect | { kind: "effect_var"; name: string })[]): number {
    let m = 0;
    for (const e of effects) {
        if (e === "io") m |= 1;
        else if (e === "reads") m |= 2;
        else if (e === "writes") m |= 4;
        else if (e === "fails") m |= 8;
    }
    return m;
}

const AUTO_COERCE_BUILTINS = new Set(["print", "println", "toString"]);

const V3_BUILTIN_TC_JSON = JSON.stringify(
    Object.fromEntries(ALL_BUILTINS.map(b => [
        b.name,
        [
            b.type.params.length,
            b.type.params.map((p, idx) => (idx === 0 && AUTO_COERCE_BUILTINS.has(b.name)) ? "Any" : deriveTcType(p)),
            deriveTcType(b.type.returnType),
            effectListToMask(b.type.effects),
        ],
    ])),
);

// =============================================================================
// Checker Record Types
// =============================================================================

const TV3Cplx = TNamed("V3Cplx");
const TV3Env = TNamed("V3Env");
const TV3TC = TNamed("V3TC");
const TV3Eval = TNamed("V3Eval");

export const CHECKER_RECORDS: RecordDef[] = [
    recDef("V3Cplx", [
        ["nodes", TInt],
        ["depth", TInt],
        ["branches", TInt],
    ]),
    recDef("V3Env", [
        ["bmeta", TInt],        // parsed V3_BUILTIN_TC_JSON handle
        ["recExists", TInt],    // map: name -> 1
        ["recFieldT", TInt],    // map: "Rec.field" -> typeStr
        ["recFieldsN", TInt],   // map: name -> fields JSON array handle
        ["enumExists", TInt],   // map: name -> 1
        ["enumVars", TInt],     // map: "Enum.Var" -> 1, "Enum.Var#idx" -> typeStr, "Enum.Var.field" -> typeStr
        ["toolNodes", TInt],    // map: name -> tool JSON handle
        ["aliasMap", TInt],     // map: name -> typeStr
        ["constTypes", TInt],   // map: name -> typeStr
        ["fnArity", TInt],      // map: name -> param count
        ["fnParamT", TInt],     // map: "name#i" -> typeStr
        ["fnRetT", TInt],       // map: name -> typeStr
        ["fnEffMask", TInt],    // map: name -> 4-bit effect mask
        ["fnIsPure", TInt],     // map: name -> 1 if declared pure
        ["fnAppr", TInt],       // map: name -> 1 if approval.required == true
        ["fnNodes", TInt],      // map: name -> fn JSON handle
        ["extImps", TInt],      // map: name -> 1
        ["allNames", TInt],     // map: idxStr -> known name (for Levenshtein candidates)
        ["allNameCnt", TInt],   // count of allNames
    ]),
    recDef("V3TC", [
        ["typ", TStr],
        ["locals", TInt],
        ["err", TStr],
    ]),
    recDef("V3Eval", [
        ["ok", TBool],
        ["ival", TInt],
        ["bval", TBool],
    ]),
];

function updEnv(varName: string, overrides: Record<string, Expression>): Expression {
    const fields = [
        "bmeta", "recExists", "recFieldT", "recFieldsN",
        "enumExists", "enumVars", "toolNodes", "aliasMap",
        "constTypes", "fnArity", "fnParamT", "fnRetT",
        "fnEffMask", "fnIsPure", "fnAppr", "fnNodes", "extImps",
        "allNames", "allNameCnt",
    ];
    const obj: Record<string, Expression> = {};
    for (const f of fields) obj[f] = overrides[f] ?? acc(id(varName), f);
    return recExpr("V3Env", obj);
}

// =============================================================================
// Pass 0: Schema Version & Structural Validator
// =============================================================================

const FN_V3_JSON_ID = fnDef("v3_json_id", [["node", TInt]], TStr, [
    call("json_field_str", id("node"), lit("id")),
]);

const FN_V3_VAL_TYPE = fnDef("v3_val_type", [["t", TInt]], TStr, [
    if_(bin("!=", call("json_kind", id("t")), lit("object")), [lit("{\"error\":\"invalid_field_type\",\"expectedFormat\":\"object\"}")], [
        let_("k", TStr, call("json_field_str", id("t"), lit("kind"))),
        match_(
            id("k"),
            arm(litPat("basic"), blk(
                let_("nm", TStr, call("json_field_str", id("t"), lit("name"))),
                if_(
                    bin("or", bin("==", id("nm"), lit("Int")), bin("or", bin("==", id("nm"), lit("Int64")),
                        bin("or", bin("==", id("nm"), lit("Float")), bin("or", bin("==", id("nm"), lit("String")),
                            bin("or", bin("==", id("nm"), lit("Bool")), bin("or", bin("==", id("nm"), lit("Void")), bin("==", id("nm"), lit("Bytes")))))))),
                    [lit("")],
                    [strCat(lit("{\"error\":\"invalid_basic_type_name\",\"received\":\""), id("nm"), lit("\"}") )],
                ),
            )),
            arm(litPat("array"), call("v3_val_type", call("json_field", id("t"), lit("element")))),
            arm(litPat("option"), call("v3_val_type", call("json_field", id("t"), lit("inner")))),
            arm(litPat("result"), blk(
                let_("e1", TStr, call("v3_val_type", call("json_field", id("t"), lit("ok")))),
                if_(bin("!=", id("e1"), lit("")), [id("e1")], [call("v3_val_type", call("json_field", id("t"), lit("err")))]),
            )),
            arm(litPat("refined"), call("v3_val_type", call("json_field", id("t"), lit("base")))),
            arm(litPat("confidence"), call("v3_val_type", call("json_field", id("t"), lit("base")))),
            arm(litPat("provenance"), call("v3_val_type", call("json_field", id("t"), lit("base")))),
            arm(litPat("fresh"), call("v3_val_type", call("json_field", id("t"), lit("base")))),
            arm(litPat("named"), lit("")),
            arm(litPat("unit_type"), lit("")),
            arm(litPat("fn_type"), lit("")),
            arm(litPat("tuple"), lit("")),
            arm(litPat("capability"), lit("")),
            arm(litPat("type_var"), lit("")),
            arm(wildPat(), strCat(lit("{\"error\":\"unknown_node_kind\",\"received\":\""), id("k"), lit("\"}") )),
        ),
    ]),
]);

const FN_V3_VAL_EFFECTS = fnDef("v3_val_effects", [["effs", TInt], ["i", TInt], ["len", TInt], ["nid", TStr], ["hasPure", TBool]], TStr, [
    if_(bin(">=", id("i"), id("len")), [
        if_(bin("and", id("hasPure"), bin(">", id("len"), lit(1))),
            [strCat(lit("{\"error\":\"conflicting_effects\",\"nodeId\":\""), id("nid"), lit("\"}") )],
            [lit("")]),
    ], [
        let_("ef", TInt, call("json_at", id("effs"), id("i"))),
        let_("es", TStr, call("json_str", id("ef"))),
        let_("ok", TBool, bin("or", bin("==", id("es"), lit("pure")),
            bin("or", bin("==", id("es"), lit("reads")),
                bin("or", bin("==", id("es"), lit("writes")),
                    bin("or", bin("==", id("es"), lit("io")), bin("==", id("es"), lit("fails"))))))),
        if_(un("not", id("ok")),
            [strCat(lit("{\"error\":\"invalid_effect\",\"nodeId\":\""), id("nid"), lit("\",\"received\":\""), id("es"), lit("\"}") )],
            [call("v3_val_effects", id("effs"), bin("+", id("i"), lit(1)), id("len"), id("nid"), bin("or", id("hasPure"), bin("==", id("es"), lit("pure"))))]),
    ]),
]);

const FN_V3_VAL_PARAMS = fnDef("v3_val_params", [["ps", TInt], ["i", TInt], ["len", TInt]], TStr, [
    if_(bin(">=", id("i"), id("len")), [lit("")], [
        let_("p", TInt, call("json_at", id("ps"), id("i"))),
        let_("e", TStr, if_(call("json_has", id("p"), lit("type")), [call("v3_val_type", call("json_field", id("p"), lit("type")))], [lit("")])),
        if_(bin("!=", id("e"), lit("")), [id("e")], [call("v3_val_params", id("ps"), bin("+", id("i"), lit(1)), id("len"))]),
    ]),
]);

const FN_V3_VAL_DEFS = fnDef("v3_val_defs", [["defMap", TInt], ["i", TInt], ["len", TInt], ["seenNames", TInt]], TStr, [
    if_(bin(">=", id("i"), id("len")), [lit("")], [
        let_("d", TInt, call("map_get", id("defMap"), call("intToString", id("i")), lit(-1))),
        let_("nid", TStr, call("v3_json_id", id("d"))),
        let_("k", TStr, call("json_field_str", id("d"), lit("kind"))),
        let_("validKind", TBool, bin("or", bin("==", id("k"), lit("fn")),
            bin("or", bin("==", id("k"), lit("const")),
                bin("or", bin("==", id("k"), lit("record")),
                    bin("or", bin("==", id("k"), lit("enum")),
                        bin("or", bin("==", id("k"), lit("type")), bin("==", id("k"), lit("tool")))))))),
        if_(un("not", id("validKind")),
            [strCat(lit("{\"error\":\"unknown_node_kind\",\"nodeId\":\""), id("nid"), lit("\",\"received\":\""), id("k"), lit("\"}") )],
            [if_(un("not", call("json_has", id("d"), lit("name"))),
                [strCat(lit("{\"error\":\"missing_field\",\"nodeId\":\""), id("nid"), lit("\",\"field\":\"name\"}") )],
                [if_(bin("!=", call("json_kind", call("json_field", id("d"), lit("name"))), lit("string")),
                    [strCat(lit("{\"error\":\"invalid_field_type\",\"nodeId\":\""), id("nid"), lit("\",\"field\":\"name\",\"expectedFormat\":\"string\"}") )],
                    [
                        let_("dname", TStr, call("json_field_str", id("d"), lit("name"))),
                        if_(call("map_has", id("seenNames"), id("dname")),
                            [strCat(lit("{\"error\":\"duplicate_definition\",\"nodeId\":\""), id("nid"), lit("\",\"name\":\""), id("dname"), lit("\"}") )],
                            [
                                let_("sn2", TInt, call("map_set", id("seenNames"), id("dname"), lit(1))),
                                let_("defErr", TStr, if_(
                                    bin("==", id("k"), lit("fn")),
                                    [if_(un("not", call("json_has", id("d"), lit("params"))),
                                        [strCat(lit("{\"error\":\"missing_field\",\"nodeId\":\""), id("nid"), lit("\",\"field\":\"params\"}") )],
                                        [if_(un("not", call("json_has", id("d"), lit("effects"))),
                                            [strCat(lit("{\"error\":\"missing_field\",\"nodeId\":\""), id("nid"), lit("\",\"field\":\"effects\"}") )],
                                            [if_(un("not", call("json_has", id("d"), lit("body"))),
                                                [strCat(lit("{\"error\":\"missing_field\",\"nodeId\":\""), id("nid"), lit("\",\"field\":\"body\"}") )],
                                                [if_(bin("and", call("json_has", id("d"), lit("export")), bin("!=", call("json_kind", call("json_field", id("d"), lit("export"))), lit("bool"))),
                                                    [strCat(lit("{\"error\":\"invalid_field_type\",\"nodeId\":\""), id("nid"), lit("\",\"field\":\"export\",\"expectedFormat\":\"boolean\",\"actualFormat\":\""), call("json_kind", call("json_field", id("d"), lit("export"))), lit("\"}") )],
                                                    [
                                                        let_("effs", TInt, call("json_field", id("d"), lit("effects"))),
                                                        let_("ee", TStr, call("v3_val_effects", id("effs"), lit(0), call("json_len", id("effs")), id("nid"), lit(false))),
                                                        if_(bin("!=", id("ee"), lit("")), [id("ee")], [
                                                            let_("ps", TInt, call("json_field", id("d"), lit("params"))),
                                                            let_("pe", TStr, call("v3_val_params", id("ps"), lit(0), call("json_len", id("ps")))),
                                                            if_(bin("!=", id("pe"), lit("")), [id("pe")], [
                                                                let_("rf", TInt, call("json_field", id("d"), lit("returnType"))),
                                                                if_(bin(">=", id("rf"), lit(0)), [call("v3_val_type", id("rf"))], [lit("")]),
                                                            ]),
                                                        ]),
                                                    ])])])])],
                                    [if_(bin("==", id("k"), lit("const")), [
                                        call("v3_val_type", call("json_field", id("d"), lit("type"))),
                                    ], [lit("")])],
                                )),
                                if_(bin("!=", id("defErr"), lit("")), [id("defErr")], [
                                    call("v3_val_defs", id("defMap"), bin("+", id("i"), lit(1)), id("len"), id("sn2")),
                                ]),
                            ]),
                    ])])]),
    ]),
]);

const FN_V3_CHECK_SCHEMA_VER = fnDef("v3_check_schema_ver", [["modNode", TInt]], TStr, [
    if_(un("not", call("json_has", id("modNode"), lit("schemaVersion"))), [lit("")], [
        let_("v", TStr, call("json_field_str", id("modNode"), lit("schemaVersion"))),
        if_(bin("or", bin("==", id("v"), lit("1.0")), bin("==", id("v"), lit("1.1"))),
            [lit("")],
            [strCat(lit("{\"error\":\"unsupported_schema_version\",\"version\":\""), id("v"), lit("\"}") )]),
    ]),
]);

// =============================================================================
// Pass 1: Complexity Checker (Fast skip when no budget/constraints exist)
// =============================================================================

const FN_V3_HAS_ANY_CONSTRAINTS = fnDef("v3_has_any_constraints", [["defMap", TInt], ["i", TInt], ["len", TInt]], TBool, [
    if_(bin(">=", id("i"), id("len")), [lit(false)], [
        let_("d", TInt, call("map_get", id("defMap"), call("intToString", id("i")), lit(-1))),
        if_(bin("and", bin("==", call("json_field_str", id("d"), lit("kind")), lit("fn")), call("json_has", id("d"), lit("constraints"))),
            [lit(true)],
            [call("v3_has_any_constraints", id("defMap"), bin("+", id("i"), lit(1)), id("len"))]),
    ]),
]);

const FN_V3_MAX = fnDef("v3_max", [["a", TInt], ["b", TInt]], TInt, [
    if_(bin(">", id("a"), id("b")), [id("a")], [id("b")]),
]);

const FN_V3_CPLX_LIST = fnDef("v3_cplx_list", [["arr", TInt], ["i", TInt], ["len", TInt], ["curDepth", TInt], ["accC", TV3Cplx]], TV3Cplx, [
    if_(bin(">=", id("i"), id("len")), [id("accC")], [
        let_("c1", TV3Cplx, call("v3_cplx_expr", call("json_at", id("arr"), id("i")), id("curDepth"), id("accC"))),
        call("v3_cplx_list", id("arr"), bin("+", id("i"), lit(1)), id("len"), id("curDepth"), id("c1")),
    ]),
]);

const FN_V3_CPLX_EXPR = fnDef("v3_cplx_expr", [["e", TInt], ["curDepth", TInt], ["accC", TV3Cplx]], TV3Cplx, [
    let_("d1", TInt, bin("+", id("curDepth"), lit(1))),
    let_("c0", TV3Cplx, recExpr("V3Cplx", {
        nodes: bin("+", acc(id("accC"), "nodes"), lit(1)),
        depth: call("v3_max", acc(id("accC"), "depth"), id("d1")),
        branches: acc(id("accC"), "branches"),
    })),
    let_("k", TStr, call("json_field_str", id("e"), lit("kind"))),
    match_(
        id("k"),
        arm(litPat("binop"), call("v3_cplx_expr", call("json_field", id("e"), lit("right")), id("d1"),
            call("v3_cplx_expr", call("json_field", id("e"), lit("left")), id("d1"), id("c0")))),
        arm(litPat("unop"), call("v3_cplx_expr", call("json_field", id("e"), lit("operand")), id("d1"), id("c0"))),
        arm(litPat("call"), blk(
            let_("c1", TV3Cplx, call("v3_cplx_expr", call("json_field", id("e"), lit("fn")), id("d1"), id("c0"))),
            let_("args", TInt, call("json_field", id("e"), lit("args"))),
            call("v3_cplx_list", id("args"), lit(0), call("json_len", id("args")), id("d1"), id("c1")),
        )),
        arm(litPat("if"), blk(
            let_("cB", TV3Cplx, recExpr("V3Cplx", { nodes: acc(id("c0"), "nodes"), depth: acc(id("c0"), "depth"), branches: bin("+", acc(id("c0"), "branches"), lit(1)) })),
            let_("c1", TV3Cplx, call("v3_cplx_expr", call("json_field", id("e"), lit("condition")), id("d1"), id("cB"))),
            let_("th", TInt, call("json_field", id("e"), lit("then"))),
            let_("c2", TV3Cplx, call("v3_cplx_list", id("th"), lit(0), call("json_len", id("th")), id("d1"), id("c1"))),
            if_(call("json_has", id("e"), lit("else")), [
                let_("el", TInt, call("json_field", id("e"), lit("else"))),
                call("v3_cplx_list", id("el"), lit(0), call("json_len", id("el")), id("d1"), id("c2")),
            ], [id("c2")]),
        )),
        arm(litPat("let"), call("v3_cplx_expr", call("json_field", id("e"), lit("value")), id("d1"), id("c0"))),
        arm(litPat("block"), blk(
            let_("bd", TInt, call("json_field", id("e"), lit("body"))),
            call("v3_cplx_list", id("bd"), lit(0), call("json_len", id("bd")), id("d1"), id("c0")),
        )),
        arm(litPat("access"), call("v3_cplx_expr", call("json_field", id("e"), lit("target")), id("d1"), id("c0"))),
        arm(litPat("array"), blk(
            let_("els", TInt, call("json_field", id("e"), lit("elements"))),
            call("v3_cplx_list", id("els"), lit(0), call("json_len", id("els")), id("d1"), id("c0")),
        )),
        arm(wildPat(), id("c0")),
    ),
]);

const FN_V3_CHECK_CPLX_LOOP = fnDef("v3_check_cplx_loop", [
    ["defMap", TInt], ["i", TInt], ["len", TInt], ["totN", TInt], ["maxD", TInt], ["totB", TInt], ["budget", TInt],
], TStr, [
    if_(bin(">=", id("i"), id("len")), [
        if_(bin("==", id("budget"), lit(-1)), [lit("")], [
            if_(bin("and", call("json_has", id("budget"), lit("maxAstNodes")), bin(">", id("totN"), call("json_int", call("json_field", id("budget"), lit("maxAstNodes"))))),
                [lit("{\"error\":\"module_complexity_exceeded\",\"metric\":\"maxAstNodes\"}")],
                [if_(bin("and", call("json_has", id("budget"), lit("maxCallDepth")), bin(">", id("maxD"), call("json_int", call("json_field", id("budget"), lit("maxCallDepth"))))),
                    [lit("{\"error\":\"module_complexity_exceeded\",\"metric\":\"maxCallDepth\"}")],
                    [if_(bin("and", call("json_has", id("budget"), lit("maxBranches")), bin(">", id("totB"), call("json_int", call("json_field", id("budget"), lit("maxBranches"))))),
                        [lit("{\"error\":\"module_complexity_exceeded\",\"metric\":\"maxBranches\"}")],
                        [lit("")])])]),
        ]),
    ], [
        let_("d", TInt, call("map_get", id("defMap"), call("intToString", id("i")), lit(-1))),
        let_("k", TStr, call("json_field_str", id("d"), lit("kind"))),
        if_(bin("==", id("k"), lit("fn")), [
            let_("bd", TInt, call("json_field", id("d"), lit("body"))),
            let_("fc", TV3Cplx, call("v3_cplx_list", id("bd"), lit(0), call("json_len", id("bd")), lit(0), recExpr("V3Cplx", { nodes: lit(1), depth: lit(0), branches: lit(0) }))),
            let_("fnErr", TStr, if_(call("json_has", id("d"), lit("constraints")), [
                let_("cs", TInt, call("json_field", id("d"), lit("constraints"))),
                let_("nid", TStr, call("v3_json_id", id("d"))),
                let_("fnm", TStr, call("json_field_str", id("d"), lit("name"))),
                if_(bin("and", call("json_has", id("cs"), lit("maxAstNodes")), bin(">", acc(id("fc"), "nodes"), call("json_int", call("json_field", id("cs"), lit("maxAstNodes"))))),
                    [strCat(lit("{\"error\":\"function_complexity_exceeded\",\"nodeId\":\""), id("nid"), lit("\",\"functionName\":\""), id("fnm"), lit("\",\"metric\":\"maxAstNodes\"}") )],
                    [if_(bin("and", call("json_has", id("cs"), lit("maxCallDepth")), bin(">", acc(id("fc"), "depth"), call("json_int", call("json_field", id("cs"), lit("maxCallDepth"))))),
                        [strCat(lit("{\"error\":\"function_complexity_exceeded\",\"nodeId\":\""), id("nid"), lit("\",\"functionName\":\""), id("fnm"), lit("\",\"metric\":\"maxCallDepth\"}") )],
                        [if_(bin("and", call("json_has", id("cs"), lit("maxBranches")), bin(">", acc(id("fc"), "branches"), call("json_int", call("json_field", id("cs"), lit("maxBranches"))))),
                            [strCat(lit("{\"error\":\"function_complexity_exceeded\",\"nodeId\":\""), id("nid"), lit("\",\"functionName\":\""), id("fnm"), lit("\",\"metric\":\"maxBranches\"}") )],
                            [lit("")])])]),
            ], [lit("")])),
            if_(bin("!=", id("fnErr"), lit("")), [id("fnErr")], [
                call("v3_check_cplx_loop", id("defMap"), bin("+", id("i"), lit(1)), id("len"),
                    bin("+", bin("+", id("totN"), lit(1)), acc(id("fc"), "nodes")),
                    call("v3_max", id("maxD"), acc(id("fc"), "depth")),
                    bin("+", id("totB"), acc(id("fc"), "branches")),
                    id("budget")),
            ]),
        ], [
            call("v3_check_cplx_loop", id("defMap"), bin("+", id("i"), lit(1)), id("len"),
                bin("+", id("totN"), lit(1)), id("maxD"), id("totB"), id("budget")),
        ]),
    ]),
]);

// =============================================================================
// Pass 2: Full Resolver & Type Checker
// =============================================================================

const FN_V3_TYPE_STR = fnDef("v3_type_str", [["t", TInt], ["aliasMap", TInt]], TStr, [
    if_(bin("!=", call("json_kind", id("t")), lit("object")), [lit("Any")], [
        let_("k", TStr, call("json_field_str", id("t"), lit("kind"))),
        match_(
            id("k"),
            arm(litPat("basic"), call("json_field_str", id("t"), lit("name"))),
            arm(litPat("unit_type"), strCat(lit("Unit:"), call("json_field_str", id("t"), lit("base")), lit(":"), call("json_field_str", id("t"), lit("unit")))),
            arm(litPat("named"), blk(
                let_("nm", TStr, call("json_field_str", id("t"), lit("name"))),
                if_(call("map_has", id("aliasMap"), id("nm")),
                    [call("map_get", id("aliasMap"), id("nm"), lit("Any"))],
                    [bin("+", lit("Named:"), id("nm"))]),
            )),
            arm(litPat("array"), bin("+", lit("Arr:"), call("v3_type_str", call("json_field", id("t"), lit("element")), id("aliasMap")))),
            arm(litPat("option"), bin("+", lit("Opt:"), call("v3_type_str", call("json_field", id("t"), lit("inner")), id("aliasMap")))),
            arm(litPat("result"), strCat(lit("Res:"), call("v3_type_str", call("json_field", id("t"), lit("ok")), id("aliasMap")), lit("|"), call("v3_type_str", call("json_field", id("t"), lit("err")), id("aliasMap")))),
            arm(litPat("fn_type"), lit("Fn")),
            arm(litPat("tuple"), lit("Tuple")),
            arm(litPat("refined"), call("v3_type_str", call("json_field", id("t"), lit("base")), id("aliasMap"))),
            arm(litPat("confidence"), call("v3_type_str", call("json_field", id("t"), lit("base")), id("aliasMap"))),
            arm(litPat("provenance"), call("v3_type_str", call("json_field", id("t"), lit("base")), id("aliasMap"))),
            arm(litPat("fresh"), call("v3_type_str", call("json_field", id("t"), lit("base")), id("aliasMap"))),
            arm(litPat("capability"), lit("Cap")),
            arm(wildPat(), lit("Any")),
        ),
    ]),
]);

const FN_V3_IS_UNIT = fnDef("v3_is_unit", [["t", TStr]], TBool, [
    call("string_startsWith", id("t"), lit("Unit:")),
]);

const FN_V3_TYPES_COMPAT = fnDef("v3_types_compat", [["exp", TStr], ["act", TStr]], TBool, [
    if_(bin("or", bin("==", id("exp"), id("act")), bin("or", bin("==", id("exp"), lit("Any")), bin("or", bin("==", id("act"), lit("Any")), bin("or", bin("==", id("exp"), lit("")), bin("==", id("act"), lit("")))))),
        [lit(true)],
        [if_(bin("and", call("string_startsWith", id("exp"), lit("Arr:")), call("string_startsWith", id("act"), lit("Arr:"))),
            [call("v3_types_compat", call("substring", id("exp"), lit(4), call("string_length", id("exp"))), call("substring", id("act"), lit(4), call("string_length", id("act"))))],
            [if_(bin("and", call("string_startsWith", id("exp"), lit("Opt:")), bin("or", call("string_startsWith", id("act"), lit("Opt:")), bin("==", id("act"), lit("Named:Option")))),
                [lit(true)],
                [if_(bin("and", call("string_startsWith", id("act"), lit("Opt:")), bin("==", id("exp"), lit("Named:Option"))),
                    [lit(true)],
                    [if_(bin("and", call("string_startsWith", id("exp"), lit("Res:")), bin("or", call("string_startsWith", id("act"), lit("Res:")), bin("==", id("act"), lit("Named:Result")))),
                        [lit(true)],
                        [if_(bin("and", call("string_startsWith", id("act"), lit("Res:")), bin("==", id("exp"), lit("Named:Result"))),
                            [lit(true)],
                            [lit(false)])])])])])]),
]);

const FN_V3_EFF_MASK = fnDef("v3_eff_mask", [["effs", TInt], ["i", TInt], ["len", TInt], ["m", TInt]], TInt, [
    if_(bin(">=", id("i"), id("len")), [id("m")], [
        let_("es", TStr, call("json_str", call("json_at", id("effs"), id("i")))),
        let_("b", TInt, match_(
            id("es"),
            arm(litPat("io"), lit(1)),
            arm(litPat("reads"), lit(2)),
            arm(litPat("writes"), lit(4)),
            arm(litPat("fails"), lit(8)),
            arm(wildPat(), lit(0)),
        )),
        call("v3_eff_mask", id("effs"), bin("+", id("i"), lit(1)), id("len"), call("bit_or", id("m"), id("b"))),
    ]),
]);

const FN_V3_HAS_PURE = fnDef("v3_has_pure", [["effs", TInt], ["i", TInt], ["len", TInt]], TBool, [
    if_(bin(">=", id("i"), id("len")), [lit(false)], [
        if_(bin("==", call("json_str", call("json_at", id("effs"), id("i"))), lit("pure")),
            [lit(true)],
            [call("v3_has_pure", id("effs"), bin("+", id("i"), lit(1)), id("len"))]),
    ]),
]);

const FN_V3_REG_REC_FS = fnDef("v3_reg_rec_fs", [["rname", TStr], ["fs", TInt], ["i", TInt], ["len", TInt], ["m", TInt], ["am", TInt]], TInt, [
    if_(bin(">=", id("i"), id("len")), [id("m")], [
        let_("f", TInt, call("json_at", id("fs"), id("i"))),
        let_("fnm", TStr, call("json_field_str", id("f"), lit("name"))),
        let_("ft", TStr, call("v3_type_str", call("json_field", id("f"), lit("type")), id("am"))),
        call("v3_reg_rec_fs", id("rname"), id("fs"), bin("+", id("i"), lit(1)), id("len"),
            call("map_set", id("m"), strCat(id("rname"), lit("."), id("fnm")), id("ft")), id("am")),
    ]),
]);

const FN_V3_RES_OK = fnDef("v3_res_ok", [["t", TStr]], TStr, [
    let_("bar", TInt, call("string_indexOf", id("t"), lit("|"))),
    if_(bin(">=", id("bar"), lit(4)),
        [call("substring", id("t"), lit(4), id("bar"))],
        [lit("Any")]),
]);

const FN_V3_RES_ERR = fnDef("v3_res_err", [["t", TStr]], TStr, [
    let_("bar", TInt, call("string_indexOf", id("t"), lit("|"))),
    if_(bin(">=", id("bar"), lit(4)),
        [call("substring", id("t"), bin("+", id("bar"), lit(1)), call("string_length", id("t")))],
        [lit("Any")]),
]);

const FN_V3_REG_ENUM_VAR_FS = fnDef("v3_reg_enum_var_fs", [
    ["ename", TStr], ["vname", TStr], ["fs", TInt], ["i", TInt], ["len", TInt], ["m", TInt], ["am", TInt],
], TInt, [
    if_(bin(">=", id("i"), id("len")), [id("m")], [
        let_("f", TInt, call("json_at", id("fs"), id("i"))),
        let_("fnm", TStr, call("json_field_str", id("f"), lit("name"))),
        let_("ft", TStr, call("v3_type_str", call("json_field", id("f"), lit("type")), id("am"))),
        let_("m1", TInt, call("map_set", id("m"), strCat(id("ename"), lit("."), id("vname"), lit("#"), call("intToString", id("i"))), id("ft"))),
        let_("m2", TInt, call("map_set", id("m1"), strCat(id("ename"), lit("."), id("vname"), lit("."), id("fnm")), id("ft"))),
        call("v3_reg_enum_var_fs", id("ename"), id("vname"), id("fs"), bin("+", id("i"), lit(1)), id("len"), id("m2"), id("am")),
    ]),
]);

const FN_V3_REG_ENUM_VS = fnDef("v3_reg_enum_vs", [["ename", TStr], ["vs", TInt], ["i", TInt], ["len", TInt], ["m", TInt], ["am", TInt]], TInt, [
    if_(bin(">=", id("i"), id("len")), [id("m")], [
        let_("v", TInt, call("json_at", id("vs"), id("i"))),
        let_("vnm", TStr, call("json_field_str", id("v"), lit("name"))),
        let_("m1", TInt, call("map_set", id("m"), strCat(id("ename"), lit("."), id("vnm")), lit(1))),
        let_("fs", TInt, call("json_field", id("v"), lit("fields"))),
        let_("flen", TInt, if_(bin(">=", id("fs"), lit(0)), [call("json_len", id("fs"))], [lit(0)])),
        let_("m1b", TInt, call("map_set", id("m1"), strCat(id("ename"), lit("."), id("vnm"), lit("#len")), call("intToString", id("flen")))),
        let_("m2", TInt, if_(bin(">=", id("fs"), lit(0)),
            [call("v3_reg_enum_var_fs", id("ename"), id("vnm"), id("fs"), lit(0), id("flen"), id("m1b"), id("am"))],
            [id("m1b")])),
        call("v3_reg_enum_vs", id("ename"), id("vs"), bin("+", id("i"), lit(1)), id("len"), id("m2"), id("am")),
    ]),
]);

const FN_V3_REG_FN_PARAMS = fnDef("v3_reg_fn_params", [["fname", TStr], ["ps", TInt], ["i", TInt], ["len", TInt], ["m", TInt], ["am", TInt]], TInt, [
    if_(bin(">=", id("i"), id("len")), [id("m")], [
        let_("p", TInt, call("json_at", id("ps"), id("i"))),
        let_("pt", TStr, if_(call("json_has", id("p"), lit("type")), [call("v3_type_str", call("json_field", id("p"), lit("type")), id("am"))], [lit("Any")])),
        call("v3_reg_fn_params", id("fname"), id("ps"), bin("+", id("i"), lit(1)), id("len"),
            call("map_set", id("m"), strCat(id("fname"), lit("#"), call("intToString", id("i"))), id("pt")), id("am")),
    ]),
]);

const FN_V3_COLLECT_ALIASES = fnDef("v3_collect_aliases", [["defMap", TInt], ["i", TInt], ["len", TInt], ["am", TInt]], TInt, [
    if_(bin(">=", id("i"), id("len")), [id("am")], [
        let_("d", TInt, call("map_get", id("defMap"), call("intToString", id("i")), lit(-1))),
        let_("am2", TInt, if_(bin("==", call("json_field_str", id("d"), lit("kind")), lit("type")), [
            call("map_set", id("am"), call("json_field_str", id("d"), lit("name")),
                call("v3_type_str", call("json_field", id("d"), lit("definition")), id("am"))),
        ], [id("am")])),
        call("v3_collect_aliases", id("defMap"), bin("+", id("i"), lit(1)), id("len"), id("am2")),
    ]),
]);

const FN_V3_REG_IMPS_NAMES = fnDef("v3_reg_imps_names", [["names", TInt], ["i", TInt], ["len", TInt], ["m", TInt]], TInt, [
    if_(bin(">=", id("i"), id("len")), [id("m")], [
        let_("nm", TStr, call("json_str", call("json_at", id("names"), id("i")))),
        call("v3_reg_imps_names", id("names"), bin("+", id("i"), lit(1)), id("len"), call("map_set", id("m"), id("nm"), lit(1))),
    ]),
]);

const FN_V3_REG_IMPS = fnDef("v3_reg_imps", [["impMap", TInt], ["i", TInt], ["len", TInt], ["m", TInt]], TInt, [
    if_(bin(">=", id("i"), id("len")), [id("m")], [
        let_("imp", TInt, call("map_get", id("impMap"), call("intToString", id("i")), lit(-1))),
        let_("ns", TInt, call("json_field", id("imp"), lit("names"))),
        let_("m2", TInt, call("v3_reg_imps_names", id("ns"), lit(0), call("json_len", id("ns")), id("m"))),
        call("v3_reg_imps", id("impMap"), bin("+", id("i"), lit(1)), id("len"), id("m2")),
    ]),
]);

const FN_V3_REG_FNTYPE_PARAMS = fnDef("v3_reg_fntype_params", [["fname", TStr], ["ps", TInt], ["i", TInt], ["len", TInt], ["m", TInt], ["am", TInt]], TInt, [
    if_(bin(">=", id("i"), id("len")), [id("m")], [
        let_("pt", TStr, call("v3_type_str", call("json_at", id("ps"), id("i")), id("am"))),
        call("v3_reg_fntype_params", id("fname"), id("ps"), bin("+", id("i"), lit(1)), id("len"),
            call("map_set", id("m"), strCat(id("fname"), lit("#"), call("intToString", id("i"))), id("pt")), id("am")),
    ]),
]);

const FN_V3_REG_TYPED_IMP_NAMES = fnDef("v3_reg_typed_imp_names", [
    ["names", TInt], ["typesObj", TInt], ["i", TInt], ["len", TInt], ["env", TV3Env],
], TV3Env, [
    if_(bin(">=", id("i"), id("len")), [id("env")], [
        let_("nm", TStr, call("json_str", call("json_at", id("names"), id("i")))),
        let_("e2", TV3Env, if_(bin("and", bin(">=", id("typesObj"), lit(0)), call("json_has", id("typesObj"), id("nm"))), [
            let_("ft", TInt, call("json_field", id("typesObj"), id("nm"))),
            let_("ftk", TStr, call("json_field_str", id("ft"), lit("kind"))),
            if_(bin("==", id("ftk"), lit("fn_type")), [
                let_("ps", TInt, call("json_field", id("ft"), lit("params"))),
                let_("plen", TInt, call("json_len", id("ps"))),
                let_("rt", TStr, call("v3_type_str", call("json_field", id("ft"), lit("returnType")), acc(id("env"), "aliasMap"))),
                let_("em", TInt, if_(call("json_has", id("ft"), lit("effects")), [
                    let_("effs", TInt, call("json_field", id("ft"), lit("effects"))),
                    call("v3_eff_mask", id("effs"), lit(0), call("json_len", id("effs")), lit(0)),
                ], [lit(0)])),
                updEnv("env", {
                    fnArity: call("map_set", acc(id("env"), "fnArity"), id("nm"), id("plen")),
                    fnParamT: call("v3_reg_fntype_params", id("nm"), id("ps"), lit(0), id("plen"), acc(id("env"), "fnParamT"), acc(id("env"), "aliasMap")),
                    fnRetT: call("map_set", acc(id("env"), "fnRetT"), id("nm"), id("rt")),
                    fnEffMask: call("map_set", acc(id("env"), "fnEffMask"), id("nm"), id("em")),
                }),
            ], [
                updEnv("env", {
                    constTypes: call("map_set", acc(id("env"), "constTypes"), id("nm"), call("v3_type_str", id("ft"), acc(id("env"), "aliasMap"))),
                }),
            ]),
        ], [id("env")])),
        call("v3_reg_typed_imp_names", id("names"), id("typesObj"), bin("+", id("i"), lit(1)), id("len"), id("e2")),
    ]),
]);

const FN_V3_REG_TYPED_IMPS = fnDef("v3_reg_typed_imps", [["impMap", TInt], ["i", TInt], ["len", TInt], ["env", TV3Env]], TV3Env, [
    if_(bin(">=", id("i"), id("len")), [id("env")], [
        let_("imp", TInt, call("map_get", id("impMap"), call("intToString", id("i")), lit(-1))),
        let_("e2", TV3Env, if_(call("json_has", id("imp"), lit("types")), [
            let_("ns", TInt, call("json_field", id("imp"), lit("names"))),
            let_("tys", TInt, call("json_field", id("imp"), lit("types"))),
            call("v3_reg_typed_imp_names", id("ns"), id("tys"), lit(0), call("json_len", id("ns")), id("env")),
        ], [id("env")])),
        call("v3_reg_typed_imps", id("impMap"), bin("+", id("i"), lit(1)), id("len"), id("e2")),
    ]),
]);

const FN_V3_BUILD_ENV = fnDef("v3_build_env", [["defMap", TInt], ["i", TInt], ["len", TInt], ["env", TV3Env]], TV3Env, [
    if_(bin(">=", id("i"), id("len")), [id("env")], [
        let_("d", TInt, call("map_get", id("defMap"), call("intToString", id("i")), lit(-1))),
        let_("k", TStr, call("json_field_str", id("d"), lit("kind"))),
        let_("nm", TStr, call("json_field_str", id("d"), lit("name"))),
        let_("e2", TV3Env, match_(
            id("k"),
            arm(litPat("record"), blk(
                let_("fs", TInt, call("json_field", id("d"), lit("fields"))),
                updEnv("env", {
                    recExists: call("map_set", acc(id("env"), "recExists"), id("nm"), lit(1)),
                    recFieldsN: call("map_set", acc(id("env"), "recFieldsN"), id("nm"), id("fs")),
                    recFieldT: call("v3_reg_rec_fs", id("nm"), id("fs"), lit(0), call("json_len", id("fs")), acc(id("env"), "recFieldT"), acc(id("env"), "aliasMap")),
                }),
            )),
            arm(litPat("enum"), blk(
                let_("vs", TInt, call("json_field", id("d"), lit("variants"))),
                updEnv("env", {
                    enumExists: call("map_set", acc(id("env"), "enumExists"), id("nm"), lit(1)),
                    enumVars: call("v3_reg_enum_vs", id("nm"), id("vs"), lit(0), call("json_len", id("vs")), acc(id("env"), "enumVars"), acc(id("env"), "aliasMap")),
                }),
            )),
            arm(litPat("tool"), updEnv("env", {
                toolNodes: call("map_set", acc(id("env"), "toolNodes"), id("nm"), id("d")),
            })),
            arm(litPat("const"), updEnv("env", {
                constTypes: call("map_set", acc(id("env"), "constTypes"), id("nm"), call("v3_type_str", call("json_field", id("d"), lit("type")), acc(id("env"), "aliasMap"))),
            })),
            arm(litPat("fn"), blk(
                let_("ps", TInt, call("json_field", id("d"), lit("params"))),
                let_("effs", TInt, call("json_field", id("d"), lit("effects"))),
                let_("rt", TStr, if_(call("json_has", id("d"), lit("returnType")), [call("v3_type_str", call("json_field", id("d"), lit("returnType")), acc(id("env"), "aliasMap"))], [lit("Any")])),
                let_("em", TInt, call("v3_eff_mask", id("effs"), lit(0), call("json_len", id("effs")), lit(0))),
                let_("isp", TInt, if_(call("v3_has_pure", id("effs"), lit(0), call("json_len", id("effs"))), [lit(1)], [lit(0)])),
                let_("appr", TInt, if_(bin("and", call("json_has", id("d"), lit("approval")), call("json_bool", call("json_field", call("json_field", id("d"), lit("approval")), lit("required")))), [lit(1)], [lit(0)])),
                updEnv("env", {
                    fnArity: call("map_set", acc(id("env"), "fnArity"), id("nm"), call("json_len", id("ps"))),
                    fnParamT: call("v3_reg_fn_params", id("nm"), id("ps"), lit(0), call("json_len", id("ps")), acc(id("env"), "fnParamT"), acc(id("env"), "aliasMap")),
                    fnRetT: call("map_set", acc(id("env"), "fnRetT"), id("nm"), id("rt")),
                    fnEffMask: call("map_set", acc(id("env"), "fnEffMask"), id("nm"), id("em")),
                    fnIsPure: call("map_set", acc(id("env"), "fnIsPure"), id("nm"), id("isp")),
                    fnAppr: call("map_set", acc(id("env"), "fnAppr"), id("nm"), id("appr")),
                    fnNodes: call("map_set", acc(id("env"), "fnNodes"), id("nm"), id("d")),
                }),
            )),
            arm(wildPat(), id("env")),
        )),
        call("v3_build_env", id("defMap"), bin("+", id("i"), lit(1)), id("len"), id("e2")),
    ]),
]);

const FN_V3_ARMS_FLOAT_COERCIBLE = fnDef("v3_arms_float_coercible", [["arms", TInt], ["i", TInt], ["len", TInt]], TBool, [
    if_(bin(">=", id("i"), id("len")), [lit(true)], [
        let_("a", TInt, call("json_at", id("arms"), id("i"))),
        let_("bd", TInt, call("json_field", id("a"), lit("body"))),
        let_("blen", TInt, call("json_len", id("bd"))),
        let_("ok", TBool, bin("and", bin(">", id("blen"), lit(0)), call("v3_is_float_coercible", call("json_at", id("bd"), bin("-", id("blen"), lit(1)))))),
        if_(un("not", id("ok")), [lit(false)], [call("v3_arms_float_coercible", id("arms"), bin("+", id("i"), lit(1)), id("len"))]),
    ]),
]);

const FN_V3_IS_FLOAT_COERCIBLE = fnDef("v3_is_float_coercible", [["e", TInt]], TBool, [
    if_(bin("<", id("e"), lit(0)), [lit(false)], [
        let_("k", TStr, call("json_field_str", id("e"), lit("kind"))),
        if_(bin("and", bin("==", id("k"), lit("literal")), un("not", call("json_has", id("e"), lit("type")))), [
            let_("v", TInt, call("json_field", id("e"), lit("value"))),
            bin("and", bin("==", call("json_kind", id("v")), lit("number")), call("json_is_int", id("v"))),
        ], [if_(bin("and", bin("==", id("k"), lit("binop")), blk(
            let_("op", TStr, call("json_field_str", id("e"), lit("op"))),
            bin("or", bin("==", id("op"), lit("+")), bin("or", bin("==", id("op"), lit("-")), bin("or", bin("==", id("op"), lit("*")), bin("==", id("op"), lit("/"))))),
        )), [
            bin("and",
                call("v3_is_float_coercible", call("json_field", id("e"), lit("left"))),
                call("v3_is_float_coercible", call("json_field", id("e"), lit("right"))),
            ),
        ], [if_(bin("and", bin("==", id("k"), lit("unop")), bin("==", call("json_field_str", id("e"), lit("op")), lit("-"))), [
            call("v3_is_float_coercible", call("json_field", id("e"), lit("operand"))),
        ], [if_(bin("==", id("k"), lit("block")), [
            let_("bd", TInt, call("json_field", id("e"), lit("body"))),
            let_("blen", TInt, call("json_len", id("bd"))),
            if_(bin(">", id("blen"), lit(0)), [call("v3_is_float_coercible", call("json_at", id("bd"), bin("-", id("blen"), lit(1))))], [lit(false)]),
        ], [if_(bin("and", bin("==", id("k"), lit("if")), bin("and", call("json_has", id("e"), lit("else")), bin(">", call("json_len", call("json_field", id("e"), lit("else"))), lit(0)))), [
            let_("th", TInt, call("json_field", id("e"), lit("then"))),
            let_("el", TInt, call("json_field", id("e"), lit("else"))),
            let_("tlen", TInt, call("json_len", id("th"))),
            let_("elen", TInt, call("json_len", id("el"))),
            bin("and",
                if_(bin(">", id("tlen"), lit(0)), [call("v3_is_float_coercible", call("json_at", id("th"), bin("-", id("tlen"), lit(1))))], [lit(false)]),
                if_(bin(">", id("elen"), lit(0)), [call("v3_is_float_coercible", call("json_at", id("el"), bin("-", id("elen"), lit(1))))], [lit(false)]),
            ),
        ], [if_(bin("==", id("k"), lit("match")), [
            let_("arms", TInt, call("json_field", id("e"), lit("arms"))),
            let_("alen", TInt, call("json_len", id("arms"))),
            bin("and", bin(">", id("alen"), lit(0)), call("v3_arms_float_coercible", id("arms"), lit(0), id("alen"))),
        ], [lit(false)])])])])])]),
    ]),
]);

const FN_V3_ALL_FLOAT_COERCIBLE = fnDef("v3_all_float_coercible", [["arr", TInt], ["i", TInt], ["len", TInt]], TBool, [
    if_(bin(">=", id("i"), id("len")), [lit(true)], [
        let_("el", TInt, call("json_at", id("arr"), id("i"))),
        let_("ok", TBool, bin("or",
            call("v3_is_float_coercible", id("el")),
            bin("and", bin("==", call("json_field_str", id("el"), lit("kind")), lit("literal")),
                bin("and", bin("==", call("json_kind", call("json_field", id("el"), lit("value"))), lit("number")), un("not", call("json_is_int", call("json_field", id("el"), lit("value")))))),
        )),
        if_(un("not", id("ok")), [lit(false)], [call("v3_all_float_coercible", id("arr"), bin("+", id("i"), lit(1)), id("len"))]),
    ]),
]);

const FN_V3_COMPAT_WITH_EXPR = fnDef("v3_compat_with_expr", [["exp", TStr], ["act", TStr], ["expr", TInt]], TBool, [
    bin("or",
        call("v3_types_compat", id("exp"), id("act")),
        bin("or",
            bin("and", bin("==", id("exp"), lit("Float")), bin("and", bin("==", id("act"), lit("Int")), call("v3_is_float_coercible", id("expr")))),
            bin("or",
                bin("and", bin("==", id("exp"), lit("Arr:Float")), bin("and", bin("==", id("act"), lit("Arr:Int")), bin("and", bin("==", call("json_field_str", id("expr"), lit("kind")), lit("array")), blk(
                    let_("els", TInt, call("json_field", id("expr"), lit("elements"))),
                    call("v3_all_float_coercible", id("els"), lit(0), call("json_len", id("els"))),
                )))),
                bin("and", bin("==", id("exp"), lit("Opt:Float")), bin("and", bin("==", id("act"), lit("Opt:Int")), bin("and", bin("==", call("json_field_str", id("expr"), lit("kind")), lit("if")), blk(
                    let_("hasEl", TBool, bin("and", call("json_has", id("expr"), lit("else")), bin(">", call("json_len", call("json_field", id("expr"), lit("else"))), lit(0)))),
                    let_("th", TInt, call("json_field", id("expr"), lit("then"))),
                    let_("tlen", TInt, call("json_len", id("th"))),
                    bin("and", un("not", id("hasEl")), bin("and", bin(">", id("tlen"), lit(0)), call("v3_is_float_coercible", call("json_at", id("th"), bin("-", id("tlen"), lit(1)))))),
                )))),
            ),
        ),
    ),
]);

// Record field init checking (unknown_field + type_mismatch + missing_record_fields)
const FN_V3_TC_REC_INITS = fnDef("v3_tc_rec_inits", [
    ["rname", TStr], ["fs", TInt], ["i", TInt], ["len", TInt], ["supplied", TInt], ["locals", TInt], ["env", TV3Env], ["eNode", TInt],
], TV3TC, [
    if_(bin(">=", id("i"), id("len")), [recExpr("V3TC", { typ: bin("+", lit("Named:"), id("rname")), locals: id("supplied"), err: lit("") })], [
        let_("fi", TInt, call("json_at", id("fs"), id("i"))),
        let_("fnm", TStr, call("json_field_str", id("fi"), lit("name"))),
        let_("key", TStr, strCat(id("rname"), lit("."), id("fnm"))),
        let_("expT", TStr, call("map_get", acc(id("env"), "recFieldT"), id("key"), lit(""))),
        if_(bin("==", id("expT"), lit("")), [
            recExpr("V3TC", { typ: lit("Any"), locals: id("locals"), err: strCat(lit("{\"error\":\"unknown_field\",\"nodeId\":\""), call("v3_json_id", id("eNode")), lit("\",\"recordName\":\""), id("rname"), lit("\",\"fieldName\":\""), id("fnm"), lit("\"}") ) }),
        ], [
            let_("valN", TInt, call("json_field", id("fi"), lit("value"))),
            let_("vr", TV3TC, call("v3_tc_expr", id("valN"), id("locals"), id("env"))),
            if_(bin("!=", acc(id("vr"), "err"), lit("")), [id("vr")], [
                if_(un("not", call("v3_compat_with_expr", id("expT"), acc(id("vr"), "typ"), id("valN"))), [
                    recExpr("V3TC", { typ: lit("Any"), locals: id("locals"), err: strCat(lit("{\"error\":\"type_mismatch\",\"nodeId\":\""), call("v3_json_id", id("eNode")), lit("\",\"expected\":\""), id("expT"), lit("\",\"actual\":\""), acc(id("vr"), "typ"), lit("\"}") ) }),
                ], [
                    call("v3_tc_rec_inits", id("rname"), id("fs"), bin("+", id("i"), lit(1)), id("len"),
                        call("map_set", id("supplied"), id("fnm"), lit(1)), id("locals"), id("env"), id("eNode")),
                ]),
            ]),
        ]),
    ]),
]);

const FN_V3_CHECK_REQ_FIELDS = fnDef("v3_check_req_fields", [
    ["rname", TStr], ["defFs", TInt], ["i", TInt], ["len", TInt], ["supplied", TInt], ["eNode", TInt],
], TStr, [
    if_(bin(">=", id("i"), id("len")), [lit("")], [
        let_("f", TInt, call("json_at", id("defFs"), id("i"))),
        let_("fnm", TStr, call("json_field_str", id("f"), lit("name"))),
        if_(bin("and", un("not", call("map_has", id("supplied"), id("fnm"))), un("not", call("json_has", id("f"), lit("defaultValue")))), [
            strCat(lit("{\"error\":\"missing_record_fields\",\"nodeId\":\""), call("v3_json_id", id("eNode")), lit("\",\"recordName\":\""), id("rname"), lit("\",\"missing\":\""), id("fnm"), lit("\"}") ),
        ], [
            call("v3_check_req_fields", id("rname"), id("defFs"), bin("+", id("i"), lit(1)), id("len"), id("supplied"), id("eNode")),
        ]),
    ]),
]);

// Tool call argument checking
const FN_V3_FIND_ARG_VAL = fnDef("v3_find_arg_val", [["args", TInt], ["i", TInt], ["len", TInt], ["name", TStr]], TInt, [
    if_(bin(">=", id("i"), id("len")), [lit(-1)], [
        let_("a", TInt, call("json_at", id("args"), id("i"))),
        if_(bin("==", call("json_field_str", id("a"), lit("name")), id("name")),
            [call("json_field", id("a"), lit("value"))],
            [call("v3_find_arg_val", id("args"), bin("+", id("i"), lit(1)), id("len"), id("name"))]),
    ]),
]);

const FN_V3_TC_TOOL_ARGS = fnDef("v3_tc_tool_args", [
    ["tname", TStr], ["tps", TInt], ["i", TInt], ["len", TInt], ["args", TInt], ["locals", TInt], ["env", TV3Env], ["eNode", TInt],
], TStr, [
    if_(bin(">=", id("i"), id("len")), [lit("")], [
        let_("p", TInt, call("json_at", id("tps"), id("i"))),
        let_("pnm", TStr, call("json_field_str", id("p"), lit("name"))),
        let_("pf", TInt, call("json_field", id("p"), lit("type"))),
        let_("pt", TStr, if_(bin(">=", id("pf"), lit(0)), [call("v3_type_str", id("pf"), acc(id("env"), "aliasMap"))], [lit("Any")])),
        let_("av", TInt, call("v3_find_arg_val", id("args"), lit(0), call("json_len", id("args")), id("pnm"))),
        if_(bin("==", id("av"), lit(-1)), [
            strCat(lit("{\"error\":\"tool_arg_mismatch\",\"nodeId\":\""), call("v3_json_id", id("eNode")), lit("\",\"toolName\":\""), id("tname"), lit("\"}") ),
        ], [
            let_("vr", TV3TC, call("v3_tc_expr", id("av"), id("locals"), id("env"))),
            if_(bin("!=", acc(id("vr"), "err"), lit("")), [acc(id("vr"), "err")], [
                if_(un("not", call("v3_types_compat", id("pt"), acc(id("vr"), "typ"))),
                    [strCat(lit("{\"error\":\"tool_arg_mismatch\",\"nodeId\":\""), call("v3_json_id", id("eNode")), lit("\",\"toolName\":\""), id("tname"), lit("\"}") )],
                    [call("v3_tc_tool_args", id("tname"), id("tps"), bin("+", id("i"), lit(1)), id("len"), id("args"), id("locals"), id("env"), id("eNode"))]),
            ]),
        ]),
    ]),
]);

// Call arguments checking against known callee (user fn or builtin)
const FN_V3_TC_CALL_ARGS = fnDef("v3_tc_call_args", [
    ["callee", TStr], ["isBuiltin", TBool], ["bEntry", TInt], ["args", TInt], ["i", TInt], ["len", TInt], ["locals", TInt], ["env", TV3Env], ["eNode", TInt],
], TStr, [
    if_(bin(">=", id("i"), id("len")), [lit("")], [
        let_("argN", TInt, call("json_at", id("args"), id("i"))),
        let_("ar", TV3TC, call("v3_tc_expr", id("argN"), id("locals"), id("env"))),
        if_(bin("!=", acc(id("ar"), "err"), lit("")), [acc(id("ar"), "err")], [
            let_("expT", TStr, if_(id("isBuiltin"),
                [call("json_str", call("json_at", call("json_at", id("bEntry"), lit(1)), id("i")))],
                [call("map_get", acc(id("env"), "fnParamT"), strCat(id("callee"), lit("#"), call("intToString", id("i"))), lit("Any"))])),
            if_(un("not", call("v3_compat_with_expr", id("expT"), acc(id("ar"), "typ"), id("argN"))), [
                if_(bin("or", call("v3_is_unit", id("expT")), call("v3_is_unit", acc(id("ar"), "typ"))),
                    [strCat(lit("{\"error\":\"unit_mismatch\",\"nodeId\":\""), call("v3_json_id", id("eNode")), lit("\",\"expected\":\""), id("expT"), lit("\",\"actual\":\""), acc(id("ar"), "typ"), lit("\"}") )],
                    [strCat(lit("{\"error\":\"type_mismatch\",\"nodeId\":\""), call("v3_json_id", id("eNode")), lit("\",\"expected\":\""), id("expT"), lit("\",\"actual\":\""), acc(id("ar"), "typ"), lit("\"}") )]),
            ], [
                call("v3_tc_call_args", id("callee"), id("isBuiltin"), id("bEntry"), id("args"), bin("+", id("i"), lit(1)), id("len"), id("locals"), id("env"), id("eNode")),
            ]),
        ]),
    ]),
]);

const FN_V3_TC_EXPR_LIST = fnDef("v3_tc_expr_list", [
    ["arr", TInt], ["i", TInt], ["len", TInt], ["locals", TInt], ["env", TV3Env], ["lastT", TStr],
], TV3TC, [
    if_(bin(">=", id("i"), id("len")), [recExpr("V3TC", { typ: id("lastT"), locals: id("locals"), err: lit("") })], [
        let_("r", TV3TC, call("v3_tc_expr", call("json_at", id("arr"), id("i")), id("locals"), id("env"))),
        if_(bin("!=", acc(id("r"), "err"), lit("")), [id("r")], [
            call("v3_tc_expr_list", id("arr"), bin("+", id("i"), lit(1)), id("len"), acc(id("r"), "locals"), id("env"), acc(id("r"), "typ")),
        ]),
    ]),
]);

const FN_V3_TC_ENUM_INITS = fnDef("v3_tc_enum_inits", [
    ["ename", TStr], ["vname", TStr], ["fs", TInt], ["i", TInt], ["len", TInt], ["locals", TInt], ["env", TV3Env], ["eNode", TInt],
], TStr, [
    if_(bin(">=", id("i"), id("len")), [lit("")], [
        let_("fi", TInt, call("json_at", id("fs"), id("i"))),
        let_("fnm", TStr, call("json_field_str", id("fi"), lit("name"))),
        let_("valN", TInt, call("json_field", id("fi"), lit("value"))),
        let_("vr", TV3TC, call("v3_tc_expr", id("valN"), id("locals"), id("env"))),
        if_(bin("!=", acc(id("vr"), "err"), lit("")), [acc(id("vr"), "err")], [
            let_("expT", TStr, call("map_get", acc(id("env"), "enumVars"), strCat(id("ename"), lit("."), id("vname"), lit("."), id("fnm")), lit(""))),
            if_(bin("and", bin("!=", id("expT"), lit("")), un("not", call("v3_compat_with_expr", id("expT"), acc(id("vr"), "typ"), id("valN")))), [
                strCat(lit("{\"error\":\"type_mismatch\",\"nodeId\":\""), call("v3_json_id", id("eNode")), lit("\",\"expected\":\""), id("expT"), lit("\",\"actual\":\""), acc(id("vr"), "typ"), lit("\"}") ),
            ], [
                call("v3_tc_enum_inits", id("ename"), id("vname"), id("fs"), bin("+", id("i"), lit(1)), id("len"), id("locals"), id("env"), id("eNode")),
            ]),
        ]),
    ]),
]);

const FN_V3_CHECK_PATTERN = fnDef("v3_check_pattern", [
    ["pat", TInt], ["tgtType", TStr], ["armId", TStr], ["env", TV3Env],
], TStr, [
    let_("pk", TStr, call("json_field_str", id("pat"), lit("kind"))),
    if_(bin("or", bin("!=", id("pk"), lit("constructor")), bin("or", bin("==", id("tgtType"), lit("Any")), bin("==", id("tgtType"), lit("")))), [
        lit(""),
    ], [
        let_("vname", TStr, call("json_field_str", id("pat"), lit("name"))),
        let_("fs", TInt, call("json_field", id("pat"), lit("fields"))),
        let_("flen", TInt, if_(bin(">=", id("fs"), lit(0)), [call("json_len", id("fs"))], [lit(0)])),
        if_(call("string_startsWith", id("tgtType"), lit("Opt:")), [
            if_(bin("and", bin("!=", id("vname"), lit("Some")), bin("!=", id("vname"), lit("None"))), [
                strCat(lit("{\"error\":\"unknown_variant\",\"nodeId\":\""), id("armId"), lit("\",\"enumName\":\"Option\",\"variantName\":\""), id("vname"), lit("\"}")),
            ], [
                let_("expA", TInt, if_(bin("==", id("vname"), lit("Some")), [lit(1)], [lit(0)])),
                if_(bin("!=", id("flen"), id("expA")), [
                    strCat(lit("{\"error\":\"arity_mismatch\",\"nodeId\":\""), id("armId"), lit("\",\"expected\":"), call("intToString", id("expA")), lit(",\"actual\":"), call("intToString", id("flen")), lit("}")),
                ], [
                    call("v3_check_pat_fields", id("fs"), lit(0), id("flen"), id("tgtType"), id("vname"), id("armId"), id("env")),
                ]),
            ]),
        ], [if_(call("string_startsWith", id("tgtType"), lit("Res:")), [
            if_(bin("and", bin("!=", id("vname"), lit("Ok")), bin("!=", id("vname"), lit("Err"))), [
                strCat(lit("{\"error\":\"unknown_variant\",\"nodeId\":\""), id("armId"), lit("\",\"enumName\":\"Result\",\"variantName\":\""), id("vname"), lit("\"}")),
            ], [
                if_(bin("!=", id("flen"), lit(1)), [
                    strCat(lit("{\"error\":\"arity_mismatch\",\"nodeId\":\""), id("armId"), lit("\",\"expected\":1,\"actual\":"), call("intToString", id("flen")), lit("}")),
                ], [
                    call("v3_check_pat_fields", id("fs"), lit(0), id("flen"), id("tgtType"), id("vname"), id("armId"), id("env")),
                ]),
            ]),
        ], [if_(call("string_startsWith", id("tgtType"), lit("Named:")), [
            let_("ename", TStr, call("substring", id("tgtType"), lit(6), call("string_length", id("tgtType")))),
            if_(un("not", call("map_has", acc(id("env"), "enumExists"), id("ename"))), [
                strCat(lit("{\"error\":\"type_mismatch\",\"nodeId\":\""), id("armId"), lit("\",\"expected\":\""), id("ename"), lit("\",\"actual\":\""), id("vname"), lit("\"}")),
            ], [if_(un("not", call("map_has", acc(id("env"), "enumVars"), strCat(id("ename"), lit("."), id("vname")))), [
                strCat(lit("{\"error\":\"unknown_variant\",\"nodeId\":\""), id("armId"), lit("\",\"enumName\":\""), id("ename"), lit("\",\"variantName\":\""), id("vname"), lit("\"}")),
            ], [
                let_("expLenStr", TStr, call("map_get", acc(id("env"), "enumVars"), strCat(id("ename"), lit("."), id("vname"), lit("#len")), lit(""))),
                if_(bin("and", bin("!=", id("expLenStr"), lit("")), bin("!=", id("expLenStr"), call("intToString", id("flen")))), [
                    strCat(lit("{\"error\":\"arity_mismatch\",\"nodeId\":\""), id("armId"), lit("\",\"expected\":"), id("expLenStr"), lit(",\"actual\":"), call("intToString", id("flen")), lit("}")),
                ], [
                    call("v3_check_pat_fields", id("fs"), lit(0), id("flen"), id("tgtType"), id("vname"), id("armId"), id("env")),
                ]),
            ])]),
        ], [
            strCat(lit("{\"error\":\"type_mismatch\",\"nodeId\":\""), id("armId"), lit("\",\"expected\":\""), id("tgtType"), lit("\",\"actual\":\""), id("vname"), lit("\"}")),
        ])])]),
    ]),
]);

const FN_V3_CHECK_PAT_FIELDS = fnDef("v3_check_pat_fields", [
    ["fs", TInt], ["i", TInt], ["len", TInt], ["tgtType", TStr], ["vname", TStr], ["armId", TStr], ["env", TV3Env],
], TStr, [
    if_(bin(">=", id("i"), id("len")), [lit("")], [
        let_("f", TInt, call("json_at", id("fs"), id("i"))),
        let_("ft", TStr, if_(call("string_startsWith", id("tgtType"), lit("Opt:")), [
            if_(bin("and", bin("==", id("i"), lit(0)), bin("==", id("vname"), lit("Some"))),
                [call("substring", id("tgtType"), lit(4), call("string_length", id("tgtType")))],
                [lit("Any")]),
        ], [if_(call("string_startsWith", id("tgtType"), lit("Res:")), [
            if_(bin("and", bin("==", id("i"), lit(0)), bin("==", id("vname"), lit("Ok"))),
                [call("v3_res_ok", id("tgtType"))],
                [if_(bin("and", bin("==", id("i"), lit(0)), bin("==", id("vname"), lit("Err"))),
                    [call("v3_res_err", id("tgtType"))],
                    [lit("Any")])]),
        ], [if_(call("string_startsWith", id("tgtType"), lit("Named:")), [
            let_("ename", TStr, call("substring", id("tgtType"), lit(6), call("string_length", id("tgtType")))),
            call("map_get", acc(id("env"), "enumVars"), strCat(id("ename"), lit("."), id("vname"), lit("#"), call("intToString", id("i"))), lit("Any")),
        ], [lit("Any")])])])),
        let_("err", TStr, call("v3_check_pattern", id("f"), id("ft"), id("armId"), id("env"))),
        if_(bin("!=", id("err"), lit("")), [id("err")], [
            call("v3_check_pat_fields", id("fs"), bin("+", id("i"), lit(1)), id("len"), id("tgtType"), id("vname"), id("armId"), id("env")),
        ]),
    ]),
]);

const FN_V3_BIND_PATTERN = fnDef("v3_bind_pattern", [
    ["pat", TInt], ["tgtType", TStr], ["locals", TInt], ["env", TV3Env],
], TInt, [
    let_("pk", TStr, call("json_field_str", id("pat"), lit("kind"))),
    if_(bin("==", id("pk"), lit("binding")), [
        call("map_set", id("locals"), call("json_field_str", id("pat"), lit("name")), id("tgtType")),
    ], [if_(bin("==", id("pk"), lit("constructor")), [
        let_("vname", TStr, call("json_field_str", id("pat"), lit("name"))),
        let_("fs", TInt, call("json_field", id("pat"), lit("fields"))),
        call("v3_bind_pat_fields", id("fs"), lit(0), call("json_len", id("fs")), id("tgtType"), id("vname"), id("locals"), id("env")),
    ], [id("locals")])]),
]);

const FN_V3_BIND_PAT_FIELDS = fnDef("v3_bind_pat_fields", [
    ["fs", TInt], ["i", TInt], ["len", TInt], ["tgtType", TStr], ["vname", TStr], ["locals", TInt], ["env", TV3Env],
], TInt, [
    if_(bin(">=", id("i"), id("len")), [id("locals")], [
        let_("f", TInt, call("json_at", id("fs"), id("i"))),
        let_("ft", TStr, if_(call("string_startsWith", id("tgtType"), lit("Opt:")), [
            if_(bin("and", bin("==", id("i"), lit(0)), bin("==", id("vname"), lit("Some"))),
                [call("substring", id("tgtType"), lit(4), call("string_length", id("tgtType")))],
                [lit("Any")]),
        ], [if_(call("string_startsWith", id("tgtType"), lit("Res:")), [
            if_(bin("and", bin("==", id("i"), lit(0)), bin("==", id("vname"), lit("Ok"))),
                [call("v3_res_ok", id("tgtType"))],
                [if_(bin("and", bin("==", id("i"), lit(0)), bin("==", id("vname"), lit("Err"))),
                    [call("v3_res_err", id("tgtType"))],
                    [lit("Any")])]),
        ], [if_(call("string_startsWith", id("tgtType"), lit("Named:")), [
            let_("ename", TStr, call("substring", id("tgtType"), lit(6), call("string_length", id("tgtType")))),
            call("map_get", acc(id("env"), "enumVars"), strCat(id("ename"), lit("."), id("vname"), lit("#"), call("intToString", id("i"))), lit("Any")),
        ], [lit("Any")])])])),
        let_("loc2", TInt, call("v3_bind_pattern", id("f"), id("ft"), id("locals"), id("env"))),
        call("v3_bind_pat_fields", id("fs"), bin("+", id("i"), lit(1)), id("len"), id("tgtType"), id("vname"), id("loc2"), id("env")),
    ]),
]);

const FN_V3_TC_ARMS = fnDef("v3_tc_arms", [
    ["arms", TInt], ["i", TInt], ["len", TInt], ["tgtType", TStr], ["locals", TInt], ["env", TV3Env], ["resT", TStr], ["prevCoerc", TBool],
], TV3TC, [
    if_(bin(">=", id("i"), id("len")), [recExpr("V3TC", { typ: id("resT"), locals: id("locals"), err: lit("") })], [
        let_("a", TInt, call("json_at", id("arms"), id("i"))),
        let_("pat", TInt, call("json_field", id("a"), lit("pattern"))),
        let_("patErr", TStr, call("v3_check_pattern", id("pat"), id("tgtType"), call("v3_json_id", id("a")), id("env"))),
        if_(bin("!=", id("patErr"), lit("")), [
            recExpr("V3TC", { typ: lit("Any"), locals: id("locals"), err: id("patErr") }),
        ], [
            let_("loc2", TInt, call("v3_bind_pattern", id("pat"), id("tgtType"), id("locals"), id("env"))),
            let_("bd", TInt, call("json_field", id("a"), lit("body"))),
            let_("blen", TInt, call("json_len", id("bd"))),
            let_("r", TV3TC, call("v3_tc_expr_list", id("bd"), lit(0), id("blen"), id("loc2"), id("env"), lit("Any"))),
            if_(bin("!=", acc(id("r"), "err"), lit("")), [id("r")], [
                let_("at", TStr, acc(id("r"), "typ")),
                let_("curCoerc", TBool, bin("and", bin("==", id("at"), lit("Int")), bin("and", bin(">", id("blen"), lit(0)), call("v3_is_float_coercible", call("json_at", id("bd"), bin("-", id("blen"), lit(1))))))),
                if_(bin("==", id("resT"), lit("Any")), [
                    call("v3_tc_arms", id("arms"), bin("+", id("i"), lit(1)), id("len"), id("tgtType"), id("locals"), id("env"), id("at"),
                        if_(bin("==", id("at"), lit("Any")), [id("prevCoerc")], [id("curCoerc")])),
                ], [if_(bin("==", id("at"), lit("Any")), [
                    call("v3_tc_arms", id("arms"), bin("+", id("i"), lit(1)), id("len"), id("tgtType"), id("locals"), id("env"), id("resT"), id("prevCoerc")),
                ], [if_(bin("and", bin("==", id("resT"), lit("Float")), id("curCoerc")), [
                    call("v3_tc_arms", id("arms"), bin("+", id("i"), lit(1)), id("len"), id("tgtType"), id("locals"), id("env"), lit("Float"), lit(false)),
                ], [if_(bin("and", bin("==", id("resT"), lit("Int")), bin("and", bin("==", id("at"), lit("Float")), id("prevCoerc"))), [
                    call("v3_tc_arms", id("arms"), bin("+", id("i"), lit(1)), id("len"), id("tgtType"), id("locals"), id("env"), lit("Float"), lit(false)),
                ], [if_(call("v3_types_compat", id("resT"), id("at")), [
                    call("v3_tc_arms", id("arms"), bin("+", id("i"), lit(1)), id("len"), id("tgtType"), id("locals"), id("env"), id("resT"), bin("and", id("prevCoerc"), id("curCoerc"))),
                ], [
                    recExpr("V3TC", { typ: lit("Any"), locals: id("locals"), err: strCat(lit("{\"error\":\"type_mismatch\",\"nodeId\":\""), call("v3_json_id", id("a")), lit("\",\"expected\":\""), id("resT"), lit("\",\"actual\":\""), id("at"), lit("\"}") ) }),
                ])])])])]),
            ]),
        ]),
    ]),
]);

const FN_V3_TC_ARR_ELS = fnDef("v3_tc_arr_els", [
    ["els", TInt], ["i", TInt], ["len", TInt], ["locals", TInt], ["env", TV3Env], ["firstT", TStr], ["prevCoerc", TBool],
], TV3TC, [
    if_(bin(">=", id("i"), id("len")), [recExpr("V3TC", { typ: bin("+", lit("Arr:"), id("firstT")), locals: id("locals"), err: lit("") })], [
        let_("el", TInt, call("json_at", id("els"), id("i"))),
        let_("r", TV3TC, call("v3_tc_expr", id("el"), id("locals"), id("env"))),
        if_(bin("!=", acc(id("r"), "err"), lit("")), [id("r")], [
            let_("et", TStr, acc(id("r"), "typ")),
            let_("curCoerc", TBool, bin("and", bin("==", id("et"), lit("Int")), call("v3_is_float_coercible", id("el")))),
            if_(bin("==", id("firstT"), lit("Any")), [
                call("v3_tc_arr_els", id("els"), bin("+", id("i"), lit(1)), id("len"), id("locals"), id("env"), id("et"),
                    if_(bin("==", id("et"), lit("Any")), [id("prevCoerc")], [id("curCoerc")])),
            ], [if_(bin("==", id("et"), lit("Any")), [
                call("v3_tc_arr_els", id("els"), bin("+", id("i"), lit(1)), id("len"), id("locals"), id("env"), id("firstT"), id("prevCoerc")),
            ], [if_(bin("and", bin("==", id("firstT"), lit("Float")), id("curCoerc")), [
                call("v3_tc_arr_els", id("els"), bin("+", id("i"), lit(1)), id("len"), id("locals"), id("env"), lit("Float"), lit(false)),
            ], [if_(bin("and", bin("==", id("firstT"), lit("Int")), bin("and", bin("==", id("et"), lit("Float")), id("prevCoerc"))), [
                call("v3_tc_arr_els", id("els"), bin("+", id("i"), lit(1)), id("len"), id("locals"), id("env"), lit("Float"), lit(false)),
            ], [if_(call("v3_types_compat", id("firstT"), id("et")), [
                call("v3_tc_arr_els", id("els"), bin("+", id("i"), lit(1)), id("len"), id("locals"), id("env"), id("firstT"), bin("and", id("prevCoerc"), id("curCoerc"))),
            ], [
                recExpr("V3TC", { typ: lit("Any"), locals: id("locals"), err: strCat(lit("{\"error\":\"type_mismatch\",\"nodeId\":\""), call("v3_json_id", id("el")), lit("\",\"expected\":\""), id("firstT"), lit("\",\"actual\":\""), id("et"), lit("\"}") ) }),
            ])])])])]),
        ]),
    ]),
]);

const FN_V3_BIND_PARAMS = fnDef("v3_bind_params", [["ps", TInt], ["i", TInt], ["len", TInt], ["locals", TInt], ["am", TInt]], TInt, [
    if_(bin(">=", id("i"), id("len")), [id("locals")], [
        let_("p", TInt, call("json_at", id("ps"), id("i"))),
        let_("pnm", TStr, call("json_field_str", id("p"), lit("name"))),
        let_("pt", TStr, if_(call("json_has", id("p"), lit("type")), [call("v3_type_str", call("json_field", id("p"), lit("type")), id("am"))], [lit("Any")])),
        call("v3_bind_params", id("ps"), bin("+", id("i"), lit(1)), id("len"), call("map_set", id("locals"), id("pnm"), id("pt")), id("am")),
    ]),
]);

const FN_V3_MAKE_UNDEF = fnDef("v3_make_undef", [["nm", TStr], ["env", TV3Env]], TStr, [
    let_("c1", TStr, call("find_candidates", id("nm"), acc(id("env"), "allNames"), lit(0), acc(id("env"), "allNameCnt"), lit(""), lit(0))),
    let_("c2", TStr, if_(bin("and", bin("==", id("c1"), lit("")), bin("<=", call("levenshtein", id("nm"), lit("print")), lit(2))), [lit("\"print\"")], [id("c1")])),
    strCat(lit("{\"error\":\"undefined_reference\",\"name\":\""), id("nm"), lit("\",\"candidates\":["), id("c2"), lit("]}")),
]);

const FN_V3_TC_EXPR = fnDef("v3_tc_expr", [["e", TInt], ["locals", TInt], ["env", TV3Env]], TV3TC, [
    let_("k", TStr, call("json_field_str", id("e"), lit("kind"))),
    match_(
        id("k"),
        arm(litPat("literal"), blk(
            let_("tf", TInt, call("json_field", id("e"), lit("type"))),
            let_("t", TStr, if_(bin(">=", id("tf"), lit(0)), [
                call("v3_type_str", id("tf"), acc(id("env"), "aliasMap")),
            ], [
                let_("v", TInt, call("json_field", id("e"), lit("value"))),
                let_("vk", TStr, call("json_kind", id("v"))),
                if_(bin("==", id("vk"), lit("string")), [lit("String")],
                    [if_(bin("==", id("vk"), lit("bool")), [lit("Bool")],
                        [if_(call("json_is_int", id("v")), [lit("Int")], [lit("Float")])])]),
            ])),
            recExpr("V3TC", { typ: id("t"), locals: id("locals"), err: lit("") }),
        )),
        arm(litPat("ident"), blk(
            let_("nm", TStr, call("json_field_str", id("e"), lit("name"))),
            let_("lt", TStr, call("map_get", id("locals"), id("nm"), lit(""))),
            if_(bin("!=", id("lt"), lit("")),
                [recExpr("V3TC", { typ: id("lt"), locals: id("locals"), err: lit("") })],
                [
                    let_("ct", TStr, call("map_get", acc(id("env"), "constTypes"), id("nm"), lit(""))),
                    if_(bin("!=", id("ct"), lit("")),
                        [recExpr("V3TC", { typ: id("ct"), locals: id("locals"), err: lit("") })],
                        [if_(bin("or", call("map_has", acc(id("env"), "fnRetT"), id("nm")), call("json_has", acc(id("env"), "bmeta"), id("nm"))),
                            [recExpr("V3TC", { typ: lit("Fn"), locals: id("locals"), err: lit("") })],
                            [if_(call("map_has", acc(id("env"), "extImps"), id("nm")),
                                [recExpr("V3TC", { typ: lit("Any"), locals: id("locals"), err: lit("") })],
                                [recExpr("V3TC", { typ: lit("Any"), locals: id("locals"), err: call("v3_make_undef", id("nm"), id("env")) })])])]),
                ]),
        )),
        arm(litPat("binop"), blk(
            let_("op", TStr, call("json_field_str", id("e"), lit("op"))),
            let_("lNode", TInt, call("json_field", id("e"), lit("left"))),
            let_("rNode", TInt, call("json_field", id("e"), lit("right"))),
            let_("lr", TV3TC, call("v3_tc_expr", id("lNode"), id("locals"), id("env"))),
            if_(bin("!=", acc(id("lr"), "err"), lit("")), [id("lr")], [
                let_("rr", TV3TC, call("v3_tc_expr", id("rNode"), id("locals"), id("env"))),
                if_(bin("!=", acc(id("rr"), "err"), lit("")), [id("rr")], [
                    let_("lt0", TStr, acc(id("lr"), "typ")),
                    let_("rt0", TStr, acc(id("rr"), "typ")),
                    let_("isLog", TBool, bin("or", bin("==", id("op"), lit("and")), bin("or", bin("==", id("op"), lit("or")), bin("==", id("op"), lit("implies"))))),
                    let_("isCmp", TBool, bin("or", bin("==", id("op"), lit("==")), bin("or", bin("==", id("op"), lit("!=")), bin("or", bin("==", id("op"), lit("<")), bin("or", bin("==", id("op"), lit("<=")), bin("or", bin("==", id("op"), lit(">")), bin("==", id("op"), lit(">=")))))))),
                    let_("canFltCoerce", TBool, bin("and", un("not", id("isLog")), bin("!=", id("op"), lit("%")))),
                    let_("lt", TStr, if_(bin("and", id("canFltCoerce"), bin("and", bin("==", id("rt0"), lit("Float")), bin("and", bin("==", id("lt0"), lit("Int")), call("v3_is_float_coercible", id("lNode"))))), [lit("Float")], [id("lt0")])),
                    let_("rt", TStr, if_(bin("and", id("canFltCoerce"), bin("and", bin("==", id("lt0"), lit("Float")), bin("and", bin("==", id("rt0"), lit("Int")), call("v3_is_float_coercible", id("rNode"))))), [lit("Float")], [id("rt0")])),
                    if_(bin("or", bin("==", id("lt"), lit("Void")), bin("==", id("rt"), lit("Void"))), [
                        recExpr("V3TC", { typ: lit("Any"), locals: id("locals"), err: strCat(lit("{\"error\":\"type_mismatch\",\"nodeId\":\""), call("v3_json_id", id("e")), lit("\",\"expected\":\"value\",\"actual\":\"Void\"}") ) }),
                    ], [
                    if_(id("isLog"), [
                        if_(bin("and", call("v3_types_compat", lit("Bool"), id("lt")), call("v3_types_compat", lit("Bool"), id("rt"))),
                            [recExpr("V3TC", { typ: lit("Bool"), locals: id("locals"), err: lit("") })],
                            [recExpr("V3TC", { typ: lit("Bool"), locals: id("locals"), err: strCat(lit("{\"error\":\"type_mismatch\",\"nodeId\":\""), call("v3_json_id", id("e")), lit("\",\"expected\":\"Bool\"}") ) })]),
                    ], [
                        if_(bin("and", bin("and", bin("!=", id("op"), lit("==")), bin("!=", id("op"), lit("!="))), bin("or", bin("==", id("lt"), lit("Bytes")), bin("==", id("rt"), lit("Bytes")))), [
                            recExpr("V3TC", { typ: lit("Any"), locals: id("locals"), err: strCat(lit("{\"error\":\"type_mismatch\",\"nodeId\":\""), call("v3_json_id", id("e")), lit("\",\"expected\":\"numeric\",\"actual\":\"Bytes\"}") ) }),
                        ], [
                        if_(bin("!=", id("lt"), id("rt")), [
                            if_(bin("or", call("v3_is_unit", id("lt")), call("v3_is_unit", id("rt"))), [
                                recExpr("V3TC", { typ: lit("Any"), locals: id("locals"), err: strCat(lit("{\"error\":\"unit_mismatch\",\"nodeId\":\""), call("v3_json_id", id("e")), lit("\",\"expected\":\""), id("lt"), lit("\",\"actual\":\""), id("rt"), lit("\"}") ) }),
                            ], [
                                if_(un("not", call("v3_types_compat", id("lt"), id("rt"))), [
                                    recExpr("V3TC", { typ: lit("Any"), locals: id("locals"), err: strCat(lit("{\"error\":\"type_mismatch\",\"nodeId\":\""), call("v3_json_id", id("e")), lit("\",\"expected\":\""), id("lt"), lit("\",\"actual\":\""), id("rt"), lit("\"}") ) }),
                                ], [
                                    let_("outT", TStr, if_(id("isCmp"), [lit("Bool")], [if_(bin("==", id("lt"), lit("Any")), [id("rt")], [id("lt")])])),
                                    recExpr("V3TC", { typ: id("outT"), locals: id("locals"), err: lit("") }),
                                ]),
                            ]),
                        ], [
                            let_("outT", TStr, if_(id("isCmp"), [lit("Bool")], [id("lt")])),
                            recExpr("V3TC", { typ: id("outT"), locals: id("locals"), err: lit("") }),
                        ]),
                        ]),
                    ]),
                    ]),
                ]),
            ]),
        )),
        arm(litPat("unop"), blk(
            let_("op", TStr, call("json_field_str", id("e"), lit("op"))),
            let_("r", TV3TC, call("v3_tc_expr", call("json_field", id("e"), lit("operand")), id("locals"), id("env"))),
            if_(bin("!=", acc(id("r"), "err"), lit("")), [id("r")], [
                if_(bin("==", id("op"), lit("not")), [
                    if_(call("v3_types_compat", lit("Bool"), acc(id("r"), "typ")),
                        [recExpr("V3TC", { typ: lit("Bool"), locals: id("locals"), err: lit("") })],
                        [recExpr("V3TC", { typ: lit("Bool"), locals: id("locals"), err: strCat(lit("{\"error\":\"type_mismatch\",\"nodeId\":\""), call("v3_json_id", id("e")), lit("\",\"expected\":\"Bool\"}") ) })]),
                ], [
                    if_(bin("or", bin("==", acc(id("r"), "typ"), lit("Void")), bin("==", acc(id("r"), "typ"), lit("Bytes"))),
                        [recExpr("V3TC", { typ: lit("Any"), locals: id("locals"), err: strCat(lit("{\"error\":\"type_mismatch\",\"nodeId\":\""), call("v3_json_id", id("e")), lit("\",\"expected\":\"numeric\",\"actual\":\""), acc(id("r"), "typ"), lit("\"}") ) })],
                        [id("r")]),
                ]),
            ]),
        )),
        arm(litPat("let"), blk(
            let_("valN", TInt, call("json_field", id("e"), lit("value"))),
            let_("vr", TV3TC, call("v3_tc_expr", id("valN"), id("locals"), id("env"))),
            if_(bin("!=", acc(id("vr"), "err"), lit("")), [id("vr")], [
                if_(bin("==", acc(id("vr"), "typ"), lit("Void")), [
                    recExpr("V3TC", { typ: lit("Any"), locals: id("locals"), err: strCat(lit("{\"error\":\"type_mismatch\",\"nodeId\":\""), call("v3_json_id", id("e")), lit("\",\"expected\":\"value\",\"actual\":\"Void\"}") ) }),
                ], [
                let_("vnm", TStr, call("json_field_str", id("e"), lit("name"))),
                let_("tf", TInt, call("json_field", id("e"), lit("type"))),
                if_(bin(">=", id("tf"), lit(0)), [
                    let_("ann", TStr, call("v3_type_str", id("tf"), acc(id("env"), "aliasMap"))),
                    if_(un("not", call("v3_compat_with_expr", id("ann"), acc(id("vr"), "typ"), id("valN"))), [
                        if_(bin("or", call("v3_is_unit", id("ann")), call("v3_is_unit", acc(id("vr"), "typ"))),
                            [recExpr("V3TC", { typ: id("ann"), locals: id("locals"), err: strCat(lit("{\"error\":\"unit_mismatch\",\"nodeId\":\""), call("v3_json_id", id("e")), lit("\"}") ) })],
                            [recExpr("V3TC", { typ: id("ann"), locals: id("locals"), err: strCat(lit("{\"error\":\"type_mismatch\",\"nodeId\":\""), call("v3_json_id", id("e")), lit("\",\"expected\":\""), id("ann"), lit("\",\"actual\":\""), acc(id("vr"), "typ"), lit("\"}") ) })]),
                    ], [
                        recExpr("V3TC", { typ: id("ann"), locals: call("map_set", id("locals"), id("vnm"), id("ann")), err: lit("") }),
                    ]),
                ], [
                    recExpr("V3TC", { typ: acc(id("vr"), "typ"), locals: call("map_set", id("locals"), id("vnm"), acc(id("vr"), "typ")), err: lit("") }),
                ]),
                ]),
            ]),
        )),
        arm(litPat("if"), blk(
            let_("cr", TV3TC, call("v3_tc_expr", call("json_field", id("e"), lit("condition")), id("locals"), id("env"))),
            if_(bin("!=", acc(id("cr"), "err"), lit("")), [id("cr")], [
                if_(un("not", call("v3_types_compat", lit("Bool"), acc(id("cr"), "typ"))), [
                    recExpr("V3TC", { typ: lit("Any"), locals: id("locals"), err: strCat(lit("{\"error\":\"type_mismatch\",\"nodeId\":\""), call("v3_json_id", id("e")), lit("\",\"expected\":\"Bool\"}") ) }),
                ], [
                    let_("th", TInt, call("json_field", id("e"), lit("then"))),
                    let_("tr", TV3TC, call("v3_tc_expr_list", id("th"), lit(0), call("json_len", id("th")), id("locals"), id("env"), lit("Any"))),
                    if_(bin("!=", acc(id("tr"), "err"), lit("")), [id("tr")], [
                        let_("el", TInt, call("json_field", id("e"), lit("else"))),
                        if_(bin("and", bin(">=", id("el"), lit(0)), bin(">", call("json_len", id("el")), lit(0))), [
                            let_("er", TV3TC, call("v3_tc_expr_list", id("el"), lit(0), call("json_len", id("el")), id("locals"), id("env"), lit("Any"))),
                            if_(bin("!=", acc(id("er"), "err"), lit("")), [id("er")], [
                                let_("tLast", TInt, if_(bin(">", call("json_len", id("th")), lit(0)), [call("json_at", id("th"), bin("-", call("json_len", id("th")), lit(1)))], [lit(-1)])),
                                let_("eLast", TInt, call("json_at", id("el"), bin("-", call("json_len", id("el")), lit(1)))),
                                let_("trT", TStr, if_(bin("and", bin("==", acc(id("er"), "typ"), lit("Float")), bin("and", bin("==", acc(id("tr"), "typ"), lit("Int")), call("v3_is_float_coercible", id("tLast")))), [lit("Float")], [acc(id("tr"), "typ")])),
                                let_("erT", TStr, if_(bin("and", bin("==", acc(id("tr"), "typ"), lit("Float")), bin("and", bin("==", acc(id("er"), "typ"), lit("Int")), call("v3_is_float_coercible", id("eLast")))), [lit("Float")], [acc(id("er"), "typ")])),
                                if_(un("not", call("v3_types_compat", id("trT"), id("erT"))), [
                                    recExpr("V3TC", { typ: lit("Any"), locals: id("locals"), err: strCat(lit("{\"error\":\"type_mismatch\",\"nodeId\":\""), call("v3_json_id", id("e")), lit("\",\"expected\":\""), id("trT"), lit("\",\"actual\":\""), id("erT"), lit("\"}") ) }),
                                ], [
                                    let_("rt", TStr, if_(bin("==", id("trT"), lit("Any")), [id("erT")], [id("trT")])),
                                    recExpr("V3TC", { typ: id("rt"), locals: id("locals"), err: lit("") }),
                                ]),
                            ]),
                        ], [
                            if_(bin("==", acc(id("tr"), "typ"), lit("Void")),
                                [recExpr("V3TC", { typ: lit("Void"), locals: id("locals"), err: lit("") })],
                                [recExpr("V3TC", { typ: bin("+", lit("Opt:"), acc(id("tr"), "typ")), locals: id("locals"), err: lit("") })]),
                        ]),
                    ]),
                ]),
            ]),
        )),
        arm(litPat("call"), blk(
            let_("fnNode", TInt, call("json_field", id("e"), lit("fn"))),
            let_("args", TInt, call("json_field", id("e"), lit("args"))),
            let_("alen", TInt, call("json_len", id("args"))),
            if_(bin("==", call("json_field_str", id("fnNode"), lit("kind")), lit("ident")), [
                let_("cname", TStr, call("json_field_str", id("fnNode"), lit("name"))),
                let_("lt", TStr, call("map_get", id("locals"), id("cname"), lit(""))),
                if_(bin("!=", id("lt"), lit("")), [
                    if_(bin("and", bin("!=", id("lt"), lit("Fn")), bin("!=", id("lt"), lit("Any"))), [
                        recExpr("V3TC", { typ: lit("Any"), locals: id("locals"), err: strCat(lit("{\"error\":\"not_a_function\",\"nodeId\":\""), call("v3_json_id", id("e")), lit("\",\"actualType\":\""), id("lt"), lit("\"}") ) }),
                    ], [
                        let_("ae", TStr, call("v3_tc_expr_list_only", id("args"), lit(0), id("alen"), id("locals"), id("env"))),
                        recExpr("V3TC", { typ: lit("Any"), locals: id("locals"), err: id("ae") }),
                    ]),
                ], [
                    let_("expA", TInt, call("map_get", acc(id("env"), "fnArity"), id("cname"), lit(-1))),
                    if_(bin(">=", id("expA"), lit(0)), [
                        if_(bin("!=", id("alen"), id("expA")), [
                            recExpr("V3TC", { typ: lit("Any"), locals: id("locals"), err: strCat(lit("{\"error\":\"arity_mismatch\",\"nodeId\":\""), call("v3_json_id", id("e")), lit("\",\"expected\":"), call("intToString", id("expA")), lit(",\"actual\":"), call("intToString", id("alen")), lit("}")) }),
                        ], [
                            let_("ae", TStr, call("v3_tc_call_args", id("cname"), lit(false), lit(-1), id("args"), lit(0), id("alen"), id("locals"), id("env"), id("e"))),
                            recExpr("V3TC", { typ: call("map_get", acc(id("env"), "fnRetT"), id("cname"), lit("Any")), locals: id("locals"), err: id("ae") }),
                        ]),
                    ], [
                        let_("be", TInt, call("json_field", acc(id("env"), "bmeta"), id("cname"))),
                        if_(bin(">=", id("be"), lit(0)), [
                            let_("bExpA", TInt, call("json_int", call("json_at", id("be"), lit(0)))),
                            if_(bin("!=", id("alen"), id("bExpA")), [
                                recExpr("V3TC", { typ: lit("Any"), locals: id("locals"), err: strCat(lit("{\"error\":\"arity_mismatch\",\"nodeId\":\""), call("v3_json_id", id("e")), lit("\",\"expected\":"), call("intToString", id("bExpA")), lit(",\"actual\":"), call("intToString", id("alen")), lit("}")) }),
                            ], [
                                let_("ae", TStr, call("v3_tc_call_args", id("cname"), lit(true), id("be"), id("args"), lit(0), id("alen"), id("locals"), id("env"), id("e"))),
                                let_("rawRet", TStr, call("json_str", call("json_at", id("be"), lit(2)))),
                                let_("bRet", TStr, if_(bin("and", bin("==", id("ae"), lit("")), bin(">=", id("alen"), lit(1))), [
                                    if_(bin("==", id("cname"), lit("array_get")), [
                                        let_("a0t", TStr, acc(call("v3_tc_expr", call("json_at", id("args"), lit(0)), id("locals"), id("env")), "typ")),
                                        if_(call("string_startsWith", id("a0t"), lit("Arr:")),
                                            [call("substring", id("a0t"), lit(4), call("string_length", id("a0t")))],
                                            [id("rawRet")]),
                                    ], [if_(bin("or",
                                        bin("or", bin("==", id("cname"), lit("array_push")), bin("or", bin("==", id("cname"), lit("array_set")), bin("or", bin("==", id("cname"), lit("array_pop")), bin("==", id("cname"), lit("array_concat"))))),
                                        bin("or", bin("==", id("cname"), lit("array_slice")), bin("or", bin("==", id("cname"), lit("array_reverse")), bin("or", bin("==", id("cname"), lit("array_filter")), bin("or", bin("==", id("cname"), lit("array_sort")), bin("==", id("cname"), lit("array_sortBy")))))),
                                    ), [
                                        let_("a0t2", TStr, acc(call("v3_tc_expr", call("json_at", id("args"), lit(0)), id("locals"), id("env")), "typ")),
                                        if_(call("string_startsWith", id("a0t2"), lit("Arr:")), [id("a0t2")], [id("rawRet")]),
                                    ], [id("rawRet")])]),
                                ], [id("rawRet")])),
                                recExpr("V3TC", { typ: id("bRet"), locals: id("locals"), err: id("ae") }),
                            ]),
                        ], [
                            let_("ct", TStr, call("map_get", acc(id("env"), "constTypes"), id("cname"), lit(""))),
                            if_(bin("!=", id("ct"), lit("")), [
                                if_(bin("and", bin("!=", id("ct"), lit("Fn")), bin("!=", id("ct"), lit("Any"))), [
                                    recExpr("V3TC", { typ: lit("Any"), locals: id("locals"), err: strCat(lit("{\"error\":\"not_a_function\",\"nodeId\":\""), call("v3_json_id", id("e")), lit("\",\"actualType\":\""), id("ct"), lit("\"}") ) }),
                                ], [recExpr("V3TC", { typ: lit("Any"), locals: id("locals"), err: lit("") })]),
                            ], [if_(call("map_has", acc(id("env"), "extImps"), id("cname")), [
                                let_("ae", TStr, call("v3_tc_expr_list_only", id("args"), lit(0), id("alen"), id("locals"), id("env"))),
                                recExpr("V3TC", { typ: lit("Any"), locals: id("locals"), err: id("ae") }),
                            ], [
                                recExpr("V3TC", { typ: lit("Any"), locals: id("locals"), err: call("v3_make_undef", id("cname"), id("env")) }),
                            ])]),
                        ]),
                    ]),
                ]),
            ], [
                let_("fr", TV3TC, call("v3_tc_expr", id("fnNode"), id("locals"), id("env"))),
                if_(bin("!=", acc(id("fr"), "err"), lit("")), [id("fr")], [
                    if_(bin("and", bin("!=", acc(id("fr"), "typ"), lit("Fn")), bin("!=", acc(id("fr"), "typ"), lit("Any"))), [
                        recExpr("V3TC", { typ: lit("Any"), locals: id("locals"), err: strCat(lit("{\"error\":\"not_a_function\",\"nodeId\":\""), call("v3_json_id", id("e")), lit("\"}") ) }),
                    ], [
                        let_("ae", TStr, call("v3_tc_expr_list_only", id("args"), lit(0), id("alen"), id("locals"), id("env"))),
                        recExpr("V3TC", { typ: lit("Any"), locals: id("locals"), err: id("ae") }),
                    ]),
                ]),
            ]),
        )),
        arm(litPat("record_expr"), blk(
            let_("rname", TStr, call("json_field_str", id("e"), lit("name"))),
            if_(un("not", call("map_has", acc(id("env"), "recExists"), id("rname"))), [
                recExpr("V3TC", { typ: lit("Any"), locals: id("locals"), err: strCat(lit("{\"error\":\"unknown_record\",\"nodeId\":\""), call("v3_json_id", id("e")), lit("\",\"name\":\""), id("rname"), lit("\"}") ) }),
            ], [
                let_("fs", TInt, call("json_field", id("e"), lit("fields"))),
                let_("ir", TV3TC, call("v3_tc_rec_inits", id("rname"), id("fs"), lit(0), call("json_len", id("fs")), call("map_new"), id("locals"), id("env"), id("e"))),
                if_(bin("!=", acc(id("ir"), "err"), lit("")), [id("ir")], [
                    let_("defFs", TInt, call("map_get", acc(id("env"), "recFieldsN"), id("rname"), lit(-1))),
                    let_("me", TStr, call("v3_check_req_fields", id("rname"), id("defFs"), lit(0), call("json_len", id("defFs")), acc(id("ir"), "locals"), id("e"))),
                    recExpr("V3TC", { typ: bin("+", lit("Named:"), id("rname")), locals: id("locals"), err: id("me") }),
                ]),
            ]),
        )),
        arm(litPat("access"), blk(
            let_("tr", TV3TC, call("v3_tc_expr", call("json_field", id("e"), lit("target")), id("locals"), id("env"))),
            if_(bin("!=", acc(id("tr"), "err"), lit("")), [id("tr")], [
                let_("tt", TStr, acc(id("tr"), "typ")),
                let_("fnm", TStr, call("json_field_str", id("e"), lit("field"))),
                if_(call("string_startsWith", id("tt"), lit("Named:")), [
                    let_("rname", TStr, call("substring", id("tt"), lit(6), call("string_length", id("tt")))),
                    if_(call("map_has", acc(id("env"), "recExists"), id("rname")), [
                        let_("key", TStr, strCat(id("rname"), lit("."), id("fnm"))),
                        let_("ft", TStr, call("map_get", acc(id("env"), "recFieldT"), id("key"), lit(""))),
                        if_(bin("!=", id("ft"), lit("")), [
                            recExpr("V3TC", { typ: id("ft"), locals: id("locals"), err: lit("") }),
                        ], [
                            recExpr("V3TC", { typ: lit("Any"), locals: id("locals"), err: strCat(lit("{\"error\":\"unknown_field\",\"nodeId\":\""), call("v3_json_id", id("e")), lit("\",\"recordName\":\""), id("rname"), lit("\",\"fieldName\":\""), id("fnm"), lit("\"}") ) }),
                        ]),
                    ], [recExpr("V3TC", { typ: lit("Any"), locals: id("locals"), err: lit("") })]),
                ], [recExpr("V3TC", { typ: lit("Any"), locals: id("locals"), err: lit("") })]),
            ]),
        )),
        arm(litPat("enum_constructor"), blk(
            let_("ename", TStr, call("json_field_str", id("e"), lit("enumName"))),
            let_("vname", TStr, call("json_field_str", id("e"), lit("variant"))),
            if_(un("not", call("map_has", acc(id("env"), "enumExists"), id("ename"))), [
                recExpr("V3TC", { typ: lit("Any"), locals: id("locals"), err: strCat(lit("{\"error\":\"unknown_enum\",\"nodeId\":\""), call("v3_json_id", id("e")), lit("\",\"name\":\""), id("ename"), lit("\"}") ) }),
            ], [if_(un("not", call("map_has", acc(id("env"), "enumVars"), strCat(id("ename"), lit("."), id("vname")))), [
                recExpr("V3TC", { typ: lit("Any"), locals: id("locals"), err: strCat(lit("{\"error\":\"unknown_variant\",\"nodeId\":\""), call("v3_json_id", id("e")), lit("\",\"enumName\":\""), id("ename"), lit("\",\"variantName\":\""), id("vname"), lit("\"}") ) }),
            ], [
                let_("fs", TInt, call("json_field", id("e"), lit("fields"))),
                let_("fe", TStr, if_(bin(">=", id("fs"), lit(0)),
                    [call("v3_tc_enum_inits", id("ename"), id("vname"), id("fs"), lit(0), call("json_len", id("fs")), id("locals"), id("env"), id("e"))],
                    [lit("")])),
                recExpr("V3TC", { typ: bin("+", lit("Named:"), id("ename")), locals: id("locals"), err: id("fe") }),
            ])]),
        )),
        arm(litPat("tool_call"), blk(
            let_("tname", TStr, call("json_field_str", id("e"), lit("tool"))),
            let_("tn", TInt, call("map_get", acc(id("env"), "toolNodes"), id("tname"), lit(-1))),
            if_(bin("<", id("tn"), lit(0)), [
                recExpr("V3TC", { typ: lit("Any"), locals: id("locals"), err: strCat(lit("{\"error\":\"unknown_tool\",\"nodeId\":\""), call("v3_json_id", id("e")), lit("\",\"toolName\":\""), id("tname"), lit("\"}") ) }),
            ], [
                let_("tps", TInt, call("json_field", id("tn"), lit("params"))),
                let_("args", TInt, call("json_field", id("e"), lit("args"))),
                let_("te", TStr, call("v3_tc_tool_args", id("tname"), id("tps"), lit(0), call("json_len", id("tps")), id("args"), id("locals"), id("env"), id("e"))),
                recExpr("V3TC", { typ: lit("Res:Any|String"), locals: id("locals"), err: id("te") }),
            ]),
        )),
        arm(litPat("block"), blk(
            let_("bd", TInt, call("json_field", id("e"), lit("body"))),
            let_("r", TV3TC, call("v3_tc_expr_list", id("bd"), lit(0), call("json_len", id("bd")), id("locals"), id("env"), lit("Any"))),
            recExpr("V3TC", { typ: acc(id("r"), "typ"), locals: id("locals"), err: acc(id("r"), "err") }),
        )),
        arm(litPat("match"), blk(
            let_("tr", TV3TC, call("v3_tc_expr", call("json_field", id("e"), lit("target")), id("locals"), id("env"))),
            if_(bin("!=", acc(id("tr"), "err"), lit("")), [id("tr")], [
                let_("arms", TInt, call("json_field", id("e"), lit("arms"))),
                call("v3_tc_arms", id("arms"), lit(0), call("json_len", id("arms")), acc(id("tr"), "typ"), id("locals"), id("env"), lit("Any"), lit(true)),
            ]),
        )),
        arm(litPat("array"), blk(
            let_("els", TInt, call("json_field", id("e"), lit("elements"))),
            let_("elen", TInt, call("json_len", id("els"))),
            if_(bin("==", id("elen"), lit(0)), [
                recExpr("V3TC", { typ: lit("Arr:Any"), locals: id("locals"), err: lit("") }),
            ], [
                call("v3_tc_arr_els", id("els"), lit(0), id("elen"), id("locals"), id("env"), lit("Any"), lit(true)),
            ]),
        )),
        arm(litPat("tuple_expr"), blk(
            let_("els", TInt, call("json_field", id("e"), lit("elements"))),
            let_("ae", TStr, call("v3_tc_expr_list_only", id("els"), lit(0), call("json_len", id("els")), id("locals"), id("env"))),
            recExpr("V3TC", { typ: lit("Tuple"), locals: id("locals"), err: id("ae") }),
        )),
        arm(litPat("lambda"), blk(
            let_("ps", TInt, call("json_field", id("e"), lit("params"))),
            let_("loc2", TInt, call("v3_bind_params", id("ps"), lit(0), call("json_len", id("ps")), id("locals"), acc(id("env"), "aliasMap"))),
            let_("bd", TInt, call("json_field", id("e"), lit("body"))),
            let_("r", TV3TC, call("v3_tc_expr_list", id("bd"), lit(0), call("json_len", id("bd")), id("loc2"), id("env"), lit("Any"))),
            recExpr("V3TC", { typ: lit("Fn"), locals: id("locals"), err: acc(id("r"), "err") }),
        )),
        arm(litPat("string_interp"), blk(
            let_("ps", TInt, call("json_field", id("e"), lit("parts"))),
            let_("ae", TStr, call("v3_tc_expr_list_only", id("ps"), lit(0), call("json_len", id("ps")), id("locals"), id("env"))),
            recExpr("V3TC", { typ: lit("String"), locals: id("locals"), err: id("ae") }),
        )),
        arm(wildPat(), recExpr("V3TC", { typ: lit("Any"), locals: id("locals"), err: lit("") })),
    ),
]);

const FN_V3_TC_EXPR_LIST_ONLY = fnDef("v3_tc_expr_list_only", [
    ["arr", TInt], ["i", TInt], ["len", TInt], ["locals", TInt], ["env", TV3Env],
], TStr, [
    if_(bin(">=", id("i"), id("len")), [lit("")], [
        let_("r", TV3TC, call("v3_tc_expr", call("json_at", id("arr"), id("i")), id("locals"), id("env"))),
        if_(bin("!=", acc(id("r"), "err"), lit("")), [acc(id("r"), "err")], [
            call("v3_tc_expr_list_only", id("arr"), bin("+", id("i"), lit(1)), id("len"), id("locals"), id("env")),
        ]),
    ]),
]);

const FN_V3_TC_DEFS = fnDef("v3_tc_defs", [["defMap", TInt], ["i", TInt], ["len", TInt], ["env", TV3Env]], TStr, [
    if_(bin(">=", id("i"), id("len")), [lit("")], [
        let_("d", TInt, call("map_get", id("defMap"), call("intToString", id("i")), lit(-1))),
        let_("k", TStr, call("json_field_str", id("d"), lit("kind"))),
        let_("err", TStr, if_(bin("==", id("k"), lit("fn")), [
            let_("ps", TInt, call("json_field", id("d"), lit("params"))),
            let_("locs", TInt, call("v3_bind_params", id("ps"), lit(0), call("json_len", id("ps")), call("map_new"), acc(id("env"), "aliasMap"))),
            let_("bd", TInt, call("json_field", id("d"), lit("body"))),
            let_("blen", TInt, call("json_len", id("bd"))),
            let_("r", TV3TC, call("v3_tc_expr_list", id("bd"), lit(0), id("blen"), id("locs"), id("env"), lit("Any"))),
            if_(bin("!=", acc(id("r"), "err"), lit("")), [acc(id("r"), "err")], [
                if_(bin("and", bin(">", id("blen"), lit(0)), call("json_has", id("d"), lit("returnType"))), [
                    let_("expR", TStr, call("v3_type_str", call("json_field", id("d"), lit("returnType")), acc(id("env"), "aliasMap"))),
                    let_("bLast", TInt, call("json_at", id("bd"), bin("-", id("blen"), lit(1)))),
                    if_(un("not", call("v3_compat_with_expr", id("expR"), acc(id("r"), "typ"), id("bLast"))), [
                        if_(bin("or", call("v3_is_unit", id("expR")), call("v3_is_unit", acc(id("r"), "typ"))),
                            [strCat(lit("{\"error\":\"unit_mismatch\",\"nodeId\":\""), call("v3_json_id", id("d")), lit("\"}") )],
                            [strCat(lit("{\"error\":\"type_mismatch\",\"nodeId\":\""), call("v3_json_id", id("d")), lit("\",\"expected\":\""), id("expR"), lit("\",\"actual\":\""), acc(id("r"), "typ"), lit("\"}") )]),
                    ], [lit("")]),
                ], [lit("")]),
            ]),
        ], [if_(bin("==", id("k"), lit("const")), [
            let_("cVal", TInt, call("json_field", id("d"), lit("value"))),
            let_("r", TV3TC, call("v3_tc_expr", id("cVal"), call("map_new"), id("env"))),
            if_(bin("!=", acc(id("r"), "err"), lit("")), [acc(id("r"), "err")], [
                if_(bin("==", acc(id("r"), "typ"), lit("Void")), [
                    strCat(lit("{\"error\":\"type_mismatch\",\"nodeId\":\""), call("v3_json_id", id("d")), lit("\",\"expected\":\"value\",\"actual\":\"Void\"}") ),
                ], [
                let_("expT", TStr, call("v3_type_str", call("json_field", id("d"), lit("type")), acc(id("env"), "aliasMap"))),
                if_(un("not", call("v3_compat_with_expr", id("expT"), acc(id("r"), "typ"), id("cVal"))),
                    [strCat(lit("{\"error\":\"type_mismatch\",\"nodeId\":\""), call("v3_json_id", id("d")), lit("\"}") )],
                    [lit("")]),
                ]),
            ]),
        ], [lit("")])])),
        if_(bin("!=", id("err"), lit("")), [id("err")], [call("v3_tc_defs", id("defMap"), bin("+", id("i"), lit(1)), id("len"), id("env"))]),
    ]),
]);

// =============================================================================
// Pass 3: O(callEdges) Multi-Effect & Approval Propagation Checker
// =============================================================================
// Reuses the deduplicated call graph already collected by scan_module (zero extra
// AST traversal — O(unique call edges) instead of O(AST nodes)!).

const FN_V3_CALLEE_MASK = fnDef("v3_callee_mask", [["callee", TStr], ["env", TV3Env]], TInt, [
    let_("fm", TInt, call("map_get", acc(id("env"), "fnEffMask"), id("callee"), lit(-1))),
    if_(bin(">=", id("fm"), lit(0)), [id("fm")], [
        let_("be", TInt, call("json_field", acc(id("env"), "bmeta"), id("callee"))),
        if_(bin(">=", id("be"), lit(0)),
            [call("json_int", call("json_at", id("be"), lit(3)))],
            [lit(0)]),
    ]),
]);

const FN_V3_CHECK_EFF_EDGES = fnDef("v3_check_eff_edges", [
    ["caller", TStr], ["cMask", TInt], ["cPure", TBool], ["cAppr", TBool],
    ["callEdges", TInt], ["idx", TInt], ["cnt", TInt], ["env", TV3Env],
], TStr, [
    if_(bin(">=", id("idx"), id("cnt")), [lit("")], [
        let_("callee", TStr, call("map_get", id("callEdges"), strCat(id("caller"), lit("#"), call("intToString", id("idx"))), lit(""))),
        let_("reqM", TInt, call("v3_callee_mask", id("callee"), id("env"))),
        let_("missing", TInt, call("bit_and", id("reqM"), call("bit_xor", id("cMask"), lit(15)))),
        if_(bin("!=", id("missing"), lit(0)), [
            if_(id("cPure"),
                [strCat(lit("{\"error\":\"effect_in_pure\",\"functionName\":\""), id("caller"), lit("\",\"calleeName\":\""), id("callee"), lit("\"}") )],
                [strCat(lit("{\"error\":\"effect_violation\",\"functionName\":\""), id("caller"), lit("\",\"calleeName\":\""), id("callee"), lit("\"}") )]),
        ], [
            let_("needA", TBool, bin("!=", call("map_get", acc(id("env"), "fnAppr"), id("callee"), lit(0)), lit(0))),
            if_(bin("and", id("needA"), un("not", id("cAppr"))), [
                strCat(lit("{\"error\":\"approval_propagation_missing\",\"functionName\":\""), id("caller"), lit("\",\"calleeName\":\""), id("callee"), lit("\"}") ),
            ], [
                call("v3_check_eff_edges", id("caller"), id("cMask"), id("cPure"), id("cAppr"), id("callEdges"), bin("+", id("idx"), lit(1)), id("cnt"), id("env")),
            ]),
        ]),
    ]),
]);

const FN_V3_CHECK_EFF_DEFS = fnDef("v3_check_eff_defs", [
    ["defMap", TInt], ["i", TInt], ["len", TInt], ["env", TV3Env], ["callEdges", TInt], ["callEdgeCnt", TInt],
], TStr, [
    if_(bin(">=", id("i"), id("len")), [lit("")], [
        let_("d", TInt, call("map_get", id("defMap"), call("intToString", id("i")), lit(-1))),
        let_("err", TStr, if_(bin("==", call("json_field_str", id("d"), lit("kind")), lit("fn")), [
            let_("fnm", TStr, call("json_field_str", id("d"), lit("name"))),
            let_("cnt", TInt, call("map_get", id("callEdgeCnt"), id("fnm"), lit(0))),
            if_(bin(">", id("cnt"), lit(0)), [
                let_("cm", TInt, call("map_get", acc(id("env"), "fnEffMask"), id("fnm"), lit(0))),
                let_("cp", TBool, bin("!=", call("map_get", acc(id("env"), "fnIsPure"), id("fnm"), lit(0)), lit(0))),
                let_("ca", TBool, bin("!=", call("map_get", acc(id("env"), "fnAppr"), id("fnm"), lit(0)), lit(0))),
                call("v3_check_eff_edges", id("fnm"), id("cm"), id("cp"), id("ca"), id("callEdges"), lit(0), id("cnt"), id("env")),
            ], [lit("")]),
        ], [lit("")])),
        if_(bin("!=", id("err"), lit("")), [id("err")], [
            call("v3_check_eff_defs", id("defMap"), bin("+", id("i"), lit(1)), id("len"), id("env"), id("callEdges"), id("callEdgeCnt")),
        ]),
    ]),
]);

// =============================================================================
// Pass 4: Concrete + Call-Inlining Contract & Callsite Precondition Verifier
// =============================================================================

const FN_V3_EVAL_LIST = fnDef("v3_eval_list", [
    ["arr", TInt], ["i", TInt], ["len", TInt], ["vals", TInt], ["fnNodes", TInt], ["depth", TInt],
], TV3Eval, [
    if_(bin(">=", id("i"), id("len")), [recExpr("V3Eval", { ok: lit(false), ival: lit(0), bval: lit(false) })], [
        let_("e", TInt, call("json_at", id("arr"), id("i"))),
        let_("isLast", TBool, bin("==", bin("+", id("i"), lit(1)), id("len"))),
        if_(bin("==", call("json_field_str", id("e"), lit("kind")), lit("let")), [
            let_("r", TV3Eval, call("v3_eval_expr", call("json_field", id("e"), lit("value")), id("vals"), id("fnNodes"), id("depth"))),
            if_(un("not", acc(id("r"), "ok")), [id("r")], [
                let_("v2", TInt, call("map_set", id("vals"), call("json_field_str", id("e"), lit("name")), acc(id("r"), "ival"))),
                if_(id("isLast"), [id("r")], [call("v3_eval_list", id("arr"), bin("+", id("i"), lit(1)), id("len"), id("v2"), id("fnNodes"), id("depth"))]),
            ]),
        ], [
            let_("r", TV3Eval, call("v3_eval_expr", id("e"), id("vals"), id("fnNodes"), id("depth"))),
            if_(id("isLast"), [id("r")], [call("v3_eval_list", id("arr"), bin("+", id("i"), lit(1)), id("len"), id("vals"), id("fnNodes"), id("depth"))]),
        ]),
    ]),
]);

const FN_V3_BIND_EVAL_ARGS = fnDef("v3_bind_eval_args", [
    ["ps", TInt], ["args", TInt], ["i", TInt], ["len", TInt], ["callerVals", TInt], ["calleeVals", TInt], ["fnNodes", TInt], ["depth", TInt],
], TInt, [
    if_(bin(">=", id("i"), id("len")), [id("calleeVals")], [
        let_("r", TV3Eval, call("v3_eval_expr", call("json_at", id("args"), id("i")), id("callerVals"), id("fnNodes"), id("depth"))),
        if_(un("not", acc(id("r"), "ok")), [lit(-1)], [
            let_("pnm", TStr, call("json_field_str", call("json_at", id("ps"), id("i")), lit("name"))),
            call("v3_bind_eval_args", id("ps"), id("args"), bin("+", id("i"), lit(1)), id("len"), id("callerVals"),
                call("map_set", id("calleeVals"), id("pnm"), acc(id("r"), "ival")), id("fnNodes"), id("depth")),
        ]),
    ]),
]);

const FN_V3_EVAL_MATCH_ARMS = fnDef("v3_eval_match_arms", [
    ["arms", TInt], ["i", TInt], ["len", TInt], ["tval", TInt], ["vals", TInt], ["fnNodes", TInt], ["depth", TInt],
], TV3Eval, [
    if_(bin(">=", id("i"), id("len")), [recExpr("V3Eval", { ok: lit(false), ival: lit(0), bval: lit(false) })], [
        let_("a", TInt, call("json_at", id("arms"), id("i"))),
        let_("pat", TInt, call("json_field", id("a"), lit("pattern"))),
        let_("pk", TStr, call("json_field_str", id("pat"), lit("kind"))),
        let_("bd", TInt, call("json_field", id("a"), lit("body"))),
        match_(
            id("pk"),
            arm(litPat("wildcard"), call("v3_eval_list", id("bd"), lit(0), call("json_len", id("bd")), id("vals"), id("fnNodes"), id("depth"))),
            arm(litPat("binding"), blk(
                let_("v2", TInt, call("map_set", id("vals"), call("json_field_str", id("pat"), lit("name")), id("tval"))),
                call("v3_eval_list", id("bd"), lit(0), call("json_len", id("bd")), id("v2"), id("fnNodes"), id("depth")),
            )),
            arm(litPat("literal_pattern"), blk(
                let_("pv", TInt, call("json_field", id("pat"), lit("value"))),
                let_("pvk", TStr, call("json_kind", id("pv"))),
                let_("matched", TBool, if_(bin("and", bin("==", id("pvk"), lit("number")), call("json_is_int", id("pv"))),
                    [bin("==", call("json_int", id("pv")), id("tval"))],
                    [if_(bin("==", id("pvk"), lit("bool")),
                        [bin("==", if_(call("json_bool", id("pv")), [lit(1)], [lit(0)]), id("tval"))],
                        [lit(false)])])),
                if_(id("matched"),
                    [call("v3_eval_list", id("bd"), lit(0), call("json_len", id("bd")), id("vals"), id("fnNodes"), id("depth"))],
                    [call("v3_eval_match_arms", id("arms"), bin("+", id("i"), lit(1)), id("len"), id("tval"), id("vals"), id("fnNodes"), id("depth"))]),
            )),
            arm(wildPat(), recExpr("V3Eval", { ok: lit(false), ival: lit(0), bval: lit(false) })),
        ),
    ]),
]);

const FN_V3_EVAL_EXPR = fnDef("v3_eval_expr", [["e", TInt], ["vals", TInt], ["fnNodes", TInt], ["depth", TInt]], TV3Eval, [
    let_("k", TStr, call("json_field_str", id("e"), lit("kind"))),
    match_(
        id("k"),
        arm(litPat("literal"), blk(
            let_("v", TInt, call("json_field", id("e"), lit("value"))),
            let_("vk", TStr, call("json_kind", id("v"))),
            if_(bin("and", bin("==", id("vk"), lit("number")), call("json_is_int", id("v"))), [
                let_("iv", TInt, call("json_int", id("v"))),
                recExpr("V3Eval", { ok: lit(true), ival: id("iv"), bval: bin("!=", id("iv"), lit(0)) }),
            ], [if_(bin("==", id("vk"), lit("bool")), [
                let_("bv", TBool, call("json_bool", id("v"))),
                recExpr("V3Eval", { ok: lit(true), ival: if_(id("bv"), [lit(1)], [lit(0)]), bval: id("bv") }),
            ], [recExpr("V3Eval", { ok: lit(false), ival: lit(0), bval: lit(false) })])]),
        )),
        arm(litPat("ident"), blk(
            let_("nm", TStr, call("json_field_str", id("e"), lit("name"))),
            if_(call("map_has", id("vals"), id("nm")), [
                let_("iv", TInt, call("map_get", id("vals"), id("nm"), lit(0))),
                recExpr("V3Eval", { ok: lit(true), ival: id("iv"), bval: bin("!=", id("iv"), lit(0)) }),
            ], [recExpr("V3Eval", { ok: lit(false), ival: lit(0), bval: lit(false) })]),
        )),
        arm(litPat("let"), call("v3_eval_expr", call("json_field", id("e"), lit("value")), id("vals"), id("fnNodes"), id("depth"))),
        arm(litPat("unop"), blk(
            let_("r", TV3Eval, call("v3_eval_expr", call("json_field", id("e"), lit("operand")), id("vals"), id("fnNodes"), id("depth"))),
            if_(un("not", acc(id("r"), "ok")), [id("r")], [
                if_(bin("==", call("json_field_str", id("e"), lit("op")), lit("not")),
                    [recExpr("V3Eval", { ok: lit(true), ival: if_(acc(id("r"), "bval"), [lit(0)], [lit(1)]), bval: un("not", acc(id("r"), "bval")) })],
                    [recExpr("V3Eval", { ok: lit(true), ival: bin("-", lit(0), acc(id("r"), "ival")), bval: lit(false) })]),
            ]),
        )),
        arm(litPat("binop"), blk(
            let_("op", TStr, call("json_field_str", id("e"), lit("op"))),
            let_("l", TV3Eval, call("v3_eval_expr", call("json_field", id("e"), lit("left")), id("vals"), id("fnNodes"), id("depth"))),
            if_(un("not", acc(id("l"), "ok")), [id("l")], [
                if_(bin("and", bin("==", id("op"), lit("and")), un("not", acc(id("l"), "bval"))), [
                    recExpr("V3Eval", { ok: lit(true), ival: lit(0), bval: lit(false) }),
                ], [if_(bin("and", bin("==", id("op"), lit("or")), acc(id("l"), "bval")), [
                    recExpr("V3Eval", { ok: lit(true), ival: lit(1), bval: lit(true) }),
                ], [if_(bin("and", bin("==", id("op"), lit("implies")), un("not", acc(id("l"), "bval"))), [
                    recExpr("V3Eval", { ok: lit(true), ival: lit(1), bval: lit(true) }),
                ], [
                    let_("r", TV3Eval, call("v3_eval_expr", call("json_field", id("e"), lit("right")), id("vals"), id("fnNodes"), id("depth"))),
                    if_(un("not", acc(id("r"), "ok")), [id("r")], [
                        let_("lv", TInt, acc(id("l"), "ival")),
                        let_("rv", TInt, acc(id("r"), "ival")),
                        match_(
                            id("op"),
                            arm(litPat("+"), recExpr("V3Eval", { ok: lit(true), ival: bin("+", id("lv"), id("rv")), bval: lit(false) })),
                            arm(litPat("-"), recExpr("V3Eval", { ok: lit(true), ival: bin("-", id("lv"), id("rv")), bval: lit(false) })),
                            arm(litPat("*"), recExpr("V3Eval", { ok: lit(true), ival: bin("*", id("lv"), id("rv")), bval: lit(false) })),
                            arm(litPat("/"), if_(bin("==", id("rv"), lit(0)), [recExpr("V3Eval", { ok: lit(false), ival: lit(0), bval: lit(false) })], [recExpr("V3Eval", { ok: lit(true), ival: bin("/", id("lv"), id("rv")), bval: lit(false) })])),
                            arm(litPat("%"), if_(bin("==", id("rv"), lit(0)), [recExpr("V3Eval", { ok: lit(false), ival: lit(0), bval: lit(false) })], [recExpr("V3Eval", { ok: lit(true), ival: bin("%", id("lv"), id("rv")), bval: lit(false) })])),
                            arm(litPat("=="), recExpr("V3Eval", { ok: lit(true), ival: if_(bin("==", id("lv"), id("rv")), [lit(1)], [lit(0)]), bval: bin("==", id("lv"), id("rv")) })),
                            arm(litPat("!="), recExpr("V3Eval", { ok: lit(true), ival: if_(bin("!=", id("lv"), id("rv")), [lit(1)], [lit(0)]), bval: bin("!=", id("lv"), id("rv")) })),
                            arm(litPat("<"), recExpr("V3Eval", { ok: lit(true), ival: if_(bin("<", id("lv"), id("rv")), [lit(1)], [lit(0)]), bval: bin("<", id("lv"), id("rv")) })),
                            arm(litPat("<="), recExpr("V3Eval", { ok: lit(true), ival: if_(bin("<=", id("lv"), id("rv")), [lit(1)], [lit(0)]), bval: bin("<=", id("lv"), id("rv")) })),
                            arm(litPat(">"), recExpr("V3Eval", { ok: lit(true), ival: if_(bin(">", id("lv"), id("rv")), [lit(1)], [lit(0)]), bval: bin(">", id("lv"), id("rv")) })),
                            arm(litPat(">="), recExpr("V3Eval", { ok: lit(true), ival: if_(bin(">=", id("lv"), id("rv")), [lit(1)], [lit(0)]), bval: bin(">=", id("lv"), id("rv")) })),
                            arm(litPat("and"), recExpr("V3Eval", { ok: lit(true), ival: if_(bin("and", acc(id("l"), "bval"), acc(id("r"), "bval")), [lit(1)], [lit(0)]), bval: bin("and", acc(id("l"), "bval"), acc(id("r"), "bval")) })),
                            arm(litPat("or"), recExpr("V3Eval", { ok: lit(true), ival: if_(bin("or", acc(id("l"), "bval"), acc(id("r"), "bval")), [lit(1)], [lit(0)]), bval: bin("or", acc(id("l"), "bval"), acc(id("r"), "bval")) })),
                            arm(litPat("implies"), recExpr("V3Eval", { ok: lit(true), ival: if_(bin("or", un("not", acc(id("l"), "bval")), acc(id("r"), "bval")), [lit(1)], [lit(0)]), bval: bin("or", un("not", acc(id("l"), "bval")), acc(id("r"), "bval")) })),
                            arm(wildPat(), recExpr("V3Eval", { ok: lit(false), ival: lit(0), bval: lit(false) })),
                        ),
                    ]),
                ])])]),
            ]),
        )),
        arm(litPat("if"), blk(
            let_("c", TV3Eval, call("v3_eval_expr", call("json_field", id("e"), lit("condition")), id("vals"), id("fnNodes"), id("depth"))),
            if_(un("not", acc(id("c"), "ok")), [id("c")], [
                if_(acc(id("c"), "bval"), [
                    let_("th", TInt, call("json_field", id("e"), lit("then"))),
                    call("v3_eval_list", id("th"), lit(0), call("json_len", id("th")), id("vals"), id("fnNodes"), id("depth")),
                ], [
                    if_(call("json_has", id("e"), lit("else")), [
                        let_("el", TInt, call("json_field", id("e"), lit("else"))),
                        if_(bin(">", call("json_len", id("el")), lit(0)), [
                            call("v3_eval_list", id("el"), lit(0), call("json_len", id("el")), id("vals"), id("fnNodes"), id("depth")),
                        ], [recExpr("V3Eval", { ok: lit(false), ival: lit(0), bval: lit(false) })]),
                    ], [recExpr("V3Eval", { ok: lit(false), ival: lit(0), bval: lit(false) })]),
                ]),
            ]),
        )),
        arm(litPat("block"), blk(
            let_("bd", TInt, call("json_field", id("e"), lit("body"))),
            call("v3_eval_list", id("bd"), lit(0), call("json_len", id("bd")), id("vals"), id("fnNodes"), id("depth")),
        )),
        arm(litPat("match"), blk(
            let_("tr", TV3Eval, call("v3_eval_expr", call("json_field", id("e"), lit("target")), id("vals"), id("fnNodes"), id("depth"))),
            if_(un("not", acc(id("tr"), "ok")), [id("tr")], [
                let_("arms", TInt, call("json_field", id("e"), lit("arms"))),
                call("v3_eval_match_arms", id("arms"), lit(0), call("json_len", id("arms")), acc(id("tr"), "ival"), id("vals"), id("fnNodes"), id("depth")),
            ]),
        )),
        arm(litPat("call"), blk(
            let_("fnN", TInt, call("json_field", id("e"), lit("fn"))),
            if_(bin("and", bin("<", id("depth"), lit(8)), bin("==", call("json_field_str", id("fnN"), lit("kind")), lit("ident"))), [
                let_("cn", TStr, call("json_field_str", id("fnN"), lit("name"))),
                if_(call("map_has", id("fnNodes"), id("cn")), [
                    let_("cfn", TInt, call("map_get", id("fnNodes"), id("cn"), lit(-1))),
                    let_("cps", TInt, call("json_field", id("cfn"), lit("params"))),
                    let_("args", TInt, call("json_field", id("e"), lit("args"))),
                    let_("plen", TInt, call("json_len", id("cps"))),
                    if_(bin("==", id("plen"), call("json_len", id("args"))), [
                        let_("cvals", TInt, call("v3_bind_eval_args", id("cps"), id("args"), lit(0), id("plen"), id("vals"), call("map_new"), id("fnNodes"), bin("+", id("depth"), lit(1)))),
                        if_(bin("==", id("cvals"), lit(-1)), [recExpr("V3Eval", { ok: lit(false), ival: lit(0), bval: lit(false) })], [
                            let_("cbd", TInt, call("json_field", id("cfn"), lit("body"))),
                            call("v3_eval_list", id("cbd"), lit(0), call("json_len", id("cbd")), id("cvals"), id("fnNodes"), bin("+", id("depth"), lit(1))),
                        ]),
                    ], [recExpr("V3Eval", { ok: lit(false), ival: lit(0), bval: lit(false) })]),
                ], [recExpr("V3Eval", { ok: lit(false), ival: lit(0), bval: lit(false) })]),
            ], [recExpr("V3Eval", { ok: lit(false), ival: lit(0), bval: lit(false) })]),
        )),
        arm(wildPat(), recExpr("V3Eval", { ok: lit(false), ival: lit(0), bval: lit(false) })),
    ),
]);

// Classify parameter type for concrete testing: 1 = Int, 2 = Bool, 0 = unsupported
const FN_V3_TYPE_EVAL_KIND = fnDef("v3_type_eval_kind", [["t", TInt]], TInt, [
    if_(bin("<", id("t"), lit(0)), [lit(1)], [
        let_("k", TStr, call("json_field_str", id("t"), lit("kind"))),
        match_(
            id("k"),
            arm(litPat("basic"), blk(
                let_("nm", TStr, call("json_field_str", id("t"), lit("name"))),
                if_(bin("==", id("nm"), lit("Int")), [lit(1)], [
                    if_(bin("==", id("nm"), lit("Bool")), [lit(2)], [lit(0)]),
                ]),
            )),
            arm(litPat("refined"), call("v3_type_eval_kind", call("json_field", id("t"), lit("base")))),
            arm(litPat("confidence"), call("v3_type_eval_kind", call("json_field", id("t"), lit("base")))),
            arm(litPat("provenance"), call("v3_type_eval_kind", call("json_field", id("t"), lit("base")))),
            arm(litPat("fresh"), call("v3_type_eval_kind", call("json_field", id("t"), lit("base")))),
            arm(wildPat(), lit(0)),
        ),
    ]),
]);

const FN_V3_ALL_PARAMS_EVAL = fnDef("v3_all_params_eval", [["ps", TInt], ["i", TInt], ["len", TInt]], TBool, [
    if_(bin(">=", id("i"), id("len")), [lit(true)], [
        let_("p", TInt, call("json_at", id("ps"), id("i"))),
        let_("pk", TInt, if_(call("json_has", id("p"), lit("type")), [call("v3_type_eval_kind", call("json_field", id("p"), lit("type")))], [lit(1)])),
        if_(bin("==", id("pk"), lit(0)), [lit(false)], [
            call("v3_all_params_eval", id("ps"), bin("+", id("i"), lit(1)), id("len")),
        ]),
    ]),
]);

// Returns true ONLY if EVERY `pre` contract evaluates concretely to true
const FN_V3_PRE_HOLDS = fnDef("v3_pre_holds", [
    ["cs", TInt], ["i", TInt], ["len", TInt], ["vals", TInt], ["fnNodes", TInt],
], TBool, [
    if_(bin(">=", id("i"), id("len")), [lit(true)], [
        let_("c", TInt, call("json_at", id("cs"), id("i"))),
        if_(bin("and", bin("==", call("json_field_str", id("c"), lit("kind")), lit("pre")), call("json_has", id("c"), lit("condition"))), [
            let_("r", TV3Eval, call("v3_eval_expr", call("json_field", id("c"), lit("condition")), id("vals"), id("fnNodes"), lit(0))),
            if_(bin("and", acc(id("r"), "ok"), acc(id("r"), "bval")), [
                call("v3_pre_holds", id("cs"), bin("+", id("i"), lit(1)), id("len"), id("vals"), id("fnNodes")),
            ], [lit(false)]),
        ], [call("v3_pre_holds", id("cs"), bin("+", id("i"), lit(1)), id("len"), id("vals"), id("fnNodes"))]),
    ]),
]);

// Returns true if ANY `pre` contract evaluates concretely to false
const FN_V3_PRE_VIOLATED = fnDef("v3_pre_violated", [
    ["cs", TInt], ["i", TInt], ["len", TInt], ["vals", TInt], ["fnNodes", TInt],
], TBool, [
    if_(bin(">=", id("i"), id("len")), [lit(false)], [
        let_("c", TInt, call("json_at", id("cs"), id("i"))),
        if_(bin("and", bin("==", call("json_field_str", id("c"), lit("kind")), lit("pre")), call("json_has", id("c"), lit("condition"))), [
            let_("r", TV3Eval, call("v3_eval_expr", call("json_field", id("c"), lit("condition")), id("vals"), id("fnNodes"), lit(0))),
            if_(bin("and", acc(id("r"), "ok"), un("not", acc(id("r"), "bval"))), [lit(true)], [
                call("v3_pre_violated", id("cs"), bin("+", id("i"), lit(1)), id("len"), id("vals"), id("fnNodes")),
            ]),
        ], [call("v3_pre_violated", id("cs"), bin("+", id("i"), lit(1)), id("len"), id("vals"), id("fnNodes"))]),
    ]),
]);

const FN_V3_FORMAT_CE = fnDef("v3_format_ce", [
    ["ps", TInt], ["i", TInt], ["len", TInt], ["vals", TInt], ["accStr", TStr],
], TStr, [
    if_(bin(">=", id("i"), id("len")), [id("accStr")], [
        let_("p", TInt, call("json_at", id("ps"), id("i"))),
        let_("pnm", TStr, call("json_field_str", id("p"), lit("name"))),
        let_("pk", TInt, if_(call("json_has", id("p"), lit("type")), [call("v3_type_eval_kind", call("json_field", id("p"), lit("type")))], [lit(1)])),
        let_("iv", TInt, call("map_get", id("vals"), id("pnm"), lit(0))),
        let_("vs", TStr, if_(bin("==", id("pk"), lit(2)), [if_(bin("!=", id("iv"), lit(0)), [lit("true")], [lit("false")])], [call("intToString", id("iv"))])),
        let_("sep", TStr, if_(bin(">", id("i"), lit(0)), [lit(",")], [lit("")])),
        call("v3_format_ce", id("ps"), bin("+", id("i"), lit(1)), id("len"), id("vals"),
            strCat(id("accStr"), id("sep"), lit("\""), id("pnm"), lit("\":"), id("vs"))),
    ]),
]);

const FN_V3_CHECK_POST_ALL = fnDef("v3_check_post_all", [
    ["cs", TInt], ["i", TInt], ["len", TInt], ["vals", TInt], ["fnNodes", TInt], ["fnId", TStr], ["fnName", TStr], ["ps", TInt], ["resVal", TInt],
], TStr, [
    if_(bin(">=", id("i"), id("len")), [lit("")], [
        let_("c", TInt, call("json_at", id("cs"), id("i"))),
        if_(bin("and", bin("==", call("json_field_str", id("c"), lit("kind")), lit("post")), call("json_has", id("c"), lit("condition"))), [
            let_("r", TV3Eval, call("v3_eval_expr", call("json_field", id("c"), lit("condition")), id("vals"), id("fnNodes"), lit(0))),
            if_(bin("and", acc(id("r"), "ok"), un("not", acc(id("r"), "bval"))), [
                let_("ceParams", TStr, call("v3_format_ce", id("ps"), lit(0), call("json_len", id("ps")), id("vals"), lit(""))),
                let_("ceSep", TStr, if_(bin("!=", id("ceParams"), lit("")), [lit(",")], [lit("")])),
                strCat(lit("{\"error\":\"contract_failure\",\"nodeId\":\""), id("fnId"), lit("\",\"contractId\":\""), call("v3_json_id", id("c")),
                    lit("\",\"functionName\":\""), id("fnName"), lit("\",\"counterexample\":{"), id("ceParams"), id("ceSep"),
                    lit("\"result\":"), call("intToString", id("resVal")), lit("}}")),
            ], [call("v3_check_post_all", id("cs"), bin("+", id("i"), lit(1)), id("len"), id("vals"), id("fnNodes"), id("fnId"), id("fnName"), id("ps"), id("resVal"))]),
        ], [call("v3_check_post_all", id("cs"), bin("+", id("i"), lit(1)), id("len"), id("vals"), id("fnNodes"), id("fnId"), id("fnName"), id("ps"), id("resVal"))]),
    ]),
]);

const FN_V3_TEST_VAL_AT = fnDef("v3_test_val_at", [["idx", TInt]], TInt, [
    match_(
        id("idx"),
        arm(litPat(0), lit(0)),
        arm(litPat(1), lit(1)),
        arm(litPat(2), lit(-1)),
        arm(litPat(3), lit(2)),
        arm(litPat(4), lit(-2)),
        arm(litPat(5), lit(5)),
        arm(litPat(6), lit(-5)),
        arm(litPat(7), lit(10)),
        arm(litPat(8), lit(-10)),
        arm(wildPat(), lit(100)),
    ),
]);

const FN_V3_GRID_VAL_AT = fnDef("v3_grid_val_at", [["pKind", TInt], ["plen", TInt], ["idx", TInt]], TInt, [
    if_(bin("==", id("pKind"), lit(2)), [id("idx")], [
        if_(bin("<=", id("plen"), lit(1)), [call("v3_test_val_at", id("idx"))], [
            if_(bin("==", id("plen"), lit(2)), [
                match_(
                    id("idx"),
                    arm(litPat(0), lit(0)),
                    arm(litPat(1), lit(1)),
                    arm(litPat(2), lit(-1)),
                    arm(litPat(3), lit(2)),
                    arm(litPat(4), lit(3)),
                    arm(litPat(5), lit(5)),
                    arm(wildPat(), lit(10)),
                ),
            ], [if_(bin("==", id("plen"), lit(3)), [
                match_(
                    id("idx"),
                    arm(litPat(0), lit(0)),
                    arm(litPat(1), lit(1)),
                    arm(litPat(2), lit(-1)),
                    arm(litPat(3), lit(2)),
                    arm(wildPat(), lit(5)),
                ),
            ], [if_(bin("==", id("plen"), lit(4)), [
                match_(
                    id("idx"),
                    arm(litPat(0), lit(0)),
                    arm(litPat(1), lit(1)),
                    arm(wildPat(), lit(2)),
                ),
            ], [id("idx")])])]),
        ]),
    ]),
]);

const FN_V3_GRID_CNT = fnDef("v3_grid_cnt", [["pKind", TInt], ["plen", TInt], ["isCallsite", TBool]], TInt, [
    if_(bin("==", id("pKind"), lit(2)), [lit(2)], [
        if_(id("isCallsite"), [
            if_(bin("<=", id("plen"), lit(1)), [lit(6)], [
                if_(bin("==", id("plen"), lit(2)), [lit(4)], [
                    if_(bin("==", id("plen"), lit(3)), [lit(3)], [lit(2)]),
                ]),
            ]),
        ], [
            if_(bin("<=", id("plen"), lit(1)), [lit(10)], [
                if_(bin("==", id("plen"), lit(2)), [lit(7)], [
                    if_(bin("==", id("plen"), lit(3)), [lit(5)], [
                        if_(bin("==", id("plen"), lit(4)), [lit(3)], [lit(2)]),
                    ]),
                ]),
            ]),
        ]),
    ]),
]);

const FN_V3_BUILD_UNIFORM_VALS = fnDef("v3_build_uniform_vals", [
    ["ps", TInt], ["i", TInt], ["len", TInt], ["v", TInt], ["vals", TInt],
], TInt, [
    if_(bin(">=", id("i"), id("len")), [id("vals")], [
        let_("p", TInt, call("json_at", id("ps"), id("i"))),
        let_("pnm", TStr, call("json_field_str", id("p"), lit("name"))),
        let_("pk", TInt, if_(call("json_has", id("p"), lit("type")), [call("v3_type_eval_kind", call("json_field", id("p"), lit("type")))], [lit(1)])),
        let_("pv", TInt, if_(bin("==", id("pk"), lit(2)), [if_(bin("!=", id("v"), lit(0)), [lit(1)], [lit(0)])], [id("v")])),
        call("v3_build_uniform_vals", id("ps"), bin("+", id("i"), lit(1)), id("len"), id("v"), call("map_set", id("vals"), id("pnm"), id("pv"))),
    ]),
]);

const FN_V3_TEST_POST_ONE = fnDef("v3_test_post_one", [
    ["fnNode", TInt], ["ps", TInt], ["vals", TInt], ["fnNodes", TInt],
], TStr, [
    let_("cs", TInt, call("json_field", id("fnNode"), lit("contracts"))),
    let_("clen", TInt, call("json_len", id("cs"))),
    if_(call("v3_pre_holds", id("cs"), lit(0), id("clen"), id("vals"), id("fnNodes")), [
        let_("bd", TInt, call("json_field", id("fnNode"), lit("body"))),
        let_("br", TV3Eval, call("v3_eval_list", id("bd"), lit(0), call("json_len", id("bd")), id("vals"), id("fnNodes"), lit(0))),
        if_(acc(id("br"), "ok"), [
            let_("vals2", TInt, call("map_set", id("vals"), lit("result"), acc(id("br"), "ival"))),
            call("v3_check_post_all", id("cs"), lit(0), id("clen"), id("vals2"), id("fnNodes"),
                call("v3_json_id", id("fnNode")), call("json_field_str", id("fnNode"), lit("name")), id("ps"), acc(id("br"), "ival")),
        ], [lit("")]),
    ], [lit("")]),
]);

const FN_V3_TEST_POST_UNIFORM = fnDef("v3_test_post_uniform", [
    ["fnNode", TInt], ["ps", TInt], ["plen", TInt], ["uIdx", TInt], ["fnNodes", TInt],
], TStr, [
    if_(bin(">=", id("uIdx"), lit(10)), [lit("")], [
        let_("v", TInt, call("v3_test_val_at", id("uIdx"))),
        let_("vals", TInt, call("v3_build_uniform_vals", id("ps"), lit(0), id("plen"), id("v"), call("map_new"))),
        let_("e", TStr, call("v3_test_post_one", id("fnNode"), id("ps"), id("vals"), id("fnNodes"))),
        if_(bin("!=", id("e"), lit("")), [id("e")], [
            call("v3_test_post_uniform", id("fnNode"), id("ps"), id("plen"), bin("+", id("uIdx"), lit(1)), id("fnNodes")),
        ]),
    ]),
]);

const FN_V3_TEST_POST_GRID = fnDef("v3_test_post_grid", [
    ["fnNode", TInt], ["ps", TInt], ["pIdx", TInt], ["plen", TInt], ["vals", TInt], ["fnNodes", TInt], ["sIdx", TInt],
], TStr, [
    if_(bin(">=", id("pIdx"), id("plen")), [
        call("v3_test_post_one", id("fnNode"), id("ps"), id("vals"), id("fnNodes")),
    ], [
        let_("p", TInt, call("json_at", id("ps"), id("pIdx"))),
        let_("pnm", TStr, call("json_field_str", id("p"), lit("name"))),
        let_("pk", TInt, if_(call("json_has", id("p"), lit("type")), [call("v3_type_eval_kind", call("json_field", id("p"), lit("type")))], [lit(1)])),
        let_("cnt", TInt, call("v3_grid_cnt", id("pk"), id("plen"), lit(false))),
        if_(bin(">=", id("sIdx"), id("cnt")), [lit("")], [
            let_("v", TInt, call("v3_grid_val_at", id("pk"), id("plen"), id("sIdx"))),
            let_("v2", TInt, call("map_set", id("vals"), id("pnm"), id("v"))),
            let_("e", TStr, call("v3_test_post_grid", id("fnNode"), id("ps"), bin("+", id("pIdx"), lit(1)), id("plen"), id("v2"), id("fnNodes"), lit(0))),
            if_(bin("!=", id("e"), lit("")), [id("e")], [
                call("v3_test_post_grid", id("fnNode"), id("ps"), id("pIdx"), id("plen"), id("vals"), id("fnNodes"), bin("+", id("sIdx"), lit(1))),
            ]),
        ]),
    ]),
]);

const FN_V3_HAS_PRE_CONTRACTS = fnDef("v3_has_pre_contracts", [["cs", TInt], ["i", TInt], ["len", TInt]], TBool, [
    if_(bin(">=", id("i"), id("len")), [lit(false)], [
        if_(bin("==", call("json_field_str", call("json_at", id("cs"), id("i")), lit("kind")), lit("pre")),
            [lit(true)],
            [call("v3_has_pre_contracts", id("cs"), bin("+", id("i"), lit(1)), id("len"))]),
    ]),
]);

const FN_V3_HAS_POST_CONTRACTS = fnDef("v3_has_post_contracts", [["cs", TInt], ["i", TInt], ["len", TInt]], TBool, [
    if_(bin(">=", id("i"), id("len")), [lit(false)], [
        if_(bin("==", call("json_field_str", call("json_at", id("cs"), id("i")), lit("kind")), lit("post")),
            [lit(true)],
            [call("v3_has_post_contracts", id("cs"), bin("+", id("i"), lit(1)), id("len"))]),
    ]),
]);

const FN_V3_HAS_ANY_PRE = fnDef("v3_has_any_pre", [["defMap", TInt], ["i", TInt], ["len", TInt]], TBool, [
    if_(bin(">=", id("i"), id("len")), [lit(false)], [
        let_("d", TInt, call("map_get", id("defMap"), call("intToString", id("i")), lit(-1))),
        if_(bin("and", bin("==", call("json_field_str", id("d"), lit("kind")), lit("fn")),
            bin("and", call("json_has", id("d"), lit("contracts")),
                call("v3_has_pre_contracts", call("json_field", id("d"), lit("contracts")), lit(0), call("json_len", call("json_field", id("d"), lit("contracts")))))),
            [lit(true)],
            [call("v3_has_any_pre", id("defMap"), bin("+", id("i"), lit(1)), id("len"))]),
    ]),
]);

// Concrete callsite precondition scanner (evaluates `let` bindings and follows taken `if` branch!)
const FN_V3_SCAN_CS_LIST = fnDef("v3_scan_cs_list", [
    ["arr", TInt], ["i", TInt], ["len", TInt], ["vals", TInt], ["callerFn", TInt], ["fnNodes", TInt],
], TStr, [
    if_(bin(">=", id("i"), id("len")), [lit("")], [
        let_("el", TInt, call("json_at", id("arr"), id("i"))),
        let_("err", TStr, call("v3_scan_cs_expr", id("el"), id("vals"), id("callerFn"), id("fnNodes"))),
        if_(bin("!=", id("err"), lit("")), [id("err")], [
            let_("vNext", TInt, if_(bin("==", call("json_field_str", id("el"), lit("kind")), lit("let")), [
                let_("lr", TV3Eval, call("v3_eval_expr", call("json_field", id("el"), lit("value")), id("vals"), id("fnNodes"), lit(0))),
                if_(acc(id("lr"), "ok"), [call("map_set", id("vals"), call("json_field_str", id("el"), lit("name")), acc(id("lr"), "ival"))], [id("vals")]),
            ], [id("vals")])),
            call("v3_scan_cs_list", id("arr"), bin("+", id("i"), lit(1)), id("len"), id("vNext"), id("callerFn"), id("fnNodes")),
        ]),
    ]),
]);

const FN_V3_SCAN_CS_FIELDS = fnDef("v3_scan_cs_fields", [
    ["fs", TInt], ["i", TInt], ["len", TInt], ["vals", TInt], ["callerFn", TInt], ["fnNodes", TInt],
], TStr, [
    if_(bin(">=", id("i"), id("len")), [lit("")], [
        let_("err", TStr, call("v3_scan_cs_expr", call("json_field", call("json_at", id("fs"), id("i")), lit("value")), id("vals"), id("callerFn"), id("fnNodes"))),
        if_(bin("!=", id("err"), lit("")), [id("err")], [
            call("v3_scan_cs_fields", id("fs"), bin("+", id("i"), lit(1)), id("len"), id("vals"), id("callerFn"), id("fnNodes")),
        ]),
    ]),
]);

const FN_V3_SCAN_CS_EXPR = fnDef("v3_scan_cs_expr", [
    ["e", TInt], ["vals", TInt], ["callerFn", TInt], ["fnNodes", TInt],
], TStr, [
    let_("k", TStr, call("json_field_str", id("e"), lit("kind"))),
    match_(
        id("k"),
        arm(litPat("call"), blk(
            let_("args", TInt, call("json_field", id("e"), lit("args"))),
            let_("alen", TInt, call("json_len", id("args"))),
            let_("argErr", TStr, call("v3_scan_cs_list", id("args"), lit(0), id("alen"), id("vals"), id("callerFn"), id("fnNodes"))),
            if_(bin("!=", id("argErr"), lit("")), [id("argErr")], [
                let_("fnN", TInt, call("json_field", id("e"), lit("fn"))),
                if_(bin("==", call("json_field_str", id("fnN"), lit("kind")), lit("ident")), [
                    let_("cn", TStr, call("json_field_str", id("fnN"), lit("name"))),
                    if_(call("map_has", id("fnNodes"), id("cn")), [
                        let_("cfn", TInt, call("map_get", id("fnNodes"), id("cn"), lit(-1))),
                        let_("ccs", TInt, call("json_field", id("cfn"), lit("contracts"))),
                        let_("cclen", TInt, call("json_len", id("ccs"))),
                        if_(call("v3_has_pre_contracts", id("ccs"), lit(0), id("cclen")), [
                            let_("cps", TInt, call("json_field", id("cfn"), lit("params"))),
                            let_("cplen", TInt, call("json_len", id("cps"))),
                            if_(bin("==", id("cplen"), id("alen")), [
                                let_("bVals", TInt, call("v3_bind_eval_args", id("cps"), id("args"), lit(0), id("cplen"), id("vals"), call("map_new"), id("fnNodes"), lit(0))),
                                if_(bin("and", bin("!=", id("bVals"), lit(-1)), call("v3_pre_violated", id("ccs"), lit(0), id("cclen"), id("bVals"), id("fnNodes"))), [
                                    strCat(lit("{\"error\":\"precondition_not_met\",\"nodeId\":\""), call("v3_json_id", id("callerFn")),
                                        lit("\",\"callSiteId\":\""), call("v3_json_id", id("e")),
                                        lit("\",\"callerName\":\""), call("json_field_str", id("callerFn"), lit("name")),
                                        lit("\",\"calleeName\":\""), call("json_field_str", id("cfn"), lit("name")), lit("\"}") ),
                                ], [lit("")]),
                            ], [lit("")]),
                        ], [lit("")]),
                    ], [lit("")]),
                ], [lit("")]),
            ]),
        )),
        arm(litPat("let"), call("v3_scan_cs_expr", call("json_field", id("e"), lit("value")), id("vals"), id("callerFn"), id("fnNodes"))),
        arm(litPat("block"), blk(
            let_("bd", TInt, call("json_field", id("e"), lit("body"))),
            call("v3_scan_cs_list", id("bd"), lit(0), call("json_len", id("bd")), id("vals"), id("callerFn"), id("fnNodes")),
        )),
        arm(litPat("if"), blk(
            let_("cond", TInt, call("json_field", id("e"), lit("condition"))),
            let_("ce", TStr, call("v3_scan_cs_expr", id("cond"), id("vals"), id("callerFn"), id("fnNodes"))),
            if_(bin("!=", id("ce"), lit("")), [id("ce")], [
                let_("cr", TV3Eval, call("v3_eval_expr", id("cond"), id("vals"), id("fnNodes"), lit(0))),
                if_(un("not", acc(id("cr"), "ok")), [lit("")], [
                    if_(acc(id("cr"), "bval"), [
                        let_("th", TInt, call("json_field", id("e"), lit("then"))),
                        call("v3_scan_cs_list", id("th"), lit(0), call("json_len", id("th")), id("vals"), id("callerFn"), id("fnNodes")),
                    ], [if_(call("json_has", id("e"), lit("else")), [
                        let_("el", TInt, call("json_field", id("e"), lit("else"))),
                        call("v3_scan_cs_list", id("el"), lit(0), call("json_len", id("el")), id("vals"), id("callerFn"), id("fnNodes")),
                    ], [lit("")])]),
                ]),
            ]),
        )),
        arm(litPat("binop"), blk(
            let_("e1", TStr, call("v3_scan_cs_expr", call("json_field", id("e"), lit("left")), id("vals"), id("callerFn"), id("fnNodes"))),
            if_(bin("!=", id("e1"), lit("")), [id("e1")], [
                call("v3_scan_cs_expr", call("json_field", id("e"), lit("right")), id("vals"), id("callerFn"), id("fnNodes")),
            ]),
        )),
        arm(litPat("unop"), call("v3_scan_cs_expr", call("json_field", id("e"), lit("operand")), id("vals"), id("callerFn"), id("fnNodes"))),
        arm(litPat("array"), blk(
            let_("els", TInt, call("json_field", id("e"), lit("elements"))),
            call("v3_scan_cs_list", id("els"), lit(0), call("json_len", id("els")), id("vals"), id("callerFn"), id("fnNodes")),
        )),
        arm(litPat("tuple_expr"), blk(
            let_("els", TInt, call("json_field", id("e"), lit("elements"))),
            call("v3_scan_cs_list", id("els"), lit(0), call("json_len", id("els")), id("vals"), id("callerFn"), id("fnNodes")),
        )),
        arm(litPat("record_expr"), blk(
            let_("fs", TInt, call("json_field", id("e"), lit("fields"))),
            call("v3_scan_cs_fields", id("fs"), lit(0), call("json_len", id("fs")), id("vals"), id("callerFn"), id("fnNodes")),
        )),
        arm(litPat("enum_constructor"), blk(
            let_("fs", TInt, call("json_field", id("e"), lit("fields"))),
            call("v3_scan_cs_fields", id("fs"), lit(0), call("json_len", id("fs")), id("vals"), id("callerFn"), id("fnNodes")),
        )),
        arm(wildPat(), lit("")),
    ),
]);

const FN_V3_TEST_CS_ONE = fnDef("v3_test_cs_one", [
    ["callerFn", TInt], ["vals", TInt], ["fnNodes", TInt],
], TStr, [
    let_("callerCs", TInt, call("json_field", id("callerFn"), lit("contracts"))),
    if_(call("v3_pre_holds", id("callerCs"), lit(0), call("json_len", id("callerCs")), id("vals"), id("fnNodes")), [
        let_("bd", TInt, call("json_field", id("callerFn"), lit("body"))),
        call("v3_scan_cs_list", id("bd"), lit(0), call("json_len", id("bd")), id("vals"), id("callerFn"), id("fnNodes")),
    ], [lit("")]),
]);

const FN_V3_TEST_CS_UNIFORM = fnDef("v3_test_cs_uniform", [
    ["callerFn", TInt], ["ps", TInt], ["plen", TInt], ["uIdx", TInt], ["fnNodes", TInt],
], TStr, [
    if_(bin(">=", id("uIdx"), lit(6)), [lit("")], [
        let_("v", TInt, call("v3_test_val_at", id("uIdx"))),
        let_("vals", TInt, call("v3_build_uniform_vals", id("ps"), lit(0), id("plen"), id("v"), call("map_new"))),
        let_("e", TStr, call("v3_test_cs_one", id("callerFn"), id("vals"), id("fnNodes"))),
        if_(bin("!=", id("e"), lit("")), [id("e")], [
            call("v3_test_cs_uniform", id("callerFn"), id("ps"), id("plen"), bin("+", id("uIdx"), lit(1)), id("fnNodes")),
        ]),
    ]),
]);

const FN_V3_TEST_CS_GRID = fnDef("v3_test_cs_grid", [
    ["callerFn", TInt], ["ps", TInt], ["pIdx", TInt], ["plen", TInt], ["vals", TInt], ["fnNodes", TInt], ["sIdx", TInt],
], TStr, [
    if_(bin(">=", id("pIdx"), id("plen")), [
        call("v3_test_cs_one", id("callerFn"), id("vals"), id("fnNodes")),
    ], [
        let_("p", TInt, call("json_at", id("ps"), id("pIdx"))),
        let_("pnm", TStr, call("json_field_str", id("p"), lit("name"))),
        let_("pk", TInt, if_(call("json_has", id("p"), lit("type")), [call("v3_type_eval_kind", call("json_field", id("p"), lit("type")))], [lit(1)])),
        let_("cnt", TInt, call("v3_grid_cnt", id("pk"), id("plen"), lit(true))),
        if_(bin(">=", id("sIdx"), id("cnt")), [lit("")], [
            let_("v", TInt, call("v3_grid_val_at", id("pk"), id("plen"), id("sIdx"))),
            let_("v2", TInt, call("map_set", id("vals"), id("pnm"), id("v"))),
            let_("e", TStr, call("v3_test_cs_grid", id("callerFn"), id("ps"), bin("+", id("pIdx"), lit(1)), id("plen"), id("v2"), id("fnNodes"), lit(0))),
            if_(bin("!=", id("e"), lit("")), [id("e")], [
                call("v3_test_cs_grid", id("callerFn"), id("ps"), id("pIdx"), id("plen"), id("vals"), id("fnNodes"), bin("+", id("sIdx"), lit(1))),
            ]),
        ]),
    ]),
]);

const FN_V3_HAS_ANY_CONTRACTS = fnDef("v3_has_any_contracts", [["defMap", TInt], ["i", TInt], ["len", TInt]], TBool, [
    if_(bin(">=", id("i"), id("len")), [lit(false)], [
        let_("d", TInt, call("map_get", id("defMap"), call("intToString", id("i")), lit(-1))),
        if_(bin("and", bin("==", call("json_field_str", id("d"), lit("kind")), lit("fn")),
            bin("and", call("json_has", id("d"), lit("contracts")), bin(">", call("json_len", call("json_field", id("d"), lit("contracts"))), lit(0)))),
            [lit(true)],
            [call("v3_has_any_contracts", id("defMap"), bin("+", id("i"), lit(1)), id("len"))]),
    ]),
]);

const FN_V3_FIRST_CONTRACTED_ERR = fnDef("v3_first_contracted_err", [["defMap", TInt], ["i", TInt], ["len", TInt]], TStr, [
    if_(bin(">=", id("i"), id("len")), [lit("")], [
        let_("d", TInt, call("map_get", id("defMap"), call("intToString", id("i")), lit(-1))),
        if_(bin("and", bin("==", call("json_field_str", id("d"), lit("kind")), lit("fn")),
            bin("and", call("json_has", id("d"), lit("contracts")), bin(">", call("json_len", call("json_field", id("d"), lit("contracts"))), lit(0)))),
            [strCat(
                lit("{\"error\":\"contract_verification_unsupported\",\"nodeId\":\""),
                call("v3_json_id", id("d")),
                lit("\",\"functionName\":\""),
                call("json_field_str", id("d"), lit("name")),
                lit("\",\"message\":\"Stage 2 self-hosted checker cannot formally prove symbolic contracts; run check() + compile() or check() + compileWithSelfHosted() for full SMT/Z3 verification\"}"),
            )],
            [call("v3_first_contracted_err", id("defMap"), bin("+", id("i"), lit(1)), id("len"))]),
    ]),
]);

const FN_V3_CHECK_CONTRACTS_LOOP = fnDef("v3_check_contracts_loop", [
    ["defMap", TInt], ["i", TInt], ["len", TInt], ["fnNodes", TInt], ["hasAnyPre", TBool],
], TStr, [
    if_(bin(">=", id("i"), id("len")), [lit("")], [
        let_("d", TInt, call("map_get", id("defMap"), call("intToString", id("i")), lit(-1))),
        let_("err", TStr, if_(bin("==", call("json_field_str", id("d"), lit("kind")), lit("fn")), [
            let_("ps", TInt, call("json_field", id("d"), lit("params"))),
            let_("plen", TInt, call("json_len", id("ps"))),
            let_("canEval", TBool, call("v3_all_params_eval", id("ps"), lit(0), id("plen"))),
            let_("cs", TInt, call("json_field", id("d"), lit("contracts"))),
            let_("clen", TInt, call("json_len", id("cs"))),
            let_("postErr", TStr, if_(bin("and", id("canEval"), call("v3_has_post_contracts", id("cs"), lit(0), id("clen"))), [
                let_("uErr", TStr, if_(bin(">", id("plen"), lit(1)), [
                    call("v3_test_post_uniform", id("d"), id("ps"), id("plen"), lit(0), id("fnNodes")),
                ], [lit("")])),
                if_(bin("!=", id("uErr"), lit("")), [id("uErr")], [
                    if_(bin("<=", id("plen"), lit(7)), [
                        call("v3_test_post_grid", id("d"), id("ps"), lit(0), id("plen"), call("map_new"), id("fnNodes"), lit(0)),
                    ], [lit("")]),
                ]),
            ], [lit("")])),
            if_(bin("!=", id("postErr"), lit("")), [id("postErr")], [
                if_(bin("and", id("hasAnyPre"), id("canEval")), [
                    let_("cuErr", TStr, if_(bin(">", id("plen"), lit(1)), [
                        call("v3_test_cs_uniform", id("d"), id("ps"), id("plen"), lit(0), id("fnNodes")),
                    ], [lit("")])),
                    if_(bin("!=", id("cuErr"), lit("")), [id("cuErr")], [
                        if_(bin("<=", id("plen"), lit(5)), [
                            call("v3_test_cs_grid", id("d"), id("ps"), lit(0), id("plen"), call("map_new"), id("fnNodes"), lit(0)),
                        ], [lit("")]),
                    ]),
                ], [lit("")]),
            ]),
        ], [lit("")])),
        if_(bin("!=", id("err"), lit("")), [id("err")], [
            call("v3_check_contracts_loop", id("defMap"), bin("+", id("i"), lit(1)), id("len"), id("fnNodes"), id("hasAnyPre")),
        ]),
    ]),
]);

// =============================================================================
// Top-Level Entry Points:
//   1. check_module_v3_pre_scan  (schema version + structural validation)
//   2. check_module_v3_post_scan (complexity + resolver + typecheck + effects + contracts)
// =============================================================================

const FN_CHECK_MODULE_V3_PRE = fnDef("check_module_v3_pre", [
    ["root", TInt], ["isMulti", TBool], ["defMap", TInt], ["dlen", TInt],
], TStr, [
    let_("svErr", TStr, if_(id("isMulti"), [lit("")], [call("v3_check_schema_ver", id("root"))])),
    if_(bin("!=", id("svErr"), lit("")), [id("svErr")], [
        call("v3_val_defs", id("defMap"), lit(0), id("dlen"), call("map_new")),
    ]),
]);

const FN_CHECK_MODULE_V3_POST = fnDef("check_module_v3_post", [
    ["root", TInt], ["isMulti", TBool], ["defMap", TInt], ["dlen", TInt], ["impMap", TInt], ["ilen", TInt], ["allNames", TInt], ["allNameCnt", TInt], ["callEdges", TInt], ["callEdgeCnt", TInt],
], TStr, [
    // Pass 1: Complexity checking (zero-cost skip if no budget & no constraints)
    let_("hasBudget", TBool, bin("and", un("not", id("isMulti")), call("json_has", id("root"), lit("budget")))),
    let_("cplxErr", TStr, if_(bin("or", id("hasBudget"), call("v3_has_any_constraints", id("defMap"), lit(0), id("dlen"))), [
        let_("budgetNode", TInt, if_(id("hasBudget"), [call("json_field", id("root"), lit("budget"))], [lit(-1)])),
        call("v3_check_cplx_loop", id("defMap"), lit(0), id("dlen"), lit(0), lit(0), lit(0), id("budgetNode")),
    ], [lit("")])),
    if_(bin("!=", id("cplxErr"), lit("")), [id("cplxErr")], [
        // Pass 2: Build type environment + Full Resolver & Type Checker
        let_("bmetaTC", TInt, call("unwrapOkOr", call("json_parse", lit(V3_BUILTIN_TC_JSON)), lit(-1))),
        let_("am0", TInt, call("v3_collect_aliases", id("defMap"), lit(0), id("dlen"), call("map_new"))),
        let_("am", TInt, call("v3_collect_aliases", id("defMap"), lit(0), id("dlen"), id("am0"))),
        let_("eEx0", TInt, call("map_set", call("map_set", call("map_new"), lit("Option"), lit(1)), lit("Result"), lit(1))),
        let_("eVr0", TInt, call("map_set", call("map_set", call("map_set", call("map_set",
            call("map_set", call("map_set", call("map_set", call("map_set", call("map_new"),
                lit("Option.None"), lit(1)), lit("Option.Some"), lit(1)), lit("Result.Ok"), lit(1)), lit("Result.Err"), lit(1)),
            lit("Option.None#len"), lit("0")), lit("Option.Some#len"), lit("1")), lit("Result.Ok#len"), lit("1")), lit("Result.Err#len"), lit("1"))),
        let_("imps", TInt, call("v3_reg_imps", id("impMap"), lit(0), id("ilen"), call("map_new"))),
        let_("env0", TV3Env, recExpr("V3Env", {
            bmeta: id("bmetaTC"),
            recExists: call("map_new"),
            recFieldT: call("map_new"),
            recFieldsN: call("map_new"),
            enumExists: id("eEx0"),
            enumVars: id("eVr0"),
            toolNodes: call("map_new"),
            aliasMap: id("am"),
            constTypes: call("map_new"),
            fnArity: call("map_new"),
            fnParamT: call("map_new"),
            fnRetT: call("map_new"),
            fnEffMask: call("map_new"),
            fnIsPure: call("map_new"),
            fnAppr: call("map_new"),
            fnNodes: call("map_new"),
            extImps: id("imps"),
            allNames: id("allNames"),
            allNameCnt: id("allNameCnt"),
        })),
        let_("env1", TV3Env, call("v3_reg_typed_imps", id("impMap"), lit(0), id("ilen"), id("env0"))),
        let_("env", TV3Env, call("v3_build_env", id("defMap"), lit(0), id("dlen"), id("env1"))),
        let_("tcErr", TStr, call("v3_tc_defs", id("defMap"), lit(0), id("dlen"), id("env"))),
        if_(bin("!=", id("tcErr"), lit("")), [id("tcErr")], [
            // Pass 3: O(callEdges) multi-effect & approval propagation checker
            let_("effErr", TStr, call("v3_check_eff_defs", id("defMap"), lit(0), id("dlen"), id("env"), id("callEdges"), id("callEdgeCnt"))),
            if_(bin("!=", id("effErr"), lit("")), [id("effErr")], [
                // Pass 4: Contract & callsite precondition checker (fail closed when symbolic proof required)
                if_(call("v3_has_any_contracts", id("defMap"), lit(0), id("dlen")), [
                    let_("hasPre", TBool, call("v3_has_any_pre", id("defMap"), lit(0), id("dlen"))),
                    let_("cErr", TStr, call("v3_check_contracts_loop", id("defMap"), lit(0), id("dlen"), acc(id("env"), "fnNodes"), id("hasPre"))),
                    if_(bin("!=", id("cErr"), lit("")), [id("cErr")], [
                        call("v3_first_contracted_err", id("defMap"), lit(0), id("dlen")),
                    ]),
                ], [lit("")]),
            ]),
        ]),
    ]),
]);

export const CHECKER_DEFINITIONS: Definition[] = [
    ...CHECKER_RECORDS,
    FN_V3_JSON_ID,
    FN_V3_VAL_TYPE,
    FN_V3_VAL_EFFECTS,
    FN_V3_VAL_PARAMS,
    FN_V3_VAL_DEFS,
    FN_V3_CHECK_SCHEMA_VER,
    FN_V3_HAS_ANY_CONSTRAINTS,
    FN_V3_MAX,
    FN_V3_CPLX_LIST,
    FN_V3_CPLX_EXPR,
    FN_V3_CHECK_CPLX_LOOP,
    FN_V3_TYPE_STR,
    FN_V3_IS_UNIT,
    FN_V3_TYPES_COMPAT,
    FN_V3_EFF_MASK,
    FN_V3_HAS_PURE,
    FN_V3_REG_REC_FS,
    FN_V3_RES_OK,
    FN_V3_RES_ERR,
    FN_V3_REG_ENUM_VAR_FS,
    FN_V3_REG_ENUM_VS,
    FN_V3_REG_FN_PARAMS,
    FN_V3_COLLECT_ALIASES,
    FN_V3_REG_IMPS_NAMES,
    FN_V3_REG_IMPS,
    FN_V3_REG_FNTYPE_PARAMS,
    FN_V3_REG_TYPED_IMP_NAMES,
    FN_V3_REG_TYPED_IMPS,
    FN_V3_BUILD_ENV,
    FN_V3_ARMS_FLOAT_COERCIBLE,
    FN_V3_IS_FLOAT_COERCIBLE,
    FN_V3_ALL_FLOAT_COERCIBLE,
    FN_V3_COMPAT_WITH_EXPR,
    FN_V3_TC_REC_INITS,
    FN_V3_CHECK_REQ_FIELDS,
    FN_V3_FIND_ARG_VAL,
    FN_V3_TC_TOOL_ARGS,
    FN_V3_TC_CALL_ARGS,
    FN_V3_TC_EXPR_LIST,
    FN_V3_TC_ENUM_INITS,
    FN_V3_CHECK_PATTERN,
    FN_V3_CHECK_PAT_FIELDS,
    FN_V3_BIND_PATTERN,
    FN_V3_BIND_PAT_FIELDS,
    FN_V3_TC_ARMS,
    FN_V3_TC_ARR_ELS,
    FN_V3_BIND_PARAMS,
    FN_V3_MAKE_UNDEF,
    FN_V3_TC_EXPR,
    FN_V3_TC_EXPR_LIST_ONLY,
    FN_V3_TC_DEFS,
    FN_V3_CALLEE_MASK,
    FN_V3_CHECK_EFF_EDGES,
    FN_V3_CHECK_EFF_DEFS,
    FN_V3_EVAL_LIST,
    FN_V3_BIND_EVAL_ARGS,
    FN_V3_EVAL_MATCH_ARMS,
    FN_V3_EVAL_EXPR,
    FN_V3_TYPE_EVAL_KIND,
    FN_V3_ALL_PARAMS_EVAL,
    FN_V3_PRE_HOLDS,
    FN_V3_PRE_VIOLATED,
    FN_V3_FORMAT_CE,
    FN_V3_CHECK_POST_ALL,
    FN_V3_TEST_VAL_AT,
    FN_V3_GRID_VAL_AT,
    FN_V3_GRID_CNT,
    FN_V3_BUILD_UNIFORM_VALS,
    FN_V3_TEST_POST_ONE,
    FN_V3_TEST_POST_UNIFORM,
    FN_V3_TEST_POST_GRID,
    FN_V3_HAS_PRE_CONTRACTS,
    FN_V3_HAS_POST_CONTRACTS,
    FN_V3_HAS_ANY_PRE,
    FN_V3_SCAN_CS_LIST,
    FN_V3_SCAN_CS_FIELDS,
    FN_V3_SCAN_CS_EXPR,
    FN_V3_TEST_CS_ONE,
    FN_V3_TEST_CS_UNIFORM,
    FN_V3_TEST_CS_GRID,
    FN_V3_HAS_ANY_CONTRACTS,
    FN_V3_FIRST_CONTRACTED_ERR,
    FN_V3_CHECK_CONTRACTS_LOOP,
    FN_CHECK_MODULE_V3_PRE,
    FN_CHECK_MODULE_V3_POST,
];

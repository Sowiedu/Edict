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
    ALL_BUILTINS.map(b => [
        b.name,
        b.type.params.length,
        b.type.params.map((p, idx) => (idx === 0 && AUTO_COERCE_BUILTINS.has(b.name)) ? "Any" : deriveTcType(p)),
        deriveTcType(b.type.returnType),
        effectListToMask(b.type.effects),
    ]),
);

// =============================================================================
// Checker Record Types
// =============================================================================

const TV3Cplx = TNamed("V3Cplx");
const TV3Env = TNamed("V3Env");
const TV3TC = TNamed("V3TC");
const TV3Eval = TNamed("V3Eval");
const TV3SmtDom = TNamed("V3SmtDom");
const TV3SmtIv = TNamed("V3SmtIv");
const TV3SmtAff = TNamed("V3SmtAff");
const TV3SmtRes = TNamed("V3SmtRes");

export const CHECKER_RECORDS: RecordDef[] = [
    recDef("V3Cplx", [
        ["nodes", TInt],
        ["depth", TInt],
        ["branches", TInt],
    ]),
    recDef("V3Env", [
        ["bmeta", TInt],        // hash map: builtinName -> parsed [name, arity, params, ret, effMask] handle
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
        ["hasContracts", TBool],// true if any fn has non-empty contracts
        ["hasPre", TBool],      // true if any fn has a pre contract
        ["hasRecInv", TBool],   // true if any record has non-empty invariants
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
    recDef("V3SmtDom", [
        ["unsat", TBool],
        ["dropped", TBool],
        ["diffHas", TInt],
        ["diffs", TInt],
        ["neqs", TInt],
        ["vars", TInt],
        ["varSeen", TInt],
        ["varCnt", TInt],
        ["ssa", TInt],
        ["ssaSeq", TInt],
        ["exprDefs", TInt],
        ["exprSsa", TInt],
        ["varTypes", TInt],
        ["bTrue", TInt],
        ["bFalse", TInt],
        ["splits", TInt],
    ]),
    recDef("V3SmtIv", [
        ["hasLo", TBool],
        ["lo", TInt],
        ["hasHi", TBool],
        ["hi", TInt],
        ["neqZero", TBool],
    ]),
    recDef("V3SmtAff", [
        ["ok", TBool],
        ["vname", TStr],
        ["off", TInt],
    ]),
    recDef("V3SmtRes", [
        ["status", TInt],       // 1 = PROVEN, 0 = UNKNOWN (fail closed), -1 = VIOLATED
        ["err", TStr],
    ]),
];

function updEnv(varName: string, overrides: Record<string, Expression>): Expression {
    const fields = [
        "bmeta", "recExists", "recFieldT", "recFieldsN",
        "enumExists", "enumVars", "toolNodes", "aliasMap",
        "constTypes", "fnArity", "fnParamT", "fnRetT",
        "fnEffMask", "fnIsPure", "fnAppr", "fnNodes", "extImps",
        "allNames", "allNameCnt", "hasContracts", "hasPre", "hasRecInv",
    ];
    const obj: Record<string, Expression> = {};
    for (const f of fields) obj[f] = overrides[f] ?? acc(id(varName), f);
    return recExpr("V3Env", obj);
}

function updDom(varName: string, overrides: Record<string, Expression>): Expression {
    const fields = [
        "unsat", "dropped", "diffHas", "diffs", "neqs",
        "vars", "varSeen", "varCnt", "ssa", "ssaSeq",
        "exprDefs", "exprSsa", "varTypes", "bTrue", "bFalse", "splits",
    ];
    const obj: Record<string, Expression> = {};
    for (const f of fields) obj[f] = overrides[f] ?? acc(id(varName), f);
    return recExpr("V3SmtDom", obj);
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
        let_("tf", TInt, call("json_field", id("p"), lit("type"))),
        let_("e", TStr, if_(bin(">=", id("tf"), lit(0)), [call("v3_val_type", id("tf"))], [lit("")])),
        if_(bin("!=", id("e"), lit("")), [id("e")], [call("v3_val_params", id("ps"), bin("+", id("i"), lit(1)), id("len"))]),
    ]),
]);

const FN_V3_VAL_DEFS = fnDef("v3_val_defs", [["defMap", TInt], ["i", TInt], ["len", TInt], ["seenNames", TInt]], TStr, [
    if_(bin(">=", id("i"), id("len")), [lit("")], [
        let_("d", TInt, call("map_get", id("defMap"), call("intToString", id("i")), lit(-1))),
        let_("k", TStr, call("json_field_str", id("d"), lit("kind"))),
        let_("validKind", TBool, bin("or", bin("==", id("k"), lit("fn")),
            bin("or", bin("==", id("k"), lit("const")),
                bin("or", bin("==", id("k"), lit("record")),
                    bin("or", bin("==", id("k"), lit("enum")),
                        bin("or", bin("==", id("k"), lit("type")), bin("==", id("k"), lit("tool")))))))),
        if_(un("not", id("validKind")),
            [strCat(lit("{\"error\":\"unknown_node_kind\",\"nodeId\":\""), call("v3_json_id", id("d")), lit("\",\"received\":\""), id("k"), lit("\"}") )],
            [
                let_("nameNode", TInt, call("json_field", id("d"), lit("name"))),
                if_(bin("<", id("nameNode"), lit(0)),
                    [strCat(lit("{\"error\":\"missing_field\",\"nodeId\":\""), call("v3_json_id", id("d")), lit("\",\"field\":\"name\"}") )],
                    [if_(bin("!=", call("json_kind", id("nameNode")), lit("string")),
                        [strCat(lit("{\"error\":\"invalid_field_type\",\"nodeId\":\""), call("v3_json_id", id("d")), lit("\",\"field\":\"name\",\"expectedFormat\":\"string\"}") )],
                        [
                            let_("dname", TStr, call("json_str", id("nameNode"))),
                            if_(call("map_has", id("seenNames"), id("dname")),
                                [strCat(lit("{\"error\":\"duplicate_definition\",\"nodeId\":\""), call("v3_json_id", id("d")), lit("\",\"name\":\""), id("dname"), lit("\"}") )],
                                [
                                    let_("sn2", TInt, call("map_set", id("seenNames"), id("dname"), lit(1))),
                                    let_("defErr", TStr, if_(
                                        bin("==", id("k"), lit("fn")),
                                        [
                                            let_("ps", TInt, call("json_field", id("d"), lit("params"))),
                                            if_(bin("<", id("ps"), lit(0)),
                                                [strCat(lit("{\"error\":\"missing_field\",\"nodeId\":\""), call("v3_json_id", id("d")), lit("\",\"field\":\"params\"}") )],
                                                [
                                                    let_("effs", TInt, call("json_field", id("d"), lit("effects"))),
                                                    if_(bin("<", id("effs"), lit(0)),
                                                        [strCat(lit("{\"error\":\"missing_field\",\"nodeId\":\""), call("v3_json_id", id("d")), lit("\",\"field\":\"effects\"}") )],
                                                        [
                                                            let_("bd", TInt, call("json_field", id("d"), lit("body"))),
                                                            if_(bin("<", id("bd"), lit(0)),
                                                                [strCat(lit("{\"error\":\"missing_field\",\"nodeId\":\""), call("v3_json_id", id("d")), lit("\",\"field\":\"body\"}") )],
                                                                [
                                                                    let_("expN", TInt, call("json_field", id("d"), lit("export"))),
                                                                    if_(bin("and", bin(">=", id("expN"), lit(0)), bin("!=", call("json_kind", id("expN")), lit("bool"))),
                                                                        [strCat(lit("{\"error\":\"invalid_field_type\",\"nodeId\":\""), call("v3_json_id", id("d")), lit("\",\"field\":\"export\",\"expectedFormat\":\"boolean\",\"actualFormat\":\""), call("json_kind", id("expN")), lit("\"}") )],
                                                                        [
                                                                            let_("ee", TStr, call("v3_val_effects", id("effs"), lit(0), call("json_len", id("effs")), call("v3_json_id", id("d")), lit(false))),
                                                                            if_(bin("!=", id("ee"), lit("")), [id("ee")], [
                                                                                let_("pe", TStr, call("v3_val_params", id("ps"), lit(0), call("json_len", id("ps")))),
                                                                                if_(bin("!=", id("pe"), lit("")), [id("pe")], [
                                                                                    let_("rf", TInt, call("json_field", id("d"), lit("returnType"))),
                                                                                    if_(bin(">=", id("rf"), lit(0)), [call("v3_val_type", id("rf"))], [lit("")]),
                                                                                ]),
                                                                            ]),
                                                                        ]),
                                                                ]),
                                                        ]),
                                                ]),
                                        ],
                                        [if_(bin("==", id("k"), lit("const")), [
                                            call("v3_val_type", call("json_field", id("d"), lit("type"))),
                                        ], [lit("")])],
                                    )),
                                    if_(bin("!=", id("defErr"), lit("")), [id("defErr")], [
                                        call("v3_val_defs", id("defMap"), bin("+", id("i"), lit(1)), id("len"), id("sn2")),
                                    ]),
                                ]),
                        ])]),
            ]),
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

const FN_V3_INDEX_BMETA = fnDef("v3_index_bmeta", [["arr", TInt], ["i", TInt], ["len", TInt], ["m", TInt]], TInt, [
    if_(bin(">=", id("i"), id("len")), [id("m")], [
        let_("entry", TInt, call("json_at", id("arr"), id("i"))),
        let_("nm", TStr, call("json_str", call("json_at", id("entry"), lit(0)))),
        call("v3_index_bmeta", id("arr"), bin("+", id("i"), lit(1)), id("len"), call("map_set", id("m"), id("nm"), id("entry"))),
    ]),
]);

const FN_V3_REG_FN_PARAMS = fnDef("v3_reg_fn_params", [["fname", TStr], ["ps", TInt], ["i", TInt], ["len", TInt], ["m", TInt], ["am", TInt]], TInt, [
    if_(bin(">=", id("i"), id("len")), [id("m")], [
        let_("p", TInt, call("json_at", id("ps"), id("i"))),
        let_("tf", TInt, call("json_field", id("p"), lit("type"))),
        let_("pt", TStr, if_(bin(">=", id("tf"), lit(0)), [call("v3_type_str", id("tf"), id("am"))], [lit("Any")])),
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
            arm(litPat("fn"), blk(
                let_("ps", TInt, call("json_field", id("d"), lit("params"))),
                let_("plen", TInt, call("json_len", id("ps"))),
                let_("effs", TInt, call("json_field", id("d"), lit("effects"))),
                let_("elen", TInt, call("json_len", id("effs"))),
                let_("rtNode", TInt, call("json_field", id("d"), lit("returnType"))),
                let_("rt", TStr, if_(bin(">=", id("rtNode"), lit(0)), [call("v3_type_str", id("rtNode"), acc(id("env"), "aliasMap"))], [lit("Any")])),
                let_("em", TInt, call("v3_eff_mask", id("effs"), lit(0), id("elen"), lit(0))),
                let_("isp", TInt, if_(call("v3_has_pure", id("effs"), lit(0), id("elen")), [lit(1)], [lit(0)])),
                let_("apprNode", TInt, call("json_field", id("d"), lit("approval"))),
                let_("appr", TInt, if_(bin("and", bin(">=", id("apprNode"), lit(0)), call("json_bool", call("json_field", id("apprNode"), lit("required")))), [lit(1)], [lit(0)])),
                let_("csNode", TInt, call("json_field", id("d"), lit("contracts"))),
                let_("clen", TInt, if_(bin(">=", id("csNode"), lit(0)), [call("json_len", id("csNode"))], [lit(0)])),
                let_("hasC", TBool, bin("or", acc(id("env"), "hasContracts"), bin(">", id("clen"), lit(0)))),
                let_("hasP", TBool, bin("or", acc(id("env"), "hasPre"), bin("and", bin(">", id("clen"), lit(0)), call("v3_has_pre_contracts", id("csNode"), lit(0), id("clen"))))),
                updEnv("env", {
                    fnArity: call("map_set", acc(id("env"), "fnArity"), id("nm"), id("plen")),
                    fnParamT: call("v3_reg_fn_params", id("nm"), id("ps"), lit(0), id("plen"), acc(id("env"), "fnParamT"), acc(id("env"), "aliasMap")),
                    fnRetT: call("map_set", acc(id("env"), "fnRetT"), id("nm"), id("rt")),
                    fnEffMask: call("map_set", acc(id("env"), "fnEffMask"), id("nm"), id("em")),
                    fnIsPure: call("map_set", acc(id("env"), "fnIsPure"), id("nm"), id("isp")),
                    fnAppr: call("map_set", acc(id("env"), "fnAppr"), id("nm"), id("appr")),
                    fnNodes: call("map_set", acc(id("env"), "fnNodes"), id("nm"), id("d")),
                    hasContracts: id("hasC"),
                    hasPre: id("hasP"),
                }),
            )),
            arm(litPat("record"), blk(
                let_("fs", TInt, call("json_field", id("d"), lit("fields"))),
                let_("invN", TInt, call("json_field", id("d"), lit("invariants"))),
                let_("hasInv", TBool, bin("or", acc(id("env"), "hasRecInv"), bin("and", bin(">=", id("invN"), lit(0)), bin(">", call("json_len", id("invN")), lit(0))))),
                updEnv("env", {
                    recExists: call("map_set", acc(id("env"), "recExists"), id("nm"), lit(1)),
                    recFieldsN: call("map_set", acc(id("env"), "recFieldsN"), id("nm"), id("fs")),
                    recFieldT: call("v3_reg_rec_fs", id("nm"), id("fs"), lit(0), call("json_len", id("fs")), acc(id("env"), "recFieldT"), acc(id("env"), "aliasMap")),
                    hasRecInv: id("hasInv"),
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

// Call arguments checking against known callee (user fn or builtin); returns arg0 type in V3TC.typ to avoid double-traversal!
const FN_V3_TC_CALL_ARGS = fnDef("v3_tc_call_args", [
    ["callee", TStr], ["isBuiltin", TBool], ["bParams", TInt], ["args", TInt], ["i", TInt], ["len", TInt], ["locals", TInt], ["env", TV3Env], ["eNode", TInt], ["arg0T", TStr],
], TV3TC, [
    if_(bin(">=", id("i"), id("len")), [recExpr("V3TC", { typ: id("arg0T"), locals: id("locals"), err: lit("") })], [
        let_("argN", TInt, call("json_at", id("args"), id("i"))),
        let_("ar", TV3TC, call("v3_tc_expr", id("argN"), id("locals"), id("env"))),
        if_(bin("!=", acc(id("ar"), "err"), lit("")), [id("ar")], [
            let_("expT", TStr, if_(id("isBuiltin"),
                [call("json_str", call("json_at", id("bParams"), id("i")))],
                [call("map_get", acc(id("env"), "fnParamT"), strCat(id("callee"), lit("#"), call("intToString", id("i"))), lit("Any"))])),
            if_(un("not", call("v3_compat_with_expr", id("expT"), acc(id("ar"), "typ"), id("argN"))), [
                if_(bin("or", call("v3_is_unit", id("expT")), call("v3_is_unit", acc(id("ar"), "typ"))),
                    [recExpr("V3TC", { typ: lit("Any"), locals: id("locals"), err: strCat(lit("{\"error\":\"unit_mismatch\",\"nodeId\":\""), call("v3_json_id", id("eNode")), lit("\",\"expected\":\""), id("expT"), lit("\",\"actual\":\""), acc(id("ar"), "typ"), lit("\"}") ) })],
                    [recExpr("V3TC", { typ: lit("Any"), locals: id("locals"), err: strCat(lit("{\"error\":\"type_mismatch\",\"nodeId\":\""), call("v3_json_id", id("eNode")), lit("\",\"expected\":\""), id("expT"), lit("\",\"actual\":\""), acc(id("ar"), "typ"), lit("\"}") ) })]),
            ], [
                let_("nextA0", TStr, if_(bin("==", id("i"), lit(0)), [acc(id("ar"), "typ")], [id("arg0T")])),
                call("v3_tc_call_args", id("callee"), id("isBuiltin"), id("bParams"), id("args"), bin("+", id("i"), lit(1)), id("len"), id("locals"), id("env"), id("eNode"), id("nextA0")),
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
        let_("tf", TInt, call("json_field", id("p"), lit("type"))),
        let_("pt", TStr, if_(bin(">=", id("tf"), lit(0)), [call("v3_type_str", id("tf"), id("am"))], [lit("Any")])),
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
        arm(litPat("ident"), blk(
            let_("nm", TStr, call("json_field_str", id("e"), lit("name"))),
            let_("lt", TStr, call("map_get", id("locals"), id("nm"), lit(""))),
            if_(bin("!=", id("lt"), lit("")),
                [recExpr("V3TC", { typ: id("lt"), locals: id("locals"), err: lit("") })],
                [
                    let_("ct", TStr, call("map_get", acc(id("env"), "constTypes"), id("nm"), lit(""))),
                    if_(bin("!=", id("ct"), lit("")),
                        [recExpr("V3TC", { typ: id("ct"), locals: id("locals"), err: lit("") })],
                        [if_(bin("or", call("map_has", acc(id("env"), "fnRetT"), id("nm")), call("map_has", acc(id("env"), "bmeta"), id("nm"))),
                            [recExpr("V3TC", { typ: lit("Fn"), locals: id("locals"), err: lit("") })],
                            [if_(call("map_has", acc(id("env"), "extImps"), id("nm")),
                                [recExpr("V3TC", { typ: lit("Any"), locals: id("locals"), err: lit("") })],
                                [recExpr("V3TC", { typ: lit("Any"), locals: id("locals"), err: call("v3_make_undef", id("nm"), id("env")) })])])]),
                ]),
        )),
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
                            let_("cr", TV3TC, call("v3_tc_call_args", id("cname"), lit(false), lit(-1), id("args"), lit(0), id("alen"), id("locals"), id("env"), id("e"), lit("Any"))),
                            recExpr("V3TC", { typ: call("map_get", acc(id("env"), "fnRetT"), id("cname"), lit("Any")), locals: id("locals"), err: acc(id("cr"), "err") }),
                        ]),
                    ], [
                        let_("be", TInt, call("map_get", acc(id("env"), "bmeta"), id("cname"), lit(-1))),
                        if_(bin(">=", id("be"), lit(0)), [
                            let_("bExpA", TInt, call("json_int", call("json_at", id("be"), lit(1)))),
                            if_(bin("!=", id("alen"), id("bExpA")), [
                                recExpr("V3TC", { typ: lit("Any"), locals: id("locals"), err: strCat(lit("{\"error\":\"arity_mismatch\",\"nodeId\":\""), call("v3_json_id", id("e")), lit("\",\"expected\":"), call("intToString", id("bExpA")), lit(",\"actual\":"), call("intToString", id("alen")), lit("}")) }),
                            ], [
                                let_("cr", TV3TC, call("v3_tc_call_args", id("cname"), lit(true), call("json_at", id("be"), lit(2)), id("args"), lit(0), id("alen"), id("locals"), id("env"), id("e"), lit("Any"))),
                                let_("ae", TStr, acc(id("cr"), "err")),
                                let_("rawRet", TStr, call("json_str", call("json_at", id("be"), lit(3)))),
                                let_("bRet", TStr, if_(bin("and", bin("==", id("ae"), lit("")), bin("and", bin(">=", id("alen"), lit(1)), call("string_startsWith", acc(id("cr"), "typ"), lit("Arr:")))), [
                                    if_(bin("==", id("cname"), lit("array_get")), [
                                        call("substring", acc(id("cr"), "typ"), lit(4), call("string_length", acc(id("cr"), "typ"))),
                                    ], [if_(bin("or",
                                        bin("or", bin("==", id("cname"), lit("array_push")), bin("or", bin("==", id("cname"), lit("array_set")), bin("or", bin("==", id("cname"), lit("array_pop")), bin("==", id("cname"), lit("array_concat"))))),
                                        bin("or", bin("==", id("cname"), lit("array_slice")), bin("or", bin("==", id("cname"), lit("array_reverse")), bin("or", bin("==", id("cname"), lit("array_filter")), bin("or", bin("==", id("cname"), lit("array_sort")), bin("==", id("cname"), lit("array_sortBy")))))),
                                    ), [acc(id("cr"), "typ")], [id("rawRet")])]),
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
                    if_(bin("and", bin("==", id("lt0"), id("rt0")), bin("and", bin("!=", id("lt0"), lit("Void")), bin("!=", id("lt0"), lit("Bytes")))), [
                        if_(id("isLog"), [
                            if_(call("v3_types_compat", lit("Bool"), id("lt0")),
                                [recExpr("V3TC", { typ: lit("Bool"), locals: id("locals"), err: lit("") })],
                                [recExpr("V3TC", { typ: lit("Bool"), locals: id("locals"), err: strCat(lit("{\"error\":\"type_mismatch\",\"nodeId\":\""), call("v3_json_id", id("e")), lit("\",\"expected\":\"Bool\"}") ) })]),
                        ], [
                            recExpr("V3TC", { typ: if_(id("isCmp"), [lit("Bool")], [id("lt0")]), locals: id("locals"), err: lit("") }),
                        ]),
                    ], [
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
            ]),
        )),
        arm(litPat("if"), blk(
            let_("cr", TV3TC, call("v3_tc_expr", call("json_field", id("e"), lit("condition")), id("locals"), id("env"))),
            if_(bin("!=", acc(id("cr"), "err"), lit("")), [id("cr")], [
                if_(un("not", call("v3_types_compat", lit("Bool"), acc(id("cr"), "typ"))), [
                    recExpr("V3TC", { typ: lit("Any"), locals: id("locals"), err: strCat(lit("{\"error\":\"type_mismatch\",\"nodeId\":\""), call("v3_json_id", id("e")), lit("\",\"expected\":\"Bool\"}") ) }),
                ], [
                    let_("th", TInt, call("json_field", id("e"), lit("then"))),
                    let_("thLen", TInt, call("json_len", id("th"))),
                    let_("tr", TV3TC, call("v3_tc_expr_list", id("th"), lit(0), id("thLen"), id("locals"), id("env"), lit("Any"))),
                    if_(bin("!=", acc(id("tr"), "err"), lit("")), [id("tr")], [
                        let_("el", TInt, call("json_field", id("e"), lit("else"))),
                        let_("elLen", TInt, if_(bin(">=", id("el"), lit(0)), [call("json_len", id("el"))], [lit(0)])),
                        if_(bin(">", id("elLen"), lit(0)), [
                            let_("er", TV3TC, call("v3_tc_expr_list", id("el"), lit(0), id("elLen"), id("locals"), id("env"), lit("Any"))),
                            if_(bin("!=", acc(id("er"), "err"), lit("")), [id("er")], [
                                let_("tr0", TStr, acc(id("tr"), "typ")),
                                let_("er0", TStr, acc(id("er"), "typ")),
                                if_(bin("==", id("tr0"), id("er0")), [
                                    recExpr("V3TC", { typ: id("tr0"), locals: id("locals"), err: lit("") }),
                                ], [
                                    let_("tLast", TInt, if_(bin(">", id("thLen"), lit(0)), [call("json_at", id("th"), bin("-", id("thLen"), lit(1)))], [lit(-1)])),
                                    let_("eLast", TInt, call("json_at", id("el"), bin("-", id("elLen"), lit(1)))),
                                    let_("trT", TStr, if_(bin("and", bin("==", id("er0"), lit("Float")), bin("and", bin("==", id("tr0"), lit("Int")), call("v3_is_float_coercible", id("tLast")))), [lit("Float")], [id("tr0")])),
                                    let_("erT", TStr, if_(bin("and", bin("==", id("tr0"), lit("Float")), bin("and", bin("==", id("er0"), lit("Int")), call("v3_is_float_coercible", id("eLast")))), [lit("Float")], [id("er0")])),
                                    if_(un("not", call("v3_types_compat", id("trT"), id("erT"))), [
                                        recExpr("V3TC", { typ: lit("Any"), locals: id("locals"), err: strCat(lit("{\"error\":\"type_mismatch\",\"nodeId\":\""), call("v3_json_id", id("e")), lit("\",\"expected\":\""), id("trT"), lit("\",\"actual\":\""), id("erT"), lit("\"}") ) }),
                                    ], [
                                        let_("rt", TStr, if_(bin("==", id("trT"), lit("Any")), [id("erT")], [id("trT")])),
                                        recExpr("V3TC", { typ: id("rt"), locals: id("locals"), err: lit("") }),
                                    ]),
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
        arm(litPat("block"), blk(
            let_("bd", TInt, call("json_field", id("e"), lit("body"))),
            let_("r", TV3TC, call("v3_tc_expr_list", id("bd"), lit(0), call("json_len", id("bd")), id("locals"), id("env"), lit("Any"))),
            recExpr("V3TC", { typ: acc(id("r"), "typ"), locals: id("locals"), err: acc(id("r"), "err") }),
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
        arm(litPat("match"), blk(
            let_("tr", TV3TC, call("v3_tc_expr", call("json_field", id("e"), lit("target")), id("locals"), id("env"))),
            if_(bin("!=", acc(id("tr"), "err"), lit("")), [id("tr")], [
                let_("arms", TInt, call("json_field", id("e"), lit("arms"))),
                call("v3_tc_arms", id("arms"), lit(0), call("json_len", id("arms")), acc(id("tr"), "typ"), id("locals"), id("env"), lit("Any"), lit(true)),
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
                if_(bin(">", id("blen"), lit(0)), [
                    let_("expR", TStr, call("map_get", acc(id("env"), "fnRetT"), call("json_field_str", id("d"), lit("name")), lit("Any"))),
                    if_(bin("!=", id("expR"), lit("Any")), [
                        let_("bLast", TInt, call("json_at", id("bd"), bin("-", id("blen"), lit(1)))),
                        if_(un("not", call("v3_compat_with_expr", id("expR"), acc(id("r"), "typ"), id("bLast"))), [
                            if_(bin("or", call("v3_is_unit", id("expR")), call("v3_is_unit", acc(id("r"), "typ"))),
                                [strCat(lit("{\"error\":\"unit_mismatch\",\"nodeId\":\""), call("v3_json_id", id("d")), lit("\"}") )],
                                [strCat(lit("{\"error\":\"type_mismatch\",\"nodeId\":\""), call("v3_json_id", id("d")), lit("\",\"expected\":\""), id("expR"), lit("\",\"actual\":\""), acc(id("r"), "typ"), lit("\"}") )]),
                        ], [lit("")]),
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
                let_("expT", TStr, call("map_get", acc(id("env"), "constTypes"), call("json_field_str", id("d"), lit("name")), lit("Any"))),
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
        let_("be", TInt, call("map_get", acc(id("env"), "bmeta"), id("callee"), lit(-1))),
        if_(bin(">=", id("be"), lit(0)),
            [call("json_int", call("json_at", id("be"), lit(4)))],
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
// Pass 4b: Native Pure-Edict Tier-1 Symbolic Interval + Difference-Bound Verifier
// =============================================================================
// Sound, fail-closed QF-IDL (Difference Logic) + Integer Interval verifier:
//   - Unifies intervals and difference bounds via virtual zero vertex "@0":
//       v >= lo  <==>  @0 - v <= -lo
//       v <= hi  <==>  v - @0 <= hi
//       u <= v   <==>  u - v <= 0
//       u < v    <==>  u - v <= -1
//       u + c <= v  <==>  u - v <= -c
//   - Implicit non-negativity & UTF-8 length axioms:
//       @alen:a >= 0, @blen:b >= 0, @slen:s >= 0, @sblen:s >= 0
//       @slen:s <= @sblen:s <= 4 * @slen:s
//   - Incremental all-pairs shortest-path closure (Floyd-Warshall) with negative-cycle detection
//   - Disequality tracking (v != c, u != v) with bound tightening
//   - Sound interval arithmetic (+, -, *, constant/positive /, %, abs, min, max, byte_at [0,255])
//   - Path-sensitive if/else splitting, let SSA binding, callee postcondition summaries,
//     and callsite precondition verification across all functions
//   - Bellman-Ford DBM model extraction + concrete v3_eval_expr verification for exact counterexamples
//   - Fail-closed: returns 0 (UNKNOWN -> contract_verification_unsupported) on any nonlinear,
//     Float, Int64, Record, Enum, quantified, multi-module, or unmodeled obligation!

const SMT_LIM = 500000000;
const SMT_MUL_LIM = 20000;
const SMT_MAX_VARS = 28;

const FN_V3_SMT_IN_LIM = fnDef("v3_smt_in_lim", [["x", TInt]], TBool, [
    bin("and", bin(">=", id("x"), lit(-SMT_LIM)), bin("<=", id("x"), lit(SMT_LIM))),
]);

const FN_V3_SMT_ADD_OK = fnDef("v3_smt_add_ok", [["a", TInt], ["b", TInt]], TBool, [
    bin("and", call("v3_smt_in_lim", id("a")), bin("and", call("v3_smt_in_lim", id("b")), call("v3_smt_in_lim", bin("+", id("a"), id("b"))))),
]);

const FN_V3_SMT_MUL_OK = fnDef("v3_smt_mul_ok", [["a", TInt], ["b", TInt]], TBool, [
    bin("and", bin("and", bin(">=", id("a"), lit(-SMT_MUL_LIM)), bin("<=", id("a"), lit(SMT_MUL_LIM))),
        bin("and", bin(">=", id("b"), lit(-SMT_MUL_LIM)), bin("<=", id("b"), lit(SMT_MUL_LIM)))),
]);

const FN_V3_SMT_MIN = fnDef("v3_smt_min", [["a", TInt], ["b", TInt]], TInt, [
    if_(bin("<", id("a"), id("b")), [id("a")], [id("b")]),
]);

const FN_V3_SMT_MAX = fnDef("v3_smt_max", [["a", TInt], ["b", TInt]], TInt, [
    if_(bin(">", id("a"), id("b")), [id("a")], [id("b")]),
]);

const FN_V3_SMT_EMPTY_DOM = fnDef("v3_smt_empty_dom", [], TV3SmtDom, [
    recExpr("V3SmtDom", {
        unsat: lit(false),
        dropped: lit(false),
        diffHas: call("map_set", call("map_new"), lit("@0|@0"), lit(1)),
        diffs: call("map_set", call("map_new"), lit("@0|@0"), lit(0)),
        neqs: call("map_new"),
        vars: call("map_set", call("map_new"), lit("0"), lit("@0")),
        varSeen: call("map_set", call("map_new"), lit("@0"), lit(1)),
        varCnt: lit(1),
        ssa: call("map_new"),
        ssaSeq: lit(0),
        exprDefs: call("map_new"),
        exprSsa: call("map_new"),
        varTypes: call("map_new"),
        bTrue: call("map_new"),
        bFalse: call("map_new"),
        splits: lit(32),
    }),
]);

const FN_V3_SMT_REG_VERTEX = fnDef("v3_smt_reg_vertex", [["dom", TV3SmtDom], ["v", TStr]], TV3SmtDom, [
    if_(call("map_has", acc(id("dom"), "varSeen"), id("v")), [id("dom")], [
        let_("vc", TInt, acc(id("dom"), "varCnt")),
        if_(bin(">=", id("vc"), lit(SMT_MAX_VARS)), [
            updDom("dom", { dropped: lit(true) }),
        ], [
            let_("k", TStr, strCat(id("v"), lit("|"), id("v"))),
            updDom("dom", {
                vars: call("map_set", acc(id("dom"), "vars"), call("intToString", id("vc")), id("v")),
                varSeen: call("map_set", acc(id("dom"), "varSeen"), id("v"), lit(1)),
                varCnt: bin("+", id("vc"), lit(1)),
                diffHas: call("map_set", acc(id("dom"), "diffHas"), id("k"), lit(1)),
                diffs: call("map_set", acc(id("dom"), "diffs"), id("k"), lit(0)),
            }),
        ]),
    ]),
]);

const FN_V3_SMT_FW_INNER = fnDef("v3_smt_fw_inner", [
    ["dom", TV3SmtDom], ["a", TStr], ["wAU", TInt], ["v", TStr], ["c", TInt], ["bi", TInt],
], TV3SmtDom, [
    if_(bin("or", acc(id("dom"), "unsat"), bin(">=", id("bi"), acc(id("dom"), "varCnt"))), [id("dom")], [
        let_("b", TStr, call("map_get", acc(id("dom"), "vars"), call("intToString", id("bi")), lit(""))),
        let_("kvb", TStr, strCat(id("v"), lit("|"), id("b"))),
        if_(un("not", call("map_has", acc(id("dom"), "diffHas"), id("kvb"))), [
            call("v3_smt_fw_inner", id("dom"), id("a"), id("wAU"), id("v"), id("c"), bin("+", id("bi"), lit(1))),
        ], [
            let_("wVB", TInt, call("map_get", acc(id("dom"), "diffs"), id("kvb"), lit(0))),
            if_(un("not", call("v3_smt_add_ok", id("wAU"), id("c"))), [
                call("v3_smt_fw_inner", id("dom"), id("a"), id("wAU"), id("v"), id("c"), bin("+", id("bi"), lit(1))),
            ], [
                let_("s1", TInt, bin("+", id("wAU"), id("c"))),
                if_(un("not", call("v3_smt_add_ok", id("s1"), id("wVB"))), [
                    call("v3_smt_fw_inner", id("dom"), id("a"), id("wAU"), id("v"), id("c"), bin("+", id("bi"), lit(1))),
                ], [
                    let_("w", TInt, bin("+", id("s1"), id("wVB"))),
                    if_(bin("==", id("a"), id("b")), [
                        if_(bin("<", id("w"), lit(0)), [updDom("dom", { unsat: lit(true) })], [
                            call("v3_smt_fw_inner", id("dom"), id("a"), id("wAU"), id("v"), id("c"), bin("+", id("bi"), lit(1))),
                        ]),
                    ], [
                        let_("kab", TStr, strCat(id("a"), lit("|"), id("b"))),
                        let_("hasAB", TBool, call("map_has", acc(id("dom"), "diffHas"), id("kab"))),
                        let_("needUpd", TBool, bin("or", un("not", id("hasAB")), bin("<", id("w"), call("map_get", acc(id("dom"), "diffs"), id("kab"), lit(0))))),
                        if_(un("not", id("needUpd")), [
                            call("v3_smt_fw_inner", id("dom"), id("a"), id("wAU"), id("v"), id("c"), bin("+", id("bi"), lit(1))),
                        ], [
                            let_("kba", TStr, strCat(id("b"), lit("|"), id("a"))),
                            let_("negCyc", TBool, bin("and", call("map_has", acc(id("dom"), "diffHas"), id("kba")), blk(
                                let_("wBA", TInt, call("map_get", acc(id("dom"), "diffs"), id("kba"), lit(0))),
                                bin("and", call("v3_smt_add_ok", id("w"), id("wBA")), bin("<", bin("+", id("w"), id("wBA")), lit(0))),
                            ))),
                            if_(id("negCyc"), [updDom("dom", { unsat: lit(true) })], [
                                let_("d2", TV3SmtDom, updDom("dom", {
                                    diffHas: call("map_set", acc(id("dom"), "diffHas"), id("kab"), lit(1)),
                                    diffs: call("map_set", acc(id("dom"), "diffs"), id("kab"), id("w")),
                                })),
                                call("v3_smt_fw_inner", id("d2"), id("a"), id("wAU"), id("v"), id("c"), bin("+", id("bi"), lit(1))),
                            ]),
                        ]),
                    ]),
                ]),
            ]),
        ]),
    ]),
]);

const FN_V3_SMT_FW_OUTER = fnDef("v3_smt_fw_outer", [
    ["dom", TV3SmtDom], ["u", TStr], ["v", TStr], ["c", TInt], ["ai", TInt],
], TV3SmtDom, [
    if_(bin("or", acc(id("dom"), "unsat"), bin(">=", id("ai"), acc(id("dom"), "varCnt"))), [id("dom")], [
        let_("a", TStr, call("map_get", acc(id("dom"), "vars"), call("intToString", id("ai")), lit(""))),
        let_("kau", TStr, strCat(id("a"), lit("|"), id("u"))),
        let_("d2", TV3SmtDom, if_(call("map_has", acc(id("dom"), "diffHas"), id("kau")), [
            let_("wAU", TInt, call("map_get", acc(id("dom"), "diffs"), id("kau"), lit(0))),
            call("v3_smt_fw_inner", id("dom"), id("a"), id("wAU"), id("v"), id("c"), lit(0)),
        ], [id("dom")])),
        call("v3_smt_fw_outer", id("d2"), id("u"), id("v"), id("c"), bin("+", id("ai"), lit(1))),
    ]),
]);

const FN_V3_SMT_ADD_DIFF_RAW = fnDef("v3_smt_add_diff_raw", [["dom", TV3SmtDom], ["u", TStr], ["v", TStr], ["c", TInt]], TV3SmtDom, [
    if_(acc(id("dom"), "unsat"), [id("dom")], [
        if_(un("not", call("v3_smt_in_lim", id("c"))), [updDom("dom", { dropped: lit(true) })], [
            if_(bin("==", id("u"), id("v")), [
                if_(bin("<", id("c"), lit(0)), [updDom("dom", { unsat: lit(true) })], [id("dom")]),
            ], [
                let_("d1", TV3SmtDom, call("v3_smt_reg_vertex", call("v3_smt_reg_vertex", id("dom"), id("u")), id("v"))),
                if_(bin("or", un("not", call("map_has", acc(id("d1"), "varSeen"), id("u"))), un("not", call("map_has", acc(id("d1"), "varSeen"), id("v")))), [
                    id("d1"),
                ], [
                    let_("kuv", TStr, strCat(id("u"), lit("|"), id("v"))),
                    if_(bin("and", call("map_has", acc(id("d1"), "diffHas"), id("kuv")), bin("<=", call("map_get", acc(id("d1"), "diffs"), id("kuv"), lit(0)), id("c"))), [
                        id("d1"),
                    ], [
                        let_("kvu", TStr, strCat(id("v"), lit("|"), id("u"))),
                        if_(bin("and", call("map_has", acc(id("d1"), "diffHas"), id("kvu")), blk(
                            let_("wVU", TInt, call("map_get", acc(id("d1"), "diffs"), id("kvu"), lit(0))),
                            bin("and", call("v3_smt_add_ok", id("c"), id("wVU")), bin("<", bin("+", id("c"), id("wVU")), lit(0))),
                        )), [
                            updDom("d1", { unsat: lit(true) }),
                        ], [
                            call("v3_smt_fw_outer", id("d1"), id("u"), id("v"), id("c"), lit(0)),
                        ]),
                    ]),
                ]),
            ]),
        ]),
    ]),
]);

const FN_V3_SMT_ENSURE_VAR = fnDef("v3_smt_ensure_var", [["dom", TV3SmtDom], ["v", TStr]], TV3SmtDom, [
    if_(bin("or", acc(id("dom"), "unsat"), call("map_has", acc(id("dom"), "varSeen"), id("v"))), [id("dom")], [
        let_("d1", TV3SmtDom, call("v3_smt_reg_vertex", id("dom"), id("v"))),
        if_(bin("or", call("string_startsWith", id("v"), lit("@alen:")), call("string_startsWith", id("v"), lit("@blen:"))), [
            call("v3_smt_add_diff_raw", id("d1"), lit("@0"), id("v"), lit(0)),
        ], [if_(call("string_startsWith", id("v"), lit("@slen:")), [
            let_("s", TStr, call("substring", id("v"), lit(6), call("string_length", id("v")))),
            let_("sb", TStr, bin("+", lit("@sblen:"), id("s"))),
            let_("d2", TV3SmtDom, call("v3_smt_reg_vertex", id("d1"), id("sb"))),
            let_("d3", TV3SmtDom, call("v3_smt_add_diff_raw", id("d2"), lit("@0"), id("v"), lit(0))),
            let_("d4", TV3SmtDom, call("v3_smt_add_diff_raw", id("d3"), lit("@0"), id("sb"), lit(0))),
            call("v3_smt_add_diff_raw", id("d4"), id("v"), id("sb"), lit(0)),
        ], [if_(call("string_startsWith", id("v"), lit("@sblen:")), [
            let_("s", TStr, call("substring", id("v"), lit(7), call("string_length", id("v")))),
            let_("sl", TStr, bin("+", lit("@slen:"), id("s"))),
            let_("d2", TV3SmtDom, call("v3_smt_reg_vertex", id("d1"), id("sl"))),
            let_("d3", TV3SmtDom, call("v3_smt_add_diff_raw", id("d2"), lit("@0"), id("sl"), lit(0))),
            let_("d4", TV3SmtDom, call("v3_smt_add_diff_raw", id("d3"), lit("@0"), id("v"), lit(0))),
            call("v3_smt_add_diff_raw", id("d4"), id("sl"), id("v"), lit(0)),
        ], [id("d1")])])]),
    ]),
]);

const FN_V3_SMT_TIGHTEN_NEQ = fnDef("v3_smt_tighten_neq", [["dom", TV3SmtDom], ["v", TStr], ["depth", TInt]], TV3SmtDom, [
    if_(bin("or", acc(id("dom"), "unsat"), bin("or", bin("==", id("v"), lit("@0")), bin(">", id("depth"), lit(4)))), [id("dom")], [
        let_("kLo", TStr, bin("+", lit("@0|"), id("v"))),
        let_("hasLo", TBool, call("map_has", acc(id("dom"), "diffHas"), id("kLo"))),
        let_("loVal", TInt, bin("-", lit(0), call("map_get", acc(id("dom"), "diffs"), id("kLo"), lit(0)))),
        let_("d1", TV3SmtDom, if_(bin("and", id("hasLo"), call("map_has", acc(id("dom"), "neqs"), strCat(id("v"), lit("|"), call("intToString", id("loVal"))))), [
            call("v3_smt_tighten_neq", call("v3_smt_add_diff_raw", id("dom"), lit("@0"), id("v"), bin("-", lit(0), bin("+", id("loVal"), lit(1)))), id("v"), bin("+", id("depth"), lit(1))),
        ], [id("dom")])),
        if_(acc(id("d1"), "unsat"), [id("d1")], [
            let_("kHi", TStr, bin("+", id("v"), lit("|@0"))),
            let_("hasHi", TBool, call("map_has", acc(id("d1"), "diffHas"), id("kHi"))),
            let_("hiVal", TInt, call("map_get", acc(id("d1"), "diffs"), id("kHi"), lit(0))),
            if_(bin("and", id("hasHi"), call("map_has", acc(id("d1"), "neqs"), strCat(id("v"), lit("|"), call("intToString", id("hiVal"))))), [
                call("v3_smt_tighten_neq", call("v3_smt_add_diff_raw", id("d1"), id("v"), lit("@0"), bin("-", id("hiVal"), lit(1))), id("v"), bin("+", id("depth"), lit(1))),
            ], [id("d1")]),
        ]),
    ]),
]);

const FN_V3_SMT_ADD_DIFF = fnDef("v3_smt_add_diff", [["dom", TV3SmtDom], ["u", TStr], ["v", TStr], ["c", TInt]], TV3SmtDom, [
    if_(acc(id("dom"), "unsat"), [id("dom")], [
        let_("d0", TV3SmtDom, call("v3_smt_ensure_var", call("v3_smt_ensure_var", id("dom"), id("u")), id("v"))),
        let_("d1", TV3SmtDom, call("v3_smt_add_diff_raw", id("d0"), id("u"), id("v"), id("c"))),
        let_("d2", TV3SmtDom, call("v3_smt_tighten_neq", call("v3_smt_tighten_neq", id("d1"), id("u"), lit(0)), id("v"), lit(0))),
        if_(acc(id("d2"), "unsat"), [id("d2")], [
            // Propagate UTF-8 length invariant: string_length(s) <= string_byte_length(s) <= 4 * string_length(s)
            if_(bin("and", bin("==", id("v"), lit("@0")), bin("and", call("string_startsWith", id("u"), lit("@slen:")), bin("and", bin(">=", id("c"), lit(0)), bin("<=", id("c"), lit(100000000))))), [
                let_("sb", TStr, bin("+", lit("@sblen:"), call("substring", id("u"), lit(6), call("string_length", id("u"))))),
                call("v3_smt_add_diff_raw", id("d2"), id("sb"), lit("@0"), bin("*", id("c"), lit(4))),
            ], [if_(bin("and", bin("==", id("u"), lit("@0")), bin("and", call("string_startsWith", id("v"), lit("@sblen:")), bin("<", id("c"), lit(0)))), [
                let_("sl", TStr, bin("+", lit("@slen:"), call("substring", id("v"), lit(7), call("string_length", id("v"))))),
                let_("loB", TInt, bin("-", lit(0), id("c"))),
                call("v3_smt_add_diff_raw", id("d2"), lit("@0"), id("sl"), bin("-", lit(0), bin("/", bin("+", id("loB"), lit(3)), lit(4)))),
            ], [id("d2")])]),
        ]),
    ]),
]);

const FN_V3_SMT_ADD_NEQ_CONST = fnDef("v3_smt_add_neq_const", [["dom", TV3SmtDom], ["v", TStr], ["c", TInt]], TV3SmtDom, [
    if_(acc(id("dom"), "unsat"), [id("dom")], [
        if_(bin("==", id("v"), lit("@0")), [
            if_(bin("==", id("c"), lit(0)), [updDom("dom", { unsat: lit(true) })], [id("dom")]),
        ], [
            let_("d0", TV3SmtDom, call("v3_smt_ensure_var", id("dom"), id("v"))),
            let_("d1", TV3SmtDom, updDom("d0", {
                neqs: call("map_set", acc(id("d0"), "neqs"), strCat(id("v"), lit("|"), call("intToString", id("c"))), lit(1)),
            })),
            call("v3_smt_tighten_neq", id("d1"), id("v"), lit(0)),
        ]),
    ]),
]);

const FN_V3_SMT_ADD_NEQ_VARS = fnDef("v3_smt_add_neq_vars", [["dom", TV3SmtDom], ["u", TStr], ["v", TStr]], TV3SmtDom, [
    if_(acc(id("dom"), "unsat"), [id("dom")], [
        if_(bin("==", id("u"), id("v")), [updDom("dom", { unsat: lit(true) })], [
            let_("d0", TV3SmtDom, call("v3_smt_ensure_var", call("v3_smt_ensure_var", id("dom"), id("u")), id("v"))),
            let_("d1", TV3SmtDom, updDom("d0", {
                neqs: call("map_set", call("map_set", acc(id("d0"), "neqs"), strCat(id("u"), lit("|@"), id("v")), lit(1)), strCat(id("v"), lit("|@"), id("u")), lit(1)),
            })),
            let_("kuv", TStr, strCat(id("u"), lit("|"), id("v"))),
            let_("kvu", TStr, strCat(id("v"), lit("|"), id("u"))),
            let_("hasUV", TBool, call("map_has", acc(id("d1"), "diffHas"), id("kuv"))),
            let_("hasVU", TBool, call("map_has", acc(id("d1"), "diffHas"), id("kvu"))),
            let_("wUV", TInt, call("map_get", acc(id("d1"), "diffs"), id("kuv"), lit(0))),
            let_("wVU", TInt, call("map_get", acc(id("d1"), "diffs"), id("kvu"), lit(0))),
            if_(bin("and", id("hasUV"), bin("and", id("hasVU"), bin("and", bin("<=", id("wUV"), lit(0)), bin("<=", id("wVU"), lit(0))))), [
                updDom("d1", { unsat: lit(true) }),
            ], [if_(bin("and", id("hasUV"), bin("==", id("wUV"), lit(0))), [
                call("v3_smt_add_diff", id("d1"), id("u"), id("v"), lit(-1)),
            ], [if_(bin("and", id("hasVU"), bin("==", id("wVU"), lit(0))), [
                call("v3_smt_add_diff", id("d1"), id("v"), id("u"), lit(-1)),
            ], [id("d1")])])]),
        ]),
    ]),
]);

const FN_V3_SMT_IV_TOP = fnDef("v3_smt_iv_top", [], TV3SmtIv, [
    recExpr("V3SmtIv", { hasLo: lit(false), lo: lit(0), hasHi: lit(false), hi: lit(0), neqZero: lit(false) }),
]);

const FN_V3_SMT_IV_CONST = fnDef("v3_smt_iv_const", [["c", TInt]], TV3SmtIv, [
    if_(call("v3_smt_in_lim", id("c")), [
        recExpr("V3SmtIv", { hasLo: lit(true), lo: id("c"), hasHi: lit(true), hi: id("c"), neqZero: bin("!=", id("c"), lit(0)) }),
    ], [recExpr("V3SmtIv", { hasLo: lit(false), lo: lit(0), hasHi: lit(false), hi: lit(0), neqZero: bin("!=", id("c"), lit(0)) })]),
]);

const FN_V3_SMT_VAR_IV = fnDef("v3_smt_var_iv", [["dom", TV3SmtDom], ["v", TStr]], TV3SmtIv, [
    let_("kLo", TStr, bin("+", lit("@0|"), id("v"))),
    let_("kHi", TStr, bin("+", id("v"), lit("|@0"))),
    let_("hasLo", TBool, call("map_has", acc(id("dom"), "diffHas"), id("kLo"))),
    let_("lo", TInt, if_(id("hasLo"), [bin("-", lit(0), call("map_get", acc(id("dom"), "diffs"), id("kLo"), lit(0)))], [lit(0)])),
    let_("hasHi", TBool, call("map_has", acc(id("dom"), "diffHas"), id("kHi"))),
    let_("hi", TInt, if_(id("hasHi"), [call("map_get", acc(id("dom"), "diffs"), id("kHi"), lit(0))], [lit(0)])),
    let_("nz", TBool, bin("or",
        bin("and", id("hasLo"), bin(">", id("lo"), lit(0))),
        bin("or", bin("and", id("hasHi"), bin("<", id("hi"), lit(0))), call("map_has", acc(id("dom"), "neqs"), bin("+", id("v"), lit("|0")))))),
    recExpr("V3SmtIv", { hasLo: id("hasLo"), lo: id("lo"), hasHi: id("hasHi"), hi: id("hi"), neqZero: id("nz") }),
]);

const FN_V3_SMT_IV_INTER = fnDef("v3_smt_iv_inter", [["a", TV3SmtIv], ["b", TV3SmtIv]], TV3SmtIv, [
    let_("hLo", TBool, bin("or", acc(id("a"), "hasLo"), acc(id("b"), "hasLo"))),
    let_("lo", TInt, if_(bin("and", acc(id("a"), "hasLo"), acc(id("b"), "hasLo")), [call("v3_smt_max", acc(id("a"), "lo"), acc(id("b"), "lo"))],
        [if_(acc(id("a"), "hasLo"), [acc(id("a"), "lo")], [acc(id("b"), "lo")])])),
    let_("hHi", TBool, bin("or", acc(id("a"), "hasHi"), acc(id("b"), "hasHi"))),
    let_("hi", TInt, if_(bin("and", acc(id("a"), "hasHi"), acc(id("b"), "hasHi")), [call("v3_smt_min", acc(id("a"), "hi"), acc(id("b"), "hi"))],
        [if_(acc(id("a"), "hasHi"), [acc(id("a"), "hi")], [acc(id("b"), "hi")])])),
    let_("nz", TBool, bin("or", bin("or", acc(id("a"), "neqZero"), acc(id("b"), "neqZero")),
        bin("or", bin("and", id("hLo"), bin(">", id("lo"), lit(0))), bin("and", id("hHi"), bin("<", id("hi"), lit(0)))))),
    recExpr("V3SmtIv", { hasLo: id("hLo"), lo: id("lo"), hasHi: id("hHi"), hi: id("hi"), neqZero: id("nz") }),
]);

const FN_V3_SMT_IV_JOIN = fnDef("v3_smt_iv_join", [["a", TV3SmtIv], ["b", TV3SmtIv]], TV3SmtIv, [
    let_("hLo", TBool, bin("and", acc(id("a"), "hasLo"), acc(id("b"), "hasLo"))),
    let_("lo", TInt, if_(id("hLo"), [call("v3_smt_min", acc(id("a"), "lo"), acc(id("b"), "lo"))], [lit(0)])),
    let_("hHi", TBool, bin("and", acc(id("a"), "hasHi"), acc(id("b"), "hasHi"))),
    let_("hi", TInt, if_(id("hHi"), [call("v3_smt_max", acc(id("a"), "hi"), acc(id("b"), "hi"))], [lit(0)])),
    let_("nz", TBool, bin("and", acc(id("a"), "neqZero"), acc(id("b"), "neqZero"))),
    recExpr("V3SmtIv", { hasLo: id("hLo"), lo: id("lo"), hasHi: id("hHi"), hi: id("hi"), neqZero: id("nz") }),
]);

const FN_V3_SMT_IV_NEG = fnDef("v3_smt_iv_neg", [["a", TV3SmtIv]], TV3SmtIv, [
    recExpr("V3SmtIv", {
        hasLo: acc(id("a"), "hasHi"),
        lo: bin("-", lit(0), acc(id("a"), "hi")),
        hasHi: acc(id("a"), "hasLo"),
        hi: bin("-", lit(0), acc(id("a"), "lo")),
        neqZero: acc(id("a"), "neqZero"),
    }),
]);

const FN_V3_SMT_IV_ADD = fnDef("v3_smt_iv_add", [["a", TV3SmtIv], ["b", TV3SmtIv]], TV3SmtIv, [
    let_("hLo", TBool, bin("and", acc(id("a"), "hasLo"), bin("and", acc(id("b"), "hasLo"), call("v3_smt_add_ok", acc(id("a"), "lo"), acc(id("b"), "lo"))))),
    let_("lo", TInt, if_(id("hLo"), [bin("+", acc(id("a"), "lo"), acc(id("b"), "lo"))], [lit(0)])),
    let_("hHi", TBool, bin("and", acc(id("a"), "hasHi"), bin("and", acc(id("b"), "hasHi"), call("v3_smt_add_ok", acc(id("a"), "hi"), acc(id("b"), "hi"))))),
    let_("hi", TInt, if_(id("hHi"), [bin("+", acc(id("a"), "hi"), acc(id("b"), "hi"))], [lit(0)])),
    let_("nz", TBool, bin("or", bin("and", id("hLo"), bin(">", id("lo"), lit(0))), bin("and", id("hHi"), bin("<", id("hi"), lit(0))))),
    recExpr("V3SmtIv", { hasLo: id("hLo"), lo: id("lo"), hasHi: id("hHi"), hi: id("hi"), neqZero: id("nz") }),
]);

const FN_V3_SMT_IV_MUL_CONST = fnDef("v3_smt_iv_mul_const", [["a", TV3SmtIv], ["c", TInt]], TV3SmtIv, [
    if_(bin("==", id("c"), lit(0)), [call("v3_smt_iv_const", lit(0))], [
        if_(bin("==", id("c"), lit(1)), [id("a")], [
            if_(bin("==", id("c"), lit(-1)), [call("v3_smt_iv_neg", id("a"))], [
                if_(bin(">", id("c"), lit(0)), [
                    let_("hLo", TBool, bin("and", acc(id("a"), "hasLo"), call("v3_smt_mul_ok", acc(id("a"), "lo"), id("c")))),
                    let_("lo", TInt, if_(id("hLo"), [bin("*", acc(id("a"), "lo"), id("c"))], [lit(0)])),
                    let_("hHi", TBool, bin("and", acc(id("a"), "hasHi"), call("v3_smt_mul_ok", acc(id("a"), "hi"), id("c")))),
                    let_("hi", TInt, if_(id("hHi"), [bin("*", acc(id("a"), "hi"), id("c"))], [lit(0)])),
                    recExpr("V3SmtIv", { hasLo: id("hLo"), lo: id("lo"), hasHi: id("hHi"), hi: id("hi"), neqZero: acc(id("a"), "neqZero") }),
                ], [
                    let_("hLo", TBool, bin("and", acc(id("a"), "hasHi"), call("v3_smt_mul_ok", acc(id("a"), "hi"), id("c")))),
                    let_("lo", TInt, if_(id("hLo"), [bin("*", acc(id("a"), "hi"), id("c"))], [lit(0)])),
                    let_("hHi", TBool, bin("and", acc(id("a"), "hasLo"), call("v3_smt_mul_ok", acc(id("a"), "lo"), id("c")))),
                    let_("hi", TInt, if_(id("hHi"), [bin("*", acc(id("a"), "lo"), id("c"))], [lit(0)])),
                    recExpr("V3SmtIv", { hasLo: id("hLo"), lo: id("lo"), hasHi: id("hHi"), hi: id("hi"), neqZero: acc(id("a"), "neqZero") }),
                ]),
            ]),
        ]),
    ]),
]);

const FN_V3_SMT_IV_MUL = fnDef("v3_smt_iv_mul", [["a", TV3SmtIv], ["b", TV3SmtIv]], TV3SmtIv, [
    let_("aConst", TBool, bin("and", acc(id("a"), "hasLo"), bin("and", acc(id("a"), "hasHi"), bin("==", acc(id("a"), "lo"), acc(id("a"), "hi"))))),
    let_("bConst", TBool, bin("and", acc(id("b"), "hasLo"), bin("and", acc(id("b"), "hasHi"), bin("==", acc(id("b"), "lo"), acc(id("b"), "hi"))))),
    if_(id("aConst"), [call("v3_smt_iv_mul_const", id("b"), acc(id("a"), "lo"))], [
        if_(id("bConst"), [call("v3_smt_iv_mul_const", id("a"), acc(id("b"), "lo"))], [
            if_(bin("and", bin("and", acc(id("a"), "hasLo"), acc(id("a"), "hasHi")), bin("and", acc(id("b"), "hasLo"), acc(id("b"), "hasHi"))), [
                if_(bin("and", bin("and", call("v3_smt_mul_ok", acc(id("a"), "lo"), acc(id("b"), "lo")), call("v3_smt_mul_ok", acc(id("a"), "lo"), acc(id("b"), "hi"))),
                    bin("and", call("v3_smt_mul_ok", acc(id("a"), "hi"), acc(id("b"), "lo")), call("v3_smt_mul_ok", acc(id("a"), "hi"), acc(id("b"), "hi")))), [
                    let_("p1", TInt, bin("*", acc(id("a"), "lo"), acc(id("b"), "lo"))),
                    let_("p2", TInt, bin("*", acc(id("a"), "lo"), acc(id("b"), "hi"))),
                    let_("p3", TInt, bin("*", acc(id("a"), "hi"), acc(id("b"), "lo"))),
                    let_("p4", TInt, bin("*", acc(id("a"), "hi"), acc(id("b"), "hi"))),
                    let_("lo", TInt, call("v3_smt_min", call("v3_smt_min", id("p1"), id("p2")), call("v3_smt_min", id("p3"), id("p4")))),
                    let_("hi", TInt, call("v3_smt_max", call("v3_smt_max", id("p1"), id("p2")), call("v3_smt_max", id("p3"), id("p4")))),
                    recExpr("V3SmtIv", { hasLo: lit(true), lo: id("lo"), hasHi: lit(true), hi: id("hi"), neqZero: bin("and", acc(id("a"), "neqZero"), acc(id("b"), "neqZero")) }),
                ], [recExpr("V3SmtIv", { hasLo: lit(false), lo: lit(0), hasHi: lit(false), hi: lit(0), neqZero: bin("and", acc(id("a"), "neqZero"), acc(id("b"), "neqZero")) })]),
            ], [
                // Sign-only sound bounds for half-bounded products
                if_(bin("and", bin("and", acc(id("a"), "hasLo"), bin(">=", acc(id("a"), "lo"), lit(0))), bin("and", acc(id("b"), "hasLo"), bin(">=", acc(id("b"), "lo"), lit(0)))), [
                    let_("lo0", TInt, if_(call("v3_smt_mul_ok", acc(id("a"), "lo"), acc(id("b"), "lo")), [bin("*", acc(id("a"), "lo"), acc(id("b"), "lo"))], [lit(0)])),
                    recExpr("V3SmtIv", { hasLo: lit(true), lo: id("lo0"), hasHi: lit(false), hi: lit(0), neqZero: bin("and", acc(id("a"), "neqZero"), acc(id("b"), "neqZero")) }),
                ], [recExpr("V3SmtIv", { hasLo: lit(false), lo: lit(0), hasHi: lit(false), hi: lit(0), neqZero: bin("and", acc(id("a"), "neqZero"), acc(id("b"), "neqZero")) })]),
            ]),
        ]),
    ]),
]);

const FN_V3_SMT_IS_INT_TYPE = fnDef("v3_smt_is_int_type", [["t", TStr]], TBool, [
    bin("or", bin("==", id("t"), lit("Int")), bin("==", id("t"), lit(""))),
]);

const FN_V3_SMT_IS_NONINT_EXPR = fnDef("v3_smt_is_nonint_expr", [["e", TInt], ["dom", TV3SmtDom]], TBool, [
    let_("k", TStr, call("json_field_str", id("e"), lit("kind"))),
    match_(
        id("k"),
        arm(litPat("literal"), blk(
            let_("tf", TInt, call("json_field", id("e"), lit("type"))),
            if_(bin(">=", id("tf"), lit(0)), [
                let_("tk", TStr, call("json_field_str", id("tf"), lit("kind"))),
                let_("tn", TStr, call("json_field_str", id("tf"), lit("name"))),
                bin("and", bin("==", id("tk"), lit("basic")), bin("!=", id("tn"), lit("Int"))),
            ], [
                let_("v", TInt, call("json_field", id("e"), lit("value"))),
                bin("or", bin("!=", call("json_kind", id("v")), lit("number")), un("not", call("json_is_int", id("v")))),
            ]),
        )),
        arm(litPat("ident"), blk(
            let_("sv", TStr, call("map_get", acc(id("dom"), "ssa"), call("json_field_str", id("e"), lit("name")), call("json_field_str", id("e"), lit("name")))),
            let_("vt", TStr, call("map_get", acc(id("dom"), "varTypes"), id("sv"), lit(""))),
            un("not", call("v3_smt_is_int_type", id("vt"))),
        )),
        arm(litPat("unop"), call("v3_smt_is_nonint_expr", call("json_field", id("e"), lit("operand")), id("dom"))),
        arm(litPat("binop"), bin("or",
            call("v3_smt_is_nonint_expr", call("json_field", id("e"), lit("left")), id("dom")),
            call("v3_smt_is_nonint_expr", call("json_field", id("e"), lit("right")), id("dom")))),
        arm(litPat("call"), blk(
            let_("fnN", TInt, call("json_field", id("e"), lit("fn"))),
            if_(bin("==", call("json_field_str", id("fnN"), lit("kind")), lit("ident")), [
                let_("cn", TStr, call("json_field_str", id("fnN"), lit("name"))),
                if_(bin("or", bin("==", id("cn"), lit("array_length")), bin("or", bin("==", id("cn"), lit("bytes_length")),
                    bin("or", bin("==", id("cn"), lit("string_length")), bin("or", bin("==", id("cn"), lit("string_byte_length")),
                        bin("or", bin("==", id("cn"), lit("string_byte_at")), bin("or", bin("==", id("cn"), lit("bytes_byte_at")),
                            bin("or", bin("==", id("cn"), lit("abs")), bin("or", bin("==", id("cn"), lit("min")), bin("==", id("cn"), lit("max")))))))))),
                    [lit(false)], [lit(false)]),
            ], [lit(true)]),
        )),
        arm(wildPat(), lit(false)),
    ),
]);

const FN_V3_SMT_TO_AFF = fnDef("v3_smt_to_aff", [["e", TInt], ["dom", TV3SmtDom], ["depth", TInt]], TV3SmtAff, [
    if_(bin(">", id("depth"), lit(8)), [recExpr("V3SmtAff", { ok: lit(false), vname: lit(""), off: lit(0) })], [
        let_("k", TStr, call("json_field_str", id("e"), lit("kind"))),
        match_(
            id("k"),
            arm(litPat("literal"), blk(
                if_(call("v3_smt_is_nonint_expr", id("e"), id("dom")), [
                    recExpr("V3SmtAff", { ok: lit(false), vname: lit(""), off: lit(0) }),
                ], [
                    let_("iv", TInt, call("json_int", call("json_field", id("e"), lit("value")))),
                    if_(call("v3_smt_in_lim", id("iv")), [
                        recExpr("V3SmtAff", { ok: lit(true), vname: lit("@0"), off: id("iv") }),
                    ], [recExpr("V3SmtAff", { ok: lit(false), vname: lit(""), off: lit(0) })]),
                ]),
            )),
            arm(litPat("ident"), blk(
                let_("nm", TStr, call("json_field_str", id("e"), lit("name"))),
                let_("sv", TStr, call("map_get", acc(id("dom"), "ssa"), id("nm"), id("nm"))),
                let_("vt", TStr, call("map_get", acc(id("dom"), "varTypes"), id("sv"), lit(""))),
                if_(un("not", call("v3_smt_is_int_type", id("vt"))), [
                    recExpr("V3SmtAff", { ok: lit(false), vname: lit(""), off: lit(0) }),
                ], [recExpr("V3SmtAff", { ok: lit(true), vname: id("sv"), off: lit(0) })]),
            )),
            arm(litPat("unop"), blk(
                if_(bin("==", call("json_field_str", id("e"), lit("op")), lit("-")), [
                    let_("a", TV3SmtAff, call("v3_smt_to_aff", call("json_field", id("e"), lit("operand")), id("dom"), bin("+", id("depth"), lit(1)))),
                    if_(bin("and", acc(id("a"), "ok"), bin("==", acc(id("a"), "vname"), lit("@0"))), [
                        recExpr("V3SmtAff", { ok: lit(true), vname: lit("@0"), off: bin("-", lit(0), acc(id("a"), "off")) }),
                    ], [recExpr("V3SmtAff", { ok: lit(false), vname: lit(""), off: lit(0) })]),
                ], [recExpr("V3SmtAff", { ok: lit(false), vname: lit(""), off: lit(0) })]),
            )),
            arm(litPat("binop"), blk(
                let_("op", TStr, call("json_field_str", id("e"), lit("op"))),
                let_("l", TV3SmtAff, call("v3_smt_to_aff", call("json_field", id("e"), lit("left")), id("dom"), bin("+", id("depth"), lit(1)))),
                let_("r", TV3SmtAff, call("v3_smt_to_aff", call("json_field", id("e"), lit("right")), id("dom"), bin("+", id("depth"), lit(1)))),
                if_(bin("and", acc(id("l"), "ok"), acc(id("r"), "ok")), [
                    if_(bin("==", id("op"), lit("+")), [
                        if_(bin("==", acc(id("l"), "vname"), lit("@0")), [
                            if_(call("v3_smt_add_ok", acc(id("l"), "off"), acc(id("r"), "off")),
                                [recExpr("V3SmtAff", { ok: lit(true), vname: acc(id("r"), "vname"), off: bin("+", acc(id("l"), "off"), acc(id("r"), "off")) })],
                                [recExpr("V3SmtAff", { ok: lit(false), vname: lit(""), off: lit(0) })]),
                        ], [if_(bin("==", acc(id("r"), "vname"), lit("@0")), [
                            if_(call("v3_smt_add_ok", acc(id("l"), "off"), acc(id("r"), "off")),
                                [recExpr("V3SmtAff", { ok: lit(true), vname: acc(id("l"), "vname"), off: bin("+", acc(id("l"), "off"), acc(id("r"), "off")) })],
                                [recExpr("V3SmtAff", { ok: lit(false), vname: lit(""), off: lit(0) })]),
                        ], [recExpr("V3SmtAff", { ok: lit(false), vname: lit(""), off: lit(0) })])]),
                    ], [if_(bin("==", id("op"), lit("-")), [
                        if_(bin("==", acc(id("r"), "vname"), lit("@0")), [
                            if_(call("v3_smt_add_ok", acc(id("l"), "off"), bin("-", lit(0), acc(id("r"), "off"))),
                                [recExpr("V3SmtAff", { ok: lit(true), vname: acc(id("l"), "vname"), off: bin("-", acc(id("l"), "off"), acc(id("r"), "off")) })],
                                [recExpr("V3SmtAff", { ok: lit(false), vname: lit(""), off: lit(0) })]),
                        ], [if_(bin("==", acc(id("l"), "vname"), acc(id("r"), "vname")), [
                            if_(call("v3_smt_add_ok", acc(id("l"), "off"), bin("-", lit(0), acc(id("r"), "off"))),
                                [recExpr("V3SmtAff", { ok: lit(true), vname: lit("@0"), off: bin("-", acc(id("l"), "off"), acc(id("r"), "off")) })],
                                [recExpr("V3SmtAff", { ok: lit(false), vname: lit(""), off: lit(0) })]),
                        ], [recExpr("V3SmtAff", { ok: lit(false), vname: lit(""), off: lit(0) })])]),
                    ], [if_(bin("==", id("op"), lit("*")), [
                        if_(bin("and", bin("==", acc(id("l"), "vname"), lit("@0")), bin("==", acc(id("r"), "vname"), lit("@0"))), [
                            if_(call("v3_smt_mul_ok", acc(id("l"), "off"), acc(id("r"), "off")),
                                [recExpr("V3SmtAff", { ok: lit(true), vname: lit("@0"), off: bin("*", acc(id("l"), "off"), acc(id("r"), "off")) })],
                                [recExpr("V3SmtAff", { ok: lit(false), vname: lit(""), off: lit(0) })]),
                        ], [if_(bin("and", bin("==", acc(id("l"), "vname"), lit("@0")), bin("==", acc(id("l"), "off"), lit(1))), [id("r")], [
                            if_(bin("and", bin("==", acc(id("r"), "vname"), lit("@0")), bin("==", acc(id("r"), "off"), lit(1))), [id("l")], [
                                recExpr("V3SmtAff", { ok: lit(false), vname: lit(""), off: lit(0) }),
                            ]),
                        ])]),
                    ], [recExpr("V3SmtAff", { ok: lit(false), vname: lit(""), off: lit(0) })])])]),
                ], [recExpr("V3SmtAff", { ok: lit(false), vname: lit(""), off: lit(0) })]),
            )),
            arm(litPat("call"), blk(
                let_("fnN", TInt, call("json_field", id("e"), lit("fn"))),
                let_("args", TInt, call("json_field", id("e"), lit("args"))),
                if_(bin("and", bin("==", call("json_field_str", id("fnN"), lit("kind")), lit("ident")), bin("==", call("json_len", id("args")), lit(1))), [
                    let_("cn", TStr, call("json_field_str", id("fnN"), lit("name"))),
                    let_("a0", TInt, call("json_at", id("args"), lit(0))),
                    let_("a0k", TStr, call("json_field_str", id("a0"), lit("kind"))),
                    if_(bin("==", id("cn"), lit("array_length")), [
                        if_(bin("==", id("a0k"), lit("ident")), [
                            let_("sv", TStr, call("map_get", acc(id("dom"), "ssa"), call("json_field_str", id("a0"), lit("name")), call("json_field_str", id("a0"), lit("name")))),
                            recExpr("V3SmtAff", { ok: lit(true), vname: bin("+", lit("@alen:"), id("sv")), off: lit(0) }),
                        ], [if_(bin("==", id("a0k"), lit("array")), [
                            recExpr("V3SmtAff", { ok: lit(true), vname: lit("@0"), off: call("json_len", call("json_field", id("a0"), lit("elements"))) }),
                        ], [recExpr("V3SmtAff", { ok: lit(false), vname: lit(""), off: lit(0) })])]),
                    ], [if_(bin("==", id("cn"), lit("bytes_length")), [
                        if_(bin("==", id("a0k"), lit("ident")), [
                            let_("sv", TStr, call("map_get", acc(id("dom"), "ssa"), call("json_field_str", id("a0"), lit("name")), call("json_field_str", id("a0"), lit("name")))),
                            recExpr("V3SmtAff", { ok: lit(true), vname: bin("+", lit("@blen:"), id("sv")), off: lit(0) }),
                        ], [recExpr("V3SmtAff", { ok: lit(false), vname: lit(""), off: lit(0) })]),
                    ], [if_(bin("==", id("cn"), lit("string_length")), [
                        if_(bin("==", id("a0k"), lit("ident")), [
                            let_("sv", TStr, call("map_get", acc(id("dom"), "ssa"), call("json_field_str", id("a0"), lit("name")), call("json_field_str", id("a0"), lit("name")))),
                            recExpr("V3SmtAff", { ok: lit(true), vname: bin("+", lit("@slen:"), id("sv")), off: lit(0) }),
                        ], [if_(bin("and", bin("==", id("a0k"), lit("literal")), bin("==", call("json_kind", call("json_field", id("a0"), lit("value"))), lit("string"))), [
                            recExpr("V3SmtAff", { ok: lit(true), vname: lit("@0"), off: call("string_length", call("json_str", call("json_field", id("a0"), lit("value")))) }),
                        ], [recExpr("V3SmtAff", { ok: lit(false), vname: lit(""), off: lit(0) })])]),
                    ], [if_(bin("==", id("cn"), lit("string_byte_length")), [
                        if_(bin("==", id("a0k"), lit("ident")), [
                            let_("sv", TStr, call("map_get", acc(id("dom"), "ssa"), call("json_field_str", id("a0"), lit("name")), call("json_field_str", id("a0"), lit("name")))),
                            recExpr("V3SmtAff", { ok: lit(true), vname: bin("+", lit("@sblen:"), id("sv")), off: lit(0) }),
                        ], [if_(bin("and", bin("==", id("a0k"), lit("literal")), bin("==", call("json_kind", call("json_field", id("a0"), lit("value"))), lit("string"))), [
                            recExpr("V3SmtAff", { ok: lit(true), vname: lit("@0"), off: call("string_byte_length", call("json_str", call("json_field", id("a0"), lit("value")))) }),
                        ], [recExpr("V3SmtAff", { ok: lit(false), vname: lit(""), off: lit(0) })])]),
                    ], [recExpr("V3SmtAff", { ok: lit(false), vname: lit(""), off: lit(0) })])])])]),
                ], [recExpr("V3SmtAff", { ok: lit(false), vname: lit(""), off: lit(0) })]),
            )),
            arm(wildPat(), recExpr("V3SmtAff", { ok: lit(false), vname: lit(""), off: lit(0) })),
        ),
    ]),
]);

const FN_V3_SMT_EVAL_IV = fnDef("v3_smt_eval_iv", [["e", TInt], ["dom", TV3SmtDom], ["depth", TInt]], TV3SmtIv, [
    if_(bin(">", id("depth"), lit(12)), [call("v3_smt_iv_top")], [
        let_("k", TStr, call("json_field_str", id("e"), lit("kind"))),
        match_(
            id("k"),
            arm(litPat("literal"), blk(
                if_(call("v3_smt_is_nonint_expr", id("e"), id("dom")), [call("v3_smt_iv_top")], [
                    call("v3_smt_iv_const", call("json_int", call("json_field", id("e"), lit("value")))),
                ]),
            )),
            arm(litPat("ident"), blk(
                let_("nm", TStr, call("json_field_str", id("e"), lit("name"))),
                let_("sv", TStr, call("map_get", acc(id("dom"), "ssa"), id("nm"), id("nm"))),
                let_("vt", TStr, call("map_get", acc(id("dom"), "varTypes"), id("sv"), lit(""))),
                if_(un("not", call("v3_smt_is_int_type", id("vt"))), [call("v3_smt_iv_top")], [
                    let_("iv0", TV3SmtIv, call("v3_smt_var_iv", id("dom"), id("sv"))),
                    if_(call("map_has", acc(id("dom"), "exprDefs"), id("sv")), [
                        let_("defE", TInt, call("map_get", acc(id("dom"), "exprDefs"), id("sv"), lit(-1))),
                        let_("defSsa", TInt, call("map_get", acc(id("dom"), "exprSsa"), id("sv"), acc(id("dom"), "ssa"))),
                        let_("domDef", TV3SmtDom, updDom("dom", { ssa: id("defSsa") })),
                        call("v3_smt_iv_inter", id("iv0"), call("v3_smt_eval_iv", id("defE"), id("domDef"), bin("+", id("depth"), lit(1)))),
                    ], [id("iv0")]),
                ]),
            )),
            arm(litPat("unop"), blk(
                if_(bin("==", call("json_field_str", id("e"), lit("op")), lit("-")), [
                    call("v3_smt_iv_neg", call("v3_smt_eval_iv", call("json_field", id("e"), lit("operand")), id("dom"), bin("+", id("depth"), lit(1)))),
                ], [call("v3_smt_iv_top")]),
            )),
            arm(litPat("binop"), blk(
                let_("op", TStr, call("json_field_str", id("e"), lit("op"))),
                let_("lN", TInt, call("json_field", id("e"), lit("left"))),
                let_("rN", TInt, call("json_field", id("e"), lit("right"))),
                let_("a", TV3SmtIv, call("v3_smt_eval_iv", id("lN"), id("dom"), bin("+", id("depth"), lit(1)))),
                let_("b", TV3SmtIv, call("v3_smt_eval_iv", id("rN"), id("dom"), bin("+", id("depth"), lit(1)))),
                match_(
                    id("op"),
                    arm(litPat("+"), call("v3_smt_iv_add", id("a"), id("b"))),
                    arm(litPat("-"), call("v3_smt_iv_add", id("a"), call("v3_smt_iv_neg", id("b")))),
                    arm(litPat("*"), blk(
                        let_("sameId", TBool, bin("and", bin("==", call("json_field_str", id("lN"), lit("kind")), lit("ident")),
                            bin("and", bin("==", call("json_field_str", id("rN"), lit("kind")), lit("ident")),
                                bin("==", call("json_field_str", id("lN"), lit("name")), call("json_field_str", id("rN"), lit("name")))))),
                        let_("p", TV3SmtIv, call("v3_smt_iv_mul", id("a"), id("b"))),
                        if_(id("sameId"), [
                            call("v3_smt_iv_inter", id("p"), recExpr("V3SmtIv", { hasLo: lit(true), lo: lit(0), hasHi: lit(false), hi: lit(0), neqZero: acc(id("a"), "neqZero") })),
                        ], [id("p")]),
                    )),
                    arm(litPat("/"), blk(
                        let_("bConst", TBool, bin("and", acc(id("b"), "hasLo"), bin("and", acc(id("b"), "hasHi"), bin("==", acc(id("b"), "lo"), acc(id("b"), "hi"))))),
                        if_(bin("and", id("bConst"), bin("!=", acc(id("b"), "lo"), lit(0))), [
                            let_("c", TInt, acc(id("b"), "lo")),
                            if_(bin(">", id("c"), lit(0)), [
                                recExpr("V3SmtIv", {
                                    hasLo: acc(id("a"), "hasLo"), lo: if_(acc(id("a"), "hasLo"), [bin("/", acc(id("a"), "lo"), id("c"))], [lit(0)]),
                                    hasHi: acc(id("a"), "hasHi"), hi: if_(acc(id("a"), "hasHi"), [bin("/", acc(id("a"), "hi"), id("c"))], [lit(0)]),
                                    neqZero: lit(false),
                                }),
                            ], [
                                recExpr("V3SmtIv", {
                                    hasLo: acc(id("a"), "hasHi"), lo: if_(acc(id("a"), "hasHi"), [bin("/", acc(id("a"), "hi"), id("c"))], [lit(0)]),
                                    hasHi: acc(id("a"), "hasLo"), hi: if_(acc(id("a"), "hasLo"), [bin("/", acc(id("a"), "lo"), id("c"))], [lit(0)]),
                                    neqZero: lit(false),
                                }),
                            ]),
                        ], [if_(bin("and", acc(id("b"), "hasLo"), bin(">=", acc(id("b"), "lo"), lit(1))), [
                            if_(bin("and", acc(id("a"), "hasLo"), bin(">=", acc(id("a"), "lo"), lit(0))), [
                                recExpr("V3SmtIv", { hasLo: lit(true), lo: lit(0), hasHi: acc(id("a"), "hasHi"), hi: acc(id("a"), "hi"), neqZero: lit(false) }),
                            ], [if_(bin("and", acc(id("a"), "hasHi"), bin("<=", acc(id("a"), "hi"), lit(0))), [
                                recExpr("V3SmtIv", { hasLo: acc(id("a"), "hasLo"), lo: acc(id("a"), "lo"), hasHi: lit(true), hi: lit(0), neqZero: lit(false) }),
                            ], [call("v3_smt_iv_top")])]),
                        ], [call("v3_smt_iv_top")])]),
                    )),
                    arm(litPat("%"), blk(
                        let_("bConst", TBool, bin("and", acc(id("b"), "hasLo"), bin("and", acc(id("b"), "hasHi"), bin("==", acc(id("b"), "lo"), acc(id("b"), "hi"))))),
                        if_(bin("and", id("bConst"), bin("!=", acc(id("b"), "lo"), lit(0))), [
                            let_("m", TInt, bin("-", call("abs", acc(id("b"), "lo")), lit(1))),
                            if_(bin("and", acc(id("a"), "hasLo"), bin(">=", acc(id("a"), "lo"), lit(0))), [
                                let_("hi", TInt, if_(acc(id("a"), "hasHi"), [call("v3_smt_min", acc(id("a"), "hi"), id("m"))], [id("m")])),
                                recExpr("V3SmtIv", { hasLo: lit(true), lo: lit(0), hasHi: lit(true), hi: id("hi"), neqZero: lit(false) }),
                            ], [if_(bin("and", acc(id("a"), "hasHi"), bin("<=", acc(id("a"), "hi"), lit(0))), [
                                let_("lo", TInt, if_(acc(id("a"), "hasLo"), [call("v3_smt_max", acc(id("a"), "lo"), bin("-", lit(0), id("m")))], [bin("-", lit(0), id("m"))])),
                                recExpr("V3SmtIv", { hasLo: lit(true), lo: id("lo"), hasHi: lit(true), hi: lit(0), neqZero: lit(false) }),
                            ], [recExpr("V3SmtIv", { hasLo: lit(true), lo: bin("-", lit(0), id("m")), hasHi: lit(true), hi: id("m"), neqZero: lit(false) })])]),
                        ], [if_(bin("and", bin("and", acc(id("b"), "hasLo"), bin(">=", acc(id("b"), "lo"), lit(1))), bin("and", acc(id("a"), "hasLo"), bin(">=", acc(id("a"), "lo"), lit(0)))), [
                            let_("hHi", TBool, acc(id("b"), "hasHi")),
                            let_("hi", TInt, if_(id("hHi"), [bin("-", acc(id("b"), "hi"), lit(1))], [lit(0)])),
                            recExpr("V3SmtIv", { hasLo: lit(true), lo: lit(0), hasHi: id("hHi"), hi: id("hi"), neqZero: lit(false) }),
                        ], [call("v3_smt_iv_top")])]),
                    )),
                    arm(wildPat(), call("v3_smt_iv_top")),
                ),
            )),
            arm(litPat("call"), blk(
                let_("fnN", TInt, call("json_field", id("e"), lit("fn"))),
                let_("args", TInt, call("json_field", id("e"), lit("args"))),
                let_("alen", TInt, call("json_len", id("args"))),
                if_(bin("==", call("json_field_str", id("fnN"), lit("kind")), lit("ident")), [
                    let_("cn", TStr, call("json_field_str", id("fnN"), lit("name"))),
                    if_(bin("or", bin("==", id("cn"), lit("array_length")), bin("or", bin("==", id("cn"), lit("bytes_length")),
                        bin("or", bin("==", id("cn"), lit("string_length")), bin("==", id("cn"), lit("string_byte_length"))))), [
                        let_("af", TV3SmtAff, call("v3_smt_to_aff", id("e"), id("dom"), bin("+", id("depth"), lit(1)))),
                        if_(acc(id("af"), "ok"), [
                            if_(bin("==", acc(id("af"), "vname"), lit("@0")), [call("v3_smt_iv_const", acc(id("af"), "off"))], [
                                let_("ivV", TV3SmtIv, call("v3_smt_var_iv", id("dom"), acc(id("af"), "vname"))),
                                call("v3_smt_iv_inter", id("ivV"), recExpr("V3SmtIv", { hasLo: lit(true), lo: lit(0), hasHi: lit(false), hi: lit(0), neqZero: lit(false) })),
                            ]),
                        ], [recExpr("V3SmtIv", { hasLo: lit(true), lo: lit(0), hasHi: lit(false), hi: lit(0), neqZero: lit(false) })]),
                    ], [if_(bin("or", bin("==", id("cn"), lit("string_byte_at")), bin("==", id("cn"), lit("bytes_byte_at"))), [
                        recExpr("V3SmtIv", { hasLo: lit(true), lo: lit(0), hasHi: lit(true), hi: lit(255), neqZero: lit(false) }),
                    ], [if_(bin("and", bin("==", id("cn"), lit("abs")), bin("==", id("alen"), lit(1))), [
                        let_("ivA", TV3SmtIv, call("v3_smt_eval_iv", call("json_at", id("args"), lit(0)), id("dom"), bin("+", id("depth"), lit(1)))),
                        if_(bin("and", acc(id("ivA"), "hasLo"), bin(">=", acc(id("ivA"), "lo"), lit(0))), [id("ivA")], [
                            if_(bin("and", acc(id("ivA"), "hasHi"), bin("<=", acc(id("ivA"), "hi"), lit(0))), [call("v3_smt_iv_neg", id("ivA"))], [
                                let_("hHi", TBool, bin("and", acc(id("ivA"), "hasLo"), acc(id("ivA"), "hasHi"))),
                                let_("hi", TInt, if_(id("hHi"), [call("v3_smt_max", bin("-", lit(0), acc(id("ivA"), "lo")), acc(id("ivA"), "hi"))], [lit(0)])),
                                recExpr("V3SmtIv", { hasLo: lit(true), lo: lit(0), hasHi: id("hHi"), hi: id("hi"), neqZero: acc(id("ivA"), "neqZero") }),
                            ]),
                        ]),
                    ], [if_(bin("and", bin("==", id("cn"), lit("min")), bin("==", id("alen"), lit(2))), [
                        let_("a", TV3SmtIv, call("v3_smt_eval_iv", call("json_at", id("args"), lit(0)), id("dom"), bin("+", id("depth"), lit(1)))),
                        let_("b", TV3SmtIv, call("v3_smt_eval_iv", call("json_at", id("args"), lit(1)), id("dom"), bin("+", id("depth"), lit(1)))),
                        let_("hLo", TBool, bin("and", acc(id("a"), "hasLo"), acc(id("b"), "hasLo"))),
                        let_("lo", TInt, if_(id("hLo"), [call("v3_smt_min", acc(id("a"), "lo"), acc(id("b"), "lo"))], [lit(0)])),
                        let_("hHi", TBool, bin("or", acc(id("a"), "hasHi"), acc(id("b"), "hasHi"))),
                        let_("hi", TInt, if_(bin("and", acc(id("a"), "hasHi"), acc(id("b"), "hasHi")), [call("v3_smt_min", acc(id("a"), "hi"), acc(id("b"), "hi"))],
                            [if_(acc(id("a"), "hasHi"), [acc(id("a"), "hi")], [acc(id("b"), "hi")])])),
                        recExpr("V3SmtIv", { hasLo: id("hLo"), lo: id("lo"), hasHi: id("hHi"), hi: id("hi"), neqZero: lit(false) }),
                    ], [if_(bin("and", bin("==", id("cn"), lit("max")), bin("==", id("alen"), lit(2))), [
                        let_("a", TV3SmtIv, call("v3_smt_eval_iv", call("json_at", id("args"), lit(0)), id("dom"), bin("+", id("depth"), lit(1)))),
                        let_("b", TV3SmtIv, call("v3_smt_eval_iv", call("json_at", id("args"), lit(1)), id("dom"), bin("+", id("depth"), lit(1)))),
                        let_("hLo", TBool, bin("or", acc(id("a"), "hasLo"), acc(id("b"), "hasLo"))),
                        let_("lo", TInt, if_(bin("and", acc(id("a"), "hasLo"), acc(id("b"), "hasLo")), [call("v3_smt_max", acc(id("a"), "lo"), acc(id("b"), "lo"))],
                            [if_(acc(id("a"), "hasLo"), [acc(id("a"), "lo")], [acc(id("b"), "lo")])])),
                        let_("hHi", TBool, bin("and", acc(id("a"), "hasHi"), acc(id("b"), "hasHi"))),
                        let_("hi", TInt, if_(id("hHi"), [call("v3_smt_max", acc(id("a"), "hi"), acc(id("b"), "hi"))], [lit(0)])),
                        recExpr("V3SmtIv", { hasLo: id("hLo"), lo: id("lo"), hasHi: id("hHi"), hi: id("hi"), neqZero: lit(false) }),
                    ], [call("v3_smt_iv_top")])])])])]),
                ], [call("v3_smt_iv_top")]),
            )),
            arm(litPat("if"), blk(
                let_("cN", TInt, call("json_field", id("e"), lit("condition"))),
                let_("th", TInt, call("json_field", id("e"), lit("then"))),
                let_("el", TInt, call("json_field", id("e"), lit("else"))),
                let_("thLen", TInt, call("json_len", id("th"))),
                let_("elLen", TInt, if_(bin(">=", id("el"), lit(0)), [call("json_len", id("el"))], [lit(0)])),
                if_(bin("and", bin("==", id("thLen"), lit(1)), bin("==", id("elLen"), lit(1))), [
                    let_("dT", TV3SmtDom, call("v3_smt_assume", id("dom"), id("cN"), lit(false), lit(0))),
                    let_("dE", TV3SmtDom, call("v3_smt_assume", id("dom"), id("cN"), lit(true), lit(0))),
                    if_(acc(id("dT"), "unsat"), [call("v3_smt_eval_iv", call("json_at", id("el"), lit(0)), id("dE"), bin("+", id("depth"), lit(1)))], [
                        if_(acc(id("dE"), "unsat"), [call("v3_smt_eval_iv", call("json_at", id("th"), lit(0)), id("dT"), bin("+", id("depth"), lit(1)))], [
                            call("v3_smt_iv_join",
                                call("v3_smt_eval_iv", call("json_at", id("th"), lit(0)), id("dT"), bin("+", id("depth"), lit(1))),
                                call("v3_smt_eval_iv", call("json_at", id("el"), lit(0)), id("dE"), bin("+", id("depth"), lit(1)))),
                        ]),
                    ]),
                ], [call("v3_smt_iv_top")]),
            )),
            arm(litPat("block"), blk(
                let_("bd", TInt, call("json_field", id("e"), lit("body"))),
                let_("blen", TInt, call("json_len", id("bd"))),
                if_(bin("==", id("blen"), lit(1)), [call("v3_smt_eval_iv", call("json_at", id("bd"), lit(0)), id("dom"), bin("+", id("depth"), lit(1)))], [call("v3_smt_iv_top")]),
            )),
            arm(wildPat(), call("v3_smt_iv_top")),
        ),
    ]),
]);

const FN_V3_SMT_FLIP_OP = fnDef("v3_smt_flip_op", [["op", TStr]], TStr, [
    match_(
        id("op"),
        arm(litPat("<"), lit(">=")),
        arm(litPat("<="), lit(">")),
        arm(litPat(">"), lit("<=")),
        arm(litPat(">="), lit("<")),
        arm(litPat("=="), lit("!=")),
        arm(litPat("!="), lit("==")),
        arm(wildPat(), id("op")),
    ),
]);

const FN_V3_SMT_REV_OP = fnDef("v3_smt_rev_op", [["op", TStr]], TStr, [
    match_(
        id("op"),
        arm(litPat("<"), lit(">")),
        arm(litPat("<="), lit(">=")),
        arm(litPat(">"), lit("<")),
        arm(litPat(">="), lit("<=")),
        arm(wildPat(), id("op")),
    ),
]);

// Check string_byte_length(s) <= k * string_length(s) for k >= 4 on identical resolved s
const FN_V3_SMT_CHECK_SBLEN_4X = fnDef("v3_smt_check_sblen_4x", [["op", TStr], ["l", TInt], ["r", TInt], ["dom", TV3SmtDom]], TBool, [
    if_(bin("or", bin("==", id("op"), lit(">=")), bin("==", id("op"), lit(">"))), [
        call("v3_smt_check_sblen_4x", call("v3_smt_rev_op", id("op")), id("r"), id("l"), id("dom")),
    ], [if_(bin("!=", id("op"), lit("<=")), [lit(false)], [
        let_("afL", TV3SmtAff, call("v3_smt_to_aff", id("l"), id("dom"), lit(0))),
        if_(bin("and", acc(id("afL"), "ok"), bin("and", bin("==", acc(id("afL"), "off"), lit(0)), call("string_startsWith", acc(id("afL"), "vname"), lit("@sblen:")))), [
            let_("suf", TStr, call("substring", acc(id("afL"), "vname"), lit(7), call("string_length", acc(id("afL"), "vname")))),
            let_("wantSl", TStr, bin("+", lit("@slen:"), id("suf"))),
            if_(bin("and", bin("==", call("json_field_str", id("r"), lit("kind")), lit("binop")), bin("==", call("json_field_str", id("r"), lit("op")), lit("*"))), [
                let_("a1", TV3SmtAff, call("v3_smt_to_aff", call("json_field", id("r"), lit("left")), id("dom"), lit(0))),
                let_("a2", TV3SmtAff, call("v3_smt_to_aff", call("json_field", id("r"), lit("right")), id("dom"), lit(0))),
                bin("or",
                    bin("and", acc(id("a1"), "ok"), bin("and", acc(id("a2"), "ok"), bin("and", bin("==", acc(id("a1"), "vname"), lit("@0")), bin("and", bin(">=", acc(id("a1"), "off"), lit(4)), bin("and", bin("==", acc(id("a2"), "vname"), id("wantSl")), bin("==", acc(id("a2"), "off"), lit(0))))))),
                    bin("and", acc(id("a1"), "ok"), bin("and", acc(id("a2"), "ok"), bin("and", bin("==", acc(id("a2"), "vname"), lit("@0")), bin("and", bin(">=", acc(id("a2"), "off"), lit(4)), bin("and", bin("==", acc(id("a1"), "vname"), id("wantSl")), bin("==", acc(id("a1"), "off"), lit(0)))))))),
            ], [lit(false)]),
        ], [lit(false)]),
    ])]),
]);

const FN_V3_SMT_ASSUME_CMP = fnDef("v3_smt_assume_cmp", [["dom", TV3SmtDom], ["op", TStr], ["l", TInt], ["r", TInt], ["depth", TInt]], TV3SmtDom, [
    // Handle Bool literal equalities: (expr == true), (expr == false), (expr != true), (expr != false)
    let_("lk", TStr, call("json_field_str", id("l"), lit("kind"))),
    let_("rk", TStr, call("json_field_str", id("r"), lit("kind"))),
    let_("rIsBoolLit", TBool, bin("and", bin("==", id("rk"), lit("literal")), bin("==", call("json_kind", call("json_field", id("r"), lit("value"))), lit("bool")))),
    let_("lIsBoolLit", TBool, bin("and", bin("==", id("lk"), lit("literal")), bin("==", call("json_kind", call("json_field", id("l"), lit("value"))), lit("bool")))),
    if_(bin("and", bin("or", bin("==", id("op"), lit("==")), bin("==", id("op"), lit("!="))), id("rIsBoolLit")), [
        let_("bv", TBool, call("json_bool", call("json_field", id("r"), lit("value")))),
        let_("wantTrue", TBool, if_(bin("==", id("op"), lit("==")), [id("bv")], [un("not", id("bv"))])),
        call("v3_smt_assume", id("dom"), id("l"), un("not", id("wantTrue")), bin("+", id("depth"), lit(1))),
    ], [if_(bin("and", bin("or", bin("==", id("op"), lit("==")), bin("==", id("op"), lit("!="))), id("lIsBoolLit")), [
        let_("bv", TBool, call("json_bool", call("json_field", id("l"), lit("value")))),
        let_("wantTrue", TBool, if_(bin("==", id("op"), lit("==")), [id("bv")], [un("not", id("bv"))])),
        call("v3_smt_assume", id("dom"), id("r"), un("not", id("wantTrue")), bin("+", id("depth"), lit(1))),
    ], [if_(bin("or", call("v3_smt_is_nonint_expr", id("l"), id("dom")), call("v3_smt_is_nonint_expr", id("r"), id("dom"))), [
        updDom("dom", { dropped: lit(true) }),
    ], [
        let_("afL", TV3SmtAff, call("v3_smt_to_aff", id("l"), id("dom"), lit(0))),
        let_("afR", TV3SmtAff, call("v3_smt_to_aff", id("r"), id("dom"), lit(0))),
        if_(bin("and", acc(id("afL"), "ok"), acc(id("afR"), "ok")), [
            let_("u", TStr, acc(id("afL"), "vname")),
            let_("v", TStr, acc(id("afR"), "vname")),
            let_("c1", TInt, acc(id("afL"), "off")),
            let_("c2", TInt, acc(id("afR"), "off")),
            if_(un("not", call("v3_smt_add_ok", id("c2"), bin("-", lit(0), id("c1")))), [updDom("dom", { dropped: lit(true) })], [
                let_("d", TInt, bin("-", id("c2"), id("c1"))),
                match_(
                    id("op"),
                    arm(litPat("<="), call("v3_smt_add_diff", id("dom"), id("u"), id("v"), id("d"))),
                    arm(litPat("<"), call("v3_smt_add_diff", id("dom"), id("u"), id("v"), bin("-", id("d"), lit(1)))),
                    arm(litPat(">="), call("v3_smt_add_diff", id("dom"), id("v"), id("u"), bin("-", lit(0), id("d")))),
                    arm(litPat(">"), call("v3_smt_add_diff", id("dom"), id("v"), id("u"), bin("-", bin("-", lit(0), id("d")), lit(1)))),
                    arm(litPat("=="), call("v3_smt_add_diff", call("v3_smt_add_diff", id("dom"), id("u"), id("v"), id("d")), id("v"), id("u"), bin("-", lit(0), id("d")))),
                    arm(litPat("!="), blk(
                        if_(bin("==", id("v"), lit("@0")), [call("v3_smt_add_neq_const", id("dom"), id("u"), id("d"))], [
                            if_(bin("==", id("u"), lit("@0")), [call("v3_smt_add_neq_const", id("dom"), id("v"), bin("-", lit(0), id("d")))], [
                                if_(bin("==", id("d"), lit(0)), [call("v3_smt_add_neq_vars", id("dom"), id("u"), id("v"))], [updDom("dom", { dropped: lit(true) })]),
                            ]),
                        ]),
                    )),
                    arm(wildPat(), updDom("dom", { dropped: lit(true) })),
                ),
            ]),
        ], [
            // Check unary negation on left vs constant on right: -x op c => x rev(op) -c
            if_(bin("and", bin("==", id("lk"), lit("unop")), bin("and", bin("==", call("json_field_str", id("l"), lit("op")), lit("-")), bin("and", acc(id("afR"), "ok"), bin("==", acc(id("afR"), "vname"), lit("@0"))))), [
                let_("inner", TV3SmtAff, call("v3_smt_to_aff", call("json_field", id("l"), lit("operand")), id("dom"), lit(0))),
                if_(acc(id("inner"), "ok"), [
                    let_("u", TStr, acc(id("inner"), "vname")),
                    let_("rhs", TInt, bin("-", bin("-", lit(0), acc(id("afR"), "off")), acc(id("inner"), "off"))),
                    let_("rop", TStr, call("v3_smt_rev_op", id("op"))),
                    match_(
                        id("rop"),
                        arm(litPat("<="), call("v3_smt_add_diff", id("dom"), id("u"), lit("@0"), id("rhs"))),
                        arm(litPat("<"), call("v3_smt_add_diff", id("dom"), id("u"), lit("@0"), bin("-", id("rhs"), lit(1)))),
                        arm(litPat(">="), call("v3_smt_add_diff", id("dom"), lit("@0"), id("u"), bin("-", lit(0), id("rhs")))),
                        arm(litPat(">"), call("v3_smt_add_diff", id("dom"), lit("@0"), id("u"), bin("-", bin("-", lit(0), id("rhs")), lit(1)))),
                        arm(litPat("=="), call("v3_smt_add_diff", call("v3_smt_add_diff", id("dom"), id("u"), lit("@0"), id("rhs")), lit("@0"), id("u"), bin("-", lit(0), id("rhs")))),
                        arm(litPat("!="), call("v3_smt_add_neq_const", id("dom"), id("u"), id("rhs"))),
                        arm(wildPat(), updDom("dom", { dropped: lit(true) })),
                    ),
                ], [updDom("dom", { dropped: lit(true) })]),
            ], [
                // Fallback: detect immediate interval contradiction, else mark dropped
                let_("ivL", TV3SmtIv, call("v3_smt_eval_iv", id("l"), id("dom"), lit(0))),
                let_("ivR", TV3SmtIv, call("v3_smt_eval_iv", id("r"), id("dom"), lit(0))),
                let_("ivD", TV3SmtIv, call("v3_smt_iv_add", id("ivL"), call("v3_smt_iv_neg", id("ivR")))),
                let_("contra", TBool, match_(
                    id("op"),
                    arm(litPat("<="), bin("and", acc(id("ivD"), "hasLo"), bin(">=", acc(id("ivD"), "lo"), lit(1)))),
                    arm(litPat("<"), bin("and", acc(id("ivD"), "hasLo"), bin(">=", acc(id("ivD"), "lo"), lit(0)))),
                    arm(litPat(">="), bin("and", acc(id("ivD"), "hasHi"), bin("<=", acc(id("ivD"), "hi"), lit(-1)))),
                    arm(litPat(">"), bin("and", acc(id("ivD"), "hasHi"), bin("<=", acc(id("ivD"), "hi"), lit(0)))),
                    arm(litPat("=="), bin("or", bin("and", acc(id("ivD"), "hasLo"), bin(">=", acc(id("ivD"), "lo"), lit(1))), bin("and", acc(id("ivD"), "hasHi"), bin("<=", acc(id("ivD"), "hi"), lit(-1))))),
                    arm(litPat("!="), bin("and", acc(id("ivD"), "hasLo"), bin("and", acc(id("ivD"), "hasHi"), bin("and", bin("==", acc(id("ivD"), "lo"), lit(0)), bin("==", acc(id("ivD"), "hi"), lit(0)))))),
                    arm(wildPat(), lit(false)),
                )),
                if_(id("contra"), [updDom("dom", { unsat: lit(true) })], [updDom("dom", { dropped: lit(true) })]),
            ]),
        ]),
    ])])]),
]);

const FN_V3_SMT_ASSUME = fnDef("v3_smt_assume", [["dom", TV3SmtDom], ["e", TInt], ["neg", TBool], ["depth", TInt]], TV3SmtDom, [
    if_(bin("or", acc(id("dom"), "unsat"), bin(">", id("depth"), lit(14))), [
        if_(acc(id("dom"), "unsat"), [id("dom")], [updDom("dom", { dropped: lit(true) })]),
    ], [
        let_("k", TStr, call("json_field_str", id("e"), lit("kind"))),
        match_(
            id("k"),
            arm(litPat("literal"), blk(
                let_("v", TInt, call("json_field", id("e"), lit("value"))),
                if_(bin("==", call("json_kind", id("v")), lit("bool")), [
                    let_("bv", TBool, call("json_bool", id("v"))),
                    if_(bin("==", id("bv"), id("neg")), [updDom("dom", { unsat: lit(true) })], [id("dom")]),
                ], [updDom("dom", { dropped: lit(true) })]),
            )),
            arm(litPat("unop"), blk(
                if_(bin("==", call("json_field_str", id("e"), lit("op")), lit("not")), [
                    call("v3_smt_assume", id("dom"), call("json_field", id("e"), lit("operand")), un("not", id("neg")), bin("+", id("depth"), lit(1))),
                ], [updDom("dom", { dropped: lit(true) })]),
            )),
            arm(litPat("ident"), blk(
                let_("nm", TStr, call("json_field_str", id("e"), lit("name"))),
                let_("sv", TStr, call("map_get", acc(id("dom"), "ssa"), id("nm"), id("nm"))),
                let_("d1", TV3SmtDom, if_(id("neg"), [
                    if_(call("map_has", acc(id("dom"), "bTrue"), id("sv")), [updDom("dom", { unsat: lit(true) })], [
                        updDom("dom", { bFalse: call("map_set", acc(id("dom"), "bFalse"), id("sv"), lit(1)) }),
                    ]),
                ], [
                    if_(call("map_has", acc(id("dom"), "bFalse"), id("sv")), [updDom("dom", { unsat: lit(true) })], [
                        updDom("dom", { bTrue: call("map_set", acc(id("dom"), "bTrue"), id("sv"), lit(1)) }),
                    ]),
                ])),
                if_(bin("and", un("not", acc(id("d1"), "unsat")), call("map_has", acc(id("d1"), "exprDefs"), id("sv"))), [
                    let_("defE", TInt, call("map_get", acc(id("d1"), "exprDefs"), id("sv"), lit(-1))),
                    let_("defSsa", TInt, call("map_get", acc(id("d1"), "exprSsa"), id("sv"), acc(id("d1"), "ssa"))),
                    let_("d2", TV3SmtDom, call("v3_smt_assume", updDom("d1", { ssa: id("defSsa") }), id("defE"), id("neg"), bin("+", id("depth"), lit(1)))),
                    updDom("d2", { ssa: acc(id("d1"), "ssa") }),
                ], [id("d1")]),
            )),
            arm(litPat("binop"), blk(
                let_("op", TStr, call("json_field_str", id("e"), lit("op"))),
                let_("lN", TInt, call("json_field", id("e"), lit("left"))),
                let_("rN", TInt, call("json_field", id("e"), lit("right"))),
                if_(bin("or", bin("and", bin("==", id("op"), lit("and")), un("not", id("neg"))),
                    bin("and", bin("==", id("op"), lit("or")), id("neg"))), [
                    let_("d1", TV3SmtDom, call("v3_smt_assume", id("dom"), id("lN"), id("neg"), bin("+", id("depth"), lit(1)))),
                    call("v3_smt_assume", id("d1"), id("rN"), id("neg"), bin("+", id("depth"), lit(1))),
                ], [if_(bin("and", bin("==", id("op"), lit("implies")), id("neg")), [
                    let_("d1", TV3SmtDom, call("v3_smt_assume", id("dom"), id("lN"), lit(false), bin("+", id("depth"), lit(1)))),
                    call("v3_smt_assume", id("d1"), id("rN"), lit(true), bin("+", id("depth"), lit(1))),
                ], [if_(bin("or", bin("and", bin("==", id("op"), lit("or")), un("not", id("neg"))),
                    bin("or", bin("and", bin("==", id("op"), lit("and")), id("neg")), bin("and", bin("==", id("op"), lit("implies")), un("not", id("neg"))))), [
                    // Disjunction: collapse immediately if one disjunct is unsat!
                    let_("lNeg", TBool, if_(bin("==", id("op"), lit("implies")), [lit(true)], [id("neg")])),
                    let_("rNeg", TBool, if_(bin("==", id("op"), lit("implies")), [lit(false)], [id("neg")])),
                    let_("d1", TV3SmtDom, call("v3_smt_assume", id("dom"), id("lN"), id("lNeg"), bin("+", id("depth"), lit(1)))),
                    let_("d2", TV3SmtDom, call("v3_smt_assume", id("dom"), id("rN"), id("rNeg"), bin("+", id("depth"), lit(1)))),
                    if_(bin("and", acc(id("d1"), "unsat"), acc(id("d2"), "unsat")), [updDom("dom", { unsat: lit(true) })], [
                        if_(acc(id("d1"), "unsat"), [id("d2")], [
                            if_(acc(id("d2"), "unsat"), [id("d1")], [updDom("dom", { dropped: lit(true) })]),
                        ]),
                    ]),
                ], [
                    let_("effOp", TStr, if_(id("neg"), [call("v3_smt_flip_op", id("op"))], [id("op")])),
                    call("v3_smt_assume_cmp", id("dom"), id("effOp"), id("lN"), id("rN"), id("depth")),
                ])])]),
            )),
            arm(wildPat(), updDom("dom", { dropped: lit(true) })),
        ),
    ]),
]);

const FN_V3_SMT_EXPR_EQ = fnDef("v3_smt_expr_eq", [
    ["e1", TInt], ["ssa1", TInt], ["e2", TInt], ["ssa2", TInt], ["dom", TV3SmtDom], ["depth", TInt],
], TBool, [
    if_(bin(">", id("depth"), lit(8)), [lit(false)], [
        let_("k1", TStr, call("json_field_str", id("e1"), lit("kind"))),
        let_("k2", TStr, call("json_field_str", id("e2"), lit("kind"))),
        if_(bin("==", id("k1"), lit("ident")), [
            let_("s1", TStr, call("map_get", id("ssa1"), call("json_field_str", id("e1"), lit("name")), call("json_field_str", id("e1"), lit("name")))),
            if_(bin("==", id("k2"), lit("ident")), [
                let_("s2", TStr, call("map_get", id("ssa2"), call("json_field_str", id("e2"), lit("name")), call("json_field_str", id("e2"), lit("name")))),
                if_(bin("==", id("s1"), id("s2")), [lit(true)], [
                    if_(call("map_has", acc(id("dom"), "exprDefs"), id("s1")), [
                        call("v3_smt_expr_eq", call("map_get", acc(id("dom"), "exprDefs"), id("s1"), lit(-1)), call("map_get", acc(id("dom"), "exprSsa"), id("s1"), id("ssa1")), id("e2"), id("ssa2"), id("dom"), bin("+", id("depth"), lit(1))),
                    ], [if_(call("map_has", acc(id("dom"), "exprDefs"), id("s2")), [
                        call("v3_smt_expr_eq", id("e1"), id("ssa1"), call("map_get", acc(id("dom"), "exprDefs"), id("s2"), lit(-1)), call("map_get", acc(id("dom"), "exprSsa"), id("s2"), id("ssa2")), id("dom"), bin("+", id("depth"), lit(1))),
                    ], [lit(false)])]),
                ]),
            ], [
                if_(call("map_has", acc(id("dom"), "exprDefs"), id("s1")), [
                    call("v3_smt_expr_eq", call("map_get", acc(id("dom"), "exprDefs"), id("s1"), lit(-1)), call("map_get", acc(id("dom"), "exprSsa"), id("s1"), id("ssa1")), id("e2"), id("ssa2"), id("dom"), bin("+", id("depth"), lit(1))),
                ], [lit(false)]),
            ]),
        ], [if_(bin("==", id("k2"), lit("ident")), [
            let_("s2", TStr, call("map_get", id("ssa2"), call("json_field_str", id("e2"), lit("name")), call("json_field_str", id("e2"), lit("name")))),
            if_(call("map_has", acc(id("dom"), "exprDefs"), id("s2")), [
                call("v3_smt_expr_eq", id("e1"), id("ssa1"), call("map_get", acc(id("dom"), "exprDefs"), id("s2"), lit(-1)), call("map_get", acc(id("dom"), "exprSsa"), id("s2"), id("ssa2")), id("dom"), bin("+", id("depth"), lit(1))),
            ], [lit(false)]),
        ], [if_(bin("!=", id("k1"), id("k2")), [lit(false)], [
            if_(bin("==", id("k1"), lit("literal")), [
                let_("v1", TInt, call("json_field", id("e1"), lit("value"))),
                let_("v2", TInt, call("json_field", id("e2"), lit("value"))),
                bin("and", bin("==", call("json_kind", id("v1")), lit("number")), bin("and", bin("==", call("json_kind", id("v2")), lit("number")),
                    bin("and", call("json_is_int", id("v1")), bin("and", call("json_is_int", id("v2")), bin("==", call("json_int", id("v1")), call("json_int", id("v2"))))))),
            ], [if_(bin("==", id("k1"), lit("unop")), [
                bin("and", bin("==", call("json_field_str", id("e1"), lit("op")), call("json_field_str", id("e2"), lit("op"))),
                    call("v3_smt_expr_eq", call("json_field", id("e1"), lit("operand")), id("ssa1"), call("json_field", id("e2"), lit("operand")), id("ssa2"), id("dom"), bin("+", id("depth"), lit(1)))),
            ], [if_(bin("==", id("k1"), lit("binop")), [
                let_("op1", TStr, call("json_field_str", id("e1"), lit("op"))),
                bin("and", bin("==", id("op1"), call("json_field_str", id("e2"), lit("op"))),
                    bin("and",
                        call("v3_smt_expr_eq", call("json_field", id("e1"), lit("left")), id("ssa1"), call("json_field", id("e2"), lit("left")), id("ssa2"), id("dom"), bin("+", id("depth"), lit(1))),
                        call("v3_smt_expr_eq", call("json_field", id("e1"), lit("right")), id("ssa1"), call("json_field", id("e2"), lit("right")), id("ssa2"), id("dom"), bin("+", id("depth"), lit(1))))),
            ], [lit(false)])])])]),
        ])]),
    ]),
]);

// Returns 1 = PROVEN, -1 = REFUTED, 0 = UNKNOWN
const FN_V3_SMT_ENTAILS = fnDef("v3_smt_entails", [["e", TInt], ["dom", TV3SmtDom], ["depth", TInt]], TInt, [
    if_(acc(id("dom"), "unsat"), [lit(1)], [
        if_(bin(">", id("depth"), lit(14)), [lit(0)], [
            let_("k", TStr, call("json_field_str", id("e"), lit("kind"))),
            match_(
                id("k"),
                arm(litPat("literal"), blk(
                    let_("v", TInt, call("json_field", id("e"), lit("value"))),
                    if_(bin("==", call("json_kind", id("v")), lit("bool")), [
                        if_(call("json_bool", id("v")), [lit(1)], [lit(-1)]),
                    ], [lit(0)]),
                )),
                arm(litPat("unop"), blk(
                    if_(bin("==", call("json_field_str", id("e"), lit("op")), lit("not")), [
                        bin("-", lit(0), call("v3_smt_entails", call("json_field", id("e"), lit("operand")), id("dom"), bin("+", id("depth"), lit(1)))),
                    ], [lit(0)]),
                )),
                arm(litPat("ident"), blk(
                    let_("nm", TStr, call("json_field_str", id("e"), lit("name"))),
                    let_("sv", TStr, call("map_get", acc(id("dom"), "ssa"), id("nm"), id("nm"))),
                    if_(call("map_has", acc(id("dom"), "bTrue"), id("sv")), [lit(1)], [
                        if_(call("map_has", acc(id("dom"), "bFalse"), id("sv")), [lit(-1)], [
                            if_(call("map_has", acc(id("dom"), "exprDefs"), id("sv")), [
                                let_("defE", TInt, call("map_get", acc(id("dom"), "exprDefs"), id("sv"), lit(-1))),
                                let_("defSsa", TInt, call("map_get", acc(id("dom"), "exprSsa"), id("sv"), acc(id("dom"), "ssa"))),
                                call("v3_smt_entails", id("defE"), updDom("dom", { ssa: id("defSsa") }), bin("+", id("depth"), lit(1))),
                            ], [lit(0)]),
                        ]),
                    ]),
                )),
                arm(litPat("binop"), blk(
                    let_("op", TStr, call("json_field_str", id("e"), lit("op"))),
                    let_("lN", TInt, call("json_field", id("e"), lit("left"))),
                    let_("rN", TInt, call("json_field", id("e"), lit("right"))),
                    if_(bin("==", id("op"), lit("and")), [
                        let_("ra", TInt, call("v3_smt_entails", id("lN"), id("dom"), bin("+", id("depth"), lit(1)))),
                        if_(bin("==", id("ra"), lit(-1)), [lit(-1)], [
                            let_("rb", TInt, call("v3_smt_entails", id("rN"), call("v3_smt_assume", id("dom"), id("lN"), lit(false), lit(0)), bin("+", id("depth"), lit(1)))),
                            if_(bin("and", bin("==", id("ra"), lit(1)), bin("==", id("rb"), lit(1))), [lit(1)], [
                                if_(bin("or", bin("and", bin("==", id("ra"), lit(1)), bin("==", id("rb"), lit(-1))),
                                    bin("==", call("v3_smt_entails", id("rN"), id("dom"), bin("+", id("depth"), lit(1))), lit(-1))), [lit(-1)], [lit(0)]),
                            ]),
                        ]),
                    ], [if_(bin("==", id("op"), lit("or")), [
                        let_("ra", TInt, call("v3_smt_entails", id("lN"), id("dom"), bin("+", id("depth"), lit(1)))),
                        if_(bin("==", id("ra"), lit(1)), [lit(1)], [
                            let_("rb", TInt, call("v3_smt_entails", id("rN"), id("dom"), bin("+", id("depth"), lit(1)))),
                            if_(bin("==", id("rb"), lit(1)), [lit(1)], [
                                if_(bin("and", bin("==", id("ra"), lit(-1)), bin("==", id("rb"), lit(-1))), [lit(-1)], [
                                    if_(bin("==", call("v3_smt_entails", id("rN"), call("v3_smt_assume", id("dom"), id("lN"), lit(true), lit(0)), bin("+", id("depth"), lit(1))), lit(1)), [lit(1)], [lit(0)]),
                                ]),
                            ]),
                        ]),
                    ], [if_(bin("==", id("op"), lit("implies")), [
                        let_("dA", TV3SmtDom, call("v3_smt_assume", id("dom"), id("lN"), lit(false), lit(0))),
                        if_(acc(id("dA"), "unsat"), [lit(1)], [
                            let_("rb", TInt, call("v3_smt_entails", id("rN"), id("dA"), bin("+", id("depth"), lit(1)))),
                            if_(bin("==", id("rb"), lit(1)), [lit(1)], [
                                if_(bin("and", bin("==", id("rb"), lit(-1)), bin("==", call("v3_smt_entails", id("lN"), id("dom"), bin("+", id("depth"), lit(1))), lit(1))), [lit(-1)], [lit(0)]),
                            ]),
                        ]),
                    ], [
                        // Handle Bool equalities: (expr == true), (expr == false), (expr != true), (expr != false)
                        let_("rIsBoolLit", TBool, bin("and", bin("==", call("json_field_str", id("rN"), lit("kind")), lit("literal")), bin("==", call("json_kind", call("json_field", id("rN"), lit("value"))), lit("bool")))),
                        let_("lIsBoolLit", TBool, bin("and", bin("==", call("json_field_str", id("lN"), lit("kind")), lit("literal")), bin("==", call("json_kind", call("json_field", id("lN"), lit("value"))), lit("bool")))),
                        if_(bin("and", bin("or", bin("==", id("op"), lit("==")), bin("==", id("op"), lit("!="))), id("rIsBoolLit")), [
                            let_("bv", TBool, call("json_bool", call("json_field", id("rN"), lit("value")))),
                            let_("wantTrue", TBool, if_(bin("==", id("op"), lit("==")), [id("bv")], [un("not", id("bv"))])),
                            let_("re", TInt, call("v3_smt_entails", id("lN"), id("dom"), bin("+", id("depth"), lit(1)))),
                            if_(id("wantTrue"), [id("re")], [bin("-", lit(0), id("re"))]),
                        ], [if_(bin("and", bin("or", bin("==", id("op"), lit("==")), bin("==", id("op"), lit("!="))), id("lIsBoolLit")), [
                            let_("bv", TBool, call("json_bool", call("json_field", id("lN"), lit("value")))),
                            let_("wantTrue", TBool, if_(bin("==", id("op"), lit("==")), [id("bv")], [un("not", id("bv"))])),
                            let_("re", TInt, call("v3_smt_entails", id("rN"), id("dom"), bin("+", id("depth"), lit(1)))),
                            if_(id("wantTrue"), [id("re")], [bin("-", lit(0), id("re"))]),
                        ], [if_(bin("or", call("v3_smt_is_nonint_expr", id("lN"), id("dom")), call("v3_smt_is_nonint_expr", id("rN"), id("dom"))), [
                            lit(0),
                        ], [if_(call("v3_smt_expr_eq", id("lN"), acc(id("dom"), "ssa"), id("rN"), acc(id("dom"), "ssa"), id("dom"), lit(0)), [
                            if_(bin("or", bin("==", id("op"), lit("==")), bin("or", bin("==", id("op"), lit("<=")), bin("==", id("op"), lit(">=")))), [lit(1)], [lit(-1)]),
                        ], [if_(call("v3_smt_check_sblen_4x", id("op"), id("lN"), id("rN"), id("dom")), [
                            lit(1),
                        ], [
                            // 1. Negation refutation via DBM
                            let_("dNeg", TV3SmtDom, call("v3_smt_assume", id("dom"), id("e"), lit(true), lit(0))),
                            if_(acc(id("dNeg"), "unsat"), [lit(1)], [
                                // 2. Direct interval check (handles a+b >= 0, 2*x >= 2, x*x >= 0, a/c, a%c, byte_at, etc.)
                                let_("ivL", TV3SmtIv, call("v3_smt_eval_iv", id("lN"), id("dom"), lit(0))),
                                let_("ivR", TV3SmtIv, call("v3_smt_eval_iv", id("rN"), id("dom"), lit(0))),
                                let_("ivD", TV3SmtIv, call("v3_smt_iv_add", id("ivL"), call("v3_smt_iv_neg", id("ivR")))),
                                let_("ivRes", TInt, match_(
                                    id("op"),
                                    arm(litPat("<="), if_(bin("and", acc(id("ivD"), "hasHi"), bin("<=", acc(id("ivD"), "hi"), lit(0))), [lit(1)],
                                        [if_(bin("and", acc(id("ivD"), "hasLo"), bin(">=", acc(id("ivD"), "lo"), lit(1))), [lit(-1)], [lit(0)])])),
                                    arm(litPat("<"), if_(bin("and", acc(id("ivD"), "hasHi"), bin("<=", acc(id("ivD"), "hi"), lit(-1))), [lit(1)],
                                        [if_(bin("and", acc(id("ivD"), "hasLo"), bin(">=", acc(id("ivD"), "lo"), lit(0))), [lit(-1)], [lit(0)])])),
                                    arm(litPat(">="), if_(bin("and", acc(id("ivD"), "hasLo"), bin(">=", acc(id("ivD"), "lo"), lit(0))), [lit(1)],
                                        [if_(bin("and", acc(id("ivD"), "hasHi"), bin("<=", acc(id("ivD"), "hi"), lit(-1))), [lit(-1)], [lit(0)])])),
                                    arm(litPat(">"), if_(bin("and", acc(id("ivD"), "hasLo"), bin(">=", acc(id("ivD"), "lo"), lit(1))), [lit(1)],
                                        [if_(bin("and", acc(id("ivD"), "hasHi"), bin("<=", acc(id("ivD"), "hi"), lit(0))), [lit(-1)], [lit(0)])])),
                                    arm(litPat("=="), if_(bin("and", acc(id("ivD"), "hasLo"), bin("and", acc(id("ivD"), "hasHi"), bin("and", bin("==", acc(id("ivD"), "lo"), lit(0)), bin("==", acc(id("ivD"), "hi"), lit(0))))), [lit(1)],
                                        [if_(bin("or", bin("and", acc(id("ivD"), "hasLo"), bin(">=", acc(id("ivD"), "lo"), lit(1))), bin("and", acc(id("ivD"), "hasHi"), bin("<=", acc(id("ivD"), "hi"), lit(-1)))), [lit(-1)], [lit(0)])])),
                                    arm(litPat("!="), if_(bin("or", bin("and", acc(id("ivD"), "hasLo"), bin(">=", acc(id("ivD"), "lo"), lit(1))), bin("and", acc(id("ivD"), "hasHi"), bin("<=", acc(id("ivD"), "hi"), lit(-1)))), [lit(1)],
                                        [if_(bin("and", acc(id("ivD"), "hasLo"), bin("and", acc(id("ivD"), "hasHi"), bin("and", bin("==", acc(id("ivD"), "lo"), lit(0)), bin("==", acc(id("ivD"), "hi"), lit(0))))), [lit(-1)], [lit(0)])])),
                                    arm(wildPat(), lit(0)),
                                )),
                                if_(bin("!=", id("ivRes"), lit(0)), [id("ivRes")], [
                                    // 3. Positive refutation via DBM
                                    if_(acc(call("v3_smt_assume", id("dom"), id("e"), lit(false), lit(0)), "unsat"), [lit(-1)], [lit(0)]),
                                ]),
                            ]),
                        ])])])])]),
                    ])])]),
                )),
                arm(wildPat(), lit(0)),
            ),
        ]),
    ]),
]);

// Bind callee arguments into fresh @arg$ vars and build calleeSsa map (returns updated V3SmtDom with ssa = calleeSsa)
const FN_V3_SMT_BIND_ARGS = fnDef("v3_smt_bind_args", [
    ["dom", TV3SmtDom], ["callerSsa", TInt], ["calleeSsa", TInt], ["cps", TInt], ["args", TInt], ["i", TInt], ["len", TInt], ["fnNodes", TInt], ["env", TV3Env],
], TV3SmtDom, [
    if_(bin(">=", id("i"), id("len")), [updDom("dom", { ssa: id("calleeSsa") })], [
        let_("p", TInt, call("json_at", id("cps"), id("i"))),
        let_("pnm", TStr, call("json_field_str", id("p"), lit("name"))),
        let_("ptf", TInt, call("json_field", id("p"), lit("type"))),
        let_("pt", TStr, if_(bin(">=", id("ptf"), lit(0)), [call("v3_type_str", id("ptf"), acc(id("env"), "aliasMap"))], [lit("Any")])),
        let_("argE", TInt, call("json_at", id("args"), id("i"))),
        let_("seq", TInt, acc(id("dom"), "ssaSeq")),
        let_("av", TStr, bin("+", lit("@arg$"), call("intToString", id("seq")))),
        let_("d0", TV3SmtDom, updDom("dom", {
            ssa: id("callerSsa"),
            ssaSeq: bin("+", id("seq"), lit(1)),
            varTypes: call("map_set", acc(id("dom"), "varTypes"), id("av"), id("pt")),
        })),
        let_("d1", TV3SmtDom, call("v3_smt_bind_var", id("d0"), id("av"), id("argE"), id("callerSsa"), id("fnNodes"), id("env"))),
        let_("cSsa2", TInt, call("map_set", id("calleeSsa"), id("pnm"), id("av"))),
        call("v3_smt_bind_args", id("d1"), id("callerSsa"), id("cSsa2"), id("cps"), id("args"), bin("+", id("i"), lit(1)), id("len"), id("fnNodes"), id("env")),
    ]),
]);

const FN_V3_SMT_ASSUME_CALLEE_POSTS = fnDef("v3_smt_assume_callee_posts", [
    ["dom", TV3SmtDom], ["cs", TInt], ["i", TInt], ["len", TInt],
], TV3SmtDom, [
    if_(bin("or", acc(id("dom"), "unsat"), bin(">=", id("i"), id("len"))), [id("dom")], [
        let_("c", TInt, call("json_at", id("cs"), id("i"))),
        let_("d2", TV3SmtDom, if_(bin("and", bin("==", call("json_field_str", id("c"), lit("kind")), lit("post")), call("json_has", id("c"), lit("condition"))), [
            call("v3_smt_assume", id("dom"), call("json_field", id("c"), lit("condition")), lit(false), lit(0)),
        ], [id("dom")])),
        call("v3_smt_assume_callee_posts", id("d2"), id("cs"), bin("+", id("i"), lit(1)), id("len")),
    ]),
]);

const FN_V3_SMT_LINK_EQ = fnDef("v3_smt_link_eq", [["dom", TV3SmtDom], ["u", TStr], ["v", TStr], ["off", TInt]], TV3SmtDom, [
    call("v3_smt_add_diff", call("v3_smt_add_diff", id("dom"), id("u"), id("v"), id("off")), id("v"), id("u"), bin("-", lit(0), id("off"))),
]);

// Bind smt variable `vname` to AST expression `expr` (evaluated under `exprSsaMap`)
const FN_V3_SMT_BIND_VAR = fnDef("v3_smt_bind_var", [
    ["dom", TV3SmtDom], ["vname", TStr], ["expr", TInt], ["exprSsaMap", TInt], ["fnNodes", TInt], ["env", TV3Env],
], TV3SmtDom, [
    let_("dEval", TV3SmtDom, updDom("dom", {
        ssa: id("exprSsaMap"),
        exprDefs: call("map_set", acc(id("dom"), "exprDefs"), id("vname"), id("expr")),
        exprSsa: call("map_set", acc(id("dom"), "exprSsa"), id("vname"), id("exprSsaMap")),
    })),
    let_("ek", TStr, call("json_field_str", id("expr"), lit("kind"))),
    // 1. Link container/string length aliases when rhs is ident/array/string/array_push/array_new/bytes_new
    let_("dLen", TV3SmtDom, if_(bin("==", id("ek"), lit("ident")), [
        let_("rnm", TStr, call("json_field_str", id("expr"), lit("name"))),
        let_("rsv", TStr, call("map_get", id("exprSsaMap"), id("rnm"), id("rnm"))),
        let_("rt", TStr, call("map_get", acc(id("dEval"), "varTypes"), id("rsv"), lit(""))),
        if_(call("string_startsWith", id("rt"), lit("Arr:")), [
            call("v3_smt_link_eq", id("dEval"), bin("+", lit("@alen:"), id("vname")), bin("+", lit("@alen:"), id("rsv")), lit(0)),
        ], [if_(bin("==", id("rt"), lit("Bytes")), [
            call("v3_smt_link_eq", id("dEval"), bin("+", lit("@blen:"), id("vname")), bin("+", lit("@blen:"), id("rsv")), lit(0)),
        ], [if_(bin("==", id("rt"), lit("String")), [
            let_("da", TV3SmtDom, call("v3_smt_link_eq", id("dEval"), bin("+", lit("@slen:"), id("vname")), bin("+", lit("@slen:"), id("rsv")), lit(0))),
            call("v3_smt_link_eq", id("da"), bin("+", lit("@sblen:"), id("vname")), bin("+", lit("@sblen:"), id("rsv")), lit(0)),
        ], [id("dEval")])])]),
    ], [if_(bin("==", id("ek"), lit("array")), [
        let_("elen", TInt, call("json_len", call("json_field", id("expr"), lit("elements")))),
        call("v3_smt_link_eq", id("dEval"), bin("+", lit("@alen:"), id("vname")), lit("@0"), id("elen")),
    ], [if_(bin("and", bin("==", id("ek"), lit("literal")), bin("==", call("json_kind", call("json_field", id("expr"), lit("value"))), lit("string"))), [
        let_("sval", TStr, call("json_str", call("json_field", id("expr"), lit("value")))),
        let_("da", TV3SmtDom, call("v3_smt_link_eq", id("dEval"), bin("+", lit("@slen:"), id("vname")), lit("@0"), call("string_length", id("sval")))),
        call("v3_smt_link_eq", id("da"), bin("+", lit("@sblen:"), id("vname")), lit("@0"), call("string_byte_length", id("sval"))),
    ], [if_(bin("==", id("ek"), lit("call")), [
        let_("fnN", TInt, call("json_field", id("expr"), lit("fn"))),
        let_("args", TInt, call("json_field", id("expr"), lit("args"))),
        let_("alen", TInt, call("json_len", id("args"))),
        if_(bin("==", call("json_field_str", id("fnN"), lit("kind")), lit("ident")), [
            let_("cn", TStr, call("json_field_str", id("fnN"), lit("name"))),
            if_(bin("and", bin("==", id("cn"), lit("array_push")), bin("==", id("alen"), lit(2))), [
                let_("a0", TInt, call("json_at", id("args"), lit(0))),
                if_(bin("==", call("json_field_str", id("a0"), lit("kind")), lit("ident")), [
                    let_("asv", TStr, call("map_get", id("exprSsaMap"), call("json_field_str", id("a0"), lit("name")), call("json_field_str", id("a0"), lit("name")))),
                    call("v3_smt_link_eq", id("dEval"), bin("+", lit("@alen:"), id("vname")), bin("+", lit("@alen:"), id("asv")), lit(1)),
                ], [id("dEval")]),
            ], [if_(bin("==", id("cn"), lit("array_new")), [
                call("v3_smt_link_eq", id("dEval"), bin("+", lit("@alen:"), id("vname")), lit("@0"), lit(0)),
            ], [if_(bin("==", id("cn"), lit("bytes_new")), [
                call("v3_smt_link_eq", id("dEval"), bin("+", lit("@blen:"), id("vname")), lit("@0"), lit(0)),
            ], [if_(bin("and", bin("==", id("cn"), lit("min")), bin("==", id("alen"), lit(2))), [
                let_("a0", TV3SmtAff, call("v3_smt_to_aff", call("json_at", id("args"), lit(0)), id("dEval"), lit(0))),
                let_("a1", TV3SmtAff, call("v3_smt_to_aff", call("json_at", id("args"), lit(1)), id("dEval"), lit(0))),
                let_("dm1", TV3SmtDom, if_(acc(id("a0"), "ok"), [call("v3_smt_add_diff", id("dEval"), id("vname"), acc(id("a0"), "vname"), acc(id("a0"), "off"))], [id("dEval")])),
                if_(acc(id("a1"), "ok"), [call("v3_smt_add_diff", id("dm1"), id("vname"), acc(id("a1"), "vname"), acc(id("a1"), "off"))], [id("dm1")]),
            ], [if_(bin("and", bin("==", id("cn"), lit("max")), bin("==", id("alen"), lit(2))), [
                let_("a0", TV3SmtAff, call("v3_smt_to_aff", call("json_at", id("args"), lit(0)), id("dEval"), lit(0))),
                let_("a1", TV3SmtAff, call("v3_smt_to_aff", call("json_at", id("args"), lit(1)), id("dEval"), lit(0))),
                let_("dm1", TV3SmtDom, if_(acc(id("a0"), "ok"), [call("v3_smt_add_diff", id("dEval"), acc(id("a0"), "vname"), id("vname"), bin("-", lit(0), acc(id("a0"), "off")))], [id("dEval")])),
                if_(acc(id("a1"), "ok"), [call("v3_smt_add_diff", id("dm1"), acc(id("a1"), "vname"), id("vname"), bin("-", lit(0), acc(id("a1"), "off")))], [id("dm1")]),
            ], [if_(call("map_has", id("fnNodes"), id("cn")), [
                // Instantiate pure user callee's postconditions onto vname!
                let_("cfn", TInt, call("map_get", id("fnNodes"), id("cn"), lit(-1))),
                let_("ccs", TInt, call("json_field", id("cfn"), lit("contracts"))),
                let_("cclen", TInt, if_(bin(">=", id("ccs"), lit(0)), [call("json_len", id("ccs"))], [lit(0)])),
                if_(call("v3_has_post_contracts", id("ccs"), lit(0), id("cclen")), [
                    let_("cps", TInt, call("json_field", id("cfn"), lit("params"))),
                    let_("cplen", TInt, call("json_len", id("cps"))),
                    if_(bin("==", id("cplen"), id("alen")), [
                        let_("dArgs", TV3SmtDom, call("v3_smt_bind_args", id("dEval"), id("exprSsaMap"), call("map_new"), id("cps"), id("args"), lit(0), id("cplen"), id("fnNodes"), id("env"))),
                        let_("dWithRes", TV3SmtDom, updDom("dArgs", { ssa: call("map_set", acc(id("dArgs"), "ssa"), lit("result"), id("vname")) })),
                        let_("dPost", TV3SmtDom, call("v3_smt_assume_callee_posts", id("dWithRes"), id("ccs"), lit(0), id("cclen"))),
                        updDom("dPost", { ssa: id("exprSsaMap") }),
                    ], [id("dEval")]),
                ], [id("dEval")]),
            ], [id("dEval")])])])])])]),
        ], [id("dEval")]),
    ], [id("dEval")])])])])),
    // 2. Link affine equality or interval bounds for Int expressions
    let_("vt", TStr, call("map_get", acc(id("dLen"), "varTypes"), id("vname"), lit(""))),
    let_("dNum", TV3SmtDom, if_(bin("and", call("v3_smt_is_int_type", id("vt")), un("not", call("v3_smt_is_nonint_expr", id("expr"), id("dLen")))), [
        let_("af", TV3SmtAff, call("v3_smt_to_aff", id("expr"), id("dLen"), lit(0))),
        let_("dAf", TV3SmtDom, if_(acc(id("af"), "ok"), [
            call("v3_smt_link_eq", id("dLen"), id("vname"), acc(id("af"), "vname"), acc(id("af"), "off")),
        ], [id("dLen")])),
        let_("iv", TV3SmtIv, call("v3_smt_eval_iv", id("expr"), id("dAf"), lit(0))),
        let_("dLo", TV3SmtDom, if_(acc(id("iv"), "hasLo"), [call("v3_smt_add_diff", id("dAf"), lit("@0"), id("vname"), bin("-", lit(0), acc(id("iv"), "lo")))], [id("dAf")])),
        let_("dHi", TV3SmtDom, if_(acc(id("iv"), "hasHi"), [call("v3_smt_add_diff", id("dLo"), id("vname"), lit("@0"), acc(id("iv"), "hi"))], [id("dLo")])),
        if_(acc(id("iv"), "neqZero"), [call("v3_smt_add_neq_const", id("dHi"), id("vname"), lit(0))], [id("dHi")]),
    ], [
        // 3. Boolean expressions: record known truth value
        if_(bin("==", id("vt"), lit("Bool")), [
            let_("be", TInt, call("v3_smt_entails", id("expr"), id("dLen"), lit(0))),
            if_(bin("==", id("be"), lit(1)), [updDom("dLen", { bTrue: call("map_set", acc(id("dLen"), "bTrue"), id("vname"), lit(1)) })], [
                if_(bin("==", id("be"), lit(-1)), [updDom("dLen", { bFalse: call("map_set", acc(id("dLen"), "bFalse"), id("vname"), lit(1)) })], [id("dLen")]),
            ]),
        ], [id("dLen")]),
    ])),
    updDom("dNum", { ssa: acc(id("dom"), "ssa") }),
]);

// Bellman-Ford DBM integer model extraction (for verified counterexample witnesses)
const FN_V3_SMT_BF_INIT = fnDef("v3_smt_bf_init", [["dom", TV3SmtDom], ["i", TInt], ["vals", TInt]], TInt, [
    if_(bin(">=", id("i"), acc(id("dom"), "varCnt")), [id("vals")], [
        let_("v", TStr, call("map_get", acc(id("dom"), "vars"), call("intToString", id("i")), lit(""))),
        let_("initV", TInt, if_(bin("==", id("v"), lit("@0")), [lit(0)], [
            let_("kHi", TStr, bin("+", id("v"), lit("|@0"))),
            if_(call("map_has", acc(id("dom"), "diffHas"), id("kHi")), [call("map_get", acc(id("dom"), "diffs"), id("kHi"), lit(0))], [
                let_("kLo", TStr, bin("+", lit("@0|"), id("v"))),
                if_(call("map_has", acc(id("dom"), "diffHas"), id("kLo")), [bin("-", lit(0), call("map_get", acc(id("dom"), "diffs"), id("kLo"), lit(0)))], [lit(0)]),
            ]),
        ])),
        call("v3_smt_bf_init", id("dom"), bin("+", id("i"), lit(1)), call("map_set", id("vals"), id("v"), id("initV"))),
    ]),
]);

const FN_V3_SMT_BF_INNER = fnDef("v3_smt_bf_inner", [["dom", TV3SmtDom], ["u", TStr], ["bi", TInt], ["vals", TInt]], TInt, [
    if_(bin(">=", id("bi"), acc(id("dom"), "varCnt")), [id("vals")], [
        let_("v", TStr, call("map_get", acc(id("dom"), "vars"), call("intToString", id("bi")), lit(""))),
        let_("kuv", TStr, strCat(id("u"), lit("|"), id("v"))),
        let_("v2", TInt, if_(call("map_has", acc(id("dom"), "diffHas"), id("kuv")), [
            let_("c", TInt, call("map_get", acc(id("dom"), "diffs"), id("kuv"), lit(0))),
            let_("vu", TInt, call("map_get", id("vals"), id("u"), lit(0))),
            let_("vv", TInt, call("map_get", id("vals"), id("v"), lit(0))),
            if_(bin(">", bin("-", id("vu"), id("vv")), id("c")), [
                if_(bin("!=", id("u"), lit("@0")), [call("map_set", id("vals"), id("u"), bin("+", id("vv"), id("c")))], [
                    call("map_set", id("vals"), id("v"), bin("-", lit(0), id("c"))),
                ]),
            ], [id("vals")]),
        ], [id("vals")])),
        call("v3_smt_bf_inner", id("dom"), id("u"), bin("+", id("bi"), lit(1)), id("v2")),
    ]),
]);

const FN_V3_SMT_BF_PASS = fnDef("v3_smt_bf_pass", [["dom", TV3SmtDom], ["ai", TInt], ["vals", TInt]], TInt, [
    if_(bin(">=", id("ai"), acc(id("dom"), "varCnt")), [id("vals")], [
        let_("u", TStr, call("map_get", acc(id("dom"), "vars"), call("intToString", id("ai")), lit(""))),
        let_("v2", TInt, call("v3_smt_bf_inner", id("dom"), id("u"), lit(0), id("vals"))),
        call("v3_smt_bf_pass", id("dom"), bin("+", id("ai"), lit(1)), id("v2")),
    ]),
]);

const FN_V3_SMT_BF_ROUNDS = fnDef("v3_smt_bf_rounds", [["dom", TV3SmtDom], ["rem", TInt], ["vals", TInt]], TInt, [
    if_(bin("<=", id("rem"), lit(0)), [id("vals")], [
        call("v3_smt_bf_rounds", id("dom"), bin("-", id("rem"), lit(1)), call("v3_smt_bf_pass", id("dom"), lit(0), id("vals"))),
    ]),
]);

const FN_V3_SMT_EXTRACT_PARAM_VALS = fnDef("v3_smt_extract_param_vals", [
    ["ps", TInt], ["i", TInt], ["len", TInt], ["rawVals", TInt], ["dom", TV3SmtDom], ["out", TInt],
], TInt, [
    if_(bin(">=", id("i"), id("len")), [id("out")], [
        let_("p", TInt, call("json_at", id("ps"), id("i"))),
        let_("pnm", TStr, call("json_field_str", id("p"), lit("name"))),
        let_("pk", TInt, if_(call("json_has", id("p"), lit("type")), [call("v3_type_eval_kind", call("json_field", id("p"), lit("type")))], [lit(1)])),
        let_("pv", TInt, if_(bin("==", id("pk"), lit(2)), [
            if_(call("map_has", acc(id("dom"), "bTrue"), id("pnm")), [lit(1)], [lit(0)]),
        ], [call("map_get", id("rawVals"), id("pnm"), lit(0))])),
        call("v3_smt_extract_param_vals", id("ps"), bin("+", id("i"), lit(1)), id("len"), id("rawVals"), id("dom"), call("map_set", id("out"), id("pnm"), id("pv"))),
    ]),
]);

// Verify all postconditions of `fnNode` at a leaf return state `domRes`
const FN_V3_SMT_CHECK_POSTS_LEAF = fnDef("v3_smt_check_posts_leaf", [
    ["cs", TInt], ["i", TInt], ["len", TInt], ["domRes", TV3SmtDom], ["fnNode", TInt], ["ps", TInt], ["fnNodes", TInt],
], TV3SmtRes, [
    if_(bin(">=", id("i"), id("len")), [recExpr("V3SmtRes", { status: lit(1), err: lit("") })], [
        let_("c", TInt, call("json_at", id("cs"), id("i"))),
        if_(bin("==", call("json_field_str", id("c"), lit("kind")), lit("post")), [
            if_(un("not", call("json_has", id("c"), lit("condition"))), [
                recExpr("V3SmtRes", { status: lit(0), err: lit("") }),
            ], [
                let_("cond", TInt, call("json_field", id("c"), lit("condition"))),
                let_("ent", TInt, call("v3_smt_entails", id("cond"), id("domRes"), lit(0))),
                if_(bin("==", id("ent"), lit(1)), [
                    call("v3_smt_check_posts_leaf", id("cs"), bin("+", id("i"), lit(1)), id("len"), id("domRes"), id("fnNode"), id("ps"), id("fnNodes")),
                ], [
                    // Try refuting postcondition via DBM model + concrete verification
                    let_("domNeg", TV3SmtDom, call("v3_smt_assume", id("domRes"), id("cond"), lit(true), lit(0))),
                    if_(acc(id("domNeg"), "unsat"), [
                        call("v3_smt_check_posts_leaf", id("cs"), bin("+", id("i"), lit(1)), id("len"), id("domRes"), id("fnNode"), id("ps"), id("fnNodes")),
                    ], [
                        let_("plen", TInt, call("json_len", id("ps"))),
                        let_("ceErr", TStr, if_(call("v3_all_params_eval", id("ps"), lit(0), id("plen")), [
                            let_("rawM", TInt, call("v3_smt_bf_rounds", id("domNeg"), acc(id("domNeg"), "varCnt"), call("v3_smt_bf_init", id("domNeg"), lit(0), call("map_new")))),
                            let_("pVals", TInt, call("v3_smt_extract_param_vals", id("ps"), lit(0), id("plen"), id("rawM"), id("domNeg"), call("map_new"))),
                            call("v3_test_post_one", id("fnNode"), id("ps"), id("pVals"), id("fnNodes")),
                        ], [lit("")])),
                        if_(bin("!=", id("ceErr"), lit("")), [
                            recExpr("V3SmtRes", { status: lit(-1), err: id("ceErr") }),
                        ], [
                            // Sound symbolic contradiction for non-Int params (e.g., string_byte_at with post result < 0)
                            if_(bin("and", bin("==", id("ent"), lit(-1)), bin("and", un("not", acc(id("domRes"), "dropped")), un("not", acc(id("domRes"), "unsat")))), [
                                recExpr("V3SmtRes", {
                                    status: lit(-1),
                                    err: strCat(lit("{\"error\":\"contract_failure\",\"nodeId\":\""), call("v3_json_id", id("fnNode")),
                                        lit("\",\"contractId\":\""), call("v3_json_id", id("c")),
                                        lit("\",\"functionName\":\""), call("json_field_str", id("fnNode"), lit("name")),
                                        lit("\",\"counterexample\":{}}")),
                                }),
                            ], [recExpr("V3SmtRes", { status: lit(0), err: lit("") })]),
                        ]),
                    ]),
                ]),
            ]),
        ], [
            call("v3_smt_check_posts_leaf", id("cs"), bin("+", id("i"), lit(1)), id("len"), id("domRes"), id("fnNode"), id("ps"), id("fnNodes")),
        ]),
    ]),
]);

const FN_V3_SMT_COMBINE_RES = fnDef("v3_smt_combine_res", [["r1", TV3SmtRes], ["r2", TV3SmtRes]], TV3SmtRes, [
    if_(bin("==", acc(id("r1"), "status"), lit(-1)), [id("r1")], [
        if_(bin("==", acc(id("r2"), "status"), lit(-1)), [id("r2")], [
            if_(bin("and", bin("==", acc(id("r1"), "status"), lit(1)), bin("==", acc(id("r2"), "status"), lit(1))), [id("r1")], [
                recExpr("V3SmtRes", { status: lit(0), err: lit("") }),
            ]),
        ]),
    ]),
]);

// Recursively split nested `if` inside `let vnm = rhs` and continue verifying body
const FN_V3_SMT_BIND_LET_CONT = fnDef("v3_smt_bind_let_cont", [
    ["vnm", TStr], ["fresh", TStr], ["rhs", TInt], ["vt", TStr], ["dom", TV3SmtDom],
    ["arr", TInt], ["nextI", TInt], ["len", TInt], ["isLast", TBool],
    ["cs", TInt], ["clen", TInt], ["fnNode", TInt], ["ps", TInt], ["fnNodes", TInt], ["env", TV3Env], ["origSsa", TInt],
], TV3SmtRes, [
    if_(acc(id("dom"), "unsat"), [recExpr("V3SmtRes", { status: lit(1), err: lit("") })], [
        let_("rk", TStr, call("json_field_str", id("rhs"), lit("kind"))),
        if_(bin("and", bin("==", id("rk"), lit("if")), bin(">", acc(id("dom"), "splits"), lit(0))), [
            let_("cN", TInt, call("json_field", id("rhs"), lit("condition"))),
            let_("th", TInt, call("json_field", id("rhs"), lit("then"))),
            let_("el", TInt, call("json_field", id("rhs"), lit("else"))),
            let_("thLen", TInt, call("json_len", id("th"))),
            let_("elLen", TInt, if_(bin(">=", id("el"), lit(0)), [call("json_len", id("el"))], [lit(0)])),
            if_(bin("and", bin("==", id("thLen"), lit(1)), bin("==", id("elLen"), lit(1))), [
                let_("dBase", TV3SmtDom, updDom("dom", { splits: bin("-", acc(id("dom"), "splits"), lit(1)) })),
                let_("dT", TV3SmtDom, call("v3_smt_assume", id("dBase"), id("cN"), lit(false), lit(0))),
                let_("rT", TV3SmtRes, call("v3_smt_bind_let_cont", id("vnm"), id("fresh"), call("json_at", id("th"), lit(0)), id("vt"), id("dT"), id("arr"), id("nextI"), id("len"), id("isLast"), id("cs"), id("clen"), id("fnNode"), id("ps"), id("fnNodes"), id("env"), id("origSsa"))),
                if_(bin("==", acc(id("rT"), "status"), lit(-1)), [id("rT")], [
                    let_("dE", TV3SmtDom, call("v3_smt_assume", id("dBase"), id("cN"), lit(true), lit(0))),
                    let_("rE", TV3SmtRes, call("v3_smt_bind_let_cont", id("vnm"), id("fresh"), call("json_at", id("el"), lit(0)), id("vt"), id("dE"), id("arr"), id("nextI"), id("len"), id("isLast"), id("cs"), id("clen"), id("fnNode"), id("ps"), id("fnNodes"), id("env"), id("origSsa"))),
                    call("v3_smt_combine_res", id("rT"), id("rE")),
                ]),
            ], [recExpr("V3SmtRes", { status: lit(0), err: lit("") })]),
        ], [
            let_("curSsa", TInt, acc(id("dom"), "ssa")),
            let_("d1", TV3SmtDom, updDom("dom", {
                ssa: call("map_set", id("curSsa"), id("vnm"), id("fresh")),
                varTypes: call("map_set", acc(id("dom"), "varTypes"), id("fresh"), id("vt")),
            })),
            let_("d2", TV3SmtDom, call("v3_smt_bind_var", id("d1"), id("fresh"), id("rhs"), id("curSsa"), id("fnNodes"), id("env"))),
            if_(id("isLast"), [
                let_("dLeaf", TV3SmtDom, updDom("d2", { ssa: call("map_set", id("origSsa"), lit("result"), id("fresh")) })),
                call("v3_smt_check_posts_leaf", id("cs"), lit(0), id("clen"), id("dLeaf"), id("fnNode"), id("ps"), id("fnNodes")),
            ], [call("v3_smt_verify_body", id("arr"), id("nextI"), id("len"), id("d2"), id("cs"), id("clen"), id("fnNode"), id("ps"), id("fnNodes"), id("env"), id("origSsa"))]),
        ]),
    ]),
]);

// Path-sensitive body verifier for postconditions
const FN_V3_SMT_VERIFY_BODY = fnDef("v3_smt_verify_body", [
    ["arr", TInt], ["i", TInt], ["len", TInt], ["dom", TV3SmtDom], ["cs", TInt], ["clen", TInt], ["fnNode", TInt], ["ps", TInt], ["fnNodes", TInt], ["env", TV3Env], ["origSsa", TInt],
], TV3SmtRes, [
    if_(acc(id("dom"), "unsat"), [recExpr("V3SmtRes", { status: lit(1), err: lit("") })], [
        if_(bin(">=", id("i"), id("len")), [recExpr("V3SmtRes", { status: lit(0), err: lit("") })], [
            let_("e", TInt, call("json_at", id("arr"), id("i"))),
            let_("ek", TStr, call("json_field_str", id("e"), lit("kind"))),
            let_("isLast", TBool, bin("==", bin("+", id("i"), lit(1)), id("len"))),
            if_(bin("==", id("ek"), lit("let")), [
                let_("vnm", TStr, call("json_field_str", id("e"), lit("name"))),
                let_("valN", TInt, call("json_field", id("e"), lit("value"))),
                let_("tf", TInt, call("json_field", id("e"), lit("type"))),
                let_("vt", TStr, if_(bin(">=", id("tf"), lit(0)), [call("v3_type_str", id("tf"), acc(id("env"), "aliasMap"))], [lit("")])),
                let_("seq", TInt, acc(id("dom"), "ssaSeq")),
                let_("fresh", TStr, if_(call("map_has", acc(id("dom"), "ssa"), id("vnm")), [strCat(id("vnm"), lit("$"), call("intToString", id("seq")))], [id("vnm")])),
                let_("dSeq", TV3SmtDom, updDom("dom", { ssaSeq: bin("+", id("seq"), lit(1)) })),
                call("v3_smt_bind_let_cont", id("vnm"), id("fresh"), id("valN"), id("vt"), id("dSeq"), id("arr"), bin("+", id("i"), lit(1)), id("len"), id("isLast"), id("cs"), id("clen"), id("fnNode"), id("ps"), id("fnNodes"), id("env"), id("origSsa")),
            ], [if_(un("not", id("isLast")), [
                call("v3_smt_verify_body", id("arr"), bin("+", id("i"), lit(1)), id("len"), id("dom"), id("cs"), id("clen"), id("fnNode"), id("ps"), id("fnNodes"), id("env"), id("origSsa")),
            ], [
                // Last expression (return value)
                if_(bin("==", id("ek"), lit("if")), [
                    if_(bin("<=", acc(id("dom"), "splits"), lit(0)), [recExpr("V3SmtRes", { status: lit(0), err: lit("") })], [
                        let_("cN", TInt, call("json_field", id("e"), lit("condition"))),
                        let_("th", TInt, call("json_field", id("e"), lit("then"))),
                        let_("el", TInt, call("json_field", id("e"), lit("else"))),
                        let_("elLen", TInt, if_(bin(">=", id("el"), lit(0)), [call("json_len", id("el"))], [lit(0)])),
                        if_(bin("<=", id("elLen"), lit(0)), [recExpr("V3SmtRes", { status: lit(0), err: lit("") })], [
                            let_("dBase", TV3SmtDom, updDom("dom", { splits: bin("-", acc(id("dom"), "splits"), lit(1)) })),
                            let_("dT", TV3SmtDom, call("v3_smt_assume", id("dBase"), id("cN"), lit(false), lit(0))),
                            let_("rT", TV3SmtRes, call("v3_smt_verify_body", id("th"), lit(0), call("json_len", id("th")), id("dT"), id("cs"), id("clen"), id("fnNode"), id("ps"), id("fnNodes"), id("env"), id("origSsa"))),
                            if_(bin("==", acc(id("rT"), "status"), lit(-1)), [id("rT")], [
                                let_("dE", TV3SmtDom, call("v3_smt_assume", id("dBase"), id("cN"), lit(true), lit(0))),
                                let_("rE", TV3SmtRes, call("v3_smt_verify_body", id("el"), lit(0), id("elLen"), id("dE"), id("cs"), id("clen"), id("fnNode"), id("ps"), id("fnNodes"), id("env"), id("origSsa"))),
                                call("v3_smt_combine_res", id("rT"), id("rE")),
                            ]),
                        ]),
                    ]),
                ], [if_(bin("==", id("ek"), lit("block")), [
                    let_("bd", TInt, call("json_field", id("e"), lit("body"))),
                    call("v3_smt_verify_body", id("bd"), lit(0), call("json_len", id("bd")), id("dom"), id("cs"), id("clen"), id("fnNode"), id("ps"), id("fnNodes"), id("env"), id("origSsa")),
                ], [
                    let_("retT", TStr, call("map_get", acc(id("env"), "fnRetT"), call("json_field_str", id("fnNode"), lit("name")), lit(""))),
                    let_("d0", TV3SmtDom, updDom("dom", {
                        varTypes: call("map_set", acc(id("dom"), "varTypes"), lit("result"), id("retT")),
                    })),
                    let_("d1", TV3SmtDom, call("v3_smt_bind_var", id("d0"), lit("result"), id("e"), acc(id("dom"), "ssa"), id("fnNodes"), id("env"))),
                    let_("dLeaf", TV3SmtDom, updDom("d1", { ssa: call("map_set", id("origSsa"), lit("result"), lit("result")) })),
                    call("v3_smt_check_posts_leaf", id("cs"), lit(0), id("clen"), id("dLeaf"), id("fnNode"), id("ps"), id("fnNodes")),
                ])])]),
            ]),
        ]),
    ]),
]);

// Initialize V3SmtDom with function params + types + implicit bounds + all pre contracts
const FN_V3_SMT_INIT_PARAMS = fnDef("v3_smt_init_params", [["dom", TV3SmtDom], ["ps", TInt], ["i", TInt], ["len", TInt], ["am", TInt]], TV3SmtDom, [
    if_(bin(">=", id("i"), id("len")), [id("dom")], [
        let_("p", TInt, call("json_at", id("ps"), id("i"))),
        let_("pnm", TStr, call("json_field_str", id("p"), lit("name"))),
        let_("tf", TInt, call("json_field", id("p"), lit("type"))),
        let_("pt", TStr, if_(bin(">=", id("tf"), lit(0)), [call("v3_type_str", id("tf"), id("am"))], [lit("Int")])),
        let_("d1", TV3SmtDom, updDom("dom", {
            ssa: call("map_set", acc(id("dom"), "ssa"), id("pnm"), id("pnm")),
            varTypes: call("map_set", acc(id("dom"), "varTypes"), id("pnm"), id("pt")),
        })),
        call("v3_smt_init_params", id("d1"), id("ps"), bin("+", id("i"), lit(1)), id("len"), id("am")),
    ]),
]);

const FN_V3_SMT_ASSUME_PRES = fnDef("v3_smt_assume_pres", [["dom", TV3SmtDom], ["cs", TInt], ["i", TInt], ["len", TInt]], TV3SmtDom, [
    if_(bin("or", acc(id("dom"), "unsat"), bin(">=", id("i"), id("len"))), [id("dom")], [
        let_("c", TInt, call("json_at", id("cs"), id("i"))),
        let_("ck", TStr, call("json_field_str", id("c"), lit("kind"))),
        let_("d2", TV3SmtDom, if_(bin("==", id("ck"), lit("pre")), [
            if_(call("json_has", id("c"), lit("condition")), [
                call("v3_smt_assume", id("dom"), call("json_field", id("c"), lit("condition")), lit(false), lit(0)),
            ], [updDom("dom", { dropped: lit(true) })]),
        ], [id("dom")])),
        call("v3_smt_assume_pres", id("d2"), id("cs"), bin("+", id("i"), lit(1)), id("len")),
    ]),
]);

const FN_V3_SMT_HAS_UNMODELED_CONTRACT = fnDef("v3_smt_has_unmodeled_contract", [["cs", TInt], ["i", TInt], ["len", TInt]], TBool, [
    if_(bin(">=", id("i"), id("len")), [lit(false)], [
        let_("c", TInt, call("json_at", id("cs"), id("i"))),
        let_("ck", TStr, call("json_field_str", id("c"), lit("kind"))),
        if_(bin("or", bin("and", bin("!=", id("ck"), lit("pre")), bin("!=", id("ck"), lit("post"))), un("not", call("json_has", id("c"), lit("condition")))), [
            lit(true),
        ], [call("v3_smt_has_unmodeled_contract", id("cs"), bin("+", id("i"), lit(1)), id("len"))]),
    ]),
]);

// Callsite precondition verification across all expressions of a caller function
const FN_V3_SMT_CHECK_CALLEE_PRES = fnDef("v3_smt_check_callee_pres", [
    ["ccs", TInt], ["i", TInt], ["len", TInt], ["domCallee", TV3SmtDom], ["callerFn", TInt], ["calleeFn", TInt], ["callNode", TInt], ["callerPs", TInt], ["fnNodes", TInt],
], TV3SmtRes, [
    if_(bin(">=", id("i"), id("len")), [recExpr("V3SmtRes", { status: lit(1), err: lit("") })], [
        let_("c", TInt, call("json_at", id("ccs"), id("i"))),
        if_(bin("==", call("json_field_str", id("c"), lit("kind")), lit("pre")), [
            if_(un("not", call("json_has", id("c"), lit("condition"))), [
                recExpr("V3SmtRes", { status: lit(0), err: lit("") }),
            ], [
                let_("cond", TInt, call("json_field", id("c"), lit("condition"))),
                let_("ent", TInt, call("v3_smt_entails", id("cond"), id("domCallee"), lit(0))),
                if_(bin("==", id("ent"), lit(1)), [
                    call("v3_smt_check_callee_pres", id("ccs"), bin("+", id("i"), lit(1)), id("len"), id("domCallee"), id("callerFn"), id("calleeFn"), id("callNode"), id("callerPs"), id("fnNodes")),
                ], [
                    let_("domNeg", TV3SmtDom, call("v3_smt_assume", id("domCallee"), id("cond"), lit(true), lit(0))),
                    if_(acc(id("domNeg"), "unsat"), [
                        call("v3_smt_check_callee_pres", id("ccs"), bin("+", id("i"), lit(1)), id("len"), id("domCallee"), id("callerFn"), id("calleeFn"), id("callNode"), id("callerPs"), id("fnNodes")),
                    ], [
                        let_("plen", TInt, call("json_len", id("callerPs"))),
                        let_("ceErr", TStr, if_(call("v3_all_params_eval", id("callerPs"), lit(0), id("plen")), [
                            let_("rawM", TInt, call("v3_smt_bf_rounds", id("domNeg"), acc(id("domNeg"), "varCnt"), call("v3_smt_bf_init", id("domNeg"), lit(0), call("map_new")))),
                            let_("pVals", TInt, call("v3_smt_extract_param_vals", id("callerPs"), lit(0), id("plen"), id("rawM"), id("domNeg"), call("map_new"))),
                            let_("csE", TStr, call("v3_test_cs_one", id("callerFn"), id("pVals"), id("fnNodes"))),
                            if_(bin("!=", id("csE"), lit("")), [
                                let_("ceParams", TStr, call("v3_format_ce", id("callerPs"), lit(0), id("plen"), id("pVals"), lit(""))),
                                strCat(lit("{\"error\":\"precondition_not_met\",\"nodeId\":\""), call("v3_json_id", id("callerFn")),
                                    lit("\",\"callSiteId\":\""), call("v3_json_id", id("callNode")),
                                    lit("\",\"callerName\":\""), call("json_field_str", id("callerFn"), lit("name")),
                                    lit("\",\"calleeName\":\""), call("json_field_str", id("calleeFn"), lit("name")),
                                    lit("\",\"counterexample\":{"), id("ceParams"), lit("}}")),
                            ], [lit("")]),
                        ], [lit("")])),
                        if_(bin("!=", id("ceErr"), lit("")), [
                            recExpr("V3SmtRes", { status: lit(-1), err: id("ceErr") }),
                        ], [
                            if_(bin("and", bin("==", id("ent"), lit(-1)), bin("and", un("not", acc(id("domCallee"), "dropped")), un("not", acc(id("domCallee"), "unsat")))), [
                                recExpr("V3SmtRes", {
                                    status: lit(-1),
                                    err: strCat(lit("{\"error\":\"precondition_not_met\",\"nodeId\":\""), call("v3_json_id", id("callerFn")),
                                        lit("\",\"callSiteId\":\""), call("v3_json_id", id("callNode")),
                                        lit("\",\"callerName\":\""), call("json_field_str", id("callerFn"), lit("name")),
                                        lit("\",\"calleeName\":\""), call("json_field_str", id("calleeFn"), lit("name")),
                                        lit("\",\"counterexample\":{}}")),
                                }),
                            ], [recExpr("V3SmtRes", { status: lit(0), err: lit("") })]),
                        ]),
                    ]),
                ]),
            ]),
        ], [
            call("v3_smt_check_callee_pres", id("ccs"), bin("+", id("i"), lit(1)), id("len"), id("domCallee"), id("callerFn"), id("calleeFn"), id("callNode"), id("callerPs"), id("fnNodes")),
        ]),
    ]),
]);

const FN_V3_SMT_CS_LIST = fnDef("v3_smt_cs_list", [
    ["arr", TInt], ["i", TInt], ["len", TInt], ["dom", TV3SmtDom], ["callerFn", TInt], ["callerPs", TInt], ["fnNodes", TInt], ["env", TV3Env],
], TV3SmtRes, [
    if_(bin("or", acc(id("dom"), "unsat"), bin(">=", id("i"), id("len"))), [recExpr("V3SmtRes", { status: lit(1), err: lit("") })], [
        let_("e", TInt, call("json_at", id("arr"), id("i"))),
        let_("ek", TStr, call("json_field_str", id("e"), lit("kind"))),
        let_("r1", TV3SmtRes, call("v3_smt_cs_expr", id("e"), id("dom"), id("callerFn"), id("callerPs"), id("fnNodes"), id("env"))),
        if_(bin("==", acc(id("r1"), "status"), lit(-1)), [id("r1")], [
            let_("dNext", TV3SmtDom, if_(bin("==", id("ek"), lit("let")), [
                let_("vnm", TStr, call("json_field_str", id("e"), lit("name"))),
                let_("valN", TInt, call("json_field", id("e"), lit("value"))),
                let_("tf", TInt, call("json_field", id("e"), lit("type"))),
                let_("vt", TStr, if_(bin(">=", id("tf"), lit(0)), [call("v3_type_str", id("tf"), acc(id("env"), "aliasMap"))], [lit("")])),
                let_("seq", TInt, acc(id("dom"), "ssaSeq")),
                let_("fresh", TStr, if_(call("map_has", acc(id("dom"), "ssa"), id("vnm")), [strCat(id("vnm"), lit("$"), call("intToString", id("seq")))], [id("vnm")])),
                let_("curSsa", TInt, acc(id("dom"), "ssa")),
                let_("d1", TV3SmtDom, updDom("dom", {
                    ssa: call("map_set", id("curSsa"), id("vnm"), id("fresh")),
                    ssaSeq: bin("+", id("seq"), lit(1)),
                    varTypes: call("map_set", acc(id("dom"), "varTypes"), id("fresh"), id("vt")),
                })),
                call("v3_smt_bind_var", id("d1"), id("fresh"), id("valN"), id("curSsa"), id("fnNodes"), id("env")),
            ], [id("dom")])),
            let_("r2", TV3SmtRes, call("v3_smt_cs_list", id("arr"), bin("+", id("i"), lit(1)), id("len"), id("dNext"), id("callerFn"), id("callerPs"), id("fnNodes"), id("env"))),
            call("v3_smt_combine_res", id("r1"), id("r2")),
        ]),
    ]),
]);

const FN_V3_SMT_CS_FIELDS = fnDef("v3_smt_cs_fields", [
    ["fs", TInt], ["i", TInt], ["len", TInt], ["dom", TV3SmtDom], ["callerFn", TInt], ["callerPs", TInt], ["fnNodes", TInt], ["env", TV3Env],
], TV3SmtRes, [
    if_(bin(">=", id("i"), id("len")), [recExpr("V3SmtRes", { status: lit(1), err: lit("") })], [
        let_("r1", TV3SmtRes, call("v3_smt_cs_expr", call("json_field", call("json_at", id("fs"), id("i")), lit("value")), id("dom"), id("callerFn"), id("callerPs"), id("fnNodes"), id("env"))),
        if_(bin("==", acc(id("r1"), "status"), lit(-1)), [id("r1")], [
            call("v3_smt_combine_res", id("r1"), call("v3_smt_cs_fields", id("fs"), bin("+", id("i"), lit(1)), id("len"), id("dom"), id("callerFn"), id("callerPs"), id("fnNodes"), id("env"))),
        ]),
    ]),
]);

const FN_V3_SMT_CS_ARMS = fnDef("v3_smt_cs_arms", [
    ["arms", TInt], ["i", TInt], ["len", TInt], ["dom", TV3SmtDom], ["callerFn", TInt], ["callerPs", TInt], ["fnNodes", TInt], ["env", TV3Env],
], TV3SmtRes, [
    if_(bin(">=", id("i"), id("len")), [recExpr("V3SmtRes", { status: lit(1), err: lit("") })], [
        let_("bd", TInt, call("json_field", call("json_at", id("arms"), id("i")), lit("body"))),
        let_("r1", TV3SmtRes, call("v3_smt_cs_list", id("bd"), lit(0), call("json_len", id("bd")), id("dom"), id("callerFn"), id("callerPs"), id("fnNodes"), id("env"))),
        if_(bin("==", acc(id("r1"), "status"), lit(-1)), [id("r1")], [
            call("v3_smt_combine_res", id("r1"), call("v3_smt_cs_arms", id("arms"), bin("+", id("i"), lit(1)), id("len"), id("dom"), id("callerFn"), id("callerPs"), id("fnNodes"), id("env"))),
        ]),
    ]),
]);

const FN_V3_SMT_CS_EXPR = fnDef("v3_smt_cs_expr", [
    ["e", TInt], ["dom", TV3SmtDom], ["callerFn", TInt], ["callerPs", TInt], ["fnNodes", TInt], ["env", TV3Env],
], TV3SmtRes, [
    if_(acc(id("dom"), "unsat"), [recExpr("V3SmtRes", { status: lit(1), err: lit("") })], [
        let_("k", TStr, call("json_field_str", id("e"), lit("kind"))),
        match_(
            id("k"),
            arm(litPat("call"), blk(
                let_("args", TInt, call("json_field", id("e"), lit("args"))),
                let_("alen", TInt, call("json_len", id("args"))),
                let_("rArgs", TV3SmtRes, call("v3_smt_cs_list", id("args"), lit(0), id("alen"), id("dom"), id("callerFn"), id("callerPs"), id("fnNodes"), id("env"))),
                if_(bin("==", acc(id("rArgs"), "status"), lit(-1)), [id("rArgs")], [
                    let_("fnN", TInt, call("json_field", id("e"), lit("fn"))),
                    if_(bin("==", call("json_field_str", id("fnN"), lit("kind")), lit("ident")), [
                        let_("cn", TStr, call("json_field_str", id("fnN"), lit("name"))),
                        if_(call("map_has", id("fnNodes"), id("cn")), [
                            let_("cfn", TInt, call("map_get", id("fnNodes"), id("cn"), lit(-1))),
                            let_("ccs", TInt, call("json_field", id("cfn"), lit("contracts"))),
                            let_("cclen", TInt, if_(bin(">=", id("ccs"), lit(0)), [call("json_len", id("ccs"))], [lit(0)])),
                            if_(call("v3_has_pre_contracts", id("ccs"), lit(0), id("cclen")), [
                                let_("cps", TInt, call("json_field", id("cfn"), lit("params"))),
                                let_("cplen", TInt, call("json_len", id("cps"))),
                                if_(bin("!=", id("cplen"), id("alen")), [recExpr("V3SmtRes", { status: lit(0), err: lit("") })], [
                                    let_("dCallee", TV3SmtDom, call("v3_smt_bind_args", id("dom"), acc(id("dom"), "ssa"), call("map_new"), id("cps"), id("args"), lit(0), id("cplen"), id("fnNodes"), id("env"))),
                                    let_("rPre", TV3SmtRes, call("v3_smt_check_callee_pres", id("ccs"), lit(0), id("cclen"), id("dCallee"), id("callerFn"), id("cfn"), id("e"), id("callerPs"), id("fnNodes"))),
                                    call("v3_smt_combine_res", id("rArgs"), id("rPre")),
                                ]),
                            ], [id("rArgs")]),
                        ], [id("rArgs")]),
                    ], [
                        // Indirect call when module has pre-contracted functions -> fail closed!
                        if_(acc(id("env"), "hasPre"), [recExpr("V3SmtRes", { status: lit(0), err: lit("") })], [id("rArgs")]),
                    ]),
                ]),
            )),
            arm(litPat("ident"), blk(
                // First-class reference to a pre-contracted function escapes -> fail closed!
                let_("nm", TStr, call("json_field_str", id("e"), lit("name"))),
                if_(bin("and", un("not", call("map_has", acc(id("dom"), "ssa"), id("nm"))), call("map_has", id("fnNodes"), id("nm"))), [
                    let_("cfn", TInt, call("map_get", id("fnNodes"), id("nm"), lit(-1))),
                    let_("ccs", TInt, call("json_field", id("cfn"), lit("contracts"))),
                    let_("cclen", TInt, if_(bin(">=", id("ccs"), lit(0)), [call("json_len", id("ccs"))], [lit(0)])),
                    if_(call("v3_has_pre_contracts", id("ccs"), lit(0), id("cclen")), [
                        recExpr("V3SmtRes", { status: lit(0), err: lit("") }),
                    ], [recExpr("V3SmtRes", { status: lit(1), err: lit("") })]),
                ], [recExpr("V3SmtRes", { status: lit(1), err: lit("") })]),
            )),
            arm(litPat("if"), blk(
                let_("cN", TInt, call("json_field", id("e"), lit("condition"))),
                let_("rC", TV3SmtRes, call("v3_smt_cs_expr", id("cN"), id("dom"), id("callerFn"), id("callerPs"), id("fnNodes"), id("env"))),
                if_(bin("==", acc(id("rC"), "status"), lit(-1)), [id("rC")], [
                    let_("th", TInt, call("json_field", id("e"), lit("then"))),
                    let_("dT", TV3SmtDom, call("v3_smt_assume", id("dom"), id("cN"), lit(false), lit(0))),
                    let_("rT", TV3SmtRes, call("v3_smt_cs_list", id("th"), lit(0), call("json_len", id("th")), id("dT"), id("callerFn"), id("callerPs"), id("fnNodes"), id("env"))),
                    let_("rCT", TV3SmtRes, call("v3_smt_combine_res", id("rC"), id("rT"))),
                    if_(bin("==", acc(id("rCT"), "status"), lit(-1)), [id("rCT")], [
                        let_("el", TInt, call("json_field", id("e"), lit("else"))),
                        let_("elLen", TInt, if_(bin(">=", id("el"), lit(0)), [call("json_len", id("el"))], [lit(0)])),
                        if_(bin(">", id("elLen"), lit(0)), [
                            let_("dE", TV3SmtDom, call("v3_smt_assume", id("dom"), id("cN"), lit(true), lit(0))),
                            let_("rE", TV3SmtRes, call("v3_smt_cs_list", id("el"), lit(0), id("elLen"), id("dE"), id("callerFn"), id("callerPs"), id("fnNodes"), id("env"))),
                            call("v3_smt_combine_res", id("rCT"), id("rE")),
                        ], [id("rCT")]),
                    ]),
                ]),
            )),
            arm(litPat("let"), call("v3_smt_cs_expr", call("json_field", id("e"), lit("value")), id("dom"), id("callerFn"), id("callerPs"), id("fnNodes"), id("env"))),
            arm(litPat("block"), blk(
                let_("bd", TInt, call("json_field", id("e"), lit("body"))),
                call("v3_smt_cs_list", id("bd"), lit(0), call("json_len", id("bd")), id("dom"), id("callerFn"), id("callerPs"), id("fnNodes"), id("env")),
            )),
            arm(litPat("binop"), blk(
                let_("lhs", TInt, call("json_field", id("e"), lit("left"))),
                let_("r1", TV3SmtRes, call("v3_smt_cs_expr", id("lhs"), id("dom"), id("callerFn"), id("callerPs"), id("fnNodes"), id("env"))),
                if_(bin("==", acc(id("r1"), "status"), lit(-1)), [id("r1")], [
                    let_("bop", TStr, call("json_field_str", id("e"), lit("op"))),
                    let_("dR", TV3SmtDom, if_(bin("or", bin("==", id("bop"), lit("and")), bin("==", id("bop"), lit("implies"))), [
                        call("v3_smt_assume", id("dom"), id("lhs"), lit(false), lit(0)),
                    ], [if_(bin("==", id("bop"), lit("or")), [
                        call("v3_smt_assume", id("dom"), id("lhs"), lit(true), lit(0)),
                    ], [id("dom")])])),
                    call("v3_smt_combine_res", id("r1"), call("v3_smt_cs_expr", call("json_field", id("e"), lit("right")), id("dR"), id("callerFn"), id("callerPs"), id("fnNodes"), id("env"))),
                ]),
            )),
            arm(litPat("unop"), call("v3_smt_cs_expr", call("json_field", id("e"), lit("operand")), id("dom"), id("callerFn"), id("callerPs"), id("fnNodes"), id("env"))),
            arm(litPat("match"), blk(
                let_("r1", TV3SmtRes, call("v3_smt_cs_expr", call("json_field", id("e"), lit("target")), id("dom"), id("callerFn"), id("callerPs"), id("fnNodes"), id("env"))),
                if_(bin("==", acc(id("r1"), "status"), lit(-1)), [id("r1")], [
                    let_("arms", TInt, call("json_field", id("e"), lit("arms"))),
                    call("v3_smt_combine_res", id("r1"), call("v3_smt_cs_arms", id("arms"), lit(0), call("json_len", id("arms")), id("dom"), id("callerFn"), id("callerPs"), id("fnNodes"), id("env"))),
                ]),
            )),
            arm(litPat("array"), blk(
                let_("els", TInt, call("json_field", id("e"), lit("elements"))),
                call("v3_smt_cs_list", id("els"), lit(0), call("json_len", id("els")), id("dom"), id("callerFn"), id("callerPs"), id("fnNodes"), id("env")),
            )),
            arm(litPat("tuple_expr"), blk(
                let_("els", TInt, call("json_field", id("e"), lit("elements"))),
                call("v3_smt_cs_list", id("els"), lit(0), call("json_len", id("els")), id("dom"), id("callerFn"), id("callerPs"), id("fnNodes"), id("env")),
            )),
            arm(litPat("record_expr"), blk(
                let_("fs", TInt, call("json_field", id("e"), lit("fields"))),
                call("v3_smt_cs_fields", id("fs"), lit(0), call("json_len", id("fs")), id("dom"), id("callerFn"), id("callerPs"), id("fnNodes"), id("env")),
            )),
            arm(litPat("enum_constructor"), blk(
                let_("fs", TInt, call("json_field", id("e"), lit("fields"))),
                if_(bin(">=", id("fs"), lit(0)), [call("v3_smt_cs_fields", id("fs"), lit(0), call("json_len", id("fs")), id("dom"), id("callerFn"), id("callerPs"), id("fnNodes"), id("env"))], [recExpr("V3SmtRes", { status: lit(1), err: lit("") })]),
            )),
            arm(litPat("string_interp"), blk(
                let_("ps", TInt, call("json_field", id("e"), lit("parts"))),
                call("v3_smt_cs_list", id("ps"), lit(0), call("json_len", id("ps")), id("dom"), id("callerFn"), id("callerPs"), id("fnNodes"), id("env")),
            )),
            arm(litPat("lambda"), blk(
                if_(acc(id("env"), "hasPre"), [recExpr("V3SmtRes", { status: lit(0), err: lit("") })], [recExpr("V3SmtRes", { status: lit(1), err: lit("") })]),
            )),
            arm(wildPat(), recExpr("V3SmtRes", { status: lit(1), err: lit("") })),
        ),
    ]),
]);

const FN_V3_SMT_VERIFY_DEFS = fnDef("v3_smt_verify_defs", [
    ["defMap", TInt], ["i", TInt], ["len", TInt], ["env", TV3Env], ["accStatus", TInt],
], TV3SmtRes, [
    if_(bin(">=", id("i"), id("len")), [recExpr("V3SmtRes", { status: id("accStatus"), err: lit("") })], [
        let_("d", TInt, call("map_get", id("defMap"), call("intToString", id("i")), lit(-1))),
        if_(bin("!=", call("json_field_str", id("d"), lit("kind")), lit("fn")), [
            call("v3_smt_verify_defs", id("defMap"), bin("+", id("i"), lit(1)), id("len"), id("env"), id("accStatus")),
        ], [
            let_("cs", TInt, call("json_field", id("d"), lit("contracts"))),
            let_("clen", TInt, if_(bin(">=", id("cs"), lit(0)), [call("json_len", id("cs"))], [lit(0)])),
            let_("hasPost", TBool, call("v3_has_post_contracts", id("cs"), lit(0), id("clen"))),
            let_("hasUnmod", TBool, call("v3_smt_has_unmodeled_contract", id("cs"), lit(0), id("clen"))),
            if_(id("hasUnmod"), [
                call("v3_smt_verify_defs", id("defMap"), bin("+", id("i"), lit(1)), id("len"), id("env"), lit(0)),
            ], [
                let_("needWork", TBool, bin("or", id("hasPost"), acc(id("env"), "hasPre"))),
                if_(un("not", id("needWork")), [
                    call("v3_smt_verify_defs", id("defMap"), bin("+", id("i"), lit(1)), id("len"), id("env"), id("accStatus")),
                ], [
                    let_("ps", TInt, call("json_field", id("d"), lit("params"))),
                    let_("plen", TInt, call("json_len", id("ps"))),
                    let_("bd", TInt, call("json_field", id("d"), lit("body"))),
                    let_("blen", TInt, call("json_len", id("bd"))),
                    let_("dom0", TV3SmtDom, call("v3_smt_init_params", call("v3_smt_empty_dom"), id("ps"), lit(0), id("plen"), acc(id("env"), "aliasMap"))),
                    let_("origSsa", TInt, acc(id("dom0"), "ssa")),
                    let_("domPre", TV3SmtDom, if_(bin(">", id("clen"), lit(0)), [call("v3_smt_assume_pres", id("dom0"), id("cs"), lit(0), id("clen"))], [id("dom0")])),
                    // 1. Check postconditions of `d`
                    let_("rPost", TV3SmtRes, if_(id("hasPost"), [
                        call("v3_smt_verify_body", id("bd"), lit(0), id("blen"), id("domPre"), id("cs"), id("clen"), id("d"), id("ps"), acc(id("env"), "fnNodes"), id("env"), id("origSsa")),
                    ], [recExpr("V3SmtRes", { status: lit(1), err: lit("") })])),
                    if_(bin("==", acc(id("rPost"), "status"), lit(-1)), [id("rPost")], [
                        // 2. Check all callsites inside `d` when module has any pre contracts
                        let_("rCs", TV3SmtRes, if_(acc(id("env"), "hasPre"), [
                            call("v3_smt_cs_list", id("bd"), lit(0), id("blen"), id("domPre"), id("d"), id("ps"), acc(id("env"), "fnNodes"), id("env")),
                        ], [recExpr("V3SmtRes", { status: lit(1), err: lit("") })])),
                        if_(bin("==", acc(id("rCs"), "status"), lit(-1)), [id("rCs")], [
                            let_("nextSt", TInt, if_(bin("and", bin("==", id("accStatus"), lit(1)), bin("and", bin("==", acc(id("rPost"), "status"), lit(1)), bin("==", acc(id("rCs"), "status"), lit(1)))), [lit(1)], [lit(0)])),
                            call("v3_smt_verify_defs", id("defMap"), bin("+", id("i"), lit(1)), id("len"), id("env"), id("nextSt")),
                        ]),
                    ]),
                ]),
            ]),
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
    let_("budgetNode", TInt, if_(id("isMulti"), [lit(-1)], [call("json_field", id("root"), lit("budget"))])),
    let_("hasBudget", TBool, bin(">=", id("budgetNode"), lit(0))),
    let_("cplxErr", TStr, if_(bin("or", id("hasBudget"), call("v3_has_any_constraints", id("defMap"), lit(0), id("dlen"))), [
        call("v3_check_cplx_loop", id("defMap"), lit(0), id("dlen"), lit(0), lit(0), lit(0), id("budgetNode")),
    ], [lit("")])),
    if_(bin("!=", id("cplxErr"), lit("")), [id("cplxErr")], [
        // Pass 2: Build type environment + Full Resolver & Type Checker
        let_("bmetaArr", TInt, call("unwrapOkOr", call("json_parse", lit(V3_BUILTIN_TC_JSON)), lit(-1))),
        let_("bmetaMap", TInt, call("v3_index_bmeta", id("bmetaArr"), lit(0), call("json_len", id("bmetaArr")), call("map_new"))),
        let_("am0", TInt, call("v3_collect_aliases", id("defMap"), lit(0), id("dlen"), call("map_new"))),
        let_("am", TInt, if_(bin(">", call("map_size", id("am0")), lit(0)), [call("v3_collect_aliases", id("defMap"), lit(0), id("dlen"), id("am0"))], [id("am0")])),
        let_("eEx0", TInt, call("map_set", call("map_set", call("map_new"), lit("Option"), lit(1)), lit("Result"), lit(1))),
        let_("eVr0", TInt, call("map_set", call("map_set", call("map_set", call("map_set",
            call("map_set", call("map_set", call("map_set", call("map_set", call("map_new"),
                lit("Option.None"), lit(1)), lit("Option.Some"), lit(1)), lit("Result.Ok"), lit(1)), lit("Result.Err"), lit(1)),
            lit("Option.None#len"), lit("0")), lit("Option.Some#len"), lit("1")), lit("Result.Ok#len"), lit("1")), lit("Result.Err#len"), lit("1"))),
        let_("imps", TInt, call("v3_reg_imps", id("impMap"), lit(0), id("ilen"), call("map_new"))),
        let_("env0", TV3Env, recExpr("V3Env", {
            bmeta: id("bmetaMap"),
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
            hasContracts: lit(false),
            hasPre: lit(false),
            hasRecInv: lit(false),
        })),
        let_("env1", TV3Env, call("v3_reg_typed_imps", id("impMap"), lit(0), id("ilen"), id("env0"))),
        let_("env", TV3Env, call("v3_build_env", id("defMap"), lit(0), id("dlen"), id("env1"))),
        let_("tcErr", TStr, call("v3_tc_defs", id("defMap"), lit(0), id("dlen"), id("env"))),
        if_(bin("!=", id("tcErr"), lit("")), [id("tcErr")], [
            // Pass 3: O(callEdges) multi-effect & approval propagation checker
            let_("effErr", TStr, call("v3_check_eff_defs", id("defMap"), lit(0), id("dlen"), id("env"), id("callEdges"), id("callEdgeCnt"))),
            if_(bin("!=", id("effErr"), lit("")), [id("effErr")], [
                // Pass 4: Native Tier-1 Symbolic Interval + DBM Contract Verifier (fail closed when unknown)
                if_(bin("or", acc(id("env"), "hasContracts"), acc(id("env"), "hasRecInv")), [
                    if_(bin("or", id("isMulti"), acc(id("env"), "hasRecInv")), [
                        let_("cErrM", TStr, call("v3_check_contracts_loop", id("defMap"), lit(0), id("dlen"), acc(id("env"), "fnNodes"), acc(id("env"), "hasPre"))),
                        if_(bin("!=", id("cErrM"), lit("")), [id("cErrM")], [
                            let_("fe", TStr, call("v3_first_contracted_err", id("defMap"), lit(0), id("dlen"))),
                            if_(bin("!=", id("fe"), lit("")), [id("fe")], [
                                lit("{\"error\":\"contract_verification_unsupported\",\"nodeId\":\"\",\"functionName\":\"\",\"message\":\"Stage 2 self-hosted checker cannot formally prove record invariants or multi-module contracts; run check() + compile() for full SMT/Z3 verification\"}"),
                            ]),
                        ]),
                    ], [
                        let_("smtRes", TV3SmtRes, call("v3_smt_verify_defs", id("defMap"), lit(0), id("dlen"), id("env"), lit(1))),
                        if_(bin("==", acc(id("smtRes"), "status"), lit(1)), [lit("")], [
                            if_(bin("==", acc(id("smtRes"), "status"), lit(-1)), [acc(id("smtRes"), "err")], [
                                // Unknown in Tier-1 -> run concrete sample grid to catch concrete violations before failing closed
                                let_("cErr", TStr, call("v3_check_contracts_loop", id("defMap"), lit(0), id("dlen"), acc(id("env"), "fnNodes"), acc(id("env"), "hasPre"))),
                                if_(bin("!=", id("cErr"), lit("")), [id("cErr")], [
                                    call("v3_first_contracted_err", id("defMap"), lit(0), id("dlen")),
                                ]),
                            ]),
                        ]),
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
    FN_V3_INDEX_BMETA,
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
    FN_V3_SMT_IN_LIM,
    FN_V3_SMT_ADD_OK,
    FN_V3_SMT_MUL_OK,
    FN_V3_SMT_MIN,
    FN_V3_SMT_MAX,
    FN_V3_SMT_EMPTY_DOM,
    FN_V3_SMT_REG_VERTEX,
    FN_V3_SMT_FW_INNER,
    FN_V3_SMT_FW_OUTER,
    FN_V3_SMT_ADD_DIFF_RAW,
    FN_V3_SMT_ENSURE_VAR,
    FN_V3_SMT_TIGHTEN_NEQ,
    FN_V3_SMT_ADD_DIFF,
    FN_V3_SMT_ADD_NEQ_CONST,
    FN_V3_SMT_ADD_NEQ_VARS,
    FN_V3_SMT_IV_TOP,
    FN_V3_SMT_IV_CONST,
    FN_V3_SMT_VAR_IV,
    FN_V3_SMT_IV_INTER,
    FN_V3_SMT_IV_JOIN,
    FN_V3_SMT_IV_NEG,
    FN_V3_SMT_IV_ADD,
    FN_V3_SMT_IV_MUL_CONST,
    FN_V3_SMT_IV_MUL,
    FN_V3_SMT_IS_INT_TYPE,
    FN_V3_SMT_IS_NONINT_EXPR,
    FN_V3_SMT_TO_AFF,
    FN_V3_SMT_EVAL_IV,
    FN_V3_SMT_FLIP_OP,
    FN_V3_SMT_REV_OP,
    FN_V3_SMT_CHECK_SBLEN_4X,
    FN_V3_SMT_ASSUME_CMP,
    FN_V3_SMT_ASSUME,
    FN_V3_SMT_EXPR_EQ,
    FN_V3_SMT_ENTAILS,
    FN_V3_SMT_BIND_ARGS,
    FN_V3_SMT_ASSUME_CALLEE_POSTS,
    FN_V3_SMT_LINK_EQ,
    FN_V3_SMT_BIND_VAR,
    FN_V3_SMT_BF_INIT,
    FN_V3_SMT_BF_INNER,
    FN_V3_SMT_BF_PASS,
    FN_V3_SMT_BF_ROUNDS,
    FN_V3_SMT_EXTRACT_PARAM_VALS,
    FN_V3_SMT_CHECK_POSTS_LEAF,
    FN_V3_SMT_COMBINE_RES,
    FN_V3_SMT_BIND_LET_CONT,
    FN_V3_SMT_VERIFY_BODY,
    FN_V3_SMT_INIT_PARAMS,
    FN_V3_SMT_ASSUME_PRES,
    FN_V3_SMT_HAS_UNMODELED_CONTRACT,
    FN_V3_SMT_CHECK_CALLEE_PRES,
    FN_V3_SMT_CS_LIST,
    FN_V3_SMT_CS_FIELDS,
    FN_V3_SMT_CS_ARMS,
    FN_V3_SMT_CS_EXPR,
    FN_V3_SMT_VERIFY_DEFS,
    FN_CHECK_MODULE_V3_PRE,
    FN_CHECK_MODULE_V3_POST,
];

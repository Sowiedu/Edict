// =============================================================================
// Pure-Edict AST Tooling Builder (lint, patch, compose)
// =============================================================================
// Emits bootstrap/edict-tools.edict.json — a standalone, zero-import pure-Edict
// WASM module compiled by Stage 2 (dist/compiler.wasm) implementing core AST
// developer tooling natively in WebAssembly:
//
// Exports (all String -> String JSON, 0 host imports, pure WASM):
//   - edict_lint(moduleJson: String) -> String
//   - edict_patch(moduleJson: String, patchJson: String) -> String
//   - edict_compose(fragmentsJson: String) -> String
//
// Parity targets:
//   - src/lint/lint.ts (12 pure-AST passes incl. no_exported_functions,
//     unused_variable, missing_contract, redundant_effect, unused_import,
//     empty_body, oversized_function, decomposition_suggested,
//     intent_unverified_invariant, confidence_below_threshold,
//     low_confidence_output, literal_provenance, stale_data_used,
//     approval_missing_on_io, tool_call_no_retry, tool_call_no_timeout)
//   - src/patch/apply.ts (replace [field or node], delete, insert,
//     insert_before, insert_after, upsert_def [collision-free IDs],
//     delete_def, structured errors)
//   - src/compose/compose.ts (fragment/module validation, duplicate_provision,
//     duplicate_definition, unsatisfied_requirement, import dedup, unified module)
//
// Usage: npx tsx scripts/build-edict-tools.ts

import { writeFileSync, mkdirSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { pathToFileURL } from "node:url";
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
import { isConcreteEffect } from "../src/ast/nodes.js";
import type { TypeExpr } from "../src/ast/types.js";
import { ALL_BUILTINS } from "../src/builtins/builtin-meta.js";

// =============================================================================
// AST Constructor Helpers (deterministic compact node IDs)
// =============================================================================

let idSeq = 0;
function nid(): string {
    return `t${(++idSeq).toString(36)}`;
}

const TInt: TypeExpr = { kind: "basic", name: "Int" };
const TFloat: TypeExpr = { kind: "basic", name: "Float" };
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

const andAll = (...conds: Expression[]): Expression =>
    conds.reduce((a, b) => bin("and", a, b));

const orAll = (...conds: Expression[]): Expression =>
    conds.reduce((a, b) => bin("or", a, b));

const cat = (...parts: Expression[]): Expression =>
    parts.reduce((a, b) => bin("+", a, b));

// JSON DOM builder shorthand: jObj([["k", val], ...])
const jObj = (entries: [string, Expression][]): Expression =>
    entries.reduce<Expression>(
        (obj, [k, v]) => call("json_obj_set", obj, lit(k), v),
        call("json_obj_new"),
    );

const jStr = (e: Expression): Expression => call("json_from_str", e);
const jStrLit = (s: string): Expression => call("json_from_str", lit(s));
const jInt = (e: Expression): Expression => call("json_from_int", e);
const jBool = (e: Expression): Expression => call("json_from_bool", e);
const jFloat = (e: Expression): Expression => call("json_from_float", e);

// =============================================================================
// Schema-Driven Effectful Builtin Table (derived from ALL_BUILTINS)
// =============================================================================

const EFFECTFUL_BUILTINS_JSON: string = (() => {
    const table: Record<string, string[]> = {};
    for (const b of ALL_BUILTINS) {
        const fx = b.type.effects.filter(isConcreteEffect).filter(e => e !== "pure");
        if (fx.length > 0) {
            table[b.name] = fx;
        }
    }
    return JSON.stringify(table);
})();

// =============================================================================
// Record Types
// =============================================================================

const TFxGraph = TNamed("FxGraph");
const TReqFxState = TNamed("ReqFxState");
const TSegScan = TNamed("SegScan");
const TPatchRes = TNamed("PatchRes");
const TPatchLoop = TNamed("PatchLoop");
const TIdFixRes = TNamed("IdFixRes");
const TProvState = TNamed("ProvState");
const TDefDupState = TNamed("DefDupState");
const TImpMerge = TNamed("ImpMerge");

const RECORD_DEFS: RecordDef[] = [
    recDef("FxGraph", [
        ["fxMap", TInt],
        ["importedNames", TInt],
        ["callGraph", TInt],
    ]),
    recDef("ReqFxState", [
        ["reqSet", TInt],
        ["reqArr", TInt],
        ["visited", TInt],
    ]),
    recDef("SegScan", [
        ["firstIds", TArrStr],
        ["lastIds", TArrStr],
        ["counts", TArrInt],
    ]),
    recDef("PatchRes", [
        ["root", TInt],
        ["err", TInt],
        ["found", TBool],
    ]),
    recDef("PatchLoop", [
        ["root", TInt],
        ["errors", TInt],
    ]),
    recDef("IdFixRes", [
        ["node", TInt],
        ["usedIds", TInt],
        ["counter", TInt],
    ]),
    recDef("ProvState", [
        ["provMap", TInt],
        ["provOrder", TArrStr],
        ["allProvSet", TInt],
        ["allProvArr", TInt],
    ]),
    recDef("DefDupState", [
        ["firstIds", TInt],
        ["errors", TInt],
    ]),
    recDef("ImpMerge", [
        ["seenKeys", TInt],
        ["modNames", TInt],
        ["modIds", TInt],
        ["modOrder", TArrStr],
    ]),
];

// =============================================================================
// Section 0: Shared Pure-WASM JSON & Collection Helpers
// =============================================================================

const SHARED_FNS: FunctionDef[] = [
    fnDef("empty_int_arr", [], TArrInt, [arrLit()]),
    fnDef("empty_str_arr", [], TArrStr, [arrLit()]),

    // Pure-WASM Result match wrapper for json_parse (zero host imports in Stage 0 & Stage 2)
    fnDef("parse_json", [["s", TStr]], TInt, [
        match_(
            call("json_parse", id("s")),
            arm({ kind: "constructor", name: "Ok", fields: [{ kind: "binding", name: "h" }] }, id("h")),
            arm({ kind: "constructor", name: "Err", fields: [{ kind: "binding", name: "_e" }] }, lit(-1)),
        ),
    ]),

    // Convert Array<String> -> JSON array of strings
    fnDef("str_arr_to_json_loop", [["arr", TArrStr], ["i", TInt], ["len", TInt], ["out", TInt]], TInt, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("out")],
            [call(
                "str_arr_to_json_loop",
                id("arr"),
                bin("+", id("i"), lit(1)),
                id("len"),
                call("json_arr_push", id("out"), jStr(call("array_get", id("arr"), id("i")))),
            )],
        ),
    ]),

    fnDef("str_arr_to_json", [["arr", TArrStr]], TInt, [
        call("str_arr_to_json_loop", id("arr"), lit(0), call("array_length", id("arr")), call("json_arr_new")),
    ]),

    // Check if a JSON array of strings contains target
    fnDef("jarr_has_str_loop", [["arr", TInt], ["target", TStr], ["i", TInt], ["len", TInt]], TBool, [
        if_(
            bin(">=", id("i"), id("len")),
            [lit(false)],
            [if_(
                bin("==", call("json_str", call("json_at", id("arr"), id("i"))), id("target")),
                [lit(true)],
                [call("jarr_has_str_loop", id("arr"), id("target"), bin("+", id("i"), lit(1)), id("len"))],
            )],
        ),
    ]),

    fnDef("jarr_has_str", [["arr", TInt], ["target", TStr]], TBool, [
        if_(
            bin("!=", call("json_kind", id("arr")), lit("array")),
            [lit(false)],
            [call("jarr_has_str_loop", id("arr"), id("target"), lit(0), call("json_len", id("arr")))],
        ),
    ]),

    // Collect only array-valued keys of a JSON object as a JSON array of strings
    fnDef("obj_array_keys_loop", [["obj", TInt], ["keys", TArrStr], ["i", TInt], ["len", TInt], ["out", TInt]], TInt, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("out")],
            [
                let_("k", TStr, call("array_get", id("keys"), id("i"))),
                let_("v", TInt, call("json_field", id("obj"), id("k"))),
                let_("nextOut", TInt, if_(
                    bin("==", call("json_kind", id("v")), lit("array")),
                    [call("json_arr_push", id("out"), jStr(id("k")))],
                    [id("out")],
                )),
                call("obj_array_keys_loop", id("obj"), id("keys"), bin("+", id("i"), lit(1)), id("len"), id("nextOut")),
            ],
        ),
    ]),

    // Splice an element into a JSON array at idx (0 <= idx <= len)
    fnDef("jarr_insert_loop", [["arr", TInt], ["idx", TInt], ["val", TInt], ["i", TInt], ["len", TInt], ["out", TInt]], TInt, [
        if_(
            bin(">", id("i"), id("len")),
            [id("out")],
            [if_(
                bin("==", id("i"), id("idx")),
                [
                    let_("out1", TInt, call("json_arr_push", id("out"), id("val"))),
                    if_(
                        bin("<", id("i"), id("len")),
                        [call("jarr_insert_loop", id("arr"), id("idx"), id("val"), bin("+", id("i"), lit(1)), id("len"), call("json_arr_push", id("out1"), call("json_at", id("arr"), id("i"))))],
                        [id("out1")],
                    ),
                ],
                [if_(
                    bin("<", id("i"), id("len")),
                    [call("jarr_insert_loop", id("arr"), id("idx"), id("val"), bin("+", id("i"), lit(1)), id("len"), call("json_arr_push", id("out"), call("json_at", id("arr"), id("i"))))],
                    [id("out")],
                )],
            )],
        ),
    ]),

    fnDef("jarr_insert_at", [["arr", TInt], ["idx", TInt], ["val", TInt]], TInt, [
        call("jarr_insert_loop", id("arr"), id("idx"), id("val"), lit(0), call("json_len", id("arr")), call("json_arr_new")),
    ]),

    // Remove element at idx from a JSON array
    fnDef("jarr_remove_loop", [["arr", TInt], ["idx", TInt], ["i", TInt], ["len", TInt], ["out", TInt]], TInt, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("out")],
            [
                let_("nextOut", TInt, if_(
                    bin("==", id("i"), id("idx")),
                    [id("out")],
                    [call("json_arr_push", id("out"), call("json_at", id("arr"), id("i")))],
                )),
                call("jarr_remove_loop", id("arr"), id("idx"), bin("+", id("i"), lit(1)), id("len"), id("nextOut")),
            ],
        ),
    ]),

    fnDef("jarr_remove_at", [["arr", TInt], ["idx", TInt]], TInt, [
        call("jarr_remove_loop", id("arr"), id("idx"), lit(0), call("json_len", id("arr")), call("json_arr_new")),
    ]),

    // Replace element at idx in a JSON array
    fnDef("jarr_set_loop", [["arr", TInt], ["idx", TInt], ["val", TInt], ["i", TInt], ["len", TInt], ["out", TInt]], TInt, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("out")],
            [
                let_("el", TInt, if_(
                    bin("==", id("i"), id("idx")),
                    [id("val")],
                    [call("json_at", id("arr"), id("i"))],
                )),
                call("jarr_set_loop", id("arr"), id("idx"), id("val"), bin("+", id("i"), lit(1)), id("len"), call("json_arr_push", id("out"), id("el"))),
            ],
        ),
    ]),

    fnDef("jarr_set_at", [["arr", TInt], ["idx", TInt], ["val", TInt]], TInt, [
        call("jarr_set_loop", id("arr"), id("idx"), id("val"), lit(0), call("json_len", id("arr")), call("json_arr_new")),
    ]),

    // Concatenate two JSON arrays
    fnDef("jarr_concat_loop", [["src", TInt], ["i", TInt], ["len", TInt], ["out", TInt]], TInt, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("out")],
            [call("jarr_concat_loop", id("src"), bin("+", id("i"), lit(1)), id("len"), call("json_arr_push", id("out"), call("json_at", id("src"), id("i"))))],
        ),
    ]),
];

// =============================================================================
// Section 1: Pure-Edict Lint Engine (edict_lint)
// =============================================================================

const LINT_FNS: FunctionDef[] = [
    // --- Collect referenced identifier names in expressions ---
    fnDef("lint_refs_list", [["exprs", TInt], ["i", TInt], ["len", TInt], ["names", TInt]], TInt, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("names")],
            [call("lint_refs_list", id("exprs"), bin("+", id("i"), lit(1)), id("len"), call("lint_refs_expr", call("json_at", id("exprs"), id("i")), id("names")))],
        ),
    ]),

    fnDef("lint_refs_arr", [["exprs", TInt], ["names", TInt]], TInt, [
        if_(
            bin("!=", call("json_kind", id("exprs")), lit("array")),
            [id("names")],
            [call("lint_refs_list", id("exprs"), lit(0), call("json_len", id("exprs")), id("names"))],
        ),
    ]),

    fnDef("lint_refs_fields_loop", [["fields", TInt], ["i", TInt], ["len", TInt], ["names", TInt]], TInt, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("names")],
            [
                let_("f", TInt, call("json_at", id("fields"), id("i"))),
                call("lint_refs_fields_loop", id("fields"), bin("+", id("i"), lit(1)), id("len"), call("lint_refs_expr", call("json_field", id("f"), lit("value")), id("names"))),
            ],
        ),
    ]),

    fnDef("lint_refs_arms_loop", [["arms", TInt], ["i", TInt], ["len", TInt], ["names", TInt]], TInt, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("names")],
            [
                let_("a", TInt, call("json_at", id("arms"), id("i"))),
                call("lint_refs_arms_loop", id("arms"), bin("+", id("i"), lit(1)), id("len"), call("lint_refs_arr", call("json_field", id("a"), lit("body")), id("names"))),
            ],
        ),
    ]),

    fnDef("lint_refs_expr", [["expr", TInt], ["names", TInt]], TInt, [
        if_(
            bin("!=", call("json_kind", id("expr")), lit("object")),
            [id("names")],
            [
                let_("k", TStr, call("json_field_str", id("expr"), lit("kind"))),
                if_(bin("==", id("k"), lit("ident")), [
                    call("map_set", id("names"), call("json_field_str", id("expr"), lit("name")), lit(1)),
                ], [if_(bin("==", id("k"), lit("binop")), [
                    let_("n1", TInt, call("lint_refs_expr", call("json_field", id("expr"), lit("left")), id("names"))),
                    call("lint_refs_expr", call("json_field", id("expr"), lit("right")), id("n1")),
                ], [if_(bin("==", id("k"), lit("unop")), [
                    call("lint_refs_expr", call("json_field", id("expr"), lit("operand")), id("names")),
                ], [if_(bin("==", id("k"), lit("call")), [
                    let_("n1", TInt, call("lint_refs_expr", call("json_field", id("expr"), lit("fn")), id("names"))),
                    call("lint_refs_arr", call("json_field", id("expr"), lit("args")), id("n1")),
                ], [if_(bin("==", id("k"), lit("if")), [
                    let_("n1", TInt, call("lint_refs_expr", call("json_field", id("expr"), lit("condition")), id("names"))),
                    let_("n2", TInt, call("lint_refs_arr", call("json_field", id("expr"), lit("then")), id("n1"))),
                    call("lint_refs_arr", call("json_field", id("expr"), lit("else")), id("n2")),
                ], [if_(bin("==", id("k"), lit("let")), [
                    call("lint_refs_expr", call("json_field", id("expr"), lit("value")), id("names")),
                ], [if_(bin("==", id("k"), lit("match")), [
                    let_("n1", TInt, call("lint_refs_expr", call("json_field", id("expr"), lit("target")), id("names"))),
                    let_("arms", TInt, call("json_field", id("expr"), lit("arms"))),
                    call("lint_refs_arms_loop", id("arms"), lit(0), call("json_len", id("arms")), id("n1")),
                ], [if_(orAll(bin("==", id("k"), lit("array")), bin("==", id("k"), lit("tuple_expr"))), [
                    call("lint_refs_arr", call("json_field", id("expr"), lit("elements")), id("names")),
                ], [if_(orAll(bin("==", id("k"), lit("record_expr")), bin("==", id("k"), lit("enum_constructor"))), [
                    let_("fs", TInt, call("json_field", id("expr"), lit("fields"))),
                    call("lint_refs_fields_loop", id("fs"), lit(0), call("json_len", id("fs")), id("names")),
                ], [if_(bin("==", id("k"), lit("access")), [
                    call("lint_refs_expr", call("json_field", id("expr"), lit("target")), id("names")),
                ], [if_(orAll(bin("==", id("k"), lit("lambda")), bin("==", id("k"), lit("block"))), [
                    call("lint_refs_arr", call("json_field", id("expr"), lit("body")), id("names")),
                ], [if_(bin("==", id("k"), lit("string_interp")), [
                    call("lint_refs_arr", call("json_field", id("expr"), lit("parts")), id("names")),
                ], [if_(bin("==", id("k"), lit("tool_call")), [
                    let_("args", TInt, call("json_field", id("expr"), lit("args"))),
                    let_("n1", TInt, call("lint_refs_fields_loop", id("args"), lit(0), call("json_len", id("args")), id("names"))),
                    if_(
                        call("json_has", id("expr"), lit("fallback")),
                        [call("lint_refs_expr", call("json_field", id("expr"), lit("fallback")), id("n1"))],
                        [id("n1")],
                    ),
                ], [
                    id("names"),
                ])])])])])])])])])])])])]),
            ],
        ),
    ]),

    // --- Count expression nodes (for oversized_function & decomposition_suggested) ---
    fnDef("lint_count_list", [["exprs", TInt], ["i", TInt], ["len", TInt], ["acc", TInt]], TInt, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("acc")],
            [call("lint_count_list", id("exprs"), bin("+", id("i"), lit(1)), id("len"), bin("+", id("acc"), call("lint_count_expr", call("json_at", id("exprs"), id("i")))))],
        ),
    ]),

    fnDef("lint_count_arr", [["exprs", TInt]], TInt, [
        if_(
            bin("!=", call("json_kind", id("exprs")), lit("array")),
            [lit(0)],
            [call("lint_count_list", id("exprs"), lit(0), call("json_len", id("exprs")), lit(0))],
        ),
    ]),

    fnDef("lint_count_fields_loop", [["fields", TInt], ["i", TInt], ["len", TInt], ["acc", TInt]], TInt, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("acc")],
            [call("lint_count_fields_loop", id("fields"), bin("+", id("i"), lit(1)), id("len"), bin("+", id("acc"), call("lint_count_expr", call("json_field", call("json_at", id("fields"), id("i")), lit("value")))))],
        ),
    ]),

    fnDef("lint_count_arms_loop", [["arms", TInt], ["i", TInt], ["len", TInt], ["acc", TInt]], TInt, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("acc")],
            [call("lint_count_arms_loop", id("arms"), bin("+", id("i"), lit(1)), id("len"), bin("+", id("acc"), call("lint_count_arr", call("json_field", call("json_at", id("arms"), id("i")), lit("body")))))],
        ),
    ]),

    fnDef("lint_count_expr", [["expr", TInt]], TInt, [
        if_(
            bin("!=", call("json_kind", id("expr")), lit("object")),
            [lit(0)],
            [
                let_("k", TStr, call("json_field_str", id("expr"), lit("kind"))),
                if_(bin("==", id("k"), lit("binop")), [
                    bin("+", lit(1), bin("+", call("lint_count_expr", call("json_field", id("expr"), lit("left"))), call("lint_count_expr", call("json_field", id("expr"), lit("right"))))),
                ], [if_(bin("==", id("k"), lit("unop")), [
                    bin("+", lit(1), call("lint_count_expr", call("json_field", id("expr"), lit("operand")))),
                ], [if_(bin("==", id("k"), lit("call")), [
                    bin("+", lit(1), bin("+", call("lint_count_expr", call("json_field", id("expr"), lit("fn"))), call("lint_count_arr", call("json_field", id("expr"), lit("args"))))),
                ], [if_(bin("==", id("k"), lit("if")), [
                    bin("+", lit(1), bin("+", call("lint_count_expr", call("json_field", id("expr"), lit("condition"))), bin("+", call("lint_count_arr", call("json_field", id("expr"), lit("then"))), call("lint_count_arr", call("json_field", id("expr"), lit("else")))))),
                ], [if_(bin("==", id("k"), lit("let")), [
                    bin("+", lit(1), call("lint_count_expr", call("json_field", id("expr"), lit("value")))),
                ], [if_(bin("==", id("k"), lit("match")), [
                    let_("arms", TInt, call("json_field", id("expr"), lit("arms"))),
                    bin("+", lit(1), bin("+", call("lint_count_expr", call("json_field", id("expr"), lit("target"))), call("lint_count_arms_loop", id("arms"), lit(0), call("json_len", id("arms")), lit(0)))),
                ], [if_(orAll(bin("==", id("k"), lit("array")), bin("==", id("k"), lit("tuple_expr"))), [
                    bin("+", lit(1), call("lint_count_arr", call("json_field", id("expr"), lit("elements")))),
                ], [if_(orAll(bin("==", id("k"), lit("record_expr")), bin("==", id("k"), lit("enum_constructor"))), [
                    let_("fs", TInt, call("json_field", id("expr"), lit("fields"))),
                    bin("+", lit(1), call("lint_count_fields_loop", id("fs"), lit(0), call("json_len", id("fs")), lit(0))),
                ], [if_(bin("==", id("k"), lit("access")), [
                    bin("+", lit(1), call("lint_count_expr", call("json_field", id("expr"), lit("target")))),
                ], [if_(orAll(bin("==", id("k"), lit("lambda")), bin("==", id("k"), lit("block"))), [
                    bin("+", lit(1), call("lint_count_arr", call("json_field", id("expr"), lit("body")))),
                ], [if_(bin("==", id("k"), lit("string_interp")), [
                    bin("+", lit(1), call("lint_count_arr", call("json_field", id("expr"), lit("parts")))),
                ], [if_(bin("==", id("k"), lit("tool_call")), [
                    let_("args", TInt, call("json_field", id("expr"), lit("args"))),
                    let_("base", TInt, bin("+", lit(1), call("lint_count_fields_loop", id("args"), lit(0), call("json_len", id("args")), lit(0)))),
                    if_(
                        call("json_has", id("expr"), lit("fallback")),
                        [bin("+", id("base"), call("lint_count_expr", call("json_field", id("expr"), lit("fallback"))))],
                        [id("base")],
                    ),
                ], [
                    lit(1),
                ])])])])])])])])])])])]),
            ],
        ),
    ]),

    // --- Pass 1: unused_import ---
    fnDef("lint_refs_contracts_loop", [["contracts", TInt], ["i", TInt], ["len", TInt], ["names", TInt]], TInt, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("names")],
            [
                let_("c", TInt, call("json_at", id("contracts"), id("i"))),
                let_("n1", TInt, if_(
                    call("json_has", id("c"), lit("condition")),
                    [call("lint_refs_expr", call("json_field", id("c"), lit("condition")), id("names"))],
                    [id("names")],
                )),
                call("lint_refs_contracts_loop", id("contracts"), bin("+", id("i"), lit(1)), id("len"), id("n1")),
            ],
        ),
    ]),

    fnDef("lint_refs_default_fields", [["fields", TInt], ["i", TInt], ["len", TInt], ["names", TInt]], TInt, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("names")],
            [
                let_("f", TInt, call("json_at", id("fields"), id("i"))),
                let_("n1", TInt, if_(
                    call("json_has", id("f"), lit("defaultValue")),
                    [call("lint_refs_expr", call("json_field", id("f"), lit("defaultValue")), id("names"))],
                    [id("names")],
                )),
                call("lint_refs_default_fields", id("fields"), bin("+", id("i"), lit(1)), id("len"), id("n1")),
            ],
        ),
    ]),

    fnDef("lint_refs_variants", [["variants", TInt], ["i", TInt], ["len", TInt], ["names", TInt]], TInt, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("names")],
            [
                let_("v", TInt, call("json_at", id("variants"), id("i"))),
                let_("fs", TInt, call("json_field", id("v"), lit("fields"))),
                call("lint_refs_variants", id("variants"), bin("+", id("i"), lit(1)), id("len"), call("lint_refs_default_fields", id("fs"), lit(0), call("json_len", id("fs")), id("names"))),
            ],
        ),
    ]),

    fnDef("lint_collect_mod_refs", [["defs", TInt], ["i", TInt], ["len", TInt], ["names", TInt]], TInt, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("names")],
            [
                let_("d", TInt, call("json_at", id("defs"), id("i"))),
                let_("k", TStr, call("json_field_str", id("d"), lit("kind"))),
                let_("n1", TInt, if_(bin("==", id("k"), lit("fn")), [
                    let_("nb", TInt, call("lint_refs_arr", call("json_field", id("d"), lit("body")), id("names"))),
                    let_("cs", TInt, call("json_field", id("d"), lit("contracts"))),
                    call("lint_refs_contracts_loop", id("cs"), lit(0), call("json_len", id("cs")), id("nb")),
                ], [if_(bin("==", id("k"), lit("const")), [
                    call("lint_refs_expr", call("json_field", id("d"), lit("value")), id("names")),
                ], [if_(bin("==", id("k"), lit("record")), [
                    let_("fs", TInt, call("json_field", id("d"), lit("fields"))),
                    call("lint_refs_default_fields", id("fs"), lit(0), call("json_len", id("fs")), id("names")),
                ], [if_(bin("==", id("k"), lit("enum")), [
                    let_("vs", TInt, call("json_field", id("d"), lit("variants"))),
                    call("lint_refs_variants", id("vs"), lit(0), call("json_len", id("vs")), id("names")),
                ], [
                    id("names"),
                ])])])])),
                call("lint_collect_mod_refs", id("defs"), bin("+", id("i"), lit(1)), id("len"), id("n1")),
            ],
        ),
    ]),

    fnDef("lint_filter_unused_imp_names", [["impNames", TInt], ["i", TInt], ["len", TInt], ["refs", TInt], ["out", TInt]], TInt, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("out")],
            [
                let_("nm", TStr, call("json_str", call("json_at", id("impNames"), id("i")))),
                let_("nextOut", TInt, if_(
                    un("not", call("map_has", id("refs"), id("nm"))),
                    [call("json_arr_push", id("out"), jStr(id("nm")))],
                    [id("out")],
                )),
                call("lint_filter_unused_imp_names", id("impNames"), bin("+", id("i"), lit(1)), id("len"), id("refs"), id("nextOut")),
            ],
        ),
    ]),

    fnDef("lint_check_unused_imports_loop", [["imports", TInt], ["i", TInt], ["len", TInt], ["refs", TInt], ["ws", TInt]], TInt, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("ws")],
            [
                let_("imp", TInt, call("json_at", id("imports"), id("i"))),
                let_("inames", TInt, call("json_field", id("imp"), lit("names"))),
                let_("unused", TInt, call("lint_filter_unused_imp_names", id("inames"), lit(0), call("json_len", id("inames")), id("refs"), call("json_arr_new"))),
                let_("ws1", TInt, if_(
                    bin(">", call("json_len", id("unused")), lit(0)),
                    [call("json_arr_push", id("ws"), jObj([
                        ["warning", jStrLit("unused_import")],
                        ["severity", jStrLit("warning")],
                        ["nodeId", jStr(call("json_field_str", id("imp"), lit("id")))],
                        ["importModule", jStr(call("json_field_str", id("imp"), lit("module")))],
                        ["unusedNames", id("unused")],
                    ]))],
                    [id("ws")],
                )),
                call("lint_check_unused_imports_loop", id("imports"), bin("+", id("i"), lit(1)), id("len"), id("refs"), id("ws1")),
            ],
        ),
    ]),

    fnDef("lint_check_unused_imports", [["mod", TInt], ["ws", TInt]], TInt, [
        let_("imports", TInt, call("json_field", id("mod"), lit("imports"))),
        if_(
            orAll(bin("!=", call("json_kind", id("imports")), lit("array")), bin("==", call("json_len", id("imports")), lit(0))),
            [id("ws")],
            [
                let_("defs", TInt, call("json_field", id("mod"), lit("definitions"))),
                let_("refs", TInt, call("lint_collect_mod_refs", id("defs"), lit(0), call("json_len", id("defs")), call("map_new"))),
                call("lint_check_unused_imports_loop", id("imports"), lit(0), call("json_len", id("imports")), id("refs"), id("ws")),
            ],
        ),
    ]),

    // --- Pass 2: Per-function checks (empty_body, missing_contract, oversized_function, unused_variable) ---
    fnDef("lint_index_defs", [["defs", TInt], ["i", TInt], ["len", TInt], ["m", TInt]], TInt, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("m")],
            [
                let_("d", TInt, call("json_at", id("defs"), id("i"))),
                let_("nm", TStr, call("json_field_str", id("d"), lit("name"))),
                let_("m1", TInt, if_(
                    andAll(bin("!=", id("nm"), lit("")), un("not", call("map_has", id("m"), id("nm")))),
                    [call("map_set", id("m"), id("nm"), id("d"))],
                    [id("m")],
                )),
                call("lint_index_defs", id("defs"), bin("+", id("i"), lit(1)), id("len"), id("m1")),
            ],
        ),
    ]),

    fnDef("lint_all_unit_variants", [["variants", TInt], ["i", TInt], ["len", TInt]], TBool, [
        if_(
            bin(">=", id("i"), id("len")),
            [lit(true)],
            [
                let_("v", TInt, call("json_at", id("variants"), id("i"))),
                if_(
                    bin("!=", call("json_len", call("json_field", id("v"), lit("fields"))), lit(0)),
                    [lit(false)],
                    [call("lint_all_unit_variants", id("variants"), bin("+", id("i"), lit(1)), id("len"))],
                ),
            ],
        ),
    ]),

    fnDef("lint_is_verifiable_type", [["ty", TInt], ["defMap", TInt], ["seen", TInt]], TBool, [
        if_(
            bin("!=", call("json_kind", id("ty")), lit("object")),
            [lit(false)],
            [
                let_("k", TStr, call("json_field_str", id("ty"), lit("kind"))),
                if_(bin("==", id("k"), lit("basic")), [
                    let_("nm", TStr, call("json_field_str", id("ty"), lit("name"))),
                    orAll(bin("==", id("nm"), lit("Int")), bin("==", id("nm"), lit("Float")), bin("==", id("nm"), lit("Bool"))),
                ], [if_(bin("==", id("k"), lit("named")), [
                    let_("nm", TStr, call("json_field_str", id("ty"), lit("name"))),
                    if_(
                        orAll(call("map_has", id("seen"), id("nm")), un("not", call("map_has", id("defMap"), id("nm")))),
                        [lit(false)],
                        [
                            let_("d", TInt, call("map_get", id("defMap"), id("nm"), lit(-1))),
                            let_("dk", TStr, call("json_field_str", id("d"), lit("kind"))),
                            if_(bin("==", id("dk"), lit("enum")), [
                                let_("vs", TInt, call("json_field", id("d"), lit("variants"))),
                                andAll(bin(">", call("json_len", id("vs")), lit(0)), call("lint_all_unit_variants", id("vs"), lit(0), call("json_len", id("vs")))),
                            ], [if_(bin("==", id("dk"), lit("type")), [
                                call("lint_is_verifiable_type", call("json_field", id("d"), lit("definition")), id("defMap"), call("map_set", id("seen"), id("nm"), lit(1))),
                            ], [
                                lit(false),
                            ])]),
                        ],
                    ),
                ], [
                    lit(false),
                ])]),
            ],
        ),
    ]),

    fnDef("lint_params_verifiable", [["params", TInt], ["i", TInt], ["len", TInt], ["defMap", TInt]], TBool, [
        if_(
            bin(">=", id("i"), id("len")),
            [lit(true)],
            [
                let_("p", TInt, call("json_at", id("params"), id("i"))),
                if_(
                    un("not", call("lint_is_verifiable_type", call("json_field", id("p"), lit("type")), id("defMap"), call("map_new"))),
                    [lit(false)],
                    [call("lint_params_verifiable", id("params"), bin("+", id("i"), lit(1)), id("len"), id("defMap"))],
                ),
            ],
        ),
    ]),

    fnDef("lint_is_verifiable_fn", [["def", TInt], ["defMap", TInt]], TBool, [
        if_(
            un("not", call("lint_is_verifiable_type", call("json_field", id("def"), lit("returnType")), id("defMap"), call("map_new"))),
            [lit(false)],
            [
                let_("ps", TInt, call("json_field", id("def"), lit("params"))),
                call("lint_params_verifiable", id("ps"), lit(0), call("json_len", id("ps")), id("defMap")),
            ],
        ),
    ]),

    // Unused variables check (exact order matching src/lint/lint.ts)
    fnDef("lint_unused_arms_loop", [["arms", TInt], ["i", TInt], ["len", TInt], ["ws", TInt]], TInt, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("ws")],
            [
                let_("a", TInt, call("json_at", id("arms"), id("i"))),
                call("lint_unused_arms_loop", id("arms"), bin("+", id("i"), lit(1)), id("len"), call("lint_check_unused_vars", call("json_field", id("a"), lit("body")), id("ws"))),
            ],
        ),
    ]),

    fnDef("lint_recurse_unused_expr", [["expr", TInt], ["ws", TInt]], TInt, [
        if_(
            bin("!=", call("json_kind", id("expr")), lit("object")),
            [id("ws")],
            [
                let_("k", TStr, call("json_field_str", id("expr"), lit("kind"))),
                if_(bin("==", id("k"), lit("if")), [
                    let_("w1", TInt, call("lint_check_unused_vars", call("json_field", id("expr"), lit("then")), id("ws"))),
                    call("lint_check_unused_vars", call("json_field", id("expr"), lit("else")), id("w1")),
                ], [if_(bin("==", id("k"), lit("match")), [
                    let_("arms", TInt, call("json_field", id("expr"), lit("arms"))),
                    call("lint_unused_arms_loop", id("arms"), lit(0), call("json_len", id("arms")), id("ws")),
                ], [if_(orAll(bin("==", id("k"), lit("lambda")), bin("==", id("k"), lit("block"))), [
                    call("lint_check_unused_vars", call("json_field", id("expr"), lit("body")), id("ws")),
                ], [
                    id("ws"),
                ])])]),
            ],
        ),
    ]),

    fnDef("lint_check_unused_vars_loop", [["exprs", TInt], ["i", TInt], ["len", TInt], ["ws", TInt]], TInt, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("ws")],
            [
                let_("expr", TInt, call("json_at", id("exprs"), id("i"))),
                let_("ws1", TInt, call("lint_recurse_unused_expr", id("expr"), id("ws"))),
                let_("ws2", TInt, if_(
                    bin("==", call("json_field_str", id("expr"), lit("kind")), lit("let")),
                    [
                        let_("refs", TInt, call("lint_refs_list", id("exprs"), bin("+", id("i"), lit(1)), id("len"), call("map_new"))),
                        let_("nm", TStr, call("json_field_str", id("expr"), lit("name"))),
                        if_(
                            un("not", call("map_has", id("refs"), id("nm"))),
                            [call("json_arr_push", id("ws1"), jObj([
                                ["warning", jStrLit("unused_variable")],
                                ["severity", jStrLit("warning")],
                                ["nodeId", jStr(call("json_field_str", id("expr"), lit("id")))],
                                ["name", jStr(id("nm"))],
                            ]))],
                            [id("ws1")],
                        ),
                    ],
                    [id("ws1")],
                )),
                call("lint_check_unused_vars_loop", id("exprs"), bin("+", id("i"), lit(1)), id("len"), id("ws2")),
            ],
        ),
    ]),

    fnDef("lint_check_unused_vars", [["exprs", TInt], ["ws", TInt]], TInt, [
        if_(
            bin("!=", call("json_kind", id("exprs")), lit("array")),
            [id("ws")],
            [call("lint_check_unused_vars_loop", id("exprs"), lit(0), call("json_len", id("exprs")), id("ws"))],
        ),
    ]),

    fnDef("lint_check_fn_warnings_loop", [["defs", TInt], ["i", TInt], ["len", TInt], ["defMap", TInt], ["ws", TInt]], TInt, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("ws")],
            [
                let_("d", TInt, call("json_at", id("defs"), id("i"))),
                if_(
                    bin("!=", call("json_field_str", id("d"), lit("kind")), lit("fn")),
                    [call("lint_check_fn_warnings_loop", id("defs"), bin("+", id("i"), lit(1)), id("len"), id("defMap"), id("ws"))],
                    [
                        let_("did", TStr, call("json_field_str", id("d"), lit("id"))),
                        let_("dname", TStr, call("json_field_str", id("d"), lit("name"))),
                        let_("body", TInt, call("json_field", id("d"), lit("body"))),
                        if_(
                            bin("==", call("json_len", id("body")), lit(0)),
                            [
                                let_("wsE", TInt, call("json_arr_push", id("ws"), jObj([
                                    ["warning", jStrLit("empty_body")],
                                    ["severity", jStrLit("warning")],
                                    ["nodeId", jStr(id("did"))],
                                    ["functionName", jStr(id("dname"))],
                                ]))),
                                call("lint_check_fn_warnings_loop", id("defs"), bin("+", id("i"), lit(1)), id("len"), id("defMap"), id("wsE")),
                            ],
                            [
                                let_("ws1", TInt, if_(
                                    andAll(
                                        bin("==", call("json_len", call("json_field", id("d"), lit("contracts"))), lit(0)),
                                        bin("!=", id("dname"), lit("main")),
                                        call("lint_is_verifiable_fn", id("d"), id("defMap")),
                                    ),
                                    [call("json_arr_push", id("ws"), jObj([
                                        ["warning", jStrLit("missing_contract")],
                                        ["severity", jStrLit("warning")],
                                        ["nodeId", jStr(id("did"))],
                                        ["functionName", jStr(id("dname"))],
                                    ]))],
                                    [id("ws")],
                                )),
                                let_("nc", TInt, call("lint_count_arr", id("body"))),
                                let_("ws2", TInt, if_(
                                    bin(">", id("nc"), lit(50)),
                                    [call("json_arr_push", id("ws1"), jObj([
                                        ["warning", jStrLit("oversized_function")],
                                        ["severity", jStrLit("warning")],
                                        ["nodeId", jStr(id("did"))],
                                        ["functionName", jStr(id("dname"))],
                                        ["expressionCount", jInt(id("nc"))],
                                        ["threshold", jInt(lit(50))],
                                    ]))],
                                    [id("ws1")],
                                )),
                                let_("ws3", TInt, call("lint_check_unused_vars", id("body"), id("ws2"))),
                                call("lint_check_fn_warnings_loop", id("defs"), bin("+", id("i"), lit(1)), id("len"), id("defMap"), id("ws3")),
                            ],
                        ),
                    ],
                ),
            ],
        ),
    ]),

    // --- Pass 3: redundant_effect ---
    // Filter concrete non-pure effects from a JSON effects array
    fnDef("lint_nonpure_fx_loop", [["fxArr", TInt], ["i", TInt], ["len", TInt], ["seen", TInt], ["out", TInt]], TInt, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("out")],
            [
                let_("el", TInt, call("json_at", id("fxArr"), id("i"))),
                if_(
                    bin("==", call("json_kind", id("el")), lit("string")),
                    [
                        let_("e", TStr, call("json_str", id("el"))),
                        if_(
                            andAll(bin("!=", id("e"), lit("pure")), un("not", call("map_has", id("seen"), id("e")))),
                            [call("lint_nonpure_fx_loop", id("fxArr"), bin("+", id("i"), lit(1)), id("len"), call("map_set", id("seen"), id("e"), lit(1)), call("json_arr_push", id("out"), jStr(id("e"))))],
                            [call("lint_nonpure_fx_loop", id("fxArr"), bin("+", id("i"), lit(1)), id("len"), id("seen"), id("out"))],
                        ),
                    ],
                    [call("lint_nonpure_fx_loop", id("fxArr"), bin("+", id("i"), lit(1)), id("len"), id("seen"), id("out"))],
                ),
            ],
        ),
    ]),

    fnDef("lint_nonpure_fx", [["fxArr", TInt]], TInt, [
        if_(
            bin("!=", call("json_kind", id("fxArr")), lit("array")),
            [call("json_arr_new")],
            [call("lint_nonpure_fx_loop", id("fxArr"), lit(0), call("json_len", id("fxArr")), call("map_new"), call("json_arr_new"))],
        ),
    ]),

    // Seed fxMap from EFFECTFUL_BUILTINS_JSON
    fnDef("lint_seed_builtin_fx_loop", [["obj", TInt], ["keys", TArrStr], ["i", TInt], ["len", TInt], ["m", TInt]], TInt, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("m")],
            [
                let_("k", TStr, call("array_get", id("keys"), id("i"))),
                call("lint_seed_builtin_fx_loop", id("obj"), id("keys"), bin("+", id("i"), lit(1)), id("len"), call("map_set", id("m"), id("k"), call("json_field", id("obj"), id("k")))),
            ],
        ),
    ]),

    fnDef("lint_seed_builtin_fx", [], TInt, [
        let_("obj", TInt, call("parse_json", lit(EFFECTFUL_BUILTINS_JSON))),
        let_("keys", TArrStr, call("json_keys", id("obj"))),
        call("lint_seed_builtin_fx_loop", id("obj"), id("keys"), lit(0), call("array_length", id("keys")), call("map_new")),
    ]),

    // Collect call targets from expressions (lambdas are opaque, matching src/effects/call-graph.ts)
    fnDef("lint_calls_list", [["exprs", TInt], ["i", TInt], ["len", TInt], ["out", TInt]], TInt, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("out")],
            [call("lint_calls_list", id("exprs"), bin("+", id("i"), lit(1)), id("len"), call("lint_calls_expr", call("json_at", id("exprs"), id("i")), id("out")))],
        ),
    ]),

    fnDef("lint_calls_arr", [["exprs", TInt], ["out", TInt]], TInt, [
        if_(
            bin("!=", call("json_kind", id("exprs")), lit("array")),
            [id("out")],
            [call("lint_calls_list", id("exprs"), lit(0), call("json_len", id("exprs")), id("out"))],
        ),
    ]),

    fnDef("lint_calls_fields", [["fields", TInt], ["i", TInt], ["len", TInt], ["out", TInt]], TInt, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("out")],
            [call("lint_calls_fields", id("fields"), bin("+", id("i"), lit(1)), id("len"), call("lint_calls_expr", call("json_field", call("json_at", id("fields"), id("i")), lit("value")), id("out")))],
        ),
    ]),

    fnDef("lint_calls_arms", [["arms", TInt], ["i", TInt], ["len", TInt], ["out", TInt]], TInt, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("out")],
            [call("lint_calls_arms", id("arms"), bin("+", id("i"), lit(1)), id("len"), call("lint_calls_arr", call("json_field", call("json_at", id("arms"), id("i")), lit("body")), id("out")))],
        ),
    ]),

    fnDef("lint_calls_expr", [["expr", TInt], ["out", TInt]], TInt, [
        if_(
            bin("!=", call("json_kind", id("expr")), lit("object")),
            [id("out")],
            [
                let_("k", TStr, call("json_field_str", id("expr"), lit("kind"))),
                if_(bin("==", id("k"), lit("lambda")), [
                    id("out"),
                ], [if_(bin("==", id("k"), lit("call")), [
                    let_("fnNode", TInt, call("json_field", id("expr"), lit("fn"))),
                    let_("o1", TInt, if_(
                        bin("==", call("json_field_str", id("fnNode"), lit("kind")), lit("ident")),
                        [call("json_arr_push", id("out"), jStr(call("json_field_str", id("fnNode"), lit("name"))))],
                        [id("out")],
                    )),
                    let_("o2", TInt, call("lint_calls_expr", id("fnNode"), id("o1"))),
                    call("lint_calls_arr", call("json_field", id("expr"), lit("args")), id("o2")),
                ], [if_(bin("==", id("k"), lit("tool_call")), [
                    let_("o1", TInt, call("json_arr_push", id("out"), jStr(call("json_field_str", id("expr"), lit("tool"))))),
                    let_("args", TInt, call("json_field", id("expr"), lit("args"))),
                    let_("o2", TInt, call("lint_calls_fields", id("args"), lit(0), call("json_len", id("args")), id("o1"))),
                    if_(
                        call("json_has", id("expr"), lit("fallback")),
                        [call("lint_calls_expr", call("json_field", id("expr"), lit("fallback")), id("o2"))],
                        [id("o2")],
                    ),
                ], [if_(bin("==", id("k"), lit("binop")), [
                    let_("o1", TInt, call("lint_calls_expr", call("json_field", id("expr"), lit("left")), id("out"))),
                    call("lint_calls_expr", call("json_field", id("expr"), lit("right")), id("o1")),
                ], [if_(bin("==", id("k"), lit("unop")), [
                    call("lint_calls_expr", call("json_field", id("expr"), lit("operand")), id("out")),
                ], [if_(bin("==", id("k"), lit("if")), [
                    let_("o1", TInt, call("lint_calls_expr", call("json_field", id("expr"), lit("condition")), id("out"))),
                    let_("o2", TInt, call("lint_calls_arr", call("json_field", id("expr"), lit("then")), id("o1"))),
                    call("lint_calls_arr", call("json_field", id("expr"), lit("else")), id("o2")),
                ], [if_(bin("==", id("k"), lit("let")), [
                    call("lint_calls_expr", call("json_field", id("expr"), lit("value")), id("out")),
                ], [if_(bin("==", id("k"), lit("match")), [
                    let_("o1", TInt, call("lint_calls_expr", call("json_field", id("expr"), lit("target")), id("out"))),
                    let_("arms", TInt, call("json_field", id("expr"), lit("arms"))),
                    call("lint_calls_arms", id("arms"), lit(0), call("json_len", id("arms")), id("o1")),
                ], [if_(orAll(bin("==", id("k"), lit("array")), bin("==", id("k"), lit("tuple_expr"))), [
                    call("lint_calls_arr", call("json_field", id("expr"), lit("elements")), id("out")),
                ], [if_(orAll(bin("==", id("k"), lit("record_expr")), bin("==", id("k"), lit("enum_constructor"))), [
                    let_("fs", TInt, call("json_field", id("expr"), lit("fields"))),
                    call("lint_calls_fields", id("fs"), lit(0), call("json_len", id("fs")), id("out")),
                ], [if_(bin("==", id("k"), lit("access")), [
                    call("lint_calls_expr", call("json_field", id("expr"), lit("target")), id("out")),
                ], [if_(bin("==", id("k"), lit("block")), [
                    call("lint_calls_arr", call("json_field", id("expr"), lit("body")), id("out")),
                ], [if_(bin("==", id("k"), lit("string_interp")), [
                    call("lint_calls_arr", call("json_field", id("expr"), lit("parts")), id("out")),
                ], [
                    id("out"),
                ])])])])])])])])])])])])]),
            ],
        ),
    ]),

    // Register imports into FxGraph
    fnDef("lint_reg_imp_names", [["imp", TInt], ["names", TInt], ["i", TInt], ["len", TInt], ["g", TFxGraph]], TFxGraph, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("g")],
            [
                let_("nm", TStr, call("json_str", call("json_at", id("names"), id("i")))),
                let_("types", TInt, call("json_field", id("imp"), lit("types"))),
                let_("hasTypedFx", TBool, andAll(
                    bin("==", call("json_kind", id("types")), lit("object")),
                    call("json_has", id("types"), id("nm")),
                    bin("==", call("json_field_str", call("json_field", id("types"), id("nm")), lit("kind")), lit("fn_type")),
                    bin(">", call("json_len", call("json_field", call("json_field", id("types"), id("nm")), lit("effects"))), lit(0)),
                )),
                let_("g1", TFxGraph, if_(
                    id("hasTypedFx"),
                    [recExpr("FxGraph", {
                        fxMap: call("map_set", acc(id("g"), "fxMap"), id("nm"), call("lint_nonpure_fx", call("json_field", call("json_field", id("types"), id("nm")), lit("effects")))),
                        importedNames: acc(id("g"), "importedNames"),
                        callGraph: acc(id("g"), "callGraph"),
                    })],
                    [recExpr("FxGraph", {
                        fxMap: acc(id("g"), "fxMap"),
                        importedNames: call("map_set", acc(id("g"), "importedNames"), id("nm"), lit(1)),
                        callGraph: acc(id("g"), "callGraph"),
                    })],
                )),
                call("lint_reg_imp_names", id("imp"), id("names"), bin("+", id("i"), lit(1)), id("len"), id("g1")),
            ],
        ),
    ]),

    fnDef("lint_reg_imports", [["imports", TInt], ["i", TInt], ["len", TInt], ["g", TFxGraph]], TFxGraph, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("g")],
            [
                let_("imp", TInt, call("json_at", id("imports"), id("i"))),
                let_("ns", TInt, call("json_field", id("imp"), lit("names"))),
                call("lint_reg_imports", id("imports"), bin("+", id("i"), lit(1)), id("len"), call("lint_reg_imp_names", id("imp"), id("ns"), lit(0), call("json_len", id("ns")), id("g"))),
            ],
        ),
    ]),

    fnDef("lint_reg_defs_fx", [["defs", TInt], ["i", TInt], ["len", TInt], ["g", TFxGraph]], TFxGraph, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("g")],
            [
                let_("d", TInt, call("json_at", id("defs"), id("i"))),
                let_("k", TStr, call("json_field_str", id("d"), lit("kind"))),
                let_("g1", TFxGraph, if_(
                    bin("==", id("k"), lit("fn")),
                    [
                        let_("nm", TStr, call("json_field_str", id("d"), lit("name"))),
                        recExpr("FxGraph", {
                            fxMap: call("map_set", acc(id("g"), "fxMap"), id("nm"), call("lint_nonpure_fx", call("json_field", id("d"), lit("effects")))),
                            importedNames: acc(id("g"), "importedNames"),
                            callGraph: call("map_set", acc(id("g"), "callGraph"), id("nm"), call("lint_calls_arr", call("json_field", id("d"), lit("body")), call("json_arr_new"))),
                        }),
                    ],
                    [if_(
                        bin("==", id("k"), lit("tool")),
                        [
                            let_("nm", TStr, call("json_field_str", id("d"), lit("name"))),
                            recExpr("FxGraph", {
                                fxMap: call("map_set", acc(id("g"), "fxMap"), id("nm"), call("lint_nonpure_fx", call("json_field", id("d"), lit("effects")))),
                                importedNames: acc(id("g"), "importedNames"),
                                callGraph: acc(id("g"), "callGraph"),
                            }),
                        ],
                        [id("g")],
                    )],
                )),
                call("lint_reg_defs_fx", id("defs"), bin("+", id("i"), lit(1)), id("len"), id("g1")),
            ],
        ),
    ]),

    // Add all effects in calleeFx to ReqFxState
    fnDef("lint_add_req_fx", [["calleeFx", TInt], ["i", TInt], ["len", TInt], ["st", TReqFxState]], TReqFxState, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("st")],
            [
                let_("e", TStr, call("json_str", call("json_at", id("calleeFx"), id("i")))),
                let_("st1", TReqFxState, if_(
                    un("not", call("map_has", acc(id("st"), "reqSet"), id("e"))),
                    [recExpr("ReqFxState", {
                        reqSet: call("map_set", acc(id("st"), "reqSet"), id("e"), lit(1)),
                        reqArr: call("json_arr_push", acc(id("st"), "reqArr"), jStr(id("e"))),
                        visited: acc(id("st"), "visited"),
                    })],
                    [id("st")],
                )),
                call("lint_add_req_fx", id("calleeFx"), bin("+", id("i"), lit(1)), id("len"), id("st1")),
            ],
        ),
    ]),

    fnDef("lint_visit_edges", [["edges", TInt], ["i", TInt], ["len", TInt], ["g", TFxGraph], ["st", TReqFxState]], TReqFxState, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("st")],
            [
                let_("callee", TStr, call("json_str", call("json_at", id("edges"), id("i")))),
                let_("st1", TReqFxState, if_(
                    orAll(call("map_has", acc(id("g"), "importedNames"), id("callee")), un("not", call("map_has", acc(id("g"), "fxMap"), id("callee")))),
                    [id("st")],
                    [
                        let_("cfx", TInt, call("map_get", acc(id("g"), "fxMap"), id("callee"), lit(-1))),
                        let_("stA", TReqFxState, call("lint_add_req_fx", id("cfx"), lit(0), call("json_len", id("cfx")), id("st"))),
                        call("lint_visit_fn_fx", id("callee"), id("g"), id("stA")),
                    ],
                )),
                call("lint_visit_edges", id("edges"), bin("+", id("i"), lit(1)), id("len"), id("g"), id("st1")),
            ],
        ),
    ]),

    fnDef("lint_visit_fn_fx", [["fnName", TStr], ["g", TFxGraph], ["st", TReqFxState]], TReqFxState, [
        if_(
            call("map_has", acc(id("st"), "visited"), id("fnName")),
            [id("st")],
            [
                let_("st1", TReqFxState, recExpr("ReqFxState", {
                    reqSet: acc(id("st"), "reqSet"),
                    reqArr: acc(id("st"), "reqArr"),
                    visited: call("map_set", acc(id("st"), "visited"), id("fnName"), lit(1)),
                })),
                if_(
                    un("not", call("map_has", acc(id("g"), "callGraph"), id("fnName"))),
                    [id("st1")],
                    [
                        let_("edges", TInt, call("map_get", acc(id("g"), "callGraph"), id("fnName"), lit(-1))),
                        call("lint_visit_edges", id("edges"), lit(0), call("json_len", id("edges")), id("g"), id("st1")),
                    ],
                ),
            ],
        ),
    ]),

    fnDef("lint_filter_redundant_fx", [["decl", TInt], ["i", TInt], ["len", TInt], ["reqSet", TInt], ["out", TInt]], TInt, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("out")],
            [
                let_("e", TStr, call("json_str", call("json_at", id("decl"), id("i")))),
                let_("nextOut", TInt, if_(
                    un("not", call("map_has", id("reqSet"), id("e"))),
                    [call("json_arr_push", id("out"), jStr(id("e")))],
                    [id("out")],
                )),
                call("lint_filter_redundant_fx", id("decl"), bin("+", id("i"), lit(1)), id("len"), id("reqSet"), id("nextOut")),
            ],
        ),
    ]),

    fnDef("lint_check_redundant_fx_loop", [["defs", TInt], ["i", TInt], ["len", TInt], ["g", TFxGraph], ["ws", TInt]], TInt, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("ws")],
            [
                let_("d", TInt, call("json_at", id("defs"), id("i"))),
                let_("ws1", TInt, if_(
                    bin("!=", call("json_field_str", id("d"), lit("kind")), lit("fn")),
                    [id("ws")],
                    [
                        let_("effects", TInt, call("json_field", id("d"), lit("effects"))),
                        if_(
                            call("jarr_has_str", id("effects"), lit("pure")),
                            [id("ws")],
                            [
                                let_("declNonPure", TInt, call("lint_nonpure_fx", id("effects"))),
                                if_(
                                    bin("==", call("json_len", id("declNonPure")), lit(0)),
                                    [id("ws")],
                                    [
                                        let_("dname", TStr, call("json_field_str", id("d"), lit("name"))),
                                        let_("did", TStr, call("json_field_str", id("d"), lit("id"))),
                                        let_("initSt", TReqFxState, recExpr("ReqFxState", {
                                            reqSet: call("map_new"),
                                            reqArr: call("json_arr_new"),
                                            visited: call("map_new"),
                                        })),
                                        let_("st", TReqFxState, call("lint_visit_fn_fx", id("dname"), id("g"), id("initSt"))),
                                        let_("red", TInt, call("lint_filter_redundant_fx", id("declNonPure"), lit(0), call("json_len", id("declNonPure")), acc(id("st"), "reqSet"), call("json_arr_new"))),
                                        if_(
                                            bin(">", call("json_len", id("red")), lit(0)),
                                            [
                                                let_("reqArr", TInt, acc(id("st"), "reqArr")),
                                                let_("suggVal", TInt, if_(
                                                    bin(">", call("json_len", id("reqArr")), lit(0)),
                                                    [id("reqArr")],
                                                    [call("json_arr_push", call("json_arr_new"), jStrLit("pure"))],
                                                )),
                                                call("json_arr_push", id("ws"), jObj([
                                                    ["warning", jStrLit("redundant_effect")],
                                                    ["severity", jStrLit("warning")],
                                                    ["nodeId", jStr(id("did"))],
                                                    ["functionName", jStr(id("dname"))],
                                                    ["redundantEffects", id("red")],
                                                    ["requiredEffects", id("reqArr")],
                                                    ["suggestion", jObj([
                                                        ["nodeId", jStr(id("did"))],
                                                        ["field", jStrLit("effects")],
                                                        ["value", id("suggVal")],
                                                    ])],
                                                ])),
                                            ],
                                            [id("ws")],
                                        ),
                                    ],
                                ),
                            ],
                        ),
                    ],
                )),
                call("lint_check_redundant_fx_loop", id("defs"), bin("+", id("i"), lit(1)), id("len"), id("g"), id("ws1")),
            ],
        ),
    ]),

    fnDef("lint_check_redundant_fx", [["mod", TInt], ["ws", TInt]], TInt, [
        let_("g0", TFxGraph, recExpr("FxGraph", {
            fxMap: call("lint_seed_builtin_fx"),
            importedNames: call("map_new"),
            callGraph: call("map_new"),
        })),
        let_("imports", TInt, call("json_field", id("mod"), lit("imports"))),
        let_("g1", TFxGraph, call("lint_reg_imports", id("imports"), lit(0), call("json_len", id("imports")), id("g0"))),
        let_("defs", TInt, call("json_field", id("mod"), lit("definitions"))),
        let_("g2", TFxGraph, call("lint_reg_defs_fx", id("defs"), lit(0), call("json_len", id("defs")), id("g1"))),
        call("lint_check_redundant_fx_loop", id("defs"), lit(0), call("json_len", id("defs")), id("g2"), id("ws")),
    ]),

    // --- Pass 4: decomposition_suggested (reach-pointer segmentation) ---
    fnDef("lint_set_last_use_keys", [["keys", TArrStr], ["kIdx", TInt], ["kLen", TInt], ["pos", TInt], ["lastUse", TInt]], TInt, [
        if_(
            bin(">=", id("kIdx"), id("kLen")),
            [id("lastUse")],
            [call("lint_set_last_use_keys", id("keys"), bin("+", id("kIdx"), lit(1)), id("kLen"), id("pos"), call("map_set", id("lastUse"), call("array_get", id("keys"), id("kIdx")), id("pos")))],
        ),
    ]),

    fnDef("lint_build_last_use", [["body", TInt], ["i", TInt], ["len", TInt], ["lastUse", TInt]], TInt, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("lastUse")],
            [
                let_("refs", TInt, call("lint_refs_expr", call("json_at", id("body"), id("i")), call("map_new"))),
                let_("ks", TArrStr, call("map_keys", id("refs"))),
                let_("lu1", TInt, call("lint_set_last_use_keys", id("ks"), lit(0), call("array_length", id("ks")), id("i"), id("lastUse"))),
                call("lint_build_last_use", id("body"), bin("+", id("i"), lit(1)), id("len"), id("lu1")),
            ],
        ),
    ]),

    fnDef("lint_seg_count", [["body", TInt], ["i", TInt], ["end", TInt], ["acc", TInt]], TInt, [
        if_(
            bin(">", id("i"), id("end")),
            [id("acc")],
            [call("lint_seg_count", id("body"), bin("+", id("i"), lit(1)), id("end"), bin("+", id("acc"), call("lint_count_expr", call("json_at", id("body"), id("i")))))],
        ),
    ]),

    fnDef("lint_scan_segments", [["body", TInt], ["i", TInt], ["len", TInt], ["segStart", TInt], ["reach", TInt], ["lastUse", TInt], ["scan", TSegScan]], TSegScan, [
        if_(
            bin(">=", id("i"), id("len")),
            [
                let_("fid", TStr, call("json_field_str", call("json_at", id("body"), id("segStart")), lit("id"))),
                let_("lid", TStr, call("json_field_str", call("json_at", id("body"), bin("-", id("len"), lit(1))), lit("id"))),
                let_("cnt", TInt, call("lint_seg_count", id("body"), id("segStart"), bin("-", id("len"), lit(1)), lit(0))),
                recExpr("SegScan", {
                    firstIds: call("array_push", acc(id("scan"), "firstIds"), id("fid")),
                    lastIds: call("array_push", acc(id("scan"), "lastIds"), id("lid")),
                    counts: call("array_push", acc(id("scan"), "counts"), id("cnt")),
                }),
            ],
            [
                let_("cut", TBool, andAll(bin(">", id("i"), id("reach")), bin(">", id("i"), id("segStart")))),
                let_("scan1", TSegScan, if_(
                    id("cut"),
                    [
                        let_("fid", TStr, call("json_field_str", call("json_at", id("body"), id("segStart")), lit("id"))),
                        let_("lid", TStr, call("json_field_str", call("json_at", id("body"), bin("-", id("i"), lit(1))), lit("id"))),
                        let_("cnt", TInt, call("lint_seg_count", id("body"), id("segStart"), bin("-", id("i"), lit(1)), lit(0))),
                        recExpr("SegScan", {
                            firstIds: call("array_push", acc(id("scan"), "firstIds"), id("fid")),
                            lastIds: call("array_push", acc(id("scan"), "lastIds"), id("lid")),
                            counts: call("array_push", acc(id("scan"), "counts"), id("cnt")),
                        }),
                    ],
                    [id("scan")],
                )),
                let_("nextStart", TInt, if_(id("cut"), [id("i")], [id("segStart")])),
                let_("expr", TInt, call("json_at", id("body"), id("i"))),
                let_("nextReach", TInt, if_(
                    bin("==", call("json_field_str", id("expr"), lit("kind")), lit("let")),
                    [
                        let_("nm", TStr, call("json_field_str", id("expr"), lit("name"))),
                        if_(
                            call("map_has", id("lastUse"), id("nm")),
                            [
                                let_("last", TInt, call("map_get", id("lastUse"), id("nm"), lit(-1))),
                                if_(bin(">", id("last"), id("reach")), [id("last")], [id("reach")]),
                            ],
                            [id("reach")],
                        ),
                    ],
                    [id("reach")],
                )),
                call("lint_scan_segments", id("body"), bin("+", id("i"), lit(1)), id("len"), id("nextStart"), id("nextReach"), id("lastUse"), id("scan1")),
            ],
        ),
    ]),

    fnDef("lint_merge_segments", [["raw", TSegScan], ["i", TInt], ["len", TInt], ["merged", TSegScan]], TSegScan, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("merged")],
            [
                let_("mLen", TInt, call("array_length", acc(id("merged"), "counts"))),
                let_("lastIdx", TInt, bin("-", id("mLen"), lit(1))),
                let_("prevCnt", TInt, call("array_get", acc(id("merged"), "counts"), id("lastIdx"))),
                let_("segCnt", TInt, call("array_get", acc(id("raw"), "counts"), id("i"))),
                let_("segLast", TStr, call("array_get", acc(id("raw"), "lastIds"), id("i"))),
                let_("merged1", TSegScan, if_(
                    orAll(bin("<", id("segCnt"), lit(10)), bin("<", id("prevCnt"), lit(10))),
                    [recExpr("SegScan", {
                        firstIds: acc(id("merged"), "firstIds"),
                        lastIds: call("array_set", acc(id("merged"), "lastIds"), id("lastIdx"), id("segLast")),
                        counts: call("array_set", acc(id("merged"), "counts"), id("lastIdx"), bin("+", id("prevCnt"), id("segCnt"))),
                    })],
                    [recExpr("SegScan", {
                        firstIds: call("array_push", acc(id("merged"), "firstIds"), call("array_get", acc(id("raw"), "firstIds"), id("i"))),
                        lastIds: call("array_push", acc(id("merged"), "lastIds"), id("segLast")),
                        counts: call("array_push", acc(id("merged"), "counts"), id("segCnt")),
                    })],
                )),
                call("lint_merge_segments", id("raw"), bin("+", id("i"), lit(1)), id("len"), id("merged1")),
            ],
        ),
    ]),

    fnDef("lint_build_splits_json", [["segs", TSegScan], ["i", TInt], ["len", TInt], ["out", TInt]], TInt, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("out")],
            [
                let_("rng", TInt, call("json_arr_push", call("json_arr_push", call("json_arr_new"), jStr(call("array_get", acc(id("segs"), "firstIds"), id("i")))), jStr(call("array_get", acc(id("segs"), "lastIds"), id("i"))))),
                let_("splitObj", TInt, jObj([
                    ["name", jStr(bin("+", lit("phase_"), call("intToString", bin("+", id("i"), lit(1)))))],
                    ["nodeRange", id("rng")],
                    ["nodeCount", jInt(call("array_get", acc(id("segs"), "counts"), id("i")))],
                ])),
                call("lint_build_splits_json", id("segs"), bin("+", id("i"), lit(1)), id("len"), call("json_arr_push", id("out"), id("splitObj"))),
            ],
        ),
    ]),

    fnDef("lint_check_decomp_loop", [["defs", TInt], ["i", TInt], ["len", TInt], ["ws", TInt]], TInt, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("ws")],
            [
                let_("d", TInt, call("json_at", id("defs"), id("i"))),
                let_("body", TInt, call("json_field", id("d"), lit("body"))),
                let_("ws1", TInt, if_(
                    andAll(
                        bin("==", call("json_field_str", id("d"), lit("kind")), lit("fn")),
                        bin(">=", call("json_len", id("body")), lit(2)),
                        bin(">", call("lint_count_arr", id("body")), lit(50)),
                    ),
                    [
                        let_("bLen", TInt, call("json_len", id("body"))),
                        let_("lastUse", TInt, call("lint_build_last_use", id("body"), lit(0), id("bLen"), call("map_new"))),
                        let_("emptyScan", TSegScan, recExpr("SegScan", {
                            firstIds: call("empty_str_arr"),
                            lastIds: call("empty_str_arr"),
                            counts: call("empty_int_arr"),
                        })),
                        let_("raw", TSegScan, call("lint_scan_segments", id("body"), lit(0), id("bLen"), lit(0), lit(0), id("lastUse"), id("emptyScan"))),
                        let_("rawLen", TInt, call("array_length", acc(id("raw"), "counts"))),
                        if_(
                            bin("<", id("rawLen"), lit(2)),
                            [id("ws")],
                            [
                                let_("initMerged", TSegScan, recExpr("SegScan", {
                                    firstIds: call("array_push", call("empty_str_arr"), call("array_get", acc(id("raw"), "firstIds"), lit(0))),
                                    lastIds: call("array_push", call("empty_str_arr"), call("array_get", acc(id("raw"), "lastIds"), lit(0))),
                                    counts: call("array_push", call("empty_int_arr"), call("array_get", acc(id("raw"), "counts"), lit(0))),
                                })),
                                let_("merged", TSegScan, call("lint_merge_segments", id("raw"), lit(1), id("rawLen"), id("initMerged"))),
                                let_("mLen", TInt, call("array_length", acc(id("merged"), "counts"))),
                                if_(
                                    bin("<", id("mLen"), lit(2)),
                                    [id("ws")],
                                    [call("json_arr_push", id("ws"), jObj([
                                        ["warning", jStrLit("decomposition_suggested")],
                                        ["severity", jStrLit("warning")],
                                        ["nodeId", jStr(call("json_field_str", id("d"), lit("id")))],
                                        ["functionName", jStr(call("json_field_str", id("d"), lit("name")))],
                                        ["reason", jStr(cat(lit("function_has_"), call("intToString", id("mLen")), lit("_independent_segments")))],
                                        ["suggestedSplit", call("lint_build_splits_json", id("merged"), lit(0), id("mLen"), call("json_arr_new"))],
                                    ]))],
                                ),
                            ],
                        ),
                    ],
                    [id("ws")],
                )),
                call("lint_check_decomp_loop", id("defs"), bin("+", id("i"), lit(1)), id("len"), id("ws1")),
            ],
        ),
    ]),

    // --- Pass 5: intent_unverified_invariant ---
    fnDef("lint_inv_covered_loop", [["inv", TInt], ["invKind", TStr], ["invStr", TStr], ["contracts", TInt], ["i", TInt], ["len", TInt]], TBool, [
        if_(
            bin(">=", id("i"), id("len")),
            [lit(false)],
            [
                let_("c", TInt, call("json_at", id("contracts"), id("i"))),
                if_(
                    bin("!=", call("json_field_str", id("c"), lit("kind")), lit("post")),
                    [call("lint_inv_covered_loop", id("inv"), id("invKind"), id("invStr"), id("contracts"), bin("+", id("i"), lit(1)), id("len"))],
                    [if_(
                        bin("==", id("invKind"), lit("expression")),
                        [if_(
                            andAll(call("json_has", id("c"), lit("condition")), bin("==", call("json_to_string", call("json_field", id("c"), lit("condition"))), id("invStr"))),
                            [lit(true)],
                            [call("lint_inv_covered_loop", id("inv"), id("invKind"), id("invStr"), id("contracts"), bin("+", id("i"), lit(1)), id("len"))],
                        )],
                        [
                            let_("sem", TInt, call("json_field", id("c"), lit("semantic"))),
                            if_(
                                andAll(
                                    bin("==", call("json_kind", id("sem")), lit("object")),
                                    bin("==", call("json_field_str", id("sem"), lit("assertion")), call("json_field_str", id("inv"), lit("assertion"))),
                                    bin("==", call("json_field_str", id("sem"), lit("target")), call("json_field_str", id("inv"), lit("target"))),
                                ),
                                [lit(true)],
                                [call("lint_inv_covered_loop", id("inv"), id("invKind"), id("invStr"), id("contracts"), bin("+", id("i"), lit(1)), id("len"))],
                            ),
                        ],
                    )],
                ),
            ],
        ),
    ]),

    fnDef("lint_check_invs_loop", [["invs", TInt], ["i", TInt], ["len", TInt], ["contracts", TInt], ["did", TStr], ["dname", TStr], ["ws", TInt]], TInt, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("ws")],
            [
                let_("inv", TInt, call("json_at", id("invs"), id("i"))),
                let_("ik", TStr, call("json_field_str", id("inv"), lit("kind"))),
                let_("istr", TStr, if_(
                    bin("==", id("ik"), lit("expression")),
                    [call("json_to_string", call("json_field", id("inv"), lit("expression")))],
                    [lit("")],
                )),
                let_("ws1", TInt, if_(
                    un("not", call("lint_inv_covered_loop", id("inv"), id("ik"), id("istr"), id("contracts"), lit(0), call("json_len", id("contracts")))),
                    [call("json_arr_push", id("ws"), jObj([
                        ["warning", jStrLit("intent_unverified_invariant")],
                        ["severity", jStrLit("warning")],
                        ["nodeId", jStr(id("did"))],
                        ["functionName", jStr(id("dname"))],
                        ["unverifiedInvariant", id("inv")],
                    ]))],
                    [id("ws")],
                )),
                call("lint_check_invs_loop", id("invs"), bin("+", id("i"), lit(1)), id("len"), id("contracts"), id("did"), id("dname"), id("ws1")),
            ],
        ),
    ]),

    fnDef("lint_check_intent_loop", [["defs", TInt], ["i", TInt], ["len", TInt], ["ws", TInt]], TInt, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("ws")],
            [
                let_("d", TInt, call("json_at", id("defs"), id("i"))),
                let_("intent", TInt, call("json_field", id("d"), lit("intent"))),
                let_("invs", TInt, call("json_field", id("intent"), lit("invariants"))),
                let_("ws1", TInt, if_(
                    andAll(
                        bin("==", call("json_field_str", id("d"), lit("kind")), lit("fn")),
                        bin("==", call("json_kind", id("invs")), lit("array")),
                        bin(">", call("json_len", id("invs")), lit(0)),
                    ),
                    [call("lint_check_invs_loop", id("invs"), lit(0), call("json_len", id("invs")), call("json_field", id("d"), lit("contracts")), call("json_field_str", id("d"), lit("id")), call("json_field_str", id("d"), lit("name")), id("ws"))],
                    [id("ws")],
                )),
                call("lint_check_intent_loop", id("defs"), bin("+", id("i"), lit(1)), id("len"), id("ws1")),
            ],
        ),
    ]),

    // --- Pass 6: blame confidence (confidence_below_threshold) ---
    fnDef("lint_check_blame_defs", [["defs", TInt], ["i", TInt], ["len", TInt], ["thresh", TFloat], ["ws", TInt]], TInt, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("ws")],
            [
                let_("d", TInt, call("json_at", id("defs"), id("i"))),
                let_("bl", TInt, call("json_field", id("d"), lit("blame"))),
                let_("ws1", TInt, if_(
                    andAll(
                        bin("==", call("json_kind", id("bl")), lit("object")),
                        bin("==", call("json_kind", call("json_field", id("bl"), lit("confidence"))), lit("number")),
                        bin("<", call("json_float", call("json_field", id("bl"), lit("confidence"))), id("thresh")),
                    ),
                    [call("json_arr_push", id("ws"), jObj([
                        ["warning", jStrLit("confidence_below_threshold")],
                        ["severity", jStrLit("warning")],
                        ["nodeId", jStr(call("json_field_str", id("d"), lit("id")))],
                        ["name", jStr(call("json_field_str", id("d"), lit("name")))],
                        ["actual", call("json_field", id("bl"), lit("confidence"))],
                        ["required", jFloat(id("thresh"))],
                    ]))],
                    [id("ws")],
                )),
                call("lint_check_blame_defs", id("defs"), bin("+", id("i"), lit(1)), id("len"), id("thresh"), id("ws1")),
            ],
        ),
    ]),

    fnDef("lint_check_blame_conf", [["mod", TInt], ["ws", TInt]], TInt, [
        let_("mc", TInt, call("json_field", id("mod"), lit("minConfidence"))),
        if_(
            bin("!=", call("json_kind", id("mc")), lit("number")),
            [id("ws")],
            [
                let_("thresh", TFloat, call("json_float", id("mc"))),
                let_("bl", TInt, call("json_field", id("mod"), lit("blame"))),
                let_("ws1", TInt, if_(
                    andAll(
                        bin("==", call("json_kind", id("bl")), lit("object")),
                        bin("==", call("json_kind", call("json_field", id("bl"), lit("confidence"))), lit("number")),
                        bin("<", call("json_float", call("json_field", id("bl"), lit("confidence"))), id("thresh")),
                    ),
                    [call("json_arr_push", id("ws"), jObj([
                        ["warning", jStrLit("confidence_below_threshold")],
                        ["severity", jStrLit("warning")],
                        ["nodeId", jStr(call("json_field_str", id("mod"), lit("id")))],
                        ["name", jStr(call("json_field_str", id("mod"), lit("name")))],
                        ["actual", call("json_field", id("bl"), lit("confidence"))],
                        ["required", id("mc")],
                    ]))],
                    [id("ws")],
                )),
                let_("defs", TInt, call("json_field", id("mod"), lit("definitions"))),
                call("lint_check_blame_defs", id("defs"), lit(0), call("json_len", id("defs")), id("thresh"), id("ws1")),
            ],
        ),
    ]),

    // --- Pass 7: confidence outputs (low_confidence_output) ---
    fnDef("lint_check_conf_out_loop", [["defs", TInt], ["i", TInt], ["len", TInt], ["mc", TInt], ["thresh", TFloat], ["ws", TInt]], TInt, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("ws")],
            [
                let_("d", TInt, call("json_at", id("defs"), id("i"))),
                let_("rt", TInt, call("json_field", id("d"), lit("returnType"))),
                let_("ws1", TInt, if_(
                    andAll(
                        bin("==", call("json_field_str", id("d"), lit("kind")), lit("fn")),
                        bin("==", call("json_field_str", id("rt"), lit("kind")), lit("confidence")),
                        bin("<", call("json_float", call("json_field", id("rt"), lit("confidence"))), id("thresh")),
                    ),
                    [call("json_arr_push", id("ws"), jObj([
                        ["warning", jStrLit("low_confidence_output")],
                        ["severity", jStrLit("warning")],
                        ["nodeId", jStr(call("json_field_str", id("d"), lit("id")))],
                        ["functionName", jStr(call("json_field_str", id("d"), lit("name")))],
                        ["returnConfidence", call("json_field", id("rt"), lit("confidence"))],
                        ["minConfidence", id("mc")],
                    ]))],
                    [id("ws")],
                )),
                call("lint_check_conf_out_loop", id("defs"), bin("+", id("i"), lit(1)), id("len"), id("mc"), id("thresh"), id("ws1")),
            ],
        ),
    ]),

    fnDef("lint_check_conf_outputs", [["mod", TInt], ["ws", TInt]], TInt, [
        let_("mc", TInt, call("json_field", id("mod"), lit("minConfidence"))),
        if_(
            bin("!=", call("json_kind", id("mc")), lit("number")),
            [id("ws")],
            [
                let_("defs", TInt, call("json_field", id("mod"), lit("definitions"))),
                call("lint_check_conf_out_loop", id("defs"), lit(0), call("json_len", id("defs")), id("mc"), call("json_float", id("mc")), id("ws")),
            ],
        ),
    ]),

    // --- Pass 8: literal_provenance ---
    fnDef("lint_first_claimed_source", [["sources", TInt], ["i", TInt], ["len", TInt]], TStr, [
        if_(
            bin(">=", id("i"), id("len")),
            [lit("")],
            [
                let_("s", TStr, call("json_str", call("json_at", id("sources"), id("i")))),
                if_(
                    andAll(bin("!=", id("s"), lit("literal")), bin("!=", id("s"), lit("derived"))),
                    [id("s")],
                    [call("lint_first_claimed_source", id("sources"), bin("+", id("i"), lit(1)), id("len"))],
                ),
            ],
        ),
    ]),

    fnDef("lint_check_prov_loop", [["defs", TInt], ["i", TInt], ["len", TInt], ["ws", TInt]], TInt, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("ws")],
            [
                let_("d", TInt, call("json_at", id("defs"), id("i"))),
                let_("rt", TInt, call("json_field", id("d"), lit("returnType"))),
                let_("body", TInt, call("json_field", id("d"), lit("body"))),
                let_("ws1", TInt, if_(
                    andAll(
                        bin("==", call("json_field_str", id("d"), lit("kind")), lit("fn")),
                        bin("==", call("json_field_str", id("rt"), lit("kind")), lit("provenance")),
                        bin(">", call("json_len", id("body")), lit(0)),
                    ),
                    [
                        let_("srcs", TInt, call("json_field", id("rt"), lit("sources"))),
                        let_("claimed", TStr, call("lint_first_claimed_source", id("srcs"), lit(0), call("json_len", id("srcs")))),
                        let_("lastExpr", TInt, call("json_at", id("body"), bin("-", call("json_len", id("body")), lit(1)))),
                        if_(
                            andAll(bin("!=", id("claimed"), lit("")), bin("==", call("json_field_str", id("lastExpr"), lit("kind")), lit("literal"))),
                            [call("json_arr_push", id("ws"), jObj([
                                ["warning", jStrLit("literal_provenance")],
                                ["severity", jStrLit("warning")],
                                ["nodeId", jStr(call("json_field_str", id("d"), lit("id")))],
                                ["functionName", jStr(call("json_field_str", id("d"), lit("name")))],
                                ["declaredSource", jStr(id("claimed"))],
                            ]))],
                            [id("ws")],
                        ),
                    ],
                    [id("ws")],
                )),
                call("lint_check_prov_loop", id("defs"), bin("+", id("i"), lit(1)), id("len"), id("ws1")),
            ],
        ),
    ]),

    // --- Pass 9: stale_data_used (freshness on pure) ---
    fnDef("lint_check_fresh_params", [["params", TInt], ["i", TInt], ["len", TInt], ["did", TStr], ["dname", TStr], ["ws", TInt]], TInt, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("ws")],
            [
                let_("p", TInt, call("json_at", id("params"), id("i"))),
                let_("pt", TInt, call("json_field", id("p"), lit("type"))),
                let_("ws1", TInt, if_(
                    bin("==", call("json_field_str", id("pt"), lit("kind")), lit("fresh")),
                    [call("json_arr_push", id("ws"), jObj([
                        ["warning", jStrLit("stale_data_used")],
                        ["severity", jStrLit("warning")],
                        ["nodeId", jStr(id("did"))],
                        ["functionName", jStr(id("dname"))],
                        ["paramName", jStr(call("json_field_str", id("p"), lit("name")))],
                        ["declaredMaxAge", jStr(call("json_field_str", id("pt"), lit("maxAge")))],
                    ]))],
                    [id("ws")],
                )),
                call("lint_check_fresh_params", id("params"), bin("+", id("i"), lit(1)), id("len"), id("did"), id("dname"), id("ws1")),
            ],
        ),
    ]),

    fnDef("lint_check_fresh_loop", [["defs", TInt], ["i", TInt], ["len", TInt], ["ws", TInt]], TInt, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("ws")],
            [
                let_("d", TInt, call("json_at", id("defs"), id("i"))),
                let_("fx", TInt, call("json_field", id("d"), lit("effects"))),
                let_("ws1", TInt, if_(
                    andAll(
                        bin("==", call("json_field_str", id("d"), lit("kind")), lit("fn")),
                        call("jarr_has_str", id("fx"), lit("pure")),
                        un("not", call("jarr_has_str", id("fx"), lit("io"))),
                    ),
                    [
                        let_("ps", TInt, call("json_field", id("d"), lit("params"))),
                        call("lint_check_fresh_params", id("ps"), lit(0), call("json_len", id("ps")), call("json_field_str", id("d"), lit("id")), call("json_field_str", id("d"), lit("name")), id("ws")),
                    ],
                    [id("ws")],
                )),
                call("lint_check_fresh_loop", id("defs"), bin("+", id("i"), lit(1)), id("len"), id("ws1")),
            ],
        ),
    ]),

    // --- Pass 10: approval_missing_on_io ---
    fnDef("lint_check_approval_loop", [["defs", TInt], ["i", TInt], ["len", TInt], ["ws", TInt]], TInt, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("ws")],
            [
                let_("d", TInt, call("json_at", id("defs"), id("i"))),
                let_("dname", TStr, call("json_field_str", id("d"), lit("name"))),
                let_("fx", TInt, call("json_field", id("d"), lit("effects"))),
                let_("appr", TInt, call("json_field", id("d"), lit("approval"))),
                let_("hasAppr", TBool, andAll(
                    bin("==", call("json_kind", id("appr")), lit("object")),
                    call("json_bool", call("json_field", id("appr"), lit("required"))),
                )),
                let_("ws1", TInt, if_(
                    andAll(
                        bin("==", call("json_field_str", id("d"), lit("kind")), lit("fn")),
                        bin("!=", id("dname"), lit("main")),
                        call("jarr_has_str", id("fx"), lit("io")),
                        un("not", id("hasAppr")),
                    ),
                    [call("json_arr_push", id("ws"), jObj([
                        ["warning", jStrLit("approval_missing_on_io")],
                        ["severity", jStrLit("warning")],
                        ["nodeId", jStr(call("json_field_str", id("d"), lit("id")))],
                        ["functionName", jStr(id("dname"))],
                        ["effects", id("fx")],
                    ]))],
                    [id("ws")],
                )),
                call("lint_check_approval_loop", id("defs"), bin("+", id("i"), lit(1)), id("len"), id("ws1")),
            ],
        ),
    ]),

    // --- Pass 11: tool_call_no_retry & tool_call_no_timeout ---
    fnDef("lint_tool_calls_list", [["exprs", TInt], ["i", TInt], ["len", TInt], ["ws", TInt]], TInt, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("ws")],
            [call("lint_tool_calls_list", id("exprs"), bin("+", id("i"), lit(1)), id("len"), call("lint_tool_calls_expr", call("json_at", id("exprs"), id("i")), id("ws")))],
        ),
    ]),

    fnDef("lint_tool_calls_arr", [["exprs", TInt], ["ws", TInt]], TInt, [
        if_(
            bin("!=", call("json_kind", id("exprs")), lit("array")),
            [id("ws")],
            [call("lint_tool_calls_list", id("exprs"), lit(0), call("json_len", id("exprs")), id("ws"))],
        ),
    ]),

    fnDef("lint_tool_calls_fields", [["fields", TInt], ["i", TInt], ["len", TInt], ["ws", TInt]], TInt, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("ws")],
            [call("lint_tool_calls_fields", id("fields"), bin("+", id("i"), lit(1)), id("len"), call("lint_tool_calls_expr", call("json_field", call("json_at", id("fields"), id("i")), lit("value")), id("ws")))],
        ),
    ]),

    fnDef("lint_tool_calls_arms", [["arms", TInt], ["i", TInt], ["len", TInt], ["ws", TInt]], TInt, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("ws")],
            [call("lint_tool_calls_arms", id("arms"), bin("+", id("i"), lit(1)), id("len"), call("lint_tool_calls_arr", call("json_field", call("json_at", id("arms"), id("i")), lit("body")), id("ws")))],
        ),
    ]),

    fnDef("lint_tool_calls_expr", [["expr", TInt], ["ws", TInt]], TInt, [
        if_(
            bin("!=", call("json_kind", id("expr")), lit("object")),
            [id("ws")],
            [
                let_("k", TStr, call("json_field_str", id("expr"), lit("kind"))),
                if_(bin("==", id("k"), lit("tool_call")), [
                    let_("tid", TStr, call("json_field_str", id("expr"), lit("id"))),
                    let_("tname", TStr, call("json_field_str", id("expr"), lit("tool"))),
                    let_("w1", TInt, if_(
                        un("not", call("json_has", id("expr"), lit("retryPolicy"))),
                        [call("json_arr_push", id("ws"), jObj([
                            ["warning", jStrLit("tool_call_no_retry")],
                            ["severity", jStrLit("warning")],
                            ["nodeId", jStr(id("tid"))],
                            ["toolName", jStr(id("tname"))],
                        ]))],
                        [id("ws")],
                    )),
                    let_("w2", TInt, if_(
                        un("not", call("json_has", id("expr"), lit("timeout"))),
                        [call("json_arr_push", id("w1"), jObj([
                            ["warning", jStrLit("tool_call_no_timeout")],
                            ["severity", jStrLit("warning")],
                            ["nodeId", jStr(id("tid"))],
                            ["toolName", jStr(id("tname"))],
                        ]))],
                        [id("w1")],
                    )),
                    let_("args", TInt, call("json_field", id("expr"), lit("args"))),
                    let_("w3", TInt, call("lint_tool_calls_fields", id("args"), lit(0), call("json_len", id("args")), id("w2"))),
                    if_(
                        call("json_has", id("expr"), lit("fallback")),
                        [call("lint_tool_calls_expr", call("json_field", id("expr"), lit("fallback")), id("w3"))],
                        [id("w3")],
                    ),
                ], [if_(bin("==", id("k"), lit("binop")), [
                    let_("w1", TInt, call("lint_tool_calls_expr", call("json_field", id("expr"), lit("left")), id("ws"))),
                    call("lint_tool_calls_expr", call("json_field", id("expr"), lit("right")), id("w1")),
                ], [if_(bin("==", id("k"), lit("unop")), [
                    call("lint_tool_calls_expr", call("json_field", id("expr"), lit("operand")), id("ws")),
                ], [if_(bin("==", id("k"), lit("call")), [
                    let_("w1", TInt, call("lint_tool_calls_expr", call("json_field", id("expr"), lit("fn")), id("ws"))),
                    call("lint_tool_calls_arr", call("json_field", id("expr"), lit("args")), id("w1")),
                ], [if_(bin("==", id("k"), lit("if")), [
                    let_("w1", TInt, call("lint_tool_calls_expr", call("json_field", id("expr"), lit("condition")), id("ws"))),
                    let_("w2", TInt, call("lint_tool_calls_arr", call("json_field", id("expr"), lit("then")), id("w1"))),
                    call("lint_tool_calls_arr", call("json_field", id("expr"), lit("else")), id("w2")),
                ], [if_(bin("==", id("k"), lit("let")), [
                    call("lint_tool_calls_expr", call("json_field", id("expr"), lit("value")), id("ws")),
                ], [if_(bin("==", id("k"), lit("match")), [
                    let_("w1", TInt, call("lint_tool_calls_expr", call("json_field", id("expr"), lit("target")), id("ws"))),
                    let_("arms", TInt, call("json_field", id("expr"), lit("arms"))),
                    call("lint_tool_calls_arms", id("arms"), lit(0), call("json_len", id("arms")), id("w1")),
                ], [if_(orAll(bin("==", id("k"), lit("array")), bin("==", id("k"), lit("tuple_expr"))), [
                    call("lint_tool_calls_arr", call("json_field", id("expr"), lit("elements")), id("ws")),
                ], [if_(orAll(bin("==", id("k"), lit("record_expr")), bin("==", id("k"), lit("enum_constructor"))), [
                    let_("fs", TInt, call("json_field", id("expr"), lit("fields"))),
                    call("lint_tool_calls_fields", id("fs"), lit(0), call("json_len", id("fs")), id("ws")),
                ], [if_(bin("==", id("k"), lit("access")), [
                    call("lint_tool_calls_expr", call("json_field", id("expr"), lit("target")), id("ws")),
                ], [if_(orAll(bin("==", id("k"), lit("lambda")), bin("==", id("k"), lit("block"))), [
                    call("lint_tool_calls_arr", call("json_field", id("expr"), lit("body")), id("ws")),
                ], [if_(bin("==", id("k"), lit("string_interp")), [
                    call("lint_tool_calls_arr", call("json_field", id("expr"), lit("parts")), id("ws")),
                ], [
                    id("ws"),
                ])])])])])])])])])])])]),
            ],
        ),
    ]),

    fnDef("lint_check_tool_calls_loop", [["defs", TInt], ["i", TInt], ["len", TInt], ["ws", TInt]], TInt, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("ws")],
            [
                let_("d", TInt, call("json_at", id("defs"), id("i"))),
                let_("ws1", TInt, if_(
                    bin("==", call("json_field_str", id("d"), lit("kind")), lit("fn")),
                    [call("lint_tool_calls_arr", call("json_field", id("d"), lit("body")), id("ws"))],
                    [id("ws")],
                )),
                call("lint_check_tool_calls_loop", id("defs"), bin("+", id("i"), lit(1)), id("len"), id("ws1")),
            ],
        ),
    ]),

    // --- Pass 12: no_exported_functions ---
    fnDef("lint_check_no_exports_loop", [["defs", TInt], ["i", TInt], ["len", TInt], ["fnNames", TInt], ["firstId", TStr], ["mod", TInt], ["ws", TInt]], TInt, [
        if_(
            bin(">=", id("i"), id("len")),
            [if_(
                bin("==", call("json_len", id("fnNames")), lit(0)),
                [id("ws")],
                [call("json_arr_push", id("ws"), jObj([
                    ["warning", jStrLit("no_exported_functions")],
                    ["severity", jStrLit("warning")],
                    ["nodeId", jStr(call("json_field_str", id("mod"), lit("id")))],
                    ["moduleName", jStr(call("json_field_str", id("mod"), lit("name")))],
                    ["functionNames", id("fnNames")],
                    ["suggestion", jObj([
                        ["nodeId", jStr(id("firstId"))],
                        ["field", jStrLit("export")],
                        ["value", jBool(lit(true))],
                    ])],
                ]))],
            )],
            [
                let_("d", TInt, call("json_at", id("defs"), id("i"))),
                if_(
                    bin("!=", call("json_field_str", id("d"), lit("kind")), lit("fn")),
                    [call("lint_check_no_exports_loop", id("defs"), bin("+", id("i"), lit(1)), id("len"), id("fnNames"), id("firstId"), id("mod"), id("ws"))],
                    [
                        let_("nm", TStr, call("json_field_str", id("d"), lit("name"))),
                        let_("isExp", TBool, orAll(
                            bin("==", id("nm"), lit("main")),
                            call("json_bool", call("json_field", id("d"), lit("export"))),
                        )),
                        if_(
                            id("isExp"),
                            [id("ws")],
                            [
                                let_("nextFirst", TStr, if_(
                                    bin("==", id("firstId"), lit("")),
                                    [call("json_field_str", id("d"), lit("id"))],
                                    [id("firstId")],
                                )),
                                call("lint_check_no_exports_loop", id("defs"), bin("+", id("i"), lit(1)), id("len"), call("json_arr_push", id("fnNames"), jStr(id("nm"))), id("nextFirst"), id("mod"), id("ws")),
                            ],
                        ),
                    ],
                ),
            ],
        ),
    ]),

    // --- Exported entrypoint: edict_lint(moduleJson: String) -> String ---
    fnDef("edict_lint", [["moduleJson", TStr]], TStr, [
        let_("mod", TInt, call("parse_json", id("moduleJson"))),
        if_(
            orAll(bin("<", id("mod"), lit(0)), bin("!=", call("json_kind", id("mod")), lit("object"))),
            [lit("[]")],
            [
                let_("defs", TInt, call("json_field", id("mod"), lit("definitions"))),
                let_("dlen", TInt, call("json_len", id("defs"))),
                let_("defMap", TInt, call("lint_index_defs", id("defs"), lit(0), id("dlen"), call("map_new"))),
                let_("w0", TInt, call("json_arr_new")),
                let_("w1", TInt, call("lint_check_unused_imports", id("mod"), id("w0"))),
                let_("w2", TInt, call("lint_check_fn_warnings_loop", id("defs"), lit(0), id("dlen"), id("defMap"), id("w1"))),
                let_("w3", TInt, call("lint_check_redundant_fx", id("mod"), id("w2"))),
                let_("w4", TInt, call("lint_check_decomp_loop", id("defs"), lit(0), id("dlen"), id("w3"))),
                let_("w5", TInt, call("lint_check_intent_loop", id("defs"), lit(0), id("dlen"), id("w4"))),
                let_("w6", TInt, call("lint_check_blame_conf", id("mod"), id("w5"))),
                let_("w7", TInt, call("lint_check_conf_outputs", id("mod"), id("w6"))),
                let_("w8", TInt, call("lint_check_prov_loop", id("defs"), lit(0), id("dlen"), id("w7"))),
                let_("w9", TInt, call("lint_check_fresh_loop", id("defs"), lit(0), id("dlen"), id("w8"))),
                let_("w10", TInt, call("lint_check_approval_loop", id("defs"), lit(0), id("dlen"), id("w9"))),
                let_("w11", TInt, call("lint_check_tool_calls_loop", id("defs"), lit(0), id("dlen"), id("w10"))),
                let_("w12", TInt, call("lint_check_no_exports_loop", id("defs"), lit(0), id("dlen"), call("json_arr_new"), lit(""), id("mod"), id("w11"))),
                call("json_to_string", id("w12")),
            ],
        ),
    ], true),
];

// =============================================================================
// Section 2: Pure-Edict Patch Engine (edict_patch)
// =============================================================================

const PATCH_FNS: FunctionDef[] = [
    // --- Structured Patch Error Constructors (matching src/errors/structured-errors.ts) ---
    fnDef("err_patch_not_found", [["nodeId", TStr], ["patchIdx", TInt]], TInt, [
        jObj([
            ["error", jStrLit("patch_node_not_found")],
            ["nodeId", jStr(id("nodeId"))],
            ["patchIndex", jInt(id("patchIdx"))],
        ]),
    ]),

    fnDef("err_patch_invalid_field", [["nodeId", TStr], ["field", TStr], ["availJson", TInt], ["patchIdx", TInt]], TInt, [
        jObj([
            ["error", jStrLit("patch_invalid_field")],
            ["nodeId", jStr(id("nodeId"))],
            ["field", jStr(id("field"))],
            ["availableFields", id("availJson")],
            ["patchIndex", jInt(id("patchIdx"))],
        ]),
    ]),

    fnDef("err_patch_index_oob", [["nodeId", TStr], ["field", TStr], ["idx", TInt], ["arrLen", TInt], ["patchIdx", TInt]], TInt, [
        jObj([
            ["error", jStrLit("patch_index_out_of_range")],
            ["nodeId", jStr(id("nodeId"))],
            ["field", jStr(id("field"))],
            ["index", jInt(id("idx"))],
            ["arrayLength", jInt(id("arrLen"))],
            ["patchIndex", jInt(id("patchIdx"))],
        ]),
    ]),

    fnDef("err_patch_delete_not_arr", [["nodeId", TStr], ["patchIdx", TInt]], TInt, [
        jObj([
            ["error", jStrLit("patch_delete_not_in_array")],
            ["nodeId", jStr(id("nodeId"))],
            ["patchIndex", jInt(id("patchIdx"))],
        ]),
    ]),

    // --- ID collection & collision-free ID rewriting (for upsert_def) ---
    fnDef("patch_collect_ids_arr", [["arr", TInt], ["i", TInt], ["len", TInt], ["out", TInt]], TInt, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("out")],
            [call("patch_collect_ids_arr", id("arr"), bin("+", id("i"), lit(1)), id("len"), call("patch_collect_ids", call("json_at", id("arr"), id("i")), id("out")))],
        ),
    ]),

    fnDef("patch_collect_ids_obj", [["obj", TInt], ["keys", TArrStr], ["i", TInt], ["len", TInt], ["out", TInt]], TInt, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("out")],
            [
                let_("k", TStr, call("array_get", id("keys"), id("i"))),
                call("patch_collect_ids_obj", id("obj"), id("keys"), bin("+", id("i"), lit(1)), id("len"), call("patch_collect_ids", call("json_field", id("obj"), id("k")), id("out"))),
            ],
        ),
    ]),

    fnDef("patch_collect_ids", [["node", TInt], ["out", TInt]], TInt, [
        let_("k", TStr, call("json_kind", id("node"))),
        if_(bin("==", id("k"), lit("array")), [
            call("patch_collect_ids_arr", id("node"), lit(0), call("json_len", id("node")), id("out")),
        ], [if_(bin("==", id("k"), lit("object")), [
            let_("o1", TInt, if_(
                andAll(call("json_has", id("node"), lit("id")), bin("==", call("json_kind", call("json_field", id("node"), lit("id"))), lit("string"))),
                [call("map_set", id("out"), call("json_field_str", id("node"), lit("id")), lit(1))],
                [id("out")],
            )),
            let_("ks", TArrStr, call("json_keys", id("node"))),
            call("patch_collect_ids_obj", id("node"), id("ks"), lit(0), call("array_length", id("ks")), id("o1")),
        ], [
            id("out"),
        ])]),
    ]),

    // Collect IDs from root excluding definitions[skipIdx]
    fnDef("patch_collect_reserved_defs", [["defs", TInt], ["i", TInt], ["len", TInt], ["skipIdx", TInt], ["out", TInt]], TInt, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("out")],
            [
                let_("o1", TInt, if_(
                    bin("==", id("i"), id("skipIdx")),
                    [id("out")],
                    [call("patch_collect_ids", call("json_at", id("defs"), id("i")), id("out"))],
                )),
                call("patch_collect_reserved_defs", id("defs"), bin("+", id("i"), lit(1)), id("len"), id("skipIdx"), id("o1")),
            ],
        ),
    ]),

    fnDef("patch_collect_reserved_root", [["root", TInt], ["keys", TArrStr], ["i", TInt], ["len", TInt], ["skipIdx", TInt], ["out", TInt]], TInt, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("out")],
            [
                let_("k", TStr, call("array_get", id("keys"), id("i"))),
                let_("v", TInt, call("json_field", id("root"), id("k"))),
                let_("o1", TInt, if_(
                    bin("==", id("k"), lit("definitions")),
                    [call("patch_collect_reserved_defs", id("v"), lit(0), call("json_len", id("v")), id("skipIdx"), id("out"))],
                    [call("patch_collect_ids", id("v"), id("out"))],
                )),
                call("patch_collect_reserved_root", id("root"), id("keys"), bin("+", id("i"), lit(1)), id("len"), id("skipIdx"), id("o1")),
            ],
        ),
    ]),

    fnDef("patch_next_auto_cnt", [["usedIds", TInt], ["c", TInt]], TInt, [
        if_(
            call("map_has", id("usedIds"), bin("+", lit("auto_"), call("intToString", id("c")))),
            [call("patch_next_auto_cnt", id("usedIds"), bin("+", id("c"), lit(1)))],
            [id("c")],
        ),
    ]),

    fnDef("patch_fix_ids_arr", [["arr", TInt], ["i", TInt], ["len", TInt], ["outArr", TInt], ["usedIds", TInt], ["cnt", TInt]], TIdFixRes, [
        if_(
            bin(">=", id("i"), id("len")),
            [recExpr("IdFixRes", { node: id("outArr"), usedIds: id("usedIds"), counter: id("cnt") })],
            [
                let_("r", TIdFixRes, call("patch_fix_ids", call("json_at", id("arr"), id("i")), id("usedIds"), id("cnt"))),
                call("patch_fix_ids_arr", id("arr"), bin("+", id("i"), lit(1)), id("len"), call("json_arr_push", id("outArr"), acc(id("r"), "node")), acc(id("r"), "usedIds"), acc(id("r"), "counter")),
            ],
        ),
    ]),

    fnDef("patch_fix_ids_obj", [["obj", TInt], ["keys", TArrStr], ["i", TInt], ["len", TInt], ["curObj", TInt], ["usedIds", TInt], ["cnt", TInt]], TIdFixRes, [
        if_(
            bin(">=", id("i"), id("len")),
            [recExpr("IdFixRes", { node: id("curObj"), usedIds: id("usedIds"), counter: id("cnt") })],
            [
                let_("k", TStr, call("array_get", id("keys"), id("i"))),
                let_("v", TInt, call("json_field", id("obj"), id("k"))),
                let_("r", TIdFixRes, call("patch_fix_ids", id("v"), id("usedIds"), id("cnt"))),
                let_("nextObj", TInt, if_(
                    bin("!=", acc(id("r"), "node"), id("v")),
                    [call("json_obj_set", id("curObj"), id("k"), acc(id("r"), "node"))],
                    [id("curObj")],
                )),
                call("patch_fix_ids_obj", id("obj"), id("keys"), bin("+", id("i"), lit(1)), id("len"), id("nextObj"), acc(id("r"), "usedIds"), acc(id("r"), "counter")),
            ],
        ),
    ]),

    fnDef("patch_fix_ids", [["node", TInt], ["usedIds", TInt], ["cnt", TInt]], TIdFixRes, [
        let_("k", TStr, call("json_kind", id("node"))),
        if_(bin("==", id("k"), lit("array")), [
            call("patch_fix_ids_arr", id("node"), lit(0), call("json_len", id("node")), call("json_arr_new"), id("usedIds"), id("cnt")),
        ], [if_(bin("==", id("k"), lit("object")), [
            let_("hasStrId", TBool, andAll(call("json_has", id("node"), lit("id")), bin("==", call("json_kind", call("json_field", id("node"), lit("id"))), lit("string")))),
            let_("r0", TIdFixRes, if_(
                id("hasStrId"),
                [
                    let_("curId", TStr, call("json_field_str", id("node"), lit("id"))),
                    if_(
                        call("map_has", id("usedIds"), id("curId")),
                        [
                            let_("nc", TInt, call("patch_next_auto_cnt", id("usedIds"), id("cnt"))),
                            let_("fresh", TStr, bin("+", lit("auto_"), call("intToString", id("nc")))),
                            recExpr("IdFixRes", {
                                node: call("json_obj_set", id("node"), lit("id"), jStr(id("fresh"))),
                                usedIds: call("map_set", id("usedIds"), id("fresh"), lit(1)),
                                counter: bin("+", id("nc"), lit(1)),
                            }),
                        ],
                        [recExpr("IdFixRes", {
                            node: id("node"),
                            usedIds: call("map_set", id("usedIds"), id("curId"), lit(1)),
                            counter: id("cnt"),
                        })],
                    ),
                ],
                [recExpr("IdFixRes", { node: id("node"), usedIds: id("usedIds"), counter: id("cnt") })],
            )),
            let_("ks", TArrStr, call("json_keys", acc(id("r0"), "node"))),
            call("patch_fix_ids_obj", acc(id("r0"), "node"), id("ks"), lit(0), call("array_length", id("ks")), acc(id("r0"), "node"), acc(id("r0"), "usedIds"), acc(id("r0"), "counter")),
        ], [
            recExpr("IdFixRes", { node: id("node"), usedIds: id("usedIds"), counter: id("cnt") }),
        ])]),
    ]),

    // --- Find definition index by name in definitions array ---
    fnDef("patch_find_def_idx", [["defs", TInt], ["name", TStr], ["i", TInt], ["len", TInt]], TInt, [
        if_(
            bin(">=", id("i"), id("len")),
            [lit(-1)],
            [
                let_("d", TInt, call("json_at", id("defs"), id("i"))),
                if_(
                    andAll(bin("==", call("json_kind", id("d")), lit("object")), bin("==", call("json_field_str", id("d"), lit("name")), id("name"))),
                    [id("i")],
                    [call("patch_find_def_idx", id("defs"), id("name"), bin("+", id("i"), lit(1)), id("len"))],
                ),
            ],
        ),
    ]),

    // --- Op: upsert_def ---
    fnDef("patch_apply_upsert_def", [["root", TInt], ["patch", TInt], ["patchIdx", TInt]], TPatchRes, [
        let_("pName", TStr, call("json_field_str", id("patch"), lit("name"))),
        if_(
            orAll(
                bin("!=", call("json_kind", id("root")), lit("object")),
                bin("!=", call("json_kind", call("json_field", id("root"), lit("definitions"))), lit("array")),
            ),
            [recExpr("PatchRes", { root: id("root"), err: call("err_patch_not_found", id("pName"), id("patchIdx")), found: lit(true) })],
            [
                let_("val", TInt, call("json_field", id("patch"), lit("value"))),
                if_(
                    bin("!=", call("json_kind", id("val")), lit("object")),
                    [recExpr("PatchRes", { root: id("root"), err: call("err_patch_invalid_field", id("pName"), lit("value"), call("json_arr_push", call("json_arr_new"), jStrLit("object")), id("patchIdx")), found: lit(true) })],
                    [
                        let_("tName", TStr, if_(
                            bin("!=", id("pName"), lit("")),
                            [id("pName")],
                            [if_(
                                bin("!=", call("json_field_str", id("val"), lit("name")), lit("")),
                                [call("json_field_str", id("val"), lit("name"))],
                                [call("json_field_str", id("val"), lit("n"))],
                            )],
                        )),
                        if_(
                            bin("==", id("tName"), lit("")),
                            [recExpr("PatchRes", { root: id("root"), err: call("err_patch_invalid_field", lit(""), lit("name"), call("json_arr_push", call("json_arr_new"), jStrLit("name")), id("patchIdx")), found: lit(true) })],
                            [
                                let_("defs", TInt, call("json_field", id("root"), lit("definitions"))),
                                let_("existingIdx", TInt, call("patch_find_def_idx", id("defs"), id("tName"), lit(0), call("json_len", id("defs")))),
                                let_("rKeys", TArrStr, call("json_keys", id("root"))),
                                let_("res0", TInt, if_(
                                    andAll(call("json_has", id("root"), lit("id")), bin("==", call("json_kind", call("json_field", id("root"), lit("id"))), lit("string"))),
                                    [call("map_set", call("map_new"), call("json_field_str", id("root"), lit("id")), lit(1))],
                                    [call("map_new")],
                                )),
                                let_("reserved", TInt, call("patch_collect_reserved_root", id("root"), id("rKeys"), lit(0), call("array_length", id("rKeys")), id("existingIdx"), id("res0"))),
                                let_("defWithName", TInt, if_(
                                    call("json_has", id("val"), lit("name")),
                                    [id("val")],
                                    [call("json_obj_set", id("val"), lit("name"), jStr(id("tName")))],
                                )),
                                let_("fixed", TIdFixRes, call("patch_fix_ids", id("defWithName"), id("reserved"), lit(0))),
                                let_("newDefs", TInt, if_(
                                    bin("!=", id("existingIdx"), lit(-1)),
                                    [call("jarr_set_at", id("defs"), id("existingIdx"), acc(id("fixed"), "node"))],
                                    [call("json_arr_push", id("defs"), acc(id("fixed"), "node"))],
                                )),
                                recExpr("PatchRes", {
                                    root: call("json_obj_set", id("root"), lit("definitions"), id("newDefs")),
                                    err: lit(-1),
                                    found: lit(true),
                                }),
                            ],
                        ),
                    ],
                ),
            ],
        ),
    ]),

    // --- Op: delete_def ---
    fnDef("patch_apply_delete_def", [["root", TInt], ["patch", TInt], ["patchIdx", TInt]], TPatchRes, [
        let_("tName", TStr, call("json_field_str", id("patch"), lit("name"))),
        if_(
            orAll(
                bin("==", id("tName"), lit("")),
                bin("!=", call("json_kind", id("root")), lit("object")),
                bin("!=", call("json_kind", call("json_field", id("root"), lit("definitions"))), lit("array")),
            ),
            [recExpr("PatchRes", { root: id("root"), err: call("err_patch_not_found", id("tName"), id("patchIdx")), found: lit(true) })],
            [
                let_("defs", TInt, call("json_field", id("root"), lit("definitions"))),
                let_("existingIdx", TInt, call("patch_find_def_idx", id("defs"), id("tName"), lit(0), call("json_len", id("defs")))),
                if_(
                    bin("==", id("existingIdx"), lit(-1)),
                    [recExpr("PatchRes", { root: id("root"), err: call("err_patch_not_found", id("tName"), id("patchIdx")), found: lit(true) })],
                    [recExpr("PatchRes", {
                        root: call("json_obj_set", id("root"), lit("definitions"), call("jarr_remove_at", id("defs"), id("existingIdx"))),
                        err: lit(-1),
                        found: lit(true),
                    })],
                ),
            ],
        ),
    ]),

    // --- Op: replace (field or whole node by nodeId) ---
    fnDef("patch_walk_replace_arr", [["arr", TInt], ["i", TInt], ["len", TInt], ["targetId", TStr], ["wholeNode", TBool], ["field", TStr], ["val", TInt], ["patchIdx", TInt]], TPatchRes, [
        if_(
            bin(">=", id("i"), id("len")),
            [recExpr("PatchRes", { root: id("arr"), err: lit(-1), found: lit(false) })],
            [
                let_("el", TInt, call("json_at", id("arr"), id("i"))),
                let_("r", TPatchRes, call("patch_walk_replace", id("el"), id("targetId"), id("wholeNode"), id("field"), id("val"), id("patchIdx"))),
                if_(
                    acc(id("r"), "found"),
                    [if_(
                        bin(">=", acc(id("r"), "err"), lit(0)),
                        [recExpr("PatchRes", { root: id("arr"), err: acc(id("r"), "err"), found: lit(true) })],
                        [recExpr("PatchRes", { root: call("jarr_set_at", id("arr"), id("i"), acc(id("r"), "root")), err: lit(-1), found: lit(true) })],
                    )],
                    [call("patch_walk_replace_arr", id("arr"), bin("+", id("i"), lit(1)), id("len"), id("targetId"), id("wholeNode"), id("field"), id("val"), id("patchIdx"))],
                ),
            ],
        ),
    ]),

    fnDef("patch_walk_replace_obj", [["obj", TInt], ["keys", TArrStr], ["i", TInt], ["len", TInt], ["targetId", TStr], ["wholeNode", TBool], ["field", TStr], ["val", TInt], ["patchIdx", TInt]], TPatchRes, [
        if_(
            bin(">=", id("i"), id("len")),
            [recExpr("PatchRes", { root: id("obj"), err: lit(-1), found: lit(false) })],
            [
                let_("k", TStr, call("array_get", id("keys"), id("i"))),
                let_("v", TInt, call("json_field", id("obj"), id("k"))),
                let_("r", TPatchRes, call("patch_walk_replace", id("v"), id("targetId"), id("wholeNode"), id("field"), id("val"), id("patchIdx"))),
                if_(
                    acc(id("r"), "found"),
                    [if_(
                        bin(">=", acc(id("r"), "err"), lit(0)),
                        [recExpr("PatchRes", { root: id("obj"), err: acc(id("r"), "err"), found: lit(true) })],
                        [recExpr("PatchRes", { root: call("json_obj_set", id("obj"), id("k"), acc(id("r"), "root")), err: lit(-1), found: lit(true) })],
                    )],
                    [call("patch_walk_replace_obj", id("obj"), id("keys"), bin("+", id("i"), lit(1)), id("len"), id("targetId"), id("wholeNode"), id("field"), id("val"), id("patchIdx"))],
                ),
            ],
        ),
    ]),

    fnDef("patch_walk_replace", [["node", TInt], ["targetId", TStr], ["wholeNode", TBool], ["field", TStr], ["val", TInt], ["patchIdx", TInt]], TPatchRes, [
        let_("k", TStr, call("json_kind", id("node"))),
        if_(bin("==", id("k"), lit("array")), [
            call("patch_walk_replace_arr", id("node"), lit(0), call("json_len", id("node")), id("targetId"), id("wholeNode"), id("field"), id("val"), id("patchIdx")),
        ], [if_(bin("==", id("k"), lit("object")), [
            if_(
                andAll(call("json_has", id("node"), lit("id")), bin("==", call("json_field_str", id("node"), lit("id")), id("targetId"))),
                [if_(
                    id("wholeNode"),
                    [recExpr("PatchRes", { root: id("val"), err: lit(-1), found: lit(true) })],
                    [if_(
                        orAll(bin("==", id("field"), lit("")), un("not", call("json_has", id("node"), id("field")))),
                        [recExpr("PatchRes", { root: id("node"), err: call("err_patch_invalid_field", id("targetId"), id("field"), call("str_arr_to_json", call("json_keys", id("node"))), id("patchIdx")), found: lit(true) })],
                        [recExpr("PatchRes", { root: call("json_obj_set", id("node"), id("field"), id("val")), err: lit(-1), found: lit(true) })],
                    )],
                )],
                [
                    let_("ks", TArrStr, call("json_keys", id("node"))),
                    call("patch_walk_replace_obj", id("node"), id("ks"), lit(0), call("array_length", id("ks")), id("targetId"), id("wholeNode"), id("field"), id("val"), id("patchIdx")),
                ],
            ),
        ], [
            recExpr("PatchRes", { root: id("node"), err: lit(-1), found: lit(false) }),
        ])]),
    ]),

    // --- Op: delete (remove node with targetId from its parent array) ---
    fnDef("patch_find_id_in_arr", [["arr", TInt], ["targetId", TStr], ["i", TInt], ["len", TInt]], TInt, [
        if_(
            bin(">=", id("i"), id("len")),
            [lit(-1)],
            [
                let_("el", TInt, call("json_at", id("arr"), id("i"))),
                if_(
                    andAll(bin("==", call("json_kind", id("el")), lit("object")), call("json_has", id("el"), lit("id")), bin("==", call("json_field_str", id("el"), lit("id")), id("targetId"))),
                    [id("i")],
                    [call("patch_find_id_in_arr", id("arr"), id("targetId"), bin("+", id("i"), lit(1)), id("len"))],
                ),
            ],
        ),
    ]),

    fnDef("patch_walk_delete_arr", [["arr", TInt], ["i", TInt], ["len", TInt], ["targetId", TStr], ["patchIdx", TInt]], TPatchRes, [
        if_(
            bin(">=", id("i"), id("len")),
            [recExpr("PatchRes", { root: id("arr"), err: lit(-1), found: lit(false) })],
            [
                let_("el", TInt, call("json_at", id("arr"), id("i"))),
                let_("r", TPatchRes, call("patch_walk_delete", id("el"), id("targetId"), id("patchIdx"))),
                if_(
                    acc(id("r"), "found"),
                    [if_(
                        bin(">=", acc(id("r"), "err"), lit(0)),
                        [recExpr("PatchRes", { root: id("arr"), err: acc(id("r"), "err"), found: lit(true) })],
                        [recExpr("PatchRes", { root: call("jarr_set_at", id("arr"), id("i"), acc(id("r"), "root")), err: lit(-1), found: lit(true) })],
                    )],
                    [call("patch_walk_delete_arr", id("arr"), bin("+", id("i"), lit(1)), id("len"), id("targetId"), id("patchIdx"))],
                ),
            ],
        ),
    ]),

    fnDef("patch_walk_delete_obj", [["obj", TInt], ["keys", TArrStr], ["i", TInt], ["len", TInt], ["targetId", TStr], ["patchIdx", TInt]], TPatchRes, [
        if_(
            bin(">=", id("i"), id("len")),
            [recExpr("PatchRes", { root: id("obj"), err: lit(-1), found: lit(false) })],
            [
                let_("k", TStr, call("array_get", id("keys"), id("i"))),
                let_("v", TInt, call("json_field", id("obj"), id("k"))),
                let_("r", TPatchRes, call("patch_walk_delete", id("v"), id("targetId"), id("patchIdx"))),
                if_(
                    acc(id("r"), "found"),
                    [if_(
                        bin(">=", acc(id("r"), "err"), lit(0)),
                        [recExpr("PatchRes", { root: id("obj"), err: acc(id("r"), "err"), found: lit(true) })],
                        [recExpr("PatchRes", { root: call("json_obj_set", id("obj"), id("k"), acc(id("r"), "root")), err: lit(-1), found: lit(true) })],
                    )],
                    [call("patch_walk_delete_obj", id("obj"), id("keys"), bin("+", id("i"), lit(1)), id("len"), id("targetId"), id("patchIdx"))],
                ),
            ],
        ),
    ]),

    fnDef("patch_walk_delete", [["node", TInt], ["targetId", TStr], ["patchIdx", TInt]], TPatchRes, [
        let_("k", TStr, call("json_kind", id("node"))),
        if_(bin("==", id("k"), lit("array")), [
            let_("len", TInt, call("json_len", id("node"))),
            let_("hit", TInt, call("patch_find_id_in_arr", id("node"), id("targetId"), lit(0), id("len"))),
            if_(
                bin(">=", id("hit"), lit(0)),
                [recExpr("PatchRes", { root: call("jarr_remove_at", id("node"), id("hit")), err: lit(-1), found: lit(true) })],
                [call("patch_walk_delete_arr", id("node"), lit(0), id("len"), id("targetId"), id("patchIdx"))],
            ),
        ], [if_(bin("==", id("k"), lit("object")), [
            if_(
                andAll(call("json_has", id("node"), lit("id")), bin("==", call("json_field_str", id("node"), lit("id")), id("targetId"))),
                [recExpr("PatchRes", { root: id("node"), err: call("err_patch_delete_not_arr", id("targetId"), id("patchIdx")), found: lit(true) })],
                [
                    let_("ks", TArrStr, call("json_keys", id("node"))),
                    call("patch_walk_delete_obj", id("node"), id("ks"), lit(0), call("array_length", id("ks")), id("targetId"), id("patchIdx")),
                ],
            ),
        ], [
            recExpr("PatchRes", { root: id("node"), err: lit(-1), found: lit(false) }),
        ])]),
    ]),

    // --- Op: insert (into node[field] at index or end) ---
    fnDef("patch_walk_insert_arr", [["arr", TInt], ["i", TInt], ["len", TInt], ["targetId", TStr], ["field", TStr], ["val", TInt], ["hasIdx", TBool], ["idx", TInt], ["patchIdx", TInt]], TPatchRes, [
        if_(
            bin(">=", id("i"), id("len")),
            [recExpr("PatchRes", { root: id("arr"), err: lit(-1), found: lit(false) })],
            [
                let_("el", TInt, call("json_at", id("arr"), id("i"))),
                let_("r", TPatchRes, call("patch_walk_insert", id("el"), id("targetId"), id("field"), id("val"), id("hasIdx"), id("idx"), id("patchIdx"))),
                if_(
                    acc(id("r"), "found"),
                    [if_(
                        bin(">=", acc(id("r"), "err"), lit(0)),
                        [recExpr("PatchRes", { root: id("arr"), err: acc(id("r"), "err"), found: lit(true) })],
                        [recExpr("PatchRes", { root: call("jarr_set_at", id("arr"), id("i"), acc(id("r"), "root")), err: lit(-1), found: lit(true) })],
                    )],
                    [call("patch_walk_insert_arr", id("arr"), bin("+", id("i"), lit(1)), id("len"), id("targetId"), id("field"), id("val"), id("hasIdx"), id("idx"), id("patchIdx"))],
                ),
            ],
        ),
    ]),

    fnDef("patch_walk_insert_obj", [["obj", TInt], ["keys", TArrStr], ["i", TInt], ["len", TInt], ["targetId", TStr], ["field", TStr], ["val", TInt], ["hasIdx", TBool], ["idx", TInt], ["patchIdx", TInt]], TPatchRes, [
        if_(
            bin(">=", id("i"), id("len")),
            [recExpr("PatchRes", { root: id("obj"), err: lit(-1), found: lit(false) })],
            [
                let_("k", TStr, call("array_get", id("keys"), id("i"))),
                let_("v", TInt, call("json_field", id("obj"), id("k"))),
                let_("r", TPatchRes, call("patch_walk_insert", id("v"), id("targetId"), id("field"), id("val"), id("hasIdx"), id("idx"), id("patchIdx"))),
                if_(
                    acc(id("r"), "found"),
                    [if_(
                        bin(">=", acc(id("r"), "err"), lit(0)),
                        [recExpr("PatchRes", { root: id("obj"), err: acc(id("r"), "err"), found: lit(true) })],
                        [recExpr("PatchRes", { root: call("json_obj_set", id("obj"), id("k"), acc(id("r"), "root")), err: lit(-1), found: lit(true) })],
                    )],
                    [call("patch_walk_insert_obj", id("obj"), id("keys"), bin("+", id("i"), lit(1)), id("len"), id("targetId"), id("field"), id("val"), id("hasIdx"), id("idx"), id("patchIdx"))],
                ),
            ],
        ),
    ]),

    fnDef("patch_walk_insert", [["node", TInt], ["targetId", TStr], ["field", TStr], ["val", TInt], ["hasIdx", TBool], ["idx", TInt], ["patchIdx", TInt]], TPatchRes, [
        let_("k", TStr, call("json_kind", id("node"))),
        if_(bin("==", id("k"), lit("array")), [
            call("patch_walk_insert_arr", id("node"), lit(0), call("json_len", id("node")), id("targetId"), id("field"), id("val"), id("hasIdx"), id("idx"), id("patchIdx")),
        ], [if_(bin("==", id("k"), lit("object")), [
            if_(
                andAll(call("json_has", id("node"), lit("id")), bin("==", call("json_field_str", id("node"), lit("id")), id("targetId"))),
                [if_(
                    orAll(bin("==", id("field"), lit("")), un("not", call("json_has", id("node"), id("field")))),
                    [recExpr("PatchRes", { root: id("node"), err: call("err_patch_invalid_field", id("targetId"), id("field"), call("str_arr_to_json", call("json_keys", id("node"))), id("patchIdx")), found: lit(true) })],
                    [
                        let_("arr", TInt, call("json_field", id("node"), id("field"))),
                        if_(
                            bin("!=", call("json_kind", id("arr")), lit("array")),
                            [
                                let_("nks", TArrStr, call("json_keys", id("node"))),
                                let_("arrKs", TInt, call("obj_array_keys_loop", id("node"), id("nks"), lit(0), call("array_length", id("nks")), call("json_arr_new"))),
                                recExpr("PatchRes", { root: id("node"), err: call("err_patch_invalid_field", id("targetId"), id("field"), id("arrKs"), id("patchIdx")), found: lit(true) }),
                            ],
                            [
                                let_("aLen", TInt, call("json_len", id("arr"))),
                                let_("insAt", TInt, if_(id("hasIdx"), [id("idx")], [id("aLen")])),
                                if_(
                                    orAll(bin("<", id("insAt"), lit(0)), bin(">", id("insAt"), id("aLen"))),
                                    [recExpr("PatchRes", { root: id("node"), err: call("err_patch_index_oob", id("targetId"), id("field"), id("insAt"), id("aLen"), id("patchIdx")), found: lit(true) })],
                                    [recExpr("PatchRes", { root: call("json_obj_set", id("node"), id("field"), call("jarr_insert_at", id("arr"), id("insAt"), id("val"))), err: lit(-1), found: lit(true) })],
                                ),
                            ],
                        ),
                    ],
                )],
                [
                    let_("ks", TArrStr, call("json_keys", id("node"))),
                    call("patch_walk_insert_obj", id("node"), id("ks"), lit(0), call("array_length", id("ks")), id("targetId"), id("field"), id("val"), id("hasIdx"), id("idx"), id("patchIdx")),
                ],
            ),
        ], [
            recExpr("PatchRes", { root: id("node"), err: lit(-1), found: lit(false) }),
        ])]),
    ]),

    // --- Ops: insert_before / insert_after (relative to nodeId inside parent array) ---
    fnDef("patch_walk_insrel_arr", [["arr", TInt], ["i", TInt], ["len", TInt], ["targetId", TStr], ["val", TInt], ["isAfter", TBool], ["patchIdx", TInt]], TPatchRes, [
        if_(
            bin(">=", id("i"), id("len")),
            [recExpr("PatchRes", { root: id("arr"), err: lit(-1), found: lit(false) })],
            [
                let_("el", TInt, call("json_at", id("arr"), id("i"))),
                let_("r", TPatchRes, call("patch_walk_insrel", id("el"), id("targetId"), id("val"), id("isAfter"), id("patchIdx"))),
                if_(
                    acc(id("r"), "found"),
                    [if_(
                        bin(">=", acc(id("r"), "err"), lit(0)),
                        [recExpr("PatchRes", { root: id("arr"), err: acc(id("r"), "err"), found: lit(true) })],
                        [recExpr("PatchRes", { root: call("jarr_set_at", id("arr"), id("i"), acc(id("r"), "root")), err: lit(-1), found: lit(true) })],
                    )],
                    [call("patch_walk_insrel_arr", id("arr"), bin("+", id("i"), lit(1)), id("len"), id("targetId"), id("val"), id("isAfter"), id("patchIdx"))],
                ),
            ],
        ),
    ]),

    fnDef("patch_walk_insrel_obj", [["obj", TInt], ["keys", TArrStr], ["i", TInt], ["len", TInt], ["targetId", TStr], ["val", TInt], ["isAfter", TBool], ["patchIdx", TInt]], TPatchRes, [
        if_(
            bin(">=", id("i"), id("len")),
            [recExpr("PatchRes", { root: id("obj"), err: lit(-1), found: lit(false) })],
            [
                let_("k", TStr, call("array_get", id("keys"), id("i"))),
                let_("v", TInt, call("json_field", id("obj"), id("k"))),
                let_("r", TPatchRes, call("patch_walk_insrel", id("v"), id("targetId"), id("val"), id("isAfter"), id("patchIdx"))),
                if_(
                    acc(id("r"), "found"),
                    [if_(
                        bin(">=", acc(id("r"), "err"), lit(0)),
                        [recExpr("PatchRes", { root: id("obj"), err: acc(id("r"), "err"), found: lit(true) })],
                        [recExpr("PatchRes", { root: call("json_obj_set", id("obj"), id("k"), acc(id("r"), "root")), err: lit(-1), found: lit(true) })],
                    )],
                    [call("patch_walk_insrel_obj", id("obj"), id("keys"), bin("+", id("i"), lit(1)), id("len"), id("targetId"), id("val"), id("isAfter"), id("patchIdx"))],
                ),
            ],
        ),
    ]),

    fnDef("patch_walk_insrel", [["node", TInt], ["targetId", TStr], ["val", TInt], ["isAfter", TBool], ["patchIdx", TInt]], TPatchRes, [
        let_("k", TStr, call("json_kind", id("node"))),
        if_(bin("==", id("k"), lit("array")), [
            let_("len", TInt, call("json_len", id("node"))),
            let_("hit", TInt, call("patch_find_id_in_arr", id("node"), id("targetId"), lit(0), id("len"))),
            if_(
                bin(">=", id("hit"), lit(0)),
                [
                    let_("pos", TInt, if_(id("isAfter"), [bin("+", id("hit"), lit(1))], [id("hit")])),
                    recExpr("PatchRes", { root: call("jarr_insert_at", id("node"), id("pos"), id("val")), err: lit(-1), found: lit(true) }),
                ],
                [call("patch_walk_insrel_arr", id("node"), lit(0), id("len"), id("targetId"), id("val"), id("isAfter"), id("patchIdx"))],
            ),
        ], [if_(bin("==", id("k"), lit("object")), [
            if_(
                andAll(call("json_has", id("node"), lit("id")), bin("==", call("json_field_str", id("node"), lit("id")), id("targetId"))),
                [recExpr("PatchRes", { root: id("node"), err: call("err_patch_delete_not_arr", id("targetId"), id("patchIdx")), found: lit(true) })],
                [
                    let_("ks", TArrStr, call("json_keys", id("node"))),
                    call("patch_walk_insrel_obj", id("node"), id("ks"), lit(0), call("array_length", id("ks")), id("targetId"), id("val"), id("isAfter"), id("patchIdx")),
                ],
            ),
        ], [
            recExpr("PatchRes", { root: id("node"), err: lit(-1), found: lit(false) }),
        ])]),
    ]),

    // --- Single patch dispatcher ---
    fnDef("patch_apply_one", [["root", TInt], ["patch", TInt], ["patchIdx", TInt]], TPatchRes, [
        let_("op", TStr, call("json_field_str", id("patch"), lit("op"))),
        if_(bin("==", id("op"), lit("upsert_def")), [
            call("patch_apply_upsert_def", id("root"), id("patch"), id("patchIdx")),
        ], [if_(bin("==", id("op"), lit("delete_def")), [
            call("patch_apply_delete_def", id("root"), id("patch"), id("patchIdx")),
        ], [
            let_("targetId", TStr, call("json_field_str", id("patch"), lit("nodeId"))),
            let_("val", TInt, if_(
                call("json_has", id("patch"), lit("value")),
                [call("json_field", id("patch"), lit("value"))],
                [call("json_null")],
            )),
            let_("r", TPatchRes, if_(bin("==", id("op"), lit("replace")), [
                let_("hasFieldKey", TBool, call("json_has", id("patch"), lit("field"))),
                let_("field", TStr, call("json_field_str", id("patch"), lit("field"))),
                let_("wholeNode", TBool, andAll(un("not", id("hasFieldKey")), bin("==", call("json_kind", id("val")), lit("object")), call("json_has", id("val"), lit("kind")))),
                call("patch_walk_replace", id("root"), id("targetId"), id("wholeNode"), id("field"), id("val"), id("patchIdx")),
            ], [if_(bin("==", id("op"), lit("delete")), [
                call("patch_walk_delete", id("root"), id("targetId"), id("patchIdx")),
            ], [if_(bin("==", id("op"), lit("insert")), [
                let_("field", TStr, call("json_field_str", id("patch"), lit("field"))),
                let_("idxNode", TInt, call("json_field", id("patch"), lit("index"))),
                let_("hasIdx", TBool, bin("==", call("json_kind", id("idxNode")), lit("number"))),
                let_("idx", TInt, if_(id("hasIdx"), [call("json_int", id("idxNode"))], [lit(0)])),
                call("patch_walk_insert", id("root"), id("targetId"), id("field"), id("val"), id("hasIdx"), id("idx"), id("patchIdx")),
            ], [if_(bin("==", id("op"), lit("insert_before")), [
                call("patch_walk_insrel", id("root"), id("targetId"), id("val"), lit(false), id("patchIdx")),
            ], [if_(bin("==", id("op"), lit("insert_after")), [
                call("patch_walk_insrel", id("root"), id("targetId"), id("val"), lit(true), id("patchIdx")),
            ], [
                recExpr("PatchRes", { root: id("root"), err: call("err_patch_invalid_field", id("targetId"), lit("op"), call("json_arr_new"), id("patchIdx")), found: lit(true) }),
            ])])])])])),
            if_(
                un("not", acc(id("r"), "found")),
                [recExpr("PatchRes", { root: id("root"), err: call("err_patch_not_found", id("targetId"), id("patchIdx")), found: lit(false) })],
                [id("r")],
            ),
        ])]),
    ]),

    fnDef("patch_apply_loop", [["patches", TInt], ["i", TInt], ["len", TInt], ["st", TPatchLoop]], TPatchLoop, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("st")],
            [
                let_("p", TInt, call("json_at", id("patches"), id("i"))),
                let_("r", TPatchRes, call("patch_apply_one", acc(id("st"), "root"), id("p"), id("i"))),
                let_("st1", TPatchLoop, if_(
                    bin(">=", acc(id("r"), "err"), lit(0)),
                    [recExpr("PatchLoop", {
                        root: acc(id("st"), "root"),
                        errors: call("json_arr_push", acc(id("st"), "errors"), acc(id("r"), "err")),
                    })],
                    [recExpr("PatchLoop", {
                        root: acc(id("r"), "root"),
                        errors: acc(id("st"), "errors"),
                    })],
                )),
                call("patch_apply_loop", id("patches"), bin("+", id("i"), lit(1)), id("len"), id("st1")),
            ],
        ),
    ]),

    // --- Exported entrypoint: edict_patch(moduleJson: String, patchJson: String) -> String ---
    fnDef("edict_patch", [["moduleJson", TStr], ["patchJson", TStr]], TStr, [
        let_("ast", TInt, call("parse_json", id("moduleJson"))),
        if_(
            bin("<", id("ast"), lit(0)),
            [call("json_to_string", jObj([
                ["ok", jBool(lit(false))],
                ["errors", call("json_arr_push", call("json_arr_new"), jObj([
                    ["error", jStrLit("invalid_field_type")],
                    ["path", jStrLit("$")],
                    ["nodeId", call("json_null")],
                    ["field", jStrLit("ast")],
                    ["expectedFormat", jStrLit("json")],
                    ["actualFormat", jStrLit("invalid")],
                ]))],
            ]))],
            [
                let_("pRaw", TInt, call("parse_json", id("patchJson"))),
                let_("patches", TInt, if_(
                    bin("==", call("json_kind", id("pRaw")), lit("array")),
                    [id("pRaw")],
                    [if_(
                        andAll(bin("==", call("json_kind", id("pRaw")), lit("object")), call("json_has", id("pRaw"), lit("patches")), bin("==", call("json_kind", call("json_field", id("pRaw"), lit("patches"))), lit("array"))),
                        [call("json_field", id("pRaw"), lit("patches"))],
                        [if_(
                            andAll(bin("==", call("json_kind", id("pRaw")), lit("object")), call("json_has", id("pRaw"), lit("op"))),
                            [call("json_arr_push", call("json_arr_new"), id("pRaw"))],
                            [lit(-1)],
                        )],
                    )],
                )),
                if_(
                    bin("<", id("patches"), lit(0)),
                    [call("json_to_string", jObj([
                        ["ok", jBool(lit(false))],
                        ["errors", call("json_arr_push", call("json_arr_new"), jObj([
                            ["error", jStrLit("invalid_field_type")],
                            ["path", jStrLit("$")],
                            ["nodeId", call("json_null")],
                            ["field", jStrLit("patches")],
                            ["expectedFormat", jStrLit("array")],
                            ["actualFormat", jStr(call("json_kind", id("pRaw")))],
                        ]))],
                    ]))],
                    [
                        let_("initSt", TPatchLoop, recExpr("PatchLoop", { root: id("ast"), errors: call("json_arr_new") })),
                        let_("res", TPatchLoop, call("patch_apply_loop", id("patches"), lit(0), call("json_len", id("patches")), id("initSt"))),
                        if_(
                            bin(">", call("json_len", acc(id("res"), "errors")), lit(0)),
                            [call("json_to_string", jObj([
                                ["ok", jBool(lit(false))],
                                ["errors", acc(id("res"), "errors")],
                            ]))],
                            [call("json_to_string", jObj([
                                ["ok", jBool(lit(true))],
                                ["ast", acc(id("res"), "root")],
                                ["errors", call("json_arr_new")],
                            ]))],
                        ),
                    ],
                ),
            ],
        ),
    ], true),
];

// =============================================================================
// Section 3: Pure-Edict Fragment/Module Composition Engine (edict_compose)
// =============================================================================

const COMPOSE_FNS: FunctionDef[] = [
    fnDef("err_missing_field", [["path", TStr], ["nodeId", TStr], ["field", TStr], ["expected", TStr]], TInt, [
        jObj([
            ["error", jStrLit("missing_field")],
            ["path", jStr(id("path"))],
            ["nodeId", if_(bin("==", id("nodeId"), lit("")), [call("json_null")], [jStr(id("nodeId"))])],
            ["field", jStr(id("field"))],
            ["expectedFormat", jStr(id("expected"))],
            ["hint", jStrLit("use edict_explain for repair context")],
        ]),
    ]),

    // Step 1: Validate each fragment/module structurally
    fnDef("comp_validate_one", [["frag", TInt], ["idx", TInt], ["errs", TInt]], TInt, [
        let_("p", TStr, cat(lit("$["), call("intToString", id("idx")), lit("]"))),
        if_(
            bin("!=", call("json_kind", id("frag")), lit("object")),
            [call("json_arr_push", id("errs"), jObj([
                ["error", jStrLit("invalid_field_type")],
                ["path", jStr(id("p"))],
                ["nodeId", call("json_null")],
                ["field", jStrLit("fragment")],
                ["expectedFormat", jStrLit("object")],
                ["actualFormat", jStr(call("json_kind", id("frag")))],
            ]))],
            [
                let_("k", TStr, call("json_field_str", id("frag"), lit("kind"))),
                let_("fid", TStr, call("json_field_str", id("frag"), lit("id"))),
                if_(
                    andAll(bin("!=", id("k"), lit("fragment")), bin("!=", id("k"), lit("module"))),
                    [call("json_arr_push", id("errs"), jObj([
                        ["error", jStrLit("unknown_node_kind")],
                        ["path", jStr(id("p"))],
                        ["received", jStr(id("k"))],
                        ["validKinds", call("json_arr_push", call("json_arr_push", call("json_arr_new"), jStrLit("fragment")), jStrLit("module"))],
                    ]))],
                    [
                        let_("e1", TInt, if_(
                            bin("==", id("fid"), lit("")),
                            [call("json_arr_push", id("errs"), call("err_missing_field", id("p"), lit(""), lit("id"), lit("string")))],
                            [id("errs")],
                        )),
                        let_("e2", TInt, if_(
                            bin("!=", call("json_kind", call("json_field", id("frag"), lit("imports"))), lit("array")),
                            [call("json_arr_push", id("e1"), call("err_missing_field", id("p"), id("fid"), lit("imports"), lit("array")))],
                            [id("e1")],
                        )),
                        let_("e3", TInt, if_(
                            bin("!=", call("json_kind", call("json_field", id("frag"), lit("definitions"))), lit("array")),
                            [call("json_arr_push", id("e2"), call("err_missing_field", id("p"), id("fid"), lit("definitions"), lit("array")))],
                            [id("e2")],
                        )),
                        if_(
                            bin("==", id("k"), lit("fragment")),
                            [
                                let_("e4", TInt, if_(
                                    bin("!=", call("json_kind", call("json_field", id("frag"), lit("provides"))), lit("array")),
                                    [call("json_arr_push", id("e3"), call("err_missing_field", id("p"), id("fid"), lit("provides"), lit("array")))],
                                    [id("e3")],
                                )),
                                if_(
                                    bin("!=", call("json_kind", call("json_field", id("frag"), lit("requires"))), lit("array")),
                                    [call("json_arr_push", id("e4"), call("err_missing_field", id("p"), id("fid"), lit("requires"), lit("array")))],
                                    [id("e4")],
                                ),
                            ],
                            [id("e3")],
                        ),
                    ],
                ),
            ],
        ),
    ]),

    fnDef("comp_validate_loop", [["frags", TInt], ["i", TInt], ["len", TInt], ["errs", TInt]], TInt, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("errs")],
            [call("comp_validate_loop", id("frags"), bin("+", id("i"), lit(1)), id("len"), call("comp_validate_one", call("json_at", id("frags"), id("i")), id("i"), id("errs")))],
        ),
    ]),

    // Step 2: Collect provisions across fragments & definition names from modules
    fnDef("comp_add_provs_loop", [["provs", TInt], ["i", TInt], ["len", TInt], ["fid", TStr], ["st", TProvState]], TProvState, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("st")],
            [
                let_("nm", TStr, call("json_str", call("json_at", id("provs"), id("i")))),
                let_("has", TBool, call("map_has", acc(id("st"), "provMap"), id("nm"))),
                let_("arr", TInt, if_(
                    id("has"),
                    [call("json_arr_push", call("map_get", acc(id("st"), "provMap"), id("nm"), call("json_arr_new")), jStr(id("fid")))],
                    [call("json_arr_push", call("json_arr_new"), jStr(id("fid")))],
                )),
                let_("st1", TProvState, recExpr("ProvState", {
                    provMap: call("map_set", acc(id("st"), "provMap"), id("nm"), id("arr")),
                    provOrder: if_(id("has"), [acc(id("st"), "provOrder")], [call("array_push", acc(id("st"), "provOrder"), id("nm"))]),
                    allProvSet: call("map_set", acc(id("st"), "allProvSet"), id("nm"), lit(1)),
                    allProvArr: if_(call("map_has", acc(id("st"), "allProvSet"), id("nm")), [acc(id("st"), "allProvArr")], [call("json_arr_push", acc(id("st"), "allProvArr"), jStr(id("nm")))]),
                })),
                call("comp_add_provs_loop", id("provs"), bin("+", id("i"), lit(1)), id("len"), id("fid"), id("st1")),
            ],
        ),
    ]),

    fnDef("comp_add_mod_defs_prov", [["defs", TInt], ["i", TInt], ["len", TInt], ["st", TProvState]], TProvState, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("st")],
            [
                let_("d", TInt, call("json_at", id("defs"), id("i"))),
                let_("nm", TStr, call("json_field_str", id("d"), lit("name"))),
                let_("st1", TProvState, if_(
                    andAll(bin("!=", id("nm"), lit("")), un("not", call("map_has", acc(id("st"), "allProvSet"), id("nm")))),
                    [recExpr("ProvState", {
                        provMap: acc(id("st"), "provMap"),
                        provOrder: acc(id("st"), "provOrder"),
                        allProvSet: call("map_set", acc(id("st"), "allProvSet"), id("nm"), lit(1)),
                        allProvArr: call("json_arr_push", acc(id("st"), "allProvArr"), jStr(id("nm"))),
                    })],
                    [id("st")],
                )),
                call("comp_add_mod_defs_prov", id("defs"), bin("+", id("i"), lit(1)), id("len"), id("st1")),
            ],
        ),
    ]),

    fnDef("comp_collect_provs", [["frags", TInt], ["i", TInt], ["len", TInt], ["st", TProvState]], TProvState, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("st")],
            [
                let_("f", TInt, call("json_at", id("frags"), id("i"))),
                let_("st1", TProvState, if_(
                    bin("==", call("json_field_str", id("f"), lit("kind")), lit("fragment")),
                    [
                        let_("ps", TInt, call("json_field", id("f"), lit("provides"))),
                        call("comp_add_provs_loop", id("ps"), lit(0), call("json_len", id("ps")), call("json_field_str", id("f"), lit("id")), id("st")),
                    ],
                    [
                        let_("ds", TInt, call("json_field", id("f"), lit("definitions"))),
                        call("comp_add_mod_defs_prov", id("ds"), lit(0), call("json_len", id("ds")), id("st")),
                    ],
                )),
                call("comp_collect_provs", id("frags"), bin("+", id("i"), lit(1)), id("len"), id("st1")),
            ],
        ),
    ]),

    fnDef("comp_check_dup_provs", [["order", TArrStr], ["i", TInt], ["len", TInt], ["provMap", TInt], ["errs", TInt]], TInt, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("errs")],
            [
                let_("nm", TStr, call("array_get", id("order"), id("i"))),
                let_("fids", TInt, call("map_get", id("provMap"), id("nm"), call("json_arr_new"))),
                let_("e1", TInt, if_(
                    bin(">", call("json_len", id("fids")), lit(1)),
                    [call("json_arr_push", id("errs"), jObj([
                        ["error", jStrLit("duplicate_provision")],
                        ["name", jStr(id("nm"))],
                        ["fragmentIds", id("fids")],
                    ]))],
                    [id("errs")],
                )),
                call("comp_check_dup_provs", id("order"), bin("+", id("i"), lit(1)), id("len"), id("provMap"), id("e1")),
            ],
        ),
    ]),

    // Check duplicate definition names across items (when not already reported as duplicate_provision)
    fnDef("comp_check_dup_defs_in", [["defs", TInt], ["i", TInt], ["len", TInt], ["provMap", TInt], ["st", TDefDupState]], TDefDupState, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("st")],
            [
                let_("d", TInt, call("json_at", id("defs"), id("i"))),
                let_("nm", TStr, call("json_field_str", id("d"), lit("name"))),
                let_("did", TStr, call("json_field_str", id("d"), lit("id"))),
                let_("st1", TDefDupState, if_(
                    bin("==", id("nm"), lit("")),
                    [id("st")],
                    [if_(
                        call("map_has", acc(id("st"), "firstIds"), id("nm")),
                        [
                            let_("isDupProv", TBool, andAll(
                                call("map_has", id("provMap"), id("nm")),
                                bin(">", call("json_len", call("map_get", id("provMap"), id("nm"), call("json_arr_new"))), lit(1)),
                            )),
                            if_(
                                id("isDupProv"),
                                [id("st")],
                                [recExpr("DefDupState", {
                                    firstIds: acc(id("st"), "firstIds"),
                                    errors: call("json_arr_push", acc(id("st"), "errors"), jObj([
                                        ["error", jStrLit("duplicate_definition")],
                                        ["nodeId", jStr(id("did"))],
                                        ["name", jStr(id("nm"))],
                                        ["firstNodeId", jStr(call("map_get", acc(id("st"), "firstIds"), id("nm"), lit("")))],
                                    ])),
                                })],
                            ),
                        ],
                        [recExpr("DefDupState", {
                            firstIds: call("map_set", acc(id("st"), "firstIds"), id("nm"), id("did")),
                            errors: acc(id("st"), "errors"),
                        })],
                    )],
                )),
                call("comp_check_dup_defs_in", id("defs"), bin("+", id("i"), lit(1)), id("len"), id("provMap"), id("st1")),
            ],
        ),
    ]),

    fnDef("comp_check_dup_defs", [["frags", TInt], ["i", TInt], ["len", TInt], ["provMap", TInt], ["st", TDefDupState]], TDefDupState, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("st")],
            [
                let_("f", TInt, call("json_at", id("frags"), id("i"))),
                let_("ds", TInt, call("json_field", id("f"), lit("definitions"))),
                call("comp_check_dup_defs", id("frags"), bin("+", id("i"), lit(1)), id("len"), id("provMap"), call("comp_check_dup_defs_in", id("ds"), lit(0), call("json_len", id("ds")), id("provMap"), id("st"))),
            ],
        ),
    ]),

    // Step 3: Check unsatisfied requirements
    fnDef("comp_check_reqs_one", [["reqs", TInt], ["i", TInt], ["len", TInt], ["fid", TStr], ["allSet", TInt], ["allArr", TInt], ["errs", TInt]], TInt, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("errs")],
            [
                let_("req", TStr, call("json_str", call("json_at", id("reqs"), id("i")))),
                let_("e1", TInt, if_(
                    un("not", call("map_has", id("allSet"), id("req"))),
                    [call("json_arr_push", id("errs"), jObj([
                        ["error", jStrLit("unsatisfied_requirement")],
                        ["fragmentId", jStr(id("fid"))],
                        ["requirement", jStr(id("req"))],
                        ["availableProvisions", id("allArr")],
                    ]))],
                    [id("errs")],
                )),
                call("comp_check_reqs_one", id("reqs"), bin("+", id("i"), lit(1)), id("len"), id("fid"), id("allSet"), id("allArr"), id("e1")),
            ],
        ),
    ]),

    fnDef("comp_check_reqs", [["frags", TInt], ["i", TInt], ["len", TInt], ["allSet", TInt], ["allArr", TInt], ["errs", TInt]], TInt, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("errs")],
            [
                let_("f", TInt, call("json_at", id("frags"), id("i"))),
                let_("e1", TInt, if_(
                    bin("==", call("json_field_str", id("f"), lit("kind")), lit("fragment")),
                    [
                        let_("reqs", TInt, call("json_field", id("f"), lit("requires"))),
                        call("comp_check_reqs_one", id("reqs"), lit(0), call("json_len", id("reqs")), call("json_field_str", id("f"), lit("id")), id("allSet"), id("allArr"), id("errs")),
                    ],
                    [id("errs")],
                )),
                call("comp_check_reqs", id("frags"), bin("+", id("i"), lit(1)), id("len"), id("allSet"), id("allArr"), id("e1")),
            ],
        ),
    ]),

    // Step 4: Merge & deduplicate imports by module::name
    fnDef("comp_merge_imp_names", [["impMod", TStr], ["impId", TStr], ["names", TInt], ["i", TInt], ["len", TInt], ["st", TImpMerge]], TImpMerge, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("st")],
            [
                let_("nm", TStr, call("json_str", call("json_at", id("names"), id("i")))),
                let_("key", TStr, cat(id("impMod"), lit("::"), id("nm"))),
                let_("st1", TImpMerge, if_(
                    call("map_has", acc(id("st"), "seenKeys"), id("key")),
                    [id("st")],
                    [
                        let_("hasMod", TBool, call("map_has", acc(id("st"), "modNames"), id("impMod"))),
                        let_("mArr", TInt, if_(
                            id("hasMod"),
                            [call("json_arr_push", call("map_get", acc(id("st"), "modNames"), id("impMod"), call("json_arr_new")), jStr(id("nm")))],
                            [call("json_arr_push", call("json_arr_new"), jStr(id("nm")))],
                        )),
                        recExpr("ImpMerge", {
                            seenKeys: call("map_set", acc(id("st"), "seenKeys"), id("key"), lit(1)),
                            modNames: call("map_set", acc(id("st"), "modNames"), id("impMod"), id("mArr")),
                            modIds: if_(id("hasMod"), [acc(id("st"), "modIds")], [call("map_set", acc(id("st"), "modIds"), id("impMod"), id("impId"))]),
                            modOrder: if_(id("hasMod"), [acc(id("st"), "modOrder")], [call("array_push", acc(id("st"), "modOrder"), id("impMod"))]),
                        }),
                    ],
                )),
                call("comp_merge_imp_names", id("impMod"), id("impId"), id("names"), bin("+", id("i"), lit(1)), id("len"), id("st1")),
            ],
        ),
    ]),

    fnDef("comp_merge_frag_imps", [["imps", TInt], ["i", TInt], ["len", TInt], ["st", TImpMerge]], TImpMerge, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("st")],
            [
                let_("imp", TInt, call("json_at", id("imps"), id("i"))),
                let_("ns", TInt, call("json_field", id("imp"), lit("names"))),
                let_("st1", TImpMerge, call("comp_merge_imp_names", call("json_field_str", id("imp"), lit("module")), call("json_field_str", id("imp"), lit("id")), id("ns"), lit(0), call("json_len", id("ns")), id("st"))),
                call("comp_merge_frag_imps", id("imps"), bin("+", id("i"), lit(1)), id("len"), id("st1")),
            ],
        ),
    ]),

    fnDef("comp_merge_all_imps", [["frags", TInt], ["i", TInt], ["len", TInt], ["st", TImpMerge]], TImpMerge, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("st")],
            [
                let_("f", TInt, call("json_at", id("frags"), id("i"))),
                let_("imps", TInt, call("json_field", id("f"), lit("imports"))),
                call("comp_merge_all_imps", id("frags"), bin("+", id("i"), lit(1)), id("len"), call("comp_merge_frag_imps", id("imps"), lit(0), call("json_len", id("imps")), id("st"))),
            ],
        ),
    ]),

    fnDef("comp_build_imps_json", [["order", TArrStr], ["i", TInt], ["len", TInt], ["st", TImpMerge], ["out", TInt]], TInt, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("out")],
            [
                let_("m", TStr, call("array_get", id("order"), id("i"))),
                let_("impObj", TInt, jObj([
                    ["kind", jStrLit("import")],
                    ["id", jStr(call("map_get", acc(id("st"), "modIds"), id("m"), lit("")))],
                    ["module", jStr(id("m"))],
                    ["names", call("map_get", acc(id("st"), "modNames"), id("m"), call("json_arr_new"))],
                ])),
                call("comp_build_imps_json", id("order"), bin("+", id("i"), lit(1)), id("len"), id("st"), call("json_arr_push", id("out"), id("impObj"))),
            ],
        ),
    ]),

    // Step 5: Concatenate definitions across all fragments/modules
    fnDef("comp_concat_defs", [["frags", TInt], ["i", TInt], ["len", TInt], ["out", TInt]], TInt, [
        if_(
            bin(">=", id("i"), id("len")),
            [id("out")],
            [
                let_("ds", TInt, call("json_field", call("json_at", id("frags"), id("i")), lit("definitions"))),
                call("comp_concat_defs", id("frags"), bin("+", id("i"), lit(1)), id("len"), call("jarr_concat_loop", id("ds"), lit(0), call("json_len", id("ds")), id("out"))),
            ],
        ),
    ]),

    // --- Exported entrypoint: edict_compose(fragmentsJson: String) -> String ---
    fnDef("edict_compose", [["fragmentsJson", TStr]], TStr, [
        let_("raw", TInt, call("parse_json", id("fragmentsJson"))),
        let_("isArr", TBool, bin("==", call("json_kind", id("raw")), lit("array"))),
        let_("isEnv", TBool, andAll(
            bin("==", call("json_kind", id("raw")), lit("object")),
            call("json_has", id("raw"), lit("fragments")),
            bin("==", call("json_kind", call("json_field", id("raw"), lit("fragments"))), lit("array")),
        )),
        if_(
            un("not", orAll(id("isArr"), id("isEnv"))),
            [call("json_to_string", jObj([
                ["ok", jBool(lit(false))],
                ["errors", call("json_arr_push", call("json_arr_new"), jObj([
                    ["error", jStrLit("invalid_field_type")],
                    ["path", jStrLit("$")],
                    ["nodeId", call("json_null")],
                    ["field", jStrLit("fragments")],
                    ["expectedFormat", jStrLit("array")],
                    ["actualFormat", jStr(call("json_kind", id("raw")))],
                ]))],
            ]))],
            [
                let_("frags", TInt, if_(id("isArr"), [id("raw")], [call("json_field", id("raw"), lit("fragments"))])),
                let_("modName", TStr, if_(
                    id("isArr"),
                    [lit("composed")],
                    [if_(
                        bin("!=", call("json_field_str", id("raw"), lit("name")), lit("")),
                        [call("json_field_str", id("raw"), lit("name"))],
                        [if_(
                            bin("!=", call("json_field_str", id("raw"), lit("moduleName")), lit("")),
                            [call("json_field_str", id("raw"), lit("moduleName"))],
                            [lit("composed")],
                        )],
                    )],
                )),
                let_("modId", TStr, if_(
                    id("isArr"),
                    [lit("mod-composed-001")],
                    [if_(
                        bin("!=", call("json_field_str", id("raw"), lit("id")), lit("")),
                        [call("json_field_str", id("raw"), lit("id"))],
                        [if_(
                            bin("!=", call("json_field_str", id("raw"), lit("moduleId")), lit("")),
                            [call("json_field_str", id("raw"), lit("moduleId"))],
                            [lit("mod-composed-001")],
                        )],
                    )],
                )),
                let_("flen", TInt, call("json_len", id("frags"))),
                // Step 1: Validate
                let_("valErrs", TInt, call("comp_validate_loop", id("frags"), lit(0), id("flen"), call("json_arr_new"))),
                if_(
                    bin(">", call("json_len", id("valErrs")), lit(0)),
                    [call("json_to_string", jObj([["ok", jBool(lit(false))], ["errors", id("valErrs")]]))],
                    [
                        // Step 2: Provisions & duplicate checks
                        let_("pInit", TProvState, recExpr("ProvState", {
                            provMap: call("map_new"),
                            provOrder: call("empty_str_arr"),
                            allProvSet: call("map_new"),
                            allProvArr: call("json_arr_new"),
                        })),
                        let_("pSt", TProvState, call("comp_collect_provs", id("frags"), lit(0), id("flen"), id("pInit"))),
                        let_("dupProvErrs", TInt, call("comp_check_dup_provs", acc(id("pSt"), "provOrder"), lit(0), call("array_length", acc(id("pSt"), "provOrder")), acc(id("pSt"), "provMap"), call("json_arr_new"))),
                        let_("dupDefInit", TDefDupState, recExpr("DefDupState", { firstIds: call("map_new"), errors: id("dupProvErrs") })),
                        let_("dupDefSt", TDefDupState, call("comp_check_dup_defs", id("frags"), lit(0), id("flen"), acc(id("pSt"), "provMap"), id("dupDefInit"))),
                        if_(
                            bin(">", call("json_len", acc(id("dupDefSt"), "errors")), lit(0)),
                            [call("json_to_string", jObj([["ok", jBool(lit(false))], ["errors", acc(id("dupDefSt"), "errors")]]))],
                            [
                                // Step 3: Unsatisfied requirements
                                let_("reqErrs", TInt, call("comp_check_reqs", id("frags"), lit(0), id("flen"), acc(id("pSt"), "allProvSet"), acc(id("pSt"), "allProvArr"), call("json_arr_new"))),
                                if_(
                                    bin(">", call("json_len", id("reqErrs")), lit(0)),
                                    [call("json_to_string", jObj([["ok", jBool(lit(false))], ["errors", id("reqErrs")]]))],
                                    [
                                        // Step 4 & 5: Merge imports & concat definitions
                                        let_("impInit", TImpMerge, recExpr("ImpMerge", {
                                            seenKeys: call("map_new"),
                                            modNames: call("map_new"),
                                            modIds: call("map_new"),
                                            modOrder: call("empty_str_arr"),
                                        })),
                                        let_("impSt", TImpMerge, call("comp_merge_all_imps", id("frags"), lit(0), id("flen"), id("impInit"))),
                                        let_("mergedImps", TInt, call("comp_build_imps_json", acc(id("impSt"), "modOrder"), lit(0), call("array_length", acc(id("impSt"), "modOrder")), id("impSt"), call("json_arr_new"))),
                                        let_("allDefs", TInt, call("comp_concat_defs", id("frags"), lit(0), id("flen"), call("json_arr_new"))),
                                        call("json_to_string", jObj([
                                            ["ok", jBool(lit(true))],
                                            ["module", jObj([
                                                ["kind", jStrLit("module")],
                                                ["id", jStr(id("modId"))],
                                                ["name", jStr(id("modName"))],
                                                ["imports", id("mergedImps")],
                                                ["definitions", id("allDefs")],
                                            ])],
                                        ])),
                                    ],
                                ),
                            ],
                        ),
                    ],
                ),
            ],
        ),
    ], true),
];

// =============================================================================
// Module Assembly & Emission
// =============================================================================

/**
 * Build the pure-Edict AST tooling module (`bootstrap/edict-tools.edict.json`).
 *
 * Exports `edict_lint`, `edict_patch`, and `edict_compose` with zero host
 * imports so Stage 2 (`dist/compiler.wasm`) compiles it to a self-contained
 * pure WebAssembly binary.
 */
export function buildEdictToolsModule(): EdictModule {
    const definitions: Definition[] = [
        ...RECORD_DEFS,
        ...SHARED_FNS,
        ...LINT_FNS,
        ...PATCH_FNS,
        ...COMPOSE_FNS,
    ];

    return {
        kind: "module",
        id: "mod-edict-tools-001",
        name: "edict_tools",
        imports: [],
        definitions,
    };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    const mod = buildEdictToolsModule();
    const outPath = resolve(process.cwd(), "bootstrap/edict-tools.edict.json");
    mkdirSync(dirname(outPath), { recursive: true });
    const json = JSON.stringify(mod) + "\n";
    writeFileSync(outPath, json, "utf8");
    console.log(
        `Wrote ${outPath} (${mod.definitions.length} definitions, ${(json.length / 1024).toFixed(1)} KB)`,
    );
}

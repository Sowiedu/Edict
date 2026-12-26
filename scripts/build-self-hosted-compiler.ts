// =============================================================================
// Self-Hosted Edict Compiler v2 Builder
// =============================================================================
// Emits bootstrap/compiler.edict.json — a full-parity, optimizing Edict compiler
// written in pure functional Edict JSON AST:
//   - Auto-derived builtin registry from ALL_BUILTINS (zero drift)
//   - Single-module & multi-module compilation + typed/inferred external imports
//   - Pass 1: Structural & duplicate-ID validator, string interner, lambda lifter
//             with free-variable capture analysis, builtin/HOF scanner
//   - Pass 2: Call-graph reachability tree-shaking (DCE from main), transitive
//             call-graph effect checker, Levenshtein-distance resolver suggestions
//   - Pass 3: Built-in QF-LIA interval/bound contract verifier (with counterexamples)
//   - Pass 4: Optimizing codegen: constant folding, algebraic identities,
//             strength reduction, constant-condition dead-branch elimination,
//             automatic self-TCO, Int64, Float, closures + call_indirect + Table/Element,
//             all 5 WASM-native HOFs, __alloc (memory.grow), __string_eq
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
import { ALL_BUILTINS } from "../src/builtins/builtin-meta.js";
import * as binaryen from "../src/codegen/wasm-encoder.js";
import { generateAllocHelper } from "../src/codegen/codegen.js";
import {
    ARRAY_MAGIC,
    generateArrayPushCowHelper,
    generateArraySetCowHelper,
    generateArrayPopCowHelper,
    generateStringConcatCowHelper,
    generateStringCmp,
    generateSubstring,
    generateIntToString,
    generateStringCharCodeAt,
    generateStringTrim,
    generateToUpperCase,
    generateToLowerCase,
    generateStringStartsWith,
    generateStringEndsWith,
    generateStringContains,
    generateStringIndexOf,
    generateStringContainsCi,
    generateStringGlobMatch,
    generateMathAbs,
    generateMathMin,
    generateMathMax,
    generateMathFloor,
    generateMathCeil,
    generateMathRound,
    WASM_NATIVE_ROUND3_GENERATORS,
    WASM_NATIVE_ROUND4_GENERATORS,
    WASM_NATIVE_ROUND5_GENERATORS,
    WASM_NATIVE_ROUND6_GENERATORS,
    WASM_NATIVE_CRYPTO_HELPERS,
    WASM_NATIVE_CRYPTO_DEPS,
    WASM_NATIVE_BYTES_PUBLIC_GENERATORS,
    WASM_NATIVE_ROUND8_BYTES_GENERATORS,
    WASM_NATIVE_ROUND8_CRYPTO_GENERATORS,
    WASM_NATIVE_ROUND9_BYTES_GENERATORS,
    WASM_NATIVE_ROUND15_GENERATORS,
    WASM_NATIVE_ROUND16_GENERATORS,
    WASM_NATIVE_ROUND19_CRYPTO_HELPERS,
    WASM_NATIVE_ROUND19_CRYPTO_GENERATORS,
    WASM_NATIVE_ROUND20_STRING_GENERATORS,
    WASM_NATIVE_ROUND21_CRYPTO_GENERATORS,
} from "../src/codegen/wasm-runtime-builtins.js";
import {
    WASM_NATIVE_JSON_GENERATORS,
    WASM_NATIVE_JSON_BUILDER_GENERATORS,
} from "../src/codegen/wasm-json-builtins.js";
import {
    WASM_NATIVE_REGEX_HELPERS,
    WASM_NATIVE_REGEX_NFA_GENERATORS,
    WASM_NATIVE_REGEX_GENERATORS,
    WASM_NATIVE_REGEX_DEPS,
    generateRegexPrecompileStatic,
    generateRegexExecCompiledLean,
    generateRegexExecCompiledCls,
    generateRegexExecCompiledNoLazy,
} from "../src/codegen/wasm-regex-builtins.js";
import { KEY_MAP, KIND_MAP, KIND_SYNONYMS } from "../src/compact/expand.js";
import { CURRENT_SCHEMA_VERSION, MINIMUM_SCHEMA_VERSION } from "../src/migration/migrate.js";
import { CHECKER_DEFINITIONS } from "./self-hosted-checker.js";

// =============================================================================
// Minimal AST Constructor Helpers (unique deterministic node IDs)
// =============================================================================

let idSeq = 0;
function nid(_prefix: string): string {
    return `n${(++idSeq).toString(36)}`;
}

const TInt: TypeExpr = { kind: "basic", name: "Int" };
const TFloat: TypeExpr = { kind: "basic", name: "Float" };
const TBool: TypeExpr = { kind: "basic", name: "Bool" };
const TStr: TypeExpr = { kind: "basic", name: "String" };
const TBytes: TypeExpr = { kind: "basic", name: "Bytes" };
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

function pushBytes(base: Expression, ...vals: number[]): Expression {
    return vals.reduce((accExpr, v) => call("bytes_push", accExpr, lit(v)), base);
}

// =============================================================================
// Auto-Derived Builtin Table from ALL_BUILTINS (single source of truth!)
// =============================================================================

function deriveParamChar(t: TypeExpr): string {
    if (t.kind === "basic") {
        if (t.name === "Float") return "f";
        if (t.name === "Int64") return "l";
        if (t.name === "String") return "s";
        return "i";
    }
    if (t.kind === "unit_type") return t.base === "Float" ? "f" : "i";
    if (t.kind === "confidence" || t.kind === "provenance" || t.kind === "fresh" || t.kind === "refined") {
        return deriveParamChar(t.base);
    }
    return "i";
}

function deriveWasmType(t: TypeExpr): number {
    if (t.kind === "basic" && t.name === "Void") return 0x40;
    if (t.kind === "confidence" || t.kind === "provenance" || t.kind === "fresh" || t.kind === "refined") {
        return deriveWasmType(t.base);
    }
    const c = deriveParamChar(t);
    if (c === "f") return 0x7C;
    if (c === "l") return 0x7E;
    return 0x7F;
}

function deriveEdictName(t: TypeExpr): string {
    switch (t.kind) {
        case "basic": return t.name;
        case "named": return t.name;
        case "option": return `Option:${deriveEdictName(t.inner)}`;
        case "result": return `Result:${deriveEdictName(t.ok)}:${deriveEdictName(t.err)}`;
        case "array": return `Array:${deriveEdictName(t.element)}`;
        case "tuple": return `Tuple:${t.elements.map(deriveEdictName).join(":")}`;
        case "unit_type": return t.base;
        case "confidence":
        case "provenance":
        case "fresh":
        case "refined":
            return deriveEdictName(t.base);
        default: return "Int";
    }
}

interface DerivedBuiltin {
    name: string;
    params: string;
    retWasm: number;
    retEdict: string;
    isIo: boolean;
    isHof: boolean;
}

const DERIVED_BUILTINS: DerivedBuiltin[] = ALL_BUILTINS.map(b => ({
    name: b.name,
    params: b.type.params.map(deriveParamChar).join(""),
    retWasm: deriveWasmType(b.type.returnType),
    retEdict: deriveEdictName(b.type.returnType),
    isIo: b.type.effects.includes("io"),
    isHof: b.impl.kind === "wasm",
}));

// Compact O(1) JSON metadata table for builtin_sig (parsed once per module!)
const BUILTIN_META_JSON = JSON.stringify(
    Object.fromEntries(DERIVED_BUILTINS.map(b => [
        b.name,
        [b.params, b.retWasm, b.retEdict, b.isIo ? 1 : 0, b.isHof ? 1 : 0],
    ])),
);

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
const TInterval = TNamed("Interval");
const TScopeInfo = TNamed("ScopeInfo");
const TEffRes = TNamed("EffRes");
const TConcatList = TNamed("ConcatList");
const TConcatEval = TNamed("ConcatEval");
const TInlineBind = TNamed("InlineBind");
const TCowPlan = TNamed("CowPlan");
const TExpandRes = TNamed("ExpandRes");
const TMigrateRes = TNamed("MigrateRes");

const RECORDS: RecordDef[] = [
    recDef("StrTable", [
        ["offsets", TInt],
        ["data", TInt],
        ["nextOff", TInt],
    ]),
    recDef("CowPlan", [
        ["cowMap", TInt],
        ["letSlot", TInt],
        ["letSrc", TInt],
        ["callVar", TInt],
        ["ok", TBool],
    ]),
    recDef("ScopeInfo", [
        ["vars", TInt],
        ["wasmTypes", TInt],
        ["edictTypes", TInt],
        ["inTco", TBool],
        ["cowMap", TInt],
        ["cowParamNames", TInt],
        ["cowLetSlot", TInt],
        ["cowLetSrc", TInt],
        ["cowCallVar", TInt],
    ]),
    recDef("ConcatList", [
        ["kinds", TInt],
        ["strs", TInt],
        ["nodes", TInt],
        ["count", TInt],
    ]),
    recDef("ScanRes", [
        ["bmeta", TInt],
        ["fnRetMap", TInt],      // map: fn/const -> edictType, "Rec.field" -> edictType, "@Alias" -> edictType
        ["strTable", TStrTable],
        ["seenIds", TInt],
        ["builtins", TInt],
        ["builtinList", TInt],
        ["builtinCount", TInt],
        ["hofs", TInt],
        ["extImps", TInt],       // map: name -> 1 (declared external non-builtin imports)
        ["extImpMod", TInt],     // map: name -> module string
        ["extImpParams", TInt],  // map: name -> param string
        ["extImpRetW", TInt],    // map: name -> retWasm
        ["extImpRetE", TInt],    // map: name -> retEdict
        ["extImpList", TInt],    // map: idxStr -> name
        ["extImpCount", TInt],
        ["lamIdMap", TInt],      // map: lambdaNodeId -> liftedName
        ["lamNodes", TInt],      // map: idxStr -> lambda json handle
        ["lamNames", TInt],      // map: idxStr -> liftedName
        ["lamCapCount", TInt],   // map: liftedName -> capCount
        ["lamCapName", TInt],    // map: "liftedName#k" -> varName
        ["lamCapWasm", TInt],    // map: "liftedName#k" -> wasmType
        ["lamCapEdict", TInt],   // map: "liftedName#k" -> edictType
        ["lamCount", TInt],
        ["indSigs", TInt],       // map: "pstr->retW" -> 1 (indirect call signatures)
        ["indSigList", TInt],    // map: idxStr -> "pstr"
        ["indSigRet", TInt],     // map: idxStr -> retWasm
        ["indSigCount", TInt],
        ["callEdges", TInt],     // map: "caller#k" -> callee
        ["callEdgeCnt", TInt],   // map: caller -> count
        ["firstClassFns", TInt], // map: fnName -> 1 if referenced as first-class value
        ["strConcatShadowed", TBool], // true if string_concat is shadowed by a user definition
        ["hasFloatArr", TBool],  // true if module uses Array<Float>
        ["hasInt64Arr", TBool],  // true if module uses Array<Int64>
        ["hasBytes", TBool],     // true if module uses Bytes anywhere (for zero-copy extLens sidecar)
        ["regexFeatMask", TInt], // 3-bit OR mask across static NFAs: (byte 39 & 0x70) / 16 (bit0=classSwar, bit1=greedyPlus, bit2=lazySwar)
        ["staticNfas", TInt],    // optional JSON object handle: pattern -> base64 static NFA blob (or -1)
        ["provenSafe", TInt],    // optional JSON object handle: nodeId -> 1 for proven-safe bounds erasure (or -1)
        ["cowRoMap", TInt],      // map: "fnName#slot" -> 1 for proven pure read-only user helper params
        ["defNames", TInt],      // map: defined top-level names -> 1
        ["checkIds", TBool],     // false in compile_checked() to skip duplicate_id
        ["debugMode", TBool],    // true when __debugMode is set on root AST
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
        ["isHof", TBool],
    ]),
    recDef("ModCtx", [
        ["fnIdx", TInt],
        ["fnRetWasm", TInt],
        ["fnRetEdict", TInt],
        ["fnParams", TInt],
        ["fnParamEdict", TInt],  // map: "fname#i" -> param edictType
        ["fnIsUser", TInt],      // 1 if user fn / lifted lambda (takes __env), 0 if host/ext/hof
        ["fnIsIo", TInt],
        ["fnTableIdx", TInt],    // map: userFn/lambda name -> table slot 0..N-1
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
        ["staticNfas", TInt],    // optional JSON object handle: pattern -> base64 static NFA blob (or -1)
        ["provenSafe", TInt],    // optional JSON object handle: nodeId -> 1 for proven-safe bounds erasure (or -1)
        ["cowRoMap", TInt],      // map: "fnName#slot" -> 1 for proven pure read-only user helper params
        ["defNames", TInt],      // map: defined top-level names -> 1
        ["leafDefs", TInt],      // map: fnName -> AST json handle for eligible tiny pure leaf helpers
        ["strConcatShadowed", TBool], // true if string_concat is shadowed by a user definition
        ["debugMode", TBool],    // true when __debugMode is set on root AST
        ["traceEnterFnIdx", TInt],
        ["traceExitFnIdx", TInt],
        ["lamIdMap", TInt],
        ["lamCapCount", TInt],
        ["lamCapName", TInt],
        ["lamCapWasm", TInt],
        ["lamCapEdict", TInt],
        ["typeSigMap", TInt],    // map: "pstr->retW" -> WASM type index (for call_indirect)
        ["allNames", TInt],      // map: idxStr -> symbol name (for Levenshtein suggestions)
        ["allNameCnt", TInt],
        ["allocFnIdx", TInt],
        ["strEqFnIdx", TInt],
        ["strConcatFnIdx", TInt],
        ["intToStrFnIdx", TInt],
        ["floatToStrFnIdx", TInt],
        ["boolToStrFnIdx", TInt],
        ["int64ToStrFnIdx", TInt],
        ["nextFnIdx", TInt],
        ["nextGlobalIdx", TInt],
        ["nextTableIdx", TInt],
        ["err", TStr],
    ]),
    recDef("FnState", [
        ["code", TInt],
        ["locals", TInt],
        ["localWasm", TInt],
        ["localEdict", TInt],
        ["localFnRetW", TInt],   // map: local fn var name -> return wasmType
        ["localFnRetE", TInt],   // map: local fn var name -> return edictType
        ["varTypes", TInt],
        ["nextLocal", TInt],
        ["lastWasm", TInt],
        ["lastEdict", TStr],
        ["fnRetWasm", TInt],
        ["fnRetEdict", TStr],
        ["tcoFnName", TStr],
        ["tcoParamCount", TInt],
        ["tcoTempBase", TInt],
        ["tcoOwnedBase", TInt],
        ["tcoCowMap", TInt],
        ["tcoParamNames", TInt],
        ["tcoCowLetSlot", TInt],
        ["tcoCowLetSrc", TInt],
        ["tcoCowCallVar", TInt],
        ["tcoDepth", TInt],
        ["tcoAcquireSlot", TInt],
        ["tcoAcquireMap", TInt],
        ["err", TStr],
    ]),
    recDef("ConcatEval", [
        ["st", TFnState],
        ["ptrMap", TInt],
        ["lenMap", TInt],
        ["constLenSum", TInt],
        ["dynCount", TInt],
    ]),
    recDef("InlineBind", [
        ["st", TFnState],
        ["locals", TInt],
        ["localWasm", TInt],
        ["localEdict", TInt],
    ]),
    recDef("CompileOut", [
        ["ok", TBool],
        ["wasmBytes", TInt],
        ["err", TStr],
    ]),
    recDef("Interval", [
        ["known", TBool],
        ["lo", TInt],
        ["hi", TInt],
        ["hasLo", TBool],
        ["hasHi", TBool],
    ]),
    recDef("EffRes", [
        ["visited", TInt],
        ["bad", TStr],
    ]),
    recDef("ExpandRes", [
        ["node", TInt],
        ["existingIds", TInt],
        ["autoCounter", TInt],
        ["bareCounter", TInt],
    ]),
    recDef("MigrateRes", [
        ["node", TInt],
        ["err", TStr],
    ]),
];

// =============================================================================
// Immutable Record Update Helpers
// =============================================================================

const SCAN_FIELDS = [
    "bmeta", "fnRetMap", "strTable", "seenIds", "builtins", "builtinList", "builtinCount", "hofs",
    "extImps", "extImpMod", "extImpParams", "extImpRetW", "extImpRetE", "extImpList", "extImpCount",
    "lamIdMap", "lamNodes", "lamNames", "lamCapCount", "lamCapName", "lamCapWasm", "lamCapEdict", "lamCount",
    "indSigs", "indSigList", "indSigRet", "indSigCount",
    "callEdges", "callEdgeCnt", "firstClassFns", "strConcatShadowed", "hasFloatArr", "hasInt64Arr", "hasBytes", "regexFeatMask", "staticNfas", "provenSafe", "cowRoMap", "defNames", "checkIds", "debugMode", "err",
] as const;

function updateScan(baseVar: string, overrides: Partial<Record<typeof SCAN_FIELDS[number], Expression>>): Expression {
    const fields: Record<string, Expression> = {};
    for (const f of SCAN_FIELDS) fields[f] = overrides[f] ?? acc(id(baseVar), f);
    return recExpr("ScanRes", fields);
}

const MOD_CTX_FIELDS = [
    "fnIdx", "fnRetWasm", "fnRetEdict", "fnParams", "fnParamEdict", "fnIsUser", "fnIsIo", "fnTableIdx",
    "constIdx", "constWasm", "constEdict",
    "recSize", "recFieldOff", "recFieldWasm", "recFieldEdict",
    "enumTag", "enumSize", "enumFieldOff", "enumFieldWasm",
    "enumIdxOff", "enumIdxWasm", "enumIdxEdict",
    "strOffsets", "staticNfas", "provenSafe", "cowRoMap", "defNames", "leafDefs", "strConcatShadowed", "debugMode", "traceEnterFnIdx", "traceExitFnIdx",
    "lamIdMap", "lamCapCount", "lamCapName", "lamCapWasm", "lamCapEdict",
    "typeSigMap", "allNames", "allNameCnt",
    "allocFnIdx", "strEqFnIdx", "strConcatFnIdx",
    "intToStrFnIdx", "floatToStrFnIdx", "boolToStrFnIdx", "int64ToStrFnIdx",
    "nextFnIdx", "nextGlobalIdx", "nextTableIdx", "err",
] as const;

function updateModCtx(baseVar: string, overrides: Partial<Record<typeof MOD_CTX_FIELDS[number], Expression>>): Expression {
    const fields: Record<string, Expression> = {};
    for (const f of MOD_CTX_FIELDS) fields[f] = overrides[f] ?? acc(id(baseVar), f);
    return recExpr("ModCtx", fields);
}

const FN_STATE_FIELDS = [
    "code", "locals", "localWasm", "localEdict", "localFnRetW", "localFnRetE",
    "varTypes", "nextLocal",
    "lastWasm", "lastEdict", "fnRetWasm", "fnRetEdict",
    "tcoFnName", "tcoParamCount", "tcoTempBase", "tcoOwnedBase", "tcoCowMap", "tcoParamNames", "tcoCowLetSlot", "tcoCowLetSrc", "tcoCowCallVar", "tcoDepth", "tcoAcquireSlot", "tcoAcquireMap", "err",
] as const;

function rawUpdateFnState(baseVar: string, overrides: Partial<Record<typeof FN_STATE_FIELDS[number], Expression>>): Expression {
    const fields: Record<string, Expression> = {};
    for (const f of FN_STATE_FIELDS) fields[f] = overrides[f] ?? acc(id(baseVar), f);
    return recExpr("FnState", fields);
}

const FN_FS_CODE = fnDef("fs_code", [["st", TFnState], ["code", TInt]], TFnState, [
    rawUpdateFnState("st", { code: id("code") }),
]);

const FN_FS_CL = fnDef("fs_cl", [["st", TFnState], ["code", TInt], ["lw", TInt], ["le", TStr]], TFnState, [
    rawUpdateFnState("st", { code: id("code"), lastWasm: id("lw"), lastEdict: id("le") }),
]);

const FN_FS_ERR = fnDef("fs_err", [["st", TFnState], ["err", TStr]], TFnState, [
    rawUpdateFnState("st", { err: id("err") }),
]);

function updateFnState(baseVar: string, overrides: Partial<Record<typeof FN_STATE_FIELDS[number], Expression>>): Expression {
    const keys = Object.keys(overrides);
    if (keys.length === 1 && overrides.code !== undefined) {
        return call("fs_code", id(baseVar), overrides.code);
    }
    if (keys.length === 1 && overrides.err !== undefined) {
        return call("fs_err", id(baseVar), overrides.err);
    }
    if (keys.length === 3 && overrides.code !== undefined && overrides.lastWasm !== undefined && overrides.lastEdict !== undefined) {
        return call("fs_cl", id(baseVar), overrides.code, overrides.lastWasm, overrides.lastEdict);
    }
    return rawUpdateFnState(baseVar, overrides);
}

// =============================================================================
// 1. Binary / LEB128 Encoding & String Table (pure Edict!)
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

const FN_STR_INTERN_RAW = fnDef("str_intern_raw", [["st", TStrTable], ["key", TStr], ["rb", TInt]], TStrTable, [
    if_(
        call("map_has", acc(id("st"), "offsets"), id("key")),
        [id("st")],
        [
            let_("off", TInt, acc(id("st"), "nextOff")),
            let_("rlen", TInt, call("bytes_len", id("rb"))),
            let_("d1", TInt, call("bytes_concat", acc(id("st"), "data"), id("rb"))),
            let_("rem", TInt, bin("%", id("rlen"), lit(4))),
            let_("pad", TInt, if_(bin("==", id("rem"), lit(0)), [lit(0)], [bin("-", lit(4), id("rem"))])),
            let_("d2", TInt, call("pad_zero", id("d1"), id("pad"))),
            recExpr("StrTable", {
                offsets: call("map_set", acc(id("st"), "offsets"), id("key"), id("off")),
                data: id("d2"),
                nextOff: bin("+", id("off"), bin("+", id("rlen"), id("pad"))),
            }),
        ],
    ),
]);

const FN_REGEX_NFA_NAME = fnDef("regex_nfa_name", [["name", TStr]], TStr, [
    match_(
        id("name"),
        arm(litPat("regexTest"), lit("__regex_test_nfa")),
        arm(litPat("regexMatch"), lit("__regex_match_nfa")),
        arm(litPat("regexCaptures"), lit("__regex_captures_nfa")),
        arm(litPat("regexCapturesAt"), lit("__regex_captures_at_nfa")),
        arm(litPat("regexMatchAll"), lit("__regex_match_all_nfa")),
        arm(litPat("regexFindAllCaptures"), lit("__regex_find_all_captures_nfa")),
        arm(litPat("regexReplace"), lit("__regex_replace_nfa")),
        arm(wildPat(), lit("")),
    ),
]);

// Native Stage 2 compile-time regex NFA precompiler intrinsic:
// Stage 0 compiles this stub; Stage 1/2/3 replace its body with a direct call
// to the embedded pure-WASM `__regex_precompile_static` helper (zero TS bridge).
const FN_REGEX_PRECOMPILE_STATIC = fnDef("__edict_regex_precompile_static", [["pat", TStr]], TBytes, [
    if_(bin("<", call("string_length", id("pat")), lit(0)), [
        let_("_r", TBool, call("regexTest", id("pat"), id("pat"))),
        call("bytes_empty"),
    ], [
        call("bytes_empty"),
    ]),
]);

const FN_COPY_WASM_BYTES_TO_ROPE = fnDef("copy_wasm_bytes_to_rope", [
    ["src", TBytes], ["idx", TInt], ["len", TInt], ["dst", TInt],
], TInt, [
    if_(bin(">=", id("idx"), id("len")), [id("dst")], [
        let_("u", TInt, call("bytes_u16_le_at", id("src"), id("idx"))),
        let_("d1", TInt, call("bytes_push", id("dst"), call("bit_and", id("u"), lit(255)))),
        let_("d2", TInt, if_(
            bin("<", bin("+", id("idx"), lit(1)), id("len")),
            [call("bytes_push", id("d1"), call("bit_and", call("bit_ushr", id("u"), lit(8)), lit(255)))],
            [id("d1")],
        )),
        call("copy_wasm_bytes_to_rope", id("src"), bin("+", id("idx"), lit(2)), id("len"), id("d2")),
    ]),
]);

// =============================================================================
// 2b. Native Compact AST Expansion, Auto-ID Assignment & Schema Migration
// =============================================================================

const FN_COMPACT_MAP_KEY = fnDef("compact_map_key", [["k", TStr]], TStr, [
    match_(
        id("k"),
        ...Object.entries(KEY_MAP).map(([shortK, fullK]) => arm(litPat(shortK), lit(fullK))),
        arm(wildPat(), id("k")),
    ),
]);

const FN_COMPACT_MAP_KIND = fnDef("compact_map_kind", [["k", TStr]], TStr, [
    match_(
        id("k"),
        ...Object.entries(KIND_MAP).map(([shortK, fullK]) => arm(litPat(shortK), lit(fullK))),
        arm(wildPat(), id("k")),
    ),
]);

const FN_COMPACT_MAP_SYNONYM = fnDef("compact_map_synonym", [["k", TStr]], TStr, [
    match_(
        id("k"),
        ...Object.entries(KIND_SYNONYMS).map(([syn, canon]) => arm(litPat(syn), lit(canon))),
        arm(wildPat(), id("k")),
    ),
]);

const COMPACT_NEEDS_ID_KINDS: readonly string[] = [
    "module", "fragment", "import",
    "fn", "type", "record", "enum", "const", "tool",
    "param", "field", "variant", "pre", "post", "arm",
    "literal", "ident", "binop", "unop", "call", "if", "let", "match",
    "array", "tuple_expr", "record_expr", "enum_constructor", "access",
    "lambda", "block", "string_interp", "forall", "exists", "tool_call",
    "refined",
];

const FN_COMPACT_NEEDS_ID_KIND = fnDef("compact_needs_id_kind", [["k", TStr]], TBool, [
    match_(
        id("k"),
        ...COMPACT_NEEDS_ID_KINDS.map((k) => arm(litPat(k), lit(true))),
        arm(wildPat(), lit(false)),
    ),
]);

const FN_COMPACT_INFER_BARE_KIND = fnDef("compact_infer_bare_kind", [["parentField", TStr], ["parentKind", TStr]], TStr, [
    if_(bin("==", id("parentField"), lit("fields")), [
        if_(bin("or", bin("==", id("parentKind"), lit("record")), bin("==", id("parentKind"), lit("variant"))), [lit("field")], [
            if_(bin("or", bin("==", id("parentKind"), lit("record_expr")), bin("==", id("parentKind"), lit("enum_constructor"))), [lit("field_init")], [lit("")]),
        ]),
    ], [
        match_(
            id("parentField"),
            arm(litPat("variants"), lit("variant")),
            arm(litPat("params"), lit("param")),
            arm(litPat("arms"), lit("arm")),
            arm(wildPat(), lit("")),
        ),
    ]),
]);

const FN_COMPACT_IS_META_KEY = fnDef("compact_is_meta_key", [["k", TStr]], TBool, [
    bin("or", bin("==", id("k"), lit("__provenSafe")),
        bin("or", bin("==", id("k"), lit("__staticNfas")),
            bin("or", bin("==", id("k"), lit("__maxMemoryPages")), bin("==", id("k"), lit("__debugMode"))))),
]);

const FN_AST_NEEDS_EXPAND_ARR = fnDef("ast_needs_expand_arr", [
    ["arr", TInt], ["idx", TInt], ["len", TInt], ["parentField", TStr], ["parentKind", TStr], ["depth", TInt],
], TBool, [
    if_(bin(">=", id("idx"), id("len")), [lit(false)], [
        if_(call("ast_needs_expand", call("json_at", id("arr"), id("idx")), id("parentField"), id("parentKind"), bin("+", id("depth"), lit(1))),
            [lit(true)],
            [call("ast_needs_expand_arr", id("arr"), bin("+", id("idx"), lit(1)), id("len"), id("parentField"), id("parentKind"), id("depth"))]),
    ]),
]);

const FN_AST_NEEDS_EXPAND_KEYS = fnDef("ast_needs_expand_keys", [
    ["obj", TInt], ["keys", TArrStr], ["idx", TInt], ["len", TInt], ["curKind", TStr], ["depth", TInt],
], TBool, [
    if_(bin(">=", id("idx"), id("len")), [lit(false)], [
        let_("k", TStr, call("array_get", id("keys"), id("idx"))),
        if_(bin("or", bin("==", id("k"), lit("kind")), bin("or", bin("==", id("k"), lit("id")), call("compact_is_meta_key", id("k")))), [
            call("ast_needs_expand_keys", id("obj"), id("keys"), bin("+", id("idx"), lit(1)), id("len"), id("curKind"), id("depth")),
        ], [
            let_("v", TInt, call("json_field", id("obj"), id("k"))),
            let_("vk", TStr, call("json_kind", id("v"))),
            if_(bin("and", bin("or", bin("==", id("vk"), lit("object")), bin("==", id("vk"), lit("array"))),
                call("ast_needs_expand", id("v"), id("k"), id("curKind"), bin("+", id("depth"), lit(1)))),
                [lit(true)],
                [call("ast_needs_expand_keys", id("obj"), id("keys"), bin("+", id("idx"), lit(1)), id("len"), id("curKind"), id("depth"))]),
        ]),
    ]),
]);

const FN_AST_NEEDS_EXPAND = fnDef("ast_needs_expand", [
    ["node", TInt], ["parentField", TStr], ["parentKind", TStr], ["depth", TInt],
], TBool, [
    let_("nk", TStr, call("json_kind", id("node"))),
    if_(bin("==", id("nk"), lit("array")), [
        call("ast_needs_expand_arr", id("node"), lit(0), call("json_len", id("node")), id("parentField"), id("parentKind"), id("depth")),
    ], [if_(bin("==", id("nk"), lit("object")), [
        let_("hasK", TBool, call("json_has", id("node"), lit("k"))),
        let_("hasKind", TBool, call("json_has", id("node"), lit("kind"))),
        if_(bin("and", id("hasK"), un("not", id("hasKind"))), [lit(true)], [
            let_("bareKind", TStr, if_(un("not", id("hasKind")), [call("compact_infer_bare_kind", id("parentField"), id("parentKind"))], [lit("")])),
            let_("isBareContract", TBool, bin("and", un("not", id("hasKind")), bin("==", id("parentField"), lit("contracts")))),
            if_(bin("or", id("isBareContract"), bin("!=", id("bareKind"), lit(""))), [lit(true)], [
                let_("curKind", TStr, if_(id("hasKind"), [call("json_field_str", id("node"), lit("kind"))], [lit("")])),
                let_("mappedKind", TStr, if_(bin("!=", id("curKind"), lit("")), [call("compact_map_synonym", call("compact_map_kind", id("curKind")))], [lit("")])),
                let_("kindChanged", TBool, bin("!=", id("mappedKind"), id("curKind"))),
                let_("isArrType", TBool, bin("and",
                    bin("==", id("curKind"), lit("array")),
                    bin("and",
                        bin("or", call("json_has", id("node"), lit("element")), call("json_has", id("node"), lit("et"))),
                        bin("and", un("not", call("json_has", id("node"), lit("elements"))), un("not", call("json_has", id("node"), lit("es")))),
                    ),
                )),
                let_("missingId", TBool, bin("and",
                    bin("!=", id("curKind"), lit("")),
                    bin("and",
                        call("compact_needs_id_kind", id("curKind")),
                        bin("and",
                            un("not", id("isArrType")),
                            bin("and",
                                un("not", bin("and", bin("==", id("curKind"), lit("array")), bin("==", id("depth"), lit(0)))),
                                un("not", call("json_has", id("node"), lit("id"))),
                            ),
                        ),
                    ),
                )),
                let_("missingDef", TBool, bin("or",
                    bin("and", bin("==", id("curKind"), lit("variant")), un("not", call("json_has", id("node"), lit("fields")))),
                    bin("or",
                        bin("and", bin("==", id("curKind"), lit("fn")), bin("or",
                            un("not", call("json_has", id("node"), lit("effects"))),
                            bin("or", un("not", call("json_has", id("node"), lit("contracts"))), un("not", call("json_has", id("node"), lit("returnType")))),
                        )),
                        bin("and", bin("==", id("curKind"), lit("arm")), un("not", call("json_has", id("node"), lit("pattern")))),
                    ),
                )),
                if_(bin("or", id("kindChanged"), bin("or", id("missingId"), id("missingDef"))), [lit(true)], [
                    let_("keys", TArrStr, call("json_keys", id("node"))),
                    call("ast_needs_expand_keys", id("node"), id("keys"), lit(0), call("array_length", id("keys")), id("curKind"), id("depth")),
                ]),
            ]),
        ]),
    ], [lit(false)])]),
]);

const FN_COMPACT_COLLECT_IDS_ARR = fnDef("compact_collect_ids_arr", [
    ["arr", TInt], ["idx", TInt], ["len", TInt], ["ids", TInt],
], TInt, [
    if_(bin(">=", id("idx"), id("len")), [id("ids")], [
        let_("ids1", TInt, call("compact_collect_ids", call("json_at", id("arr"), id("idx")), id("ids"))),
        call("compact_collect_ids_arr", id("arr"), bin("+", id("idx"), lit(1)), id("len"), id("ids1")),
    ]),
]);

const FN_COMPACT_COLLECT_IDS_KEYS = fnDef("compact_collect_ids_keys", [
    ["obj", TInt], ["keys", TArrStr], ["idx", TInt], ["len", TInt], ["ids", TInt],
], TInt, [
    if_(bin(">=", id("idx"), id("len")), [id("ids")], [
        let_("k", TStr, call("array_get", id("keys"), id("idx"))),
        if_(call("compact_is_meta_key", id("k")), [
            call("compact_collect_ids_keys", id("obj"), id("keys"), bin("+", id("idx"), lit(1)), id("len"), id("ids")),
        ], [
            let_("v", TInt, call("json_field", id("obj"), id("k"))),
            let_("vk", TStr, call("json_kind", id("v"))),
            let_("ids1", TInt, if_(bin("or", bin("==", id("vk"), lit("object")), bin("==", id("vk"), lit("array"))),
                [call("compact_collect_ids", id("v"), id("ids"))],
                [id("ids")])),
            call("compact_collect_ids_keys", id("obj"), id("keys"), bin("+", id("idx"), lit(1)), id("len"), id("ids1")),
        ]),
    ]),
]);

const FN_COMPACT_COLLECT_IDS = fnDef("compact_collect_ids", [["node", TInt], ["ids", TInt]], TInt, [
    let_("nk", TStr, call("json_kind", id("node"))),
    if_(bin("==", id("nk"), lit("array")), [
        call("compact_collect_ids_arr", id("node"), lit(0), call("json_len", id("node")), id("ids")),
    ], [if_(bin("==", id("nk"), lit("object")), [
        let_("ids1", TInt, if_(bin("and", call("json_has", id("node"), lit("id")), bin("==", call("json_kind", call("json_field", id("node"), lit("id"))), lit("string"))), [
            call("map_set", id("ids"), call("json_field_str", id("node"), lit("id")), lit(1)),
        ], [id("ids")])),
        let_("ids2", TInt, if_(bin("and", un("not", call("json_has", id("node"), lit("kind"))), bin("and", call("json_has", id("node"), lit("i")), bin("==", call("json_kind", call("json_field", id("node"), lit("i"))), lit("string")))), [
            call("map_set", id("ids1"), call("json_field_str", id("node"), lit("i")), lit(1)),
        ], [id("ids1")])),
        let_("keys", TArrStr, call("json_keys", id("node"))),
        call("compact_collect_ids_keys", id("node"), id("keys"), lit(0), call("array_length", id("keys")), id("ids2")),
    ], [id("ids")])]),
]);

const FN_COMPACT_PAD3 = fnDef("compact_pad3", [["n", TInt]], TStr, [
    if_(bin("<", id("n"), lit(10)), [bin("+", lit("00"), call("intToString", id("n")))], [
        if_(bin("<", id("n"), lit(100)), [bin("+", lit("0"), call("intToString", id("n")))], [call("intToString", id("n"))]),
    ]),
]);

const FN_COMPACT_NEXT_BARE_CNT = fnDef("compact_next_bare_cnt", [["kind", TStr], ["ids", TInt], ["cnt", TInt]], TInt, [
    let_("c", TInt, bin("+", id("cnt"), lit(1))),
    let_("cand", TStr, bin("+", bin("+", bin("+", lit("auto-"), id("kind")), lit("-")), call("compact_pad3", id("c")))),
    if_(call("map_has", id("ids"), id("cand")), [call("compact_next_bare_cnt", id("kind"), id("ids"), id("c"))], [id("c")]),
]);

const FN_COMPACT_NEXT_AUTO_CNT = fnDef("compact_next_auto_cnt", [["ids", TInt], ["cnt", TInt]], TInt, [
    let_("cand", TStr, bin("+", lit("auto_"), call("intToString", id("cnt")))),
    if_(call("map_has", id("ids"), id("cand")), [call("compact_next_auto_cnt", id("ids"), bin("+", id("cnt"), lit(1)))], [id("cnt")]),
]);

const FN_COMPACT_COPY_KEYS = fnDef("compact_copy_keys", [
    ["src", TInt], ["keys", TArrStr], ["idx", TInt], ["len", TInt], ["shouldExpand", TBool], ["dst", TInt],
], TInt, [
    if_(bin(">=", id("idx"), id("len")), [id("dst")], [
        let_("key", TStr, call("array_get", id("keys"), id("idx"))),
        let_("fullKey", TStr, if_(id("shouldExpand"), [call("compact_map_key", id("key"))], [id("key")])),
        let_("rawVal", TInt, call("json_field", id("src"), id("key"))),
        let_("valOut", TInt, if_(bin("and", bin("==", id("fullKey"), lit("kind")), bin("==", call("json_kind", id("rawVal")), lit("string"))), [
            let_("rawK", TStr, call("json_str", id("rawVal"))),
            let_("normK", TStr, call("compact_map_synonym", call("compact_map_kind", id("rawK")))),
            if_(bin("==", id("normK"), id("rawK")), [id("rawVal")], [call("json_from_str", id("normK"))]),
        ], [id("rawVal")])),
        let_("dst1", TInt, call("json_obj_set", id("dst"), id("fullKey"), id("valOut"))),
        call("compact_copy_keys", id("src"), id("keys"), bin("+", id("idx"), lit(1)), id("len"), id("shouldExpand"), id("dst1")),
    ]),
]);

const FN_COMPACT_EXPAND_CHILDREN = fnDef("compact_expand_children", [
    ["curObj", TInt], ["keys", TArrStr], ["idx", TInt], ["len", TInt], ["curKind", TStr], ["depth", TInt], ["st", TExpandRes],
], TExpandRes, [
    if_(bin(">=", id("idx"), id("len")), [
        recExpr("ExpandRes", {
            node: id("curObj"),
            existingIds: acc(id("st"), "existingIds"),
            autoCounter: acc(id("st"), "autoCounter"),
            bareCounter: acc(id("st"), "bareCounter"),
        }),
    ], [
        let_("k", TStr, call("array_get", id("keys"), id("idx"))),
        if_(bin("or", bin("==", id("k"), lit("kind")), bin("or", bin("==", id("k"), lit("id")), call("compact_is_meta_key", id("k")))), [
            call("compact_expand_children", id("curObj"), id("keys"), bin("+", id("idx"), lit(1)), id("len"), id("curKind"), id("depth"), id("st")),
        ], [
            let_("v", TInt, call("json_field", id("curObj"), id("k"))),
            let_("vk", TStr, call("json_kind", id("v"))),
            if_(bin("or", bin("==", id("vk"), lit("object")), bin("==", id("vk"), lit("array"))), [
                let_("chRes", TExpandRes, call("compact_expand_node", id("v"), id("k"), id("curKind"), bin("+", id("depth"), lit(1)), id("st"))),
                let_("nextObj", TInt, if_(bin("!=", acc(id("chRes"), "node"), id("v")), [call("json_obj_set", id("curObj"), id("k"), acc(id("chRes"), "node"))], [id("curObj")])),
                call("compact_expand_children", id("nextObj"), id("keys"), bin("+", id("idx"), lit(1)), id("len"), id("curKind"), id("depth"), id("chRes")),
            ], [
                call("compact_expand_children", id("curObj"), id("keys"), bin("+", id("idx"), lit(1)), id("len"), id("curKind"), id("depth"), id("st")),
            ]),
        ]),
    ]),
]);

const FN_COMPACT_EXPAND_ARR = fnDef("compact_expand_arr", [
    ["arr", TInt], ["idx", TInt], ["len", TInt], ["parentField", TStr], ["parentKind", TStr], ["depth", TInt], ["dst", TInt], ["st", TExpandRes],
], TExpandRes, [
    if_(bin(">=", id("idx"), id("len")), [
        recExpr("ExpandRes", {
            node: id("dst"),
            existingIds: acc(id("st"), "existingIds"),
            autoCounter: acc(id("st"), "autoCounter"),
            bareCounter: acc(id("st"), "bareCounter"),
        }),
    ], [
        let_("el", TInt, call("json_at", id("arr"), id("idx"))),
        let_("r1", TExpandRes, call("compact_expand_node", id("el"), id("parentField"), id("parentKind"), bin("+", id("depth"), lit(1)), id("st"))),
        let_("dst1", TInt, call("json_arr_push", id("dst"), acc(id("r1"), "node"))),
        call("compact_expand_arr", id("arr"), bin("+", id("idx"), lit(1)), id("len"), id("parentField"), id("parentKind"), id("depth"), id("dst1"), id("r1")),
    ]),
]);

const FN_COMPACT_EXPAND_NODE = fnDef("compact_expand_node", [
    ["node", TInt], ["parentField", TStr], ["parentKind", TStr], ["depth", TInt], ["st", TExpandRes],
], TExpandRes, [
    let_("nk", TStr, call("json_kind", id("node"))),
    if_(bin("==", id("nk"), lit("array")), [
        call("compact_expand_arr", id("node"), lit(0), call("json_len", id("node")), id("parentField"), id("parentKind"), id("depth"), call("json_arr_new"), id("st")),
    ], [if_(bin("==", id("nk"), lit("object")), [
        // Step 1 & 2: Expand compact keys, KIND_MAP, and KIND_SYNONYMS
        let_("hasK", TBool, call("json_has", id("node"), lit("k"))),
        let_("hasKind", TBool, call("json_has", id("node"), lit("kind"))),
        let_("hasCompactKind", TBool, bin("and", id("hasK"), un("not", id("hasKind")))),
        let_("inferredBare", TStr, if_(bin("and", un("not", id("hasK")), un("not", id("hasKind"))), [call("compact_infer_bare_kind", id("parentField"), id("parentKind"))], [lit("")])),
        let_("isBareChild", TBool, bin("and", bin("and", un("not", id("hasK")), un("not", id("hasKind"))), bin("or", bin("==", id("parentField"), lit("contracts")), bin("!=", id("inferredBare"), lit(""))))),
        let_("shouldExpand", TBool, bin("or", id("hasCompactKind"), id("isBareChild"))),
        let_("srcKeys", TArrStr, call("json_keys", id("node"))),
        let_("o1", TInt, call("compact_copy_keys", id("node"), id("srcKeys"), lit(0), call("array_length", id("srcKeys")), id("shouldExpand"), call("json_obj_new"))),

        // Step 3: Auto-inject kind on bare child nodes
        let_("looksLikeNode", TBool, if_(bin("==", id("inferredBare"), lit("arm")), [
            bin("or", call("json_has", id("o1"), lit("pattern")), call("json_has", id("o1"), lit("body"))),
        ], [
            bin("or", call("json_has", id("o1"), lit("name")), call("json_has", id("o1"), lit("value"))),
        ])),
        let_("autoInjectedKind", TBool, bin("and", un("not", call("json_has", id("o1"), lit("kind"))), bin("and", bin("!=", id("inferredBare"), lit("")), id("looksLikeNode")))),
        let_("o2", TInt, if_(id("autoInjectedKind"), [call("json_obj_set", id("o1"), lit("kind"), call("json_from_str", id("inferredBare")))], [id("o1")])),
        let_("curKind", TStr, if_(bin("and", call("json_has", id("o2"), lit("kind")), bin("==", call("json_kind", call("json_field", id("o2"), lit("kind"))), lit("string"))), [call("json_field_str", id("o2"), lit("kind"))], [lit("")])),

        // Step 4: Auto-inject collision-free ID when required and missing
        let_("isArrType", TBool, bin("and",
            bin("==", id("curKind"), lit("array")),
            bin("and",
                bin("or", call("json_has", id("o2"), lit("element")), call("json_has", id("o2"), lit("et"))),
                bin("and", un("not", call("json_has", id("o2"), lit("elements"))), un("not", call("json_has", id("o2"), lit("es")))),
            ),
        )),
        let_("needsId", TBool, bin("and",
            bin("!=", id("curKind"), lit("")),
            bin("and",
                call("compact_needs_id_kind", id("curKind")),
                bin("and",
                    un("not", id("isArrType")),
                    bin("and",
                        un("not", bin("and", bin("==", id("curKind"), lit("array")), bin("==", id("depth"), lit(0)))),
                        un("not", call("json_has", id("o2"), lit("id"))),
                    ),
                ),
            ),
        )),
        let_("stId", TExpandRes, if_(
            id("needsId"),
            [if_(
                id("autoInjectedKind"),
                [
                    let_("bc", TInt, call("compact_next_bare_cnt", id("curKind"), acc(id("st"), "existingIds"), acc(id("st"), "bareCounter"))),
                    let_("bid", TStr, bin("+", bin("+", bin("+", lit("auto-"), id("curKind")), lit("-")), call("compact_pad3", id("bc")))),
                    recExpr("ExpandRes", {
                        node: call("json_obj_set", id("o2"), lit("id"), call("json_from_str", id("bid"))),
                        existingIds: call("map_set", acc(id("st"), "existingIds"), id("bid"), lit(1)),
                        autoCounter: acc(id("st"), "autoCounter"),
                        bareCounter: id("bc"),
                    }),
                ],
                [
                    let_("ac", TInt, call("compact_next_auto_cnt", acc(id("st"), "existingIds"), acc(id("st"), "autoCounter"))),
                    let_("aid", TStr, bin("+", lit("auto_"), call("intToString", id("ac")))),
                    recExpr("ExpandRes", {
                        node: call("json_obj_set", id("o2"), lit("id"), call("json_from_str", id("aid"))),
                        existingIds: call("map_set", acc(id("st"), "existingIds"), id("aid"), lit(1)),
                        autoCounter: bin("+", id("ac"), lit(1)),
                        bareCounter: acc(id("st"), "bareCounter"),
                    }),
                ],
            )],
            [recExpr("ExpandRes", {
                node: id("o2"),
                existingIds: acc(id("st"), "existingIds"),
                autoCounter: acc(id("st"), "autoCounter"),
                bareCounter: acc(id("st"), "bareCounter"),
            })],
        )),

        // Step 5: Auto-inject default empty arrays and default scalar values
        let_("o3", TInt, acc(id("stId"), "node")),
        let_("o4", TInt, if_(bin("and", bin("==", id("curKind"), lit("variant")), un("not", call("json_has", id("o3"), lit("fields")))), [call("json_obj_set", id("o3"), lit("fields"), call("json_arr_new"))], [id("o3")])),
        let_("o5", TInt, if_(bin("==", id("curKind"), lit("fn")), [
            let_("f1", TInt, if_(un("not", call("json_has", id("o4"), lit("effects"))), [call("json_obj_set", id("o4"), lit("effects"), call("json_arr_new"))], [id("o4")])),
            let_("f2", TInt, if_(un("not", call("json_has", id("f1"), lit("contracts"))), [call("json_obj_set", id("f1"), lit("contracts"), call("json_arr_new"))], [id("f1")])),
            let_("f3", TInt, if_(bin("and", id("hasCompactKind"), un("not", call("json_has", id("f2"), lit("params")))), [call("json_obj_set", id("f2"), lit("params"), call("json_arr_new"))], [id("f2")])),
            if_(un("not", call("json_has", id("f3"), lit("returnType"))), [
                let_("defRt", TInt, call("json_obj_set", call("json_obj_set", call("json_obj_new"), lit("kind"), call("json_from_str", lit("basic"))), lit("name"), call("json_from_str", lit("Int")))),
                call("json_obj_set", id("f3"), lit("returnType"), id("defRt")),
            ], [id("f3")]),
        ], [id("o4")])),
        let_("o6", TInt, if_(bin("and", bin("==", id("curKind"), lit("arm")), un("not", call("json_has", id("o5"), lit("pattern")))), [
            let_("defPat", TInt, call("json_obj_set", call("json_obj_new"), lit("kind"), call("json_from_str", lit("wildcard")))),
            call("json_obj_set", id("o5"), lit("pattern"), id("defPat")),
        ], [id("o5")])),
        let_("o7", TInt, if_(id("hasCompactKind"), [
            let_("c1", TInt, if_(bin("and", bin("or", bin("==", id("curKind"), lit("module")), bin("==", id("curKind"), lit("fragment"))), un("not", call("json_has", id("o6"), lit("imports")))), [call("json_obj_set", id("o6"), lit("imports"), call("json_arr_new"))], [id("o6")])),
            let_("c2", TInt, if_(bin("and", bin("==", id("curKind"), lit("call")), un("not", call("json_has", id("c1"), lit("args")))), [call("json_obj_set", id("c1"), lit("args"), call("json_arr_new"))], [id("c1")])),
            let_("c3", TInt, if_(bin("and", bin("==", id("curKind"), lit("lambda")), un("not", call("json_has", id("c2"), lit("params")))), [call("json_obj_set", id("c2"), lit("params"), call("json_arr_new"))], [id("c2")])),
            if_(bin("and", bin("==", id("curKind"), lit("enum_constructor")), un("not", call("json_has", id("c3"), lit("fields")))), [call("json_obj_set", id("c3"), lit("fields"), call("json_arr_new"))], [id("c3")]),
        ], [id("o6")])),

        // Step 6: Recurse into children
        let_("expKeys", TArrStr, call("json_keys", id("o7"))),
        call("compact_expand_children", id("o7"), id("expKeys"), lit(0), call("array_length", id("expKeys")), id("curKind"), id("depth"), id("stId")),
    ], [
        recExpr("ExpandRes", {
            node: id("node"),
            existingIds: acc(id("st"), "existingIds"),
            autoCounter: acc(id("st"), "autoCounter"),
            bareCounter: acc(id("st"), "bareCounter"),
        }),
    ])]),
]);

const FN_COMPACT_EXPAND_ROOT = fnDef("compact_expand_root", [["root", TInt]], TInt, [
    if_(un("not", call("ast_needs_expand", id("root"), lit(""), lit(""), lit(0))), [id("root")], [
        let_("ids", TInt, call("compact_collect_ids", id("root"), call("map_new"))),
        let_("initSt", TExpandRes, recExpr("ExpandRes", {
            node: id("root"),
            existingIds: id("ids"),
            autoCounter: lit(0),
            bareCounter: lit(0),
        })),
        acc(call("compact_expand_node", id("root"), lit(""), lit(""), lit(0), id("initSt")), "node"),
    ]),
]);

const FN_MIGRATE_MODULE_NODE = fnDef("migrate_module_node", [["modNode", TInt]], TMigrateRes, [
    if_(bin("!=", call("json_kind", id("modNode")), lit("object")), [
        recExpr("MigrateRes", { node: id("modNode"), err: lit("") }),
    ], [
        if_(un("not", call("json_has", id("modNode"), lit("schemaVersion"))), [
            recExpr("MigrateRes", {
                node: call("json_obj_set", id("modNode"), lit("schemaVersion"), call("json_from_str", lit(CURRENT_SCHEMA_VERSION))),
                err: lit(""),
            }),
        ], [
            let_("svNode", TInt, call("json_field", id("modNode"), lit("schemaVersion"))),
            if_(bin("!=", call("json_kind", id("svNode")), lit("string")), [
                recExpr("MigrateRes", {
                    node: call("json_obj_set", id("modNode"), lit("schemaVersion"), call("json_from_str", lit(CURRENT_SCHEMA_VERSION))),
                    err: lit(""),
                }),
            ], [
                let_("ver", TStr, call("json_str", id("svNode"))),
                if_(bin("==", id("ver"), lit(CURRENT_SCHEMA_VERSION)), [
                    recExpr("MigrateRes", { node: id("modNode"), err: lit("") }),
                ], [if_(bin("==", id("ver"), lit(MINIMUM_SCHEMA_VERSION)), [
                    recExpr("MigrateRes", {
                        node: call("json_obj_set", id("modNode"), lit("schemaVersion"), call("json_from_str", lit(CURRENT_SCHEMA_VERSION))),
                        err: lit(""),
                    }),
                ], [
                    recExpr("MigrateRes", {
                        node: id("modNode"),
                        err: bin("+", bin("+", bin("+", bin("+", lit("{\"error\":\"unsupported_schema_version\",\"version\":\""), id("ver")), lit("\",\"supportedRange\":{\"min\":\"" + MINIMUM_SCHEMA_VERSION + "\",\"max\":\"")), lit(CURRENT_SCHEMA_VERSION)), lit("\"}}")),
                    }),
                ])]),
            ]),
        ]),
    ]),
]);

const FN_MIGRATE_MODULE_ARR = fnDef("migrate_module_arr", [
    ["arr", TInt], ["idx", TInt], ["len", TInt], ["dst", TInt], ["changed", TBool],
], TMigrateRes, [
    if_(bin(">=", id("idx"), id("len")), [
        recExpr("MigrateRes", { node: if_(id("changed"), [id("dst")], [id("arr")]), err: lit("") }),
    ], [
        let_("m", TInt, call("json_at", id("arr"), id("idx"))),
        let_("mr", TMigrateRes, call("migrate_module_node", id("m"))),
        if_(bin("!=", acc(id("mr"), "err"), lit("")), [id("mr")], [
            let_("dst1", TInt, call("json_arr_push", id("dst"), acc(id("mr"), "node"))),
            call("migrate_module_arr", id("arr"), bin("+", id("idx"), lit(1)), id("len"), id("dst1"), bin("or", id("changed"), bin("!=", acc(id("mr"), "node"), id("m")))),
        ]),
    ]),
]);

const FN_MIGRATE_AST_ROOT = fnDef("migrate_ast_root", [["root", TInt]], TMigrateRes, [
    if_(bin("==", call("json_kind", id("root")), lit("array")), [
        call("migrate_module_arr", id("root"), lit(0), call("json_len", id("root")), call("json_arr_new"), lit(false)),
    ], [
        call("migrate_module_node", id("root")),
    ]),
]);

const FN_IS_PROVEN_SAFE_OP = fnDef("is_proven_safe_op", [["name", TStr]], TBool, [
    match_(
        id("name"),
        arm(litPat("array_get"), lit(true)),
        arm(litPat("bytes_byte_at"), lit(true)),
        arm(litPat("string_byte_at"), lit(true)),
        arm(litPat("bytes_u16_le_at"), lit(true)),
        arm(litPat("bytes_u32_le_at"), lit(true)),
        arm(litPat("bytes_u16_be_at"), lit(true)),
        arm(litPat("bytes_u32_be_at"), lit(true)),
        arm(wildPat(), lit(false)),
    ),
]);

// =============================================================================
// 2. Type Helpers, Builtin Registry, and Levenshtein Suggestions (pure Edict!)
// =============================================================================

const FN_TYPE_TO_WASM = fnDef("type_to_wasm", [["tNode", TInt], ["aliasMap", TInt]], TInt, [
    if_(
        bin("<", id("tNode"), lit(0)),
        [lit(0x7F)],
        [
            let_("k", TStr, call("json_field_str", id("tNode"), lit("kind"))),
            match_(
                id("k"),
                arm(litPat("basic"), blk(
                    let_("bn", TStr, call("json_field_str", id("tNode"), lit("name"))),
                    if_(bin("==", id("bn"), lit("Void")), [lit(0x40)], [
                        if_(bin("==", id("bn"), lit("Float")), [lit(0x7C)], [
                            if_(bin("==", id("bn"), lit("Int64")), [lit(0x7E)], [lit(0x7F)]),
                        ]),
                    ]),
                )),
                arm(litPat("named"), blk(
                    if_(bin("<", id("aliasMap"), lit(0)), [lit(0x7F)], [
                        let_("ak", TStr, bin("+", lit("@"), call("json_field_str", id("tNode"), lit("name")))),
                        if_(call("map_has", id("aliasMap"), id("ak")),
                            [call("edict_to_wasm", call("map_get", id("aliasMap"), id("ak"), lit("Int")))],
                            [lit(0x7F)]),
                    ]),
                )),
                arm(litPat("unit_type"), if_(
                    bin("==", call("json_field_str", id("tNode"), lit("base")), lit("Float")),
                    [lit(0x7C)],
                    [lit(0x7F)],
                )),
                arm(litPat("refined"), call("type_to_wasm", call("json_field", id("tNode"), lit("base")), id("aliasMap"))),
                arm(litPat("confidence"), call("type_to_wasm", call("json_field", id("tNode"), lit("base")), id("aliasMap"))),
                arm(litPat("provenance"), call("type_to_wasm", call("json_field", id("tNode"), lit("base")), id("aliasMap"))),
                arm(litPat("fresh"), call("type_to_wasm", call("json_field", id("tNode"), lit("base")), id("aliasMap"))),
                arm(wildPat(), lit(0x7F)),
            ),
        ],
    ),
]);

const FN_COLON_PART = fnDef("colon_part", [["s", TStr], ["target", TInt], ["pos", TInt], ["cur", TInt], ["start", TInt], ["len", TInt]], TStr, [
    if_(bin(">=", id("pos"), id("len")), [
        if_(bin("==", id("cur"), id("target")), [call("substring", id("s"), id("start"), id("len"))], [lit("")]),
    ], [
        if_(bin("==", call("string_charCodeAt", id("s"), id("pos")), lit(58)), [
            if_(bin("==", id("cur"), id("target")),
                [call("substring", id("s"), id("start"), id("pos"))],
                [call("colon_part", id("s"), id("target"), bin("+", id("pos"), lit(1)), bin("+", id("cur"), lit(1)), bin("+", id("pos"), lit(1)), id("len"))]),
        ], [
            call("colon_part", id("s"), id("target"), bin("+", id("pos"), lit(1)), id("cur"), id("start"), id("len")),
        ]),
    ]),
]);

const FN_PARSE_UINT = fnDef("parse_uint", [["s", TStr], ["i", TInt], ["len", TInt], ["acc", TInt]], TInt, [
    if_(bin(">=", id("i"), id("len")), [id("acc")], [
        let_("ch", TInt, call("string_charCodeAt", id("s"), id("i"))),
        if_(bin("and", bin(">=", id("ch"), lit(48)), bin("<=", id("ch"), lit(57))),
            [call("parse_uint", id("s"), bin("+", id("i"), lit(1)), id("len"), bin("+", bin("*", id("acc"), lit(10)), bin("-", id("ch"), lit(48))))],
            [id("acc")]),
    ]),
]);

const FN_EDICT_TO_WASM = fnDef("edict_to_wasm", [["et", TStr]], TInt, [
    if_(bin("==", id("et"), lit("Void")), [lit(0x40)], [
        if_(bin("==", id("et"), lit("Float")), [lit(0x7C)], [
            if_(bin("==", id("et"), lit("Int64")), [lit(0x7E)], [lit(0x7F)]),
        ]),
    ]),
]);

const FN_TUPLE_TYPE_EDICT = fnDef("tuple_type_edict", [["els", TInt], ["i", TInt], ["len", TInt], ["acc", TStr], ["aliasMap", TInt]], TStr, [
    if_(bin(">=", id("i"), id("len")), [id("acc")], [
        let_("et", TStr, call("type_to_edict", call("json_at", id("els"), id("i")), id("aliasMap"))),
        call("tuple_type_edict", id("els"), bin("+", id("i"), lit(1)), id("len"), bin("+", bin("+", id("acc"), lit(":")), id("et")), id("aliasMap")),
    ]),
]);

const FN_TYPE_TO_EDICT = fnDef("type_to_edict", [["tNode", TInt], ["aliasMap", TInt]], TStr, [
    if_(
        bin("<", id("tNode"), lit(0)),
        [lit("Int")],
        [
            let_("k", TStr, call("json_field_str", id("tNode"), lit("kind"))),
            match_(
                id("k"),
                arm(litPat("basic"), call("json_field_str", id("tNode"), lit("name"))),
                arm(litPat("named"), blk(
                    let_("nm", TStr, call("json_field_str", id("tNode"), lit("name"))),
                    if_(bin("<", id("aliasMap"), lit(0)), [id("nm")], [
                        let_("ak", TStr, bin("+", lit("@"), id("nm"))),
                        if_(call("map_has", id("aliasMap"), id("ak")),
                            [call("map_get", id("aliasMap"), id("ak"), id("nm"))],
                            [id("nm")]),
                    ]),
                )),
                arm(litPat("option"), bin("+", lit("Option:"), call("type_to_edict", call("json_field", id("tNode"), lit("inner")), id("aliasMap")))),
                arm(litPat("result"), bin("+", bin("+", bin("+", lit("Result:"), call("type_to_edict", call("json_field", id("tNode"), lit("ok")), id("aliasMap"))), lit(":")), call("type_to_edict", call("json_field", id("tNode"), lit("err")), id("aliasMap")))),
                arm(litPat("array"), bin("+", lit("Array:"), call("type_to_edict", call("json_field", id("tNode"), lit("element")), id("aliasMap")))),
                arm(litPat("tuple"), blk(
                    let_("els", TInt, call("json_field", id("tNode"), lit("elements"))),
                    call("tuple_type_edict", id("els"), lit(0), call("json_len", id("els")), lit("Tuple"), id("aliasMap")),
                )),
                arm(litPat("fn_type"), lit("__fn")),
                arm(litPat("unit_type"), call("json_field_str", id("tNode"), lit("base"))),
                arm(litPat("refined"), call("type_to_edict", call("json_field", id("tNode"), lit("base")), id("aliasMap"))),
                arm(litPat("confidence"), call("type_to_edict", call("json_field", id("tNode"), lit("base")), id("aliasMap"))),
                arm(litPat("provenance"), call("type_to_edict", call("json_field", id("tNode"), lit("base")), id("aliasMap"))),
                arm(litPat("fresh"), call("type_to_edict", call("json_field", id("tNode"), lit("base")), id("aliasMap"))),
                arm(wildPat(), lit("Int")),
            ),
        ],
    ),
]);

const FN_ARR_ELEM_EDICT = fnDef("arr_elem_edict", [["et", TStr]], TStr, [
    if_(call("string_startsWith", id("et"), lit("Array:")),
        [call("substring", id("et"), lit(6), call("string_length", id("et")))],
        [lit("")]),
]);

const FN_WASM_TO_CHAR = fnDef("wasm_to_char", [["wt", TInt]], TStr, [
    if_(bin("==", id("wt"), lit(0x7C)), [lit("f")], [
        if_(bin("==", id("wt"), lit(0x7E)), [lit("l")], [lit("i")]),
    ]),
]);

const FN_BUILTIN_SIG = fnDef("builtin_sig", [["bmeta", TInt], ["name", TStr]], TBuiltinSig, [
    if_(
        bin("and", bin(">=", id("bmeta"), lit(0)), call("json_has", id("bmeta"), id("name"))),
        [
            let_("entry", TInt, call("json_field", id("bmeta"), id("name"))),
            recExpr("BuiltinSig", {
                found: lit(true),
                params: call("json_str", call("json_at", id("entry"), lit(0))),
                retWasm: call("json_int", call("json_at", id("entry"), lit(1))),
                retEdict: call("json_str", call("json_at", id("entry"), lit(2))),
                isIo: bin("!=", call("json_int", call("json_at", id("entry"), lit(3))), lit(0)),
                isHof: bin("!=", call("json_int", call("json_at", id("entry"), lit(4))), lit(0)),
            }),
        ],
        [
            recExpr("BuiltinSig", {
                found: lit(false),
                params: lit(""),
                retWasm: lit(0x7F),
                retEdict: lit("Int"),
                isIo: lit(false),
                isHof: lit(false),
            }),
        ],
    ),
]);

// Pure Edict Levenshtein Edit Distance (2-row DP using Bytes ropes — O(m*n), O(1) stack!)
const FN_LEV_INIT_ROW = fnDef("lev_init_row", [["b", TInt], ["j", TInt], ["n", TInt]], TInt, [
    if_(
        bin(">", id("j"), id("n")),
        [id("b")],
        [call("lev_init_row", call("bytes_push", id("b"), id("j")), bin("+", id("j"), lit(1)), id("n"))],
    ),
]);

const FN_LEV_COL = fnDef("lev_col", [
    ["a", TStr], ["b", TStr], ["i", TInt], ["j", TInt], ["n", TInt],
    ["prevRow", TInt], ["curRow", TInt], ["leftVal", TInt],
], TInt, [
    if_(
        bin(">", id("j"), id("n")),
        [id("curRow")],
        [
            let_("ca", TInt, call("string_charCodeAt", id("a"), bin("-", id("i"), lit(1)))),
            let_("cb", TInt, call("string_charCodeAt", id("b"), bin("-", id("j"), lit(1)))),
            let_("cost", TInt, if_(bin("==", id("ca"), id("cb")), [lit(0)], [lit(1)])),
            let_("delCost", TInt, bin("+", call("bytes_get", id("prevRow"), id("j")), lit(1))),
            let_("insCost", TInt, bin("+", id("leftVal"), lit(1))),
            let_("subCost", TInt, bin("+", call("bytes_get", id("prevRow"), bin("-", id("j"), lit(1))), id("cost"))),
            let_("m1", TInt, if_(bin("<", id("delCost"), id("insCost")), [id("delCost")], [id("insCost")])),
            let_("best", TInt, if_(bin("<", id("m1"), id("subCost")), [id("m1")], [id("subCost")])),
            call("lev_col", id("a"), id("b"), id("i"), bin("+", id("j"), lit(1)), id("n"), id("prevRow"), call("bytes_push", id("curRow"), id("best")), id("best")),
        ],
    ),
]);

const FN_LEV_ROWS = fnDef("lev_rows", [
    ["a", TStr], ["b", TStr], ["i", TInt], ["m", TInt], ["n", TInt], ["prevRow", TInt],
], TInt, [
    if_(
        bin(">", id("i"), id("m")),
        [call("bytes_get", id("prevRow"), id("n"))],
        [
            let_("nextRow", TInt, call("lev_col", id("a"), id("b"), id("i"), lit(1), id("n"), id("prevRow"), call("bytes_push", call("bytes_new"), id("i")), id("i"))),
            call("lev_rows", id("a"), id("b"), bin("+", id("i"), lit(1)), id("m"), id("n"), id("nextRow")),
        ],
    ),
]);

const FN_LEVENSHTEIN = fnDef("levenshtein", [["a", TStr], ["b", TStr]], TInt, [
    let_("m", TInt, call("string_length", id("a"))),
    let_("n", TInt, call("string_length", id("b"))),
    if_(bin("==", id("m"), lit(0)), [id("n")], [
        if_(bin("==", id("n"), lit(0)), [id("m")], [
            let_("r0", TInt, call("lev_init_row", call("bytes_new"), lit(0), id("n"))),
            call("lev_rows", id("a"), id("b"), lit(1), id("m"), id("n"), id("r0")),
        ]),
    ]),
]);

const FN_FIND_CANDIDATES = fnDef("find_candidates", [
    ["target", TStr], ["names", TInt], ["idx", TInt], ["cnt", TInt], ["accJson", TStr], ["found", TInt],
], TStr, [
    if_(
        bin("or", bin(">=", id("idx"), id("cnt")), bin(">=", id("found"), lit(3))),
        [id("accJson")],
        [
            let_("cand", TStr, call("map_get", id("names"), call("intToString", id("idx")), lit(""))),
            let_("dist", TInt, call("levenshtein", id("target"), id("cand"))),
            if_(
                bin("and", bin(">", id("dist"), lit(0)), bin("<=", id("dist"), lit(3))),
                [
                    let_("sep", TStr, if_(bin(">", id("found"), lit(0)), [lit(",")], [lit("")])),
                    let_("nextJson", TStr, bin("+", bin("+", bin("+", bin("+", id("accJson"), id("sep")), lit("\"")), id("cand")), lit("\""))),
                    call("find_candidates", id("target"), id("names"), bin("+", id("idx"), lit(1)), id("cnt"), id("nextJson"), bin("+", id("found"), lit(1))),
                ],
                [call("find_candidates", id("target"), id("names"), bin("+", id("idx"), lit(1)), id("cnt"), id("accJson"), id("found"))],
            ),
        ],
    ),
]);

const FN_MAKE_UNDEF_ERR = fnDef("make_undef_err", [["name", TStr], ["ctx", TModCtx]], TStr, [
    let_("cands", TStr, call("find_candidates", id("name"), acc(id("ctx"), "allNames"), lit(0), acc(id("ctx"), "allNameCnt"), lit(""), lit(0))),
    bin("+", bin("+", bin("+", bin("+", lit("{\"error\":\"undefined_reference\",\"name\":\""), id("name")), lit("\",\"candidates\":[")), id("cands")), lit("]}")),
]);

// =============================================================================
// 3. Pass 1: Validation, String Interning, Builtin/HOF/Import/Lambda Scanning
// =============================================================================

const FN_SCAN_ID = fnDef("scan_id", [["res", TScanRes], ["node", TInt]], TScanRes, [
    if_(
        bin("or", un("not", acc(id("res"), "checkIds")), bin("!=", acc(id("res"), "err"), lit(""))),
        [id("res")],
        [
            if_(
                call("json_has", id("node"), lit("id")),
                [
                    let_("nidStr", TStr, call("json_field_str", id("node"), lit("id"))),
                    if_(
                        call("map_has", acc(id("res"), "seenIds"), id("nidStr")),
                        [updateScan("res", {
                            err: bin("+", bin("+", lit("{\"error\":\"duplicate_id\",\"nodeId\":\""), id("nidStr")), lit("\"}")),
                        })],
                        [updateScan("res", {
                            seenIds: call("map_set", acc(id("res"), "seenIds"), id("nidStr"), lit(1)),
                        })],
                    ),
                ],
                [id("res")],
            ),
        ],
    ),
]);

const FN_SCAN_ADD_IND_SIG = fnDef("scan_add_ind_sig", [["res", TScanRes], ["pstr", TStr], ["retW", TInt]], TScanRes, [
    let_("key", TStr, bin("+", bin("+", id("pstr"), lit("->")), call("intToString", id("retW")))),
    if_(
        call("map_has", acc(id("res"), "indSigs"), id("key")),
        [id("res")],
        [
            let_("idx", TInt, acc(id("res"), "indSigCount")),
            let_("idxS", TStr, call("intToString", id("idx"))),
            updateScan("res", {
                indSigs: call("map_set", acc(id("res"), "indSigs"), id("key"), lit(1)),
                indSigList: call("map_set", acc(id("res"), "indSigList"), id("idxS"), id("pstr")),
                indSigRet: call("map_set", acc(id("res"), "indSigRet"), id("idxS"), id("retW")),
                indSigCount: bin("+", id("idx"), lit(1)),
            }),
        ],
    ),
]);

const FN_SCAN_ADD_BUILTIN = fnDef("scan_add_builtin", [["res", TScanRes], ["name", TStr]], TScanRes, [
    if_(
        bin("or", call("map_has", acc(id("res"), "builtins"), id("name")), call("map_has", acc(id("res"), "hofs"), id("name"))),
        [id("res")],
        [
            let_("sig", TBuiltinSig, call("builtin_sig", acc(id("res"), "bmeta"), id("name"))),
            if_(
                un("not", acc(id("sig"), "found")),
                [id("res")],
                [if_(
                    acc(id("sig"), "isHof"),
                    [
                        let_("h1", TInt, call("map_set", acc(id("res"), "hofs"), id("name"), lit(1))),
                        let_("h2", TInt, if_(bin("==", id("name"), lit("array_push")), [call("map_set", id("h1"), lit("__array_push_cow"), lit(1))], [
                            if_(bin("==", id("name"), lit("array_set")), [call("map_set", id("h1"), lit("__array_set_cow"), lit(1))], [
                                if_(bin("==", id("name"), lit("array_pop")), [call("map_set", id("h1"), lit("__array_pop_cow"), lit(1))], [
                                    if_(bin("==", id("name"), lit("string_concat")), [call("map_set", id("h1"), lit("__string_concat_cow"), lit(1))], [
                                        if_(bin("or", bin("==", id("name"), lit("sha256")), bin("==", id("name"), lit("sha256_bytes"))), [call("map_set", id("h1"), lit("__sha256_raw"), lit(1))], [
                                            if_(bin("==", id("name"), lit("md5")), [call("map_set", id("h1"), lit("__md5_raw"), lit(1))], [
                                                if_(bin("or", bin("==", id("name"), lit("hmac")), bin("or", bin("==", id("name"), lit("hmac_hex_key")), bin("==", id("name"), lit("hmac_bytes")))), [
                                                    call("map_set", call("map_set", call("map_set", id("h1"), lit("__sha256_raw"), lit(1)), lit("__md5_raw"), lit(1)), lit("__hmac_core"), lit(1)),
                                                ], [
                                                    if_(bin("==", id("name"), lit("hmac_bytes_raw")), [
                                                        call("map_set", call("map_set", id("h1"), lit("__sha256_raw"), lit(1)), lit("__md5_raw"), lit(1)),
                                                    ], [
                                                        if_(bin("or", bin("==", id("name"), lit("hmac_sha256_prepare")), bin("or", bin("==", id("name"), lit("hmac_sha256_sign")), bin("==", id("name"), lit("hmac_sha256_sign_str")))), [
                                                            call("map_set", id("h1"), lit("__sha256_compress"), lit(1)),
                                                        ], [
                                                            if_(call("string_startsWith", id("name"), lit("regex")), [
                                                                let_("nfaDep", TStr, call("regex_nfa_name", id("name"))),
                                                                let_("hr", TInt, call("map_set", call("map_set", id("h1"), lit("__regex_compile"), lit(1)), lit("__regex_exec_compiled"), lit(1))),
                                                                if_(bin("!=", id("nfaDep"), lit("")), [call("map_set", id("hr"), id("nfaDep"), lit(1))], [id("hr")]),
                                                            ], [id("h1")]),
                                                        ]),
                                                    ]),
                                                ]),
                                            ]),
                                        ]),
                                    ]),
                                ]),
                            ]),
                        ])),
                        let_("isBytesBi", TBool, bin("or",
                            bin("==", id("name"), lit("bytes_length")),
                            bin("or",
                                bin("==", acc(id("sig"), "retEdict"), lit("Bytes")),
                                bin("or",
                                    bin("==", id("name"), lit("bytes_from_hex")),
                                    bin("==", id("name"), lit("bytes_decode_base64")),
                                ),
                            ),
                        )),
                        updateScan("res", {
                            hofs: id("h2"),
                            hasBytes: bin("or", acc(id("res"), "hasBytes"), id("isBytesBi")),
                        }),
                    ],
                    [
                        let_("idx", TInt, acc(id("res"), "builtinCount")),
                        updateScan("res", {
                            builtins: call("map_set", acc(id("res"), "builtins"), id("name"), id("idx")),
                            builtinList: call("map_set", acc(id("res"), "builtinList"), call("intToString", id("idx")), id("name")),
                            builtinCount: bin("+", id("idx"), lit(1)),
                        }),
                    ],
                )],
            ),
        ],
    ),
]);

const FN_SCAN_ADD_EDGE = fnDef("scan_add_edge", [["res", TScanRes], ["caller", TStr], ["callee", TStr]], TScanRes, [
    if_(
        bin("or", bin("==", id("caller"), lit("")), bin("==", id("caller"), id("callee"))),
        [id("res")],
        [
            let_("dkey", TStr, bin("+", bin("+", id("caller"), lit(">")), id("callee"))),
            if_(
                call("map_has", acc(id("res"), "callEdges"), id("dkey")),
                [id("res")],
                [
                    let_("cnt", TInt, call("map_get", acc(id("res"), "callEdgeCnt"), id("caller"), lit(0))),
                    let_("ekey", TStr, bin("+", bin("+", id("caller"), lit("#")), call("intToString", id("cnt")))),
                    let_("e1", TInt, call("map_set", acc(id("res"), "callEdges"), id("dkey"), lit(1))),
                    updateScan("res", {
                        callEdges: call("map_set", id("e1"), id("ekey"), id("callee")),
                        callEdgeCnt: call("map_set", acc(id("res"), "callEdgeCnt"), id("caller"), bin("+", id("cnt"), lit(1))),
                    }),
                ],
            ),
        ],
    ),
]);

const FN_SCAN_INTERN = fnDef("scan_intern", [["res", TScanRes], ["s", TStr]], TScanRes, [
    updateScan("res", { strTable: call("str_intern", acc(id("res"), "strTable"), id("s")) }),
]);

const FN_REPEAT_I = fnDef("repeat_i", [["n", TInt], ["accStr", TStr]], TStr, [
    if_(bin("<=", id("n"), lit(0)), [id("accStr")], [call("repeat_i", bin("-", id("n"), lit(1)), bin("+", id("accStr"), lit("i")))]),
]);

// Scan free variables inside a lambda body against outerScope
const FN_COLLECT_CAP_LIST = fnDef("collect_cap_list", [
    ["res", TScanRes], ["lifted", TStr], ["outer", TScopeInfo], ["inner", TInt],
    ["arr", TInt], ["idx", TInt], ["len", TInt],
], TScanRes, [
    if_(
        bin(">=", id("idx"), id("len")),
        [id("res")],
        [
            let_("e", TInt, call("json_at", id("arr"), id("idx"))),
            let_("ek", TStr, call("json_field_str", id("e"), lit("kind"))),
            let_("r1", TScanRes, call("collect_cap_expr", id("res"), id("lifted"), id("outer"), id("inner"), id("e"))),
            let_("innerNext", TInt, if_(
                bin("==", id("ek"), lit("let")),
                [call("map_set", id("inner"), call("json_field_str", id("e"), lit("name")), lit(1))],
                [id("inner")],
            )),
            call("collect_cap_list", id("r1"), id("lifted"), id("outer"), id("innerNext"), id("arr"), bin("+", id("idx"), lit(1)), id("len")),
        ],
    ),
]);

const FN_ADD_LAMBDA_CAP = fnDef("add_lambda_cap", [
    ["res", TScanRes], ["lifted", TStr], ["vname", TStr], ["outer", TScopeInfo],
], TScanRes, [
    let_("seenKey", TStr, bin("+", bin("+", id("lifted"), lit("@")), id("vname"))),
    if_(
        call("map_has", acc(id("res"), "lamCapName"), id("seenKey")),
        [id("res")],
        [
            let_("cnt", TInt, call("map_get", acc(id("res"), "lamCapCount"), id("lifted"), lit(0))),
            let_("idxKey", TStr, bin("+", bin("+", id("lifted"), lit("#")), call("intToString", id("cnt")))),
            let_("wt", TInt, call("map_get", acc(id("outer"), "wasmTypes"), id("vname"), lit(0x7F))),
            let_("etRaw", TStr, call("map_get", acc(id("outer"), "edictTypes"), id("vname"), lit("Int"))),
            let_("et", TStr, if_(bin("==", id("etRaw"), lit("")), [lit("Int")], [id("etRaw")])),
            updateScan("res", {
                lamCapCount: call("map_set", acc(id("res"), "lamCapCount"), id("lifted"), bin("+", id("cnt"), lit(1))),
                lamCapName: call("map_set", call("map_set", acc(id("res"), "lamCapName"), id("idxKey"), id("vname")), id("seenKey"), id("vname")),
                lamCapWasm: call("map_set", acc(id("res"), "lamCapWasm"), id("idxKey"), id("wt")),
                lamCapEdict: call("map_set", acc(id("res"), "lamCapEdict"), id("idxKey"), id("et")),
            }),
        ],
    ),
]);

const FN_COLLECT_CAP_FIELD_INITS = fnDef("collect_cap_fi", [
    ["res", TScanRes], ["lifted", TStr], ["outer", TScopeInfo], ["inner", TInt],
    ["arr", TInt], ["idx", TInt], ["len", TInt],
], TScanRes, [
    if_(bin(">=", id("idx"), id("len")), [id("res")], [
        let_("fi", TInt, call("json_at", id("arr"), id("idx"))),
        call("collect_cap_fi", call("collect_cap_expr", id("res"), id("lifted"), id("outer"), id("inner"), call("json_field", id("fi"), lit("value"))),
            id("lifted"), id("outer"), id("inner"), id("arr"), bin("+", id("idx"), lit(1)), id("len")),
    ]),
]);

const FN_COLLECT_CAP_ARMS = fnDef("collect_cap_arms", [
    ["res", TScanRes], ["lifted", TStr], ["outer", TScopeInfo], ["inner", TInt],
    ["arr", TInt], ["idx", TInt], ["len", TInt],
], TScanRes, [
    if_(bin(">=", id("idx"), id("len")), [id("res")], [
        let_("a", TInt, call("json_at", id("arr"), id("idx"))),
        let_("bd", TInt, call("json_field", id("a"), lit("body"))),
        call("collect_cap_arms", call("collect_cap_list", id("res"), id("lifted"), id("outer"), id("inner"), id("bd"), lit(0), call("json_len", id("bd"))),
            id("lifted"), id("outer"), id("inner"), id("arr"), bin("+", id("idx"), lit(1)), id("len")),
    ]),
]);

const FN_ADD_PARAMS_INNER = fnDef("add_params_inner", [["m", TInt], ["ps", TInt], ["idx", TInt], ["len", TInt]], TInt, [
    if_(bin(">=", id("idx"), id("len")), [id("m")], [
        let_("p", TInt, call("json_at", id("ps"), id("idx"))),
        call("add_params_inner", call("map_set", id("m"), call("json_field_str", id("p"), lit("name")), lit(1)), id("ps"), bin("+", id("idx"), lit(1)), id("len")),
    ]),
]);

const FN_COLLECT_CAP_EXPR = fnDef("collect_cap_expr", [
    ["res", TScanRes], ["lifted", TStr], ["outer", TScopeInfo], ["inner", TInt], ["expr", TInt],
], TScanRes, [
    if_(bin("<", id("expr"), lit(0)), [id("res")], [
        let_("k", TStr, call("json_field_str", id("expr"), lit("kind"))),
        match_(
            id("k"),
            arm(litPat("ident"), blk(
                let_("nm", TStr, call("json_field_str", id("expr"), lit("name"))),
                if_(
                    bin("and", un("not", call("map_has", id("inner"), id("nm"))), call("map_has", acc(id("outer"), "vars"), id("nm"))),
                    [call("add_lambda_cap", id("res"), id("lifted"), id("nm"), id("outer"))],
                    [id("res")],
                ),
            )),
            arm(litPat("binop"), blk(
                let_("r1", TScanRes, call("collect_cap_expr", id("res"), id("lifted"), id("outer"), id("inner"), call("json_field", id("expr"), lit("left")))),
                call("collect_cap_expr", id("r1"), id("lifted"), id("outer"), id("inner"), call("json_field", id("expr"), lit("right"))),
            )),
            arm(litPat("unop"), call("collect_cap_expr", id("res"), id("lifted"), id("outer"), id("inner"), call("json_field", id("expr"), lit("operand")))),
            arm(litPat("let"), call("collect_cap_expr", id("res"), id("lifted"), id("outer"), id("inner"), call("json_field", id("expr"), lit("value")))),
            arm(litPat("block"), blk(
                let_("bd", TInt, call("json_field", id("expr"), lit("body"))),
                call("collect_cap_list", id("res"), id("lifted"), id("outer"), id("inner"), id("bd"), lit(0), call("json_len", id("bd"))),
            )),
            arm(litPat("if"), blk(
                let_("r1", TScanRes, call("collect_cap_expr", id("res"), id("lifted"), id("outer"), id("inner"), call("json_field", id("expr"), lit("condition")))),
                let_("th", TInt, call("json_field", id("expr"), lit("then"))),
                let_("r2", TScanRes, call("collect_cap_list", id("r1"), id("lifted"), id("outer"), id("inner"), id("th"), lit(0), call("json_len", id("th")))),
                if_(call("json_has", id("expr"), lit("else")), [
                    let_("el", TInt, call("json_field", id("expr"), lit("else"))),
                    call("collect_cap_list", id("r2"), id("lifted"), id("outer"), id("inner"), id("el"), lit(0), call("json_len", id("el"))),
                ], [id("r2")]),
            )),
            arm(litPat("call"), blk(
                let_("r1", TScanRes, call("collect_cap_expr", id("res"), id("lifted"), id("outer"), id("inner"), call("json_field", id("expr"), lit("fn")))),
                let_("args", TInt, call("json_field", id("expr"), lit("args"))),
                call("collect_cap_list", id("r1"), id("lifted"), id("outer"), id("inner"), id("args"), lit(0), call("json_len", id("args"))),
            )),
            arm(litPat("lambda"), blk(
                let_("ps", TInt, call("json_field", id("expr"), lit("params"))),
                let_("in2", TInt, call("add_params_inner", id("inner"), id("ps"), lit(0), call("json_len", id("ps")))),
                let_("bd", TInt, call("json_field", id("expr"), lit("body"))),
                call("collect_cap_list", id("res"), id("lifted"), id("outer"), id("in2"), id("bd"), lit(0), call("json_len", id("bd"))),
            )),
            arm(litPat("record_expr"), blk(
                let_("fs", TInt, call("json_field", id("expr"), lit("fields"))),
                call("collect_cap_fi", id("res"), id("lifted"), id("outer"), id("inner"), id("fs"), lit(0), call("json_len", id("fs"))),
            )),
            arm(litPat("enum_constructor"), blk(
                let_("fs", TInt, call("json_field", id("expr"), lit("fields"))),
                call("collect_cap_fi", id("res"), id("lifted"), id("outer"), id("inner"), id("fs"), lit(0), call("json_len", id("fs"))),
            )),
            arm(litPat("access"), call("collect_cap_expr", id("res"), id("lifted"), id("outer"), id("inner"), call("json_field", id("expr"), lit("target")))),
            arm(litPat("array"), blk(
                let_("els", TInt, call("json_field", id("expr"), lit("elements"))),
                call("collect_cap_list", id("res"), id("lifted"), id("outer"), id("inner"), id("els"), lit(0), call("json_len", id("els"))),
            )),
            arm(litPat("tuple_expr"), blk(
                let_("els", TInt, call("json_field", id("expr"), lit("elements"))),
                call("collect_cap_list", id("res"), id("lifted"), id("outer"), id("inner"), id("els"), lit(0), call("json_len", id("els"))),
            )),
            arm(litPat("match"), blk(
                let_("r1", TScanRes, call("collect_cap_expr", id("res"), id("lifted"), id("outer"), id("inner"), call("json_field", id("expr"), lit("target")))),
                let_("arms", TInt, call("json_field", id("expr"), lit("arms"))),
                call("collect_cap_arms", id("r1"), id("lifted"), id("outer"), id("inner"), id("arms"), lit(0), call("json_len", id("arms"))),
            )),
            arm(litPat("string_interp"), blk(
                let_("parts", TInt, call("json_field", id("expr"), lit("parts"))),
                call("collect_cap_list", id("res"), id("lifted"), id("outer"), id("inner"), id("parts"), lit(0), call("json_len", id("parts"))),
            )),
            arm(wildPat(), id("res")),
        ),
    ]),
]);

const FN_SCOPE_ADD_PARAMS = fnDef("scope_add_params", [["sc", TScopeInfo], ["ps", TInt], ["idx", TInt], ["len", TInt], ["fnRetMap", TInt]], TScopeInfo, [
    if_(bin(">=", id("idx"), id("len")), [id("sc")], [
        let_("p", TInt, call("json_at", id("ps"), id("idx"))),
        let_("pn", TStr, call("json_field_str", id("p"), lit("name"))),
        let_("pt", TInt, call("json_field", id("p"), lit("type"))),
        let_("scNext", TScopeInfo, recExpr("ScopeInfo", {
            vars: call("map_set", acc(id("sc"), "vars"), id("pn"), lit(1)),
            wasmTypes: call("map_set", acc(id("sc"), "wasmTypes"), id("pn"), call("type_to_wasm", id("pt"), id("fnRetMap"))),
            edictTypes: call("map_set", acc(id("sc"), "edictTypes"), id("pn"), if_(bin(">=", id("pt"), lit(0)), [call("type_to_edict", id("pt"), id("fnRetMap"))], [lit("")])),
            inTco: acc(id("sc"), "inTco"),
            cowMap: acc(id("sc"), "cowMap"),
            cowParamNames: acc(id("sc"), "cowParamNames"),
            cowLetSlot: acc(id("sc"), "cowLetSlot"),
            cowLetSrc: acc(id("sc"), "cowLetSrc"),
            cowCallVar: acc(id("sc"), "cowCallVar"),
        })),
        call("scope_add_params", id("scNext"), id("ps"), bin("+", id("idx"), lit(1)), id("len"), id("fnRetMap")),
    ]),
]);

const FN_SCAN_EXPR_LIST = fnDef("scan_expr_list", [
    ["res", TScanRes], ["arr", TInt], ["idx", TInt], ["len", TInt], ["caller", TStr], ["sc", TScopeInfo],
], TScanRes, [
    if_(
        bin("or", bin(">=", id("idx"), id("len")), bin("!=", acc(id("res"), "err"), lit(""))),
        [id("res")],
        [
            let_("e", TInt, call("json_at", id("arr"), id("idx"))),
            let_("r1", TScanRes, call("scan_expr", id("res"), id("e"), id("caller"), id("sc"))),
            let_("ek", TStr, call("json_field_str", id("e"), lit("kind"))),
            let_("scNext", TScopeInfo, if_(
                bin("==", id("ek"), lit("let")),
                [
                    let_("ln", TStr, call("json_field_str", id("e"), lit("name"))),
                    let_("lt", TInt, call("json_field", id("e"), lit("type"))),
                    let_("letEt", TStr, if_(
                        bin(">=", id("lt"), lit(0)),
                        [call("type_to_edict", id("lt"), acc(id("r1"), "fnRetMap"))],
                        [call("scan_expr_edict", call("json_field", id("e"), lit("value")), id("sc"), acc(id("r1"), "bmeta"), acc(id("r1"), "fnRetMap"))],
                    )),
                    let_("letW", TInt, if_(
                        bin(">=", id("lt"), lit(0)),
                        [call("type_to_wasm", id("lt"), acc(id("r1"), "fnRetMap"))],
                        [call("edict_to_wasm", id("letEt"))],
                    )),
                    recExpr("ScopeInfo", {
                        vars: call("map_set", acc(id("sc"), "vars"), id("ln"), lit(1)),
                        wasmTypes: call("map_set", acc(id("sc"), "wasmTypes"), id("ln"), id("letW")),
                        edictTypes: call("map_set", acc(id("sc"), "edictTypes"), id("ln"), id("letEt")),
                        inTco: acc(id("sc"), "inTco"),
                        cowMap: acc(id("sc"), "cowMap"),
                        cowParamNames: acc(id("sc"), "cowParamNames"),
                        cowLetSlot: acc(id("sc"), "cowLetSlot"),
                        cowLetSrc: acc(id("sc"), "cowLetSrc"),
                        cowCallVar: acc(id("sc"), "cowCallVar"),
                    }),
                ],
                [id("sc")],
            )),
            call("scan_expr_list", id("r1"), id("arr"), bin("+", id("idx"), lit(1)), id("len"), id("caller"), id("scNext")),
        ],
    ),
]);

const FN_SCAN_EXPR_LIST_SKIP = fnDef("scan_expr_list_skip", [
    ["res", TScanRes], ["arr", TInt], ["idx", TInt], ["len", TInt], ["skipIdx", TInt], ["caller", TStr], ["sc", TScopeInfo],
], TScanRes, [
    if_(
        bin("or", bin(">=", id("idx"), id("len")), bin("!=", acc(id("res"), "err"), lit(""))),
        [id("res")],
        [
            let_("e", TInt, call("json_at", id("arr"), id("idx"))),
            let_("r1", TScanRes, if_(
                bin("==", id("idx"), id("skipIdx")),
                [call("scan_id", id("res"), id("e"))],
                [call("scan_expr", id("res"), id("e"), id("caller"), id("sc"))],
            )),
            call("scan_expr_list_skip", id("r1"), id("arr"), bin("+", id("idx"), lit(1)), id("len"), id("skipIdx"), id("caller"), id("sc")),
        ],
    ),
]);

const FN_SCAN_FIELD_INITS = fnDef("scan_field_inits", [
    ["res", TScanRes], ["arr", TInt], ["idx", TInt], ["len", TInt], ["caller", TStr], ["sc", TScopeInfo],
], TScanRes, [
    if_(
        bin("or", bin(">=", id("idx"), id("len")), bin("!=", acc(id("res"), "err"), lit(""))),
        [id("res")],
        [
            let_("fi", TInt, call("json_at", id("arr"), id("idx"))),
            let_("r1", TScanRes, call("scan_expr", id("res"), call("json_field", id("fi"), lit("value")), id("caller"), id("sc"))),
            call("scan_field_inits", id("r1"), id("arr"), bin("+", id("idx"), lit(1)), id("len"), id("caller"), id("sc")),
        ],
    ),
]);

const FN_SCAN_BIND_PAT = fnDef("scan_bind_pat", [
    ["pat", TInt], ["tgtEt", TStr], ["sc", TScopeInfo],
], TScopeInfo, [
    let_("pk", TStr, call("json_field_str", id("pat"), lit("kind"))),
    if_(bin("==", id("pk"), lit("binding")), [
        let_("bn", TStr, call("json_field_str", id("pat"), lit("name"))),
        recExpr("ScopeInfo", {
            vars: call("map_set", acc(id("sc"), "vars"), id("bn"), lit(1)),
            wasmTypes: call("map_set", acc(id("sc"), "wasmTypes"), id("bn"), call("edict_to_wasm", id("tgtEt"))),
            edictTypes: call("map_set", acc(id("sc"), "edictTypes"), id("bn"), id("tgtEt")),
            inTco: acc(id("sc"), "inTco"),
            cowMap: acc(id("sc"), "cowMap"),
            cowParamNames: acc(id("sc"), "cowParamNames"),
            cowLetSlot: acc(id("sc"), "cowLetSlot"),
            cowLetSrc: acc(id("sc"), "cowLetSrc"),
            cowCallVar: acc(id("sc"), "cowCallVar"),
        }),
    ], [if_(bin("==", id("pk"), lit("constructor")), [
        let_("fs", TInt, call("json_field", id("pat"), lit("fields"))),
        if_(bin("==", call("json_len", id("fs")), lit(0)), [id("sc")], [
            let_("f0", TInt, call("json_at", id("fs"), lit(0))),
            if_(bin("!=", call("json_field_str", id("f0"), lit("kind")), lit("binding")), [id("sc")], [
                let_("vn", TStr, call("json_field_str", id("pat"), lit("name"))),
                let_("ft", TStr, if_(bin("and", bin("==", id("vn"), lit("Some")), call("string_startsWith", id("tgtEt"), lit("Option:"))), [
                    call("substring", id("tgtEt"), lit(7), call("string_length", id("tgtEt"))),
                ], [if_(bin("and", bin("==", id("vn"), lit("Ok")), call("string_startsWith", id("tgtEt"), lit("Result:"))), [
                    call("colon_part", id("tgtEt"), lit(1), lit(0), lit(0), lit(0), call("string_length", id("tgtEt"))),
                ], [if_(bin("and", bin("==", id("vn"), lit("Err")), call("string_startsWith", id("tgtEt"), lit("Result:"))), [
                    call("colon_part", id("tgtEt"), lit(2), lit(0), lit(0), lit(0), call("string_length", id("tgtEt"))),
                ], [lit("")])])])),
                let_("bn0", TStr, call("json_field_str", id("f0"), lit("name"))),
                recExpr("ScopeInfo", {
                    vars: call("map_set", acc(id("sc"), "vars"), id("bn0"), lit(1)),
                    wasmTypes: call("map_set", acc(id("sc"), "wasmTypes"), id("bn0"), call("edict_to_wasm", id("ft"))),
                    edictTypes: call("map_set", acc(id("sc"), "edictTypes"), id("bn0"), id("ft")),
                    inTco: acc(id("sc"), "inTco"),
                    cowMap: acc(id("sc"), "cowMap"),
                    cowParamNames: acc(id("sc"), "cowParamNames"),
                    cowLetSlot: acc(id("sc"), "cowLetSlot"),
                    cowLetSrc: acc(id("sc"), "cowLetSrc"),
                    cowCallVar: acc(id("sc"), "cowCallVar"),
                }),
            ]),
        ]),
    ], [id("sc")])]),
]);

const FN_SCAN_MATCH_ARMS = fnDef("scan_match_arms", [
    ["res", TScanRes], ["arr", TInt], ["idx", TInt], ["len", TInt], ["caller", TStr], ["sc", TScopeInfo], ["tgtN", TInt],
], TScanRes, [
    if_(
        bin("or", bin(">=", id("idx"), id("len")), bin("!=", acc(id("res"), "err"), lit(""))),
        [id("res")],
        [
            let_("a", TInt, call("json_at", id("arr"), id("idx"))),
            let_("r1", TScanRes, call("scan_id", id("res"), id("a"))),
            let_("pat", TInt, call("json_field", id("a"), lit("pattern"))),
            let_("pk", TStr, call("json_field_str", id("pat"), lit("kind"))),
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
            let_("armSc", TScopeInfo, if_(
                bin("or", bin("==", id("pk"), lit("binding")), bin("==", id("pk"), lit("constructor"))),
                [call("scan_bind_pat", id("pat"), call("scan_expr_edict", id("tgtN"), id("sc"), acc(id("r2"), "bmeta"), acc(id("r2"), "fnRetMap")), id("sc"))],
                [id("sc")],
            )),
            let_("body", TInt, call("json_field", id("a"), lit("body"))),
            let_("r3", TScanRes, call("scan_expr_list", id("r2"), id("body"), lit(0), call("json_len", id("body")), id("caller"), id("armSc"))),
            call("scan_match_arms", id("r3"), id("arr"), bin("+", id("idx"), lit(1)), id("len"), id("caller"), id("sc"), id("tgtN")),
        ],
    ),
]);

const FN_SCAN_IDS_LIST = fnDef("scan_ids_list", [
    ["res", TScanRes], ["arr", TInt], ["idx", TInt], ["len", TInt],
], TScanRes, [
    if_(
        bin("or", bin(">=", id("idx"), id("len")), bin("!=", acc(id("res"), "err"), lit(""))),
        [id("res")],
        [call("scan_ids_list", call("scan_id", id("res"), call("json_at", id("arr"), id("idx"))), id("arr"), bin("+", id("idx"), lit(1)), id("len"))],
    ),
]);

const FN_SCAN_EXPR_EDICT = fnDef("scan_expr_edict", [
    ["expr", TInt], ["sc", TScopeInfo], ["bmeta", TInt], ["fnRetMap", TInt],
], TStr, [
    if_(bin("<", id("expr"), lit(0)), [lit("")], [
        let_("k", TStr, call("json_field_str", id("expr"), lit("kind"))),
        match_(
            id("k"),
            arm(litPat("literal"), blk(
                if_(call("json_has", id("expr"), lit("type")), [
                    call("type_to_edict", call("json_field", id("expr"), lit("type")), id("fnRetMap")),
                ], [
                    let_("v", TInt, call("json_field", id("expr"), lit("value"))),
                    let_("vk", TStr, call("json_kind", id("v"))),
                    if_(bin("==", id("vk"), lit("string")), [lit("String")], [
                        if_(bin("==", id("vk"), lit("bool")), [lit("Bool")], [
                            if_(bin("and", bin("==", id("vk"), lit("number")), un("not", call("json_is_int", id("v")))), [lit("Float")], [lit("Int")]),
                        ]),
                    ]),
                ]),
            )),
            arm(litPat("ident"), blk(
                let_("nm", TStr, call("json_field_str", id("expr"), lit("name"))),
                if_(call("map_has", acc(id("sc"), "edictTypes"), id("nm")), [
                    call("map_get", acc(id("sc"), "edictTypes"), id("nm"), lit("")),
                ], [if_(call("map_has", id("fnRetMap"), id("nm")), [
                    call("map_get", id("fnRetMap"), id("nm"), lit("")),
                ], [lit("")])]),
            )),
            arm(litPat("call"), blk(
                let_("fnN", TInt, call("json_field", id("expr"), lit("fn"))),
                if_(bin("==", call("json_field_str", id("fnN"), lit("kind")), lit("ident")), [
                    let_("cn", TStr, call("json_field_str", id("fnN"), lit("name"))),
                    let_("args", TInt, call("json_field", id("expr"), lit("args"))),
                    let_("alen", TInt, call("json_len", id("args"))),
                    if_(bin("and", bin("==", id("cn"), lit("array_get")), bin(">=", id("alen"), lit(1))), [
                        call("arr_elem_edict", call("scan_expr_edict", call("json_at", id("args"), lit(0)), id("sc"), id("bmeta"), id("fnRetMap"))),
                    ], [if_(bin("and", bin("==", id("cn"), lit("array_reduce")), bin(">=", id("alen"), lit(2))), [
                        call("scan_expr_edict", call("json_at", id("args"), lit(1)), id("sc"), id("bmeta"), id("fnRetMap")),
                    ], [if_(call("map_has", id("fnRetMap"), id("cn")), [
                        call("map_get", id("fnRetMap"), id("cn"), lit("")),
                    ], [
                        let_("bs", TBuiltinSig, call("builtin_sig", id("bmeta"), id("cn"))),
                        if_(acc(id("bs"), "found"), [acc(id("bs"), "retEdict")], [lit("")]),
                    ])])]),
                ], [lit("")]),
            )),
            arm(litPat("access"), blk(
                let_("te", TStr, call("scan_expr_edict", call("json_field", id("expr"), lit("target")), id("sc"), id("bmeta"), id("fnRetMap"))),
                let_("fnm", TStr, call("json_field_str", id("expr"), lit("field"))),
                if_(call("string_startsWith", id("te"), lit("Tuple:")), [
                    let_("tidx", TInt, call("parse_uint", id("fnm"), lit(0), call("string_length", id("fnm")), lit(0))),
                    call("colon_part", id("te"), bin("+", id("tidx"), lit(1)), lit(0), lit(0), lit(0), call("string_length", id("te"))),
                ], [if_(bin("!=", id("te"), lit("")), [
                    call("map_get", id("fnRetMap"), bin("+", bin("+", id("te"), lit(".")), id("fnm")), lit("")),
                ], [lit("")])]),
            )),
            arm(litPat("binop"), blk(
                let_("op", TStr, call("json_field_str", id("expr"), lit("op"))),
                if_(bin("==", id("op"), lit("+")), [
                    let_("lt", TStr, call("scan_expr_edict", call("json_field", id("expr"), lit("left")), id("sc"), id("bmeta"), id("fnRetMap"))),
                    if_(bin("==", id("lt"), lit("String")), [lit("String")], [
                        let_("rt", TStr, call("scan_expr_edict", call("json_field", id("expr"), lit("right")), id("sc"), id("bmeta"), id("fnRetMap"))),
                        if_(bin("==", id("rt"), lit("String")), [lit("String")], [if_(bin("!=", id("lt"), lit("")), [id("lt")], [id("rt")])]),
                    ]),
                ], [lit("Int")]),
            )),
            arm(litPat("unop"), lit("Int")),
            arm(litPat("block"), blk(
                let_("bd", TInt, call("json_field", id("expr"), lit("body"))),
                let_("blen", TInt, call("json_len", id("bd"))),
                if_(bin(">", id("blen"), lit(0)), [call("scan_expr_edict", call("json_at", id("bd"), bin("-", id("blen"), lit(1))), id("sc"), id("bmeta"), id("fnRetMap"))], [lit("")]),
            )),
            arm(litPat("if"), blk(
                let_("th", TInt, call("json_field", id("expr"), lit("then"))),
                let_("tlen", TInt, call("json_len", id("th"))),
                if_(bin("and", call("json_has", id("expr"), lit("else")), bin(">", call("json_len", call("json_field", id("expr"), lit("else"))), lit(0))), [
                    let_("t1", TStr, if_(bin(">", id("tlen"), lit(0)), [call("scan_expr_edict", call("json_at", id("th"), bin("-", id("tlen"), lit(1))), id("sc"), id("bmeta"), id("fnRetMap"))], [lit("")])),
                    if_(bin("==", id("t1"), lit("String")), [lit("String")], [
                        let_("el", TInt, call("json_field", id("expr"), lit("else"))),
                        let_("t2", TStr, call("scan_expr_edict", call("json_at", id("el"), bin("-", call("json_len", id("el")), lit(1))), id("sc"), id("bmeta"), id("fnRetMap"))),
                        if_(bin("==", id("t2"), lit("String")), [lit("String")], [if_(bin("!=", id("t1"), lit("")), [id("t1")], [id("t2")])]),
                    ]),
                ], [
                    if_(bin(">", id("tlen"), lit(0)), [
                        let_("t0", TStr, call("scan_expr_edict", call("json_at", id("th"), bin("-", id("tlen"), lit(1))), id("sc"), id("bmeta"), id("fnRetMap"))),
                        if_(bin("==", id("t0"), lit("Void")), [lit("Void")], [lit("Option")]),
                    ], [lit("Void")]),
                ]),
            )),
            arm(litPat("match"), blk(
                let_("arms", TInt, call("json_field", id("expr"), lit("arms"))),
                if_(bin(">", call("json_len", id("arms")), lit(0)), [
                    let_("a0", TInt, call("json_at", id("arms"), lit(0))),
                    let_("b0", TInt, call("json_field", id("a0"), lit("body"))),
                    let_("b0l", TInt, call("json_len", id("b0"))),
                    if_(bin(">", id("b0l"), lit(0)), [
                        let_("armSc", TScopeInfo, call("scan_bind_pat", call("json_field", id("a0"), lit("pattern")), call("scan_expr_edict", call("json_field", id("expr"), lit("target")), id("sc"), id("bmeta"), id("fnRetMap")), id("sc"))),
                        call("scan_expr_edict", call("json_at", id("b0"), bin("-", id("b0l"), lit(1))), id("armSc"), id("bmeta"), id("fnRetMap")),
                    ], [lit("")]),
                ], [lit("")]),
            )),
            arm(litPat("string_interp"), lit("String")),
            arm(litPat("array"), blk(
                let_("els", TInt, call("json_field", id("expr"), lit("elements"))),
                if_(bin(">", call("json_len", id("els")), lit(0)), [
                    let_("e0", TStr, call("scan_expr_edict", call("json_at", id("els"), lit(0)), id("sc"), id("bmeta"), id("fnRetMap"))),
                    if_(bin("!=", id("e0"), lit("")), [bin("+", lit("Array:"), id("e0"))], [lit("Array")]),
                ], [lit("Array")]),
            )),
            arm(litPat("tuple_expr"), lit("Tuple")),
            arm(litPat("record_expr"), call("json_field_str", id("expr"), lit("name"))),
            arm(litPat("enum_constructor"), call("json_field_str", id("expr"), lit("enumName"))),
            arm(litPat("lambda"), lit("__fn")),
            arm(wildPat(), lit("")),
        ),
    ]),
]);

const FN_MIGHT_BE_STRING = fnDef("might_be_string", [
    ["expr", TInt], ["sc", TScopeInfo], ["bmeta", TInt], ["fnRetMap", TInt],
], TBool, [
    let_("et", TStr, call("scan_expr_edict", id("expr"), id("sc"), id("bmeta"), id("fnRetMap"))),
    bin("or", bin("==", id("et"), lit("String")), bin("==", id("et"), lit(""))),
]);

const FN_SCAN_TYPE_ARR64 = fnDef("scan_type_arr64", [["res", TScanRes], ["tNode", TInt]], TScanRes, [
    if_(bin("<", id("tNode"), lit(0)), [id("res")], [
        let_("k", TStr, call("json_field_str", id("tNode"), lit("kind"))),
        match_(
            id("k"),
            arm(litPat("basic"), if_(bin("==", call("json_field_str", id("tNode"), lit("name")), lit("Bytes")), [
                updateScan("res", { hasBytes: lit(true) }),
            ], [id("res")])),
            arm(litPat("array"), blk(
                let_("elT", TInt, call("json_field", id("tNode"), lit("element"))),
                let_("elW", TInt, call("type_to_wasm", id("elT"), acc(id("res"), "fnRetMap"))),
                let_("r1", TScanRes, if_(bin("==", id("elW"), lit(0x7C)), [
                    updateScan("res", { hasFloatArr: lit(true) }),
                ], [if_(bin("==", id("elW"), lit(0x7E)), [
                    updateScan("res", { hasInt64Arr: lit(true) }),
                ], [id("res")])])),
                call("scan_type_arr64", id("r1"), id("elT")),
            )),
            arm(litPat("option"), call("scan_type_arr64", id("res"), call("json_field", id("tNode"), lit("inner")))),
            arm(litPat("result"), blk(
                let_("r1", TScanRes, call("scan_type_arr64", id("res"), call("json_field", id("tNode"), lit("ok")))),
                call("scan_type_arr64", id("r1"), call("json_field", id("tNode"), lit("err"))),
            )),
            arm(litPat("refined"), call("scan_type_arr64", id("res"), call("json_field", id("tNode"), lit("base")))),
            arm(litPat("confidence"), call("scan_type_arr64", id("res"), call("json_field", id("tNode"), lit("base")))),
            arm(litPat("provenance"), call("scan_type_arr64", id("res"), call("json_field", id("tNode"), lit("base")))),
            arm(litPat("fresh"), call("scan_type_arr64", id("res"), call("json_field", id("tNode"), lit("base")))),
            arm(litPat("tuple"), blk(
                let_("els", TInt, call("json_field", id("tNode"), lit("elements"))),
                call("scan_type_list_arr64", id("res"), id("els"), lit(0), call("json_len", id("els"))),
            )),
            arm(litPat("fn_type"), blk(
                let_("ps", TInt, call("json_field", id("tNode"), lit("params"))),
                let_("r1", TScanRes, call("scan_type_list_arr64", id("res"), id("ps"), lit(0), call("json_len", id("ps")))),
                call("scan_type_arr64", id("r1"), call("json_field", id("tNode"), lit("returnType"))),
            )),
            arm(wildPat(), id("res")),
        ),
    ]),
]);

const FN_SCAN_TYPE_LIST_ARR64 = fnDef("scan_type_list_arr64", [
    ["res", TScanRes], ["arr", TInt], ["idx", TInt], ["len", TInt],
], TScanRes, [
    if_(bin(">=", id("idx"), id("len")), [id("res")], [
        let_("r1", TScanRes, call("scan_type_arr64", id("res"), call("json_at", id("arr"), id("idx")))),
        call("scan_type_list_arr64", id("r1"), id("arr"), bin("+", id("idx"), lit(1)), id("len")),
    ]),
]);

const FN_SCAN_NAMED_TYPES_ARR64 = fnDef("scan_named_types_arr64", [
    ["res", TScanRes], ["arr", TInt], ["idx", TInt], ["len", TInt],
], TScanRes, [
    if_(bin(">=", id("idx"), id("len")), [id("res")], [
        let_("item", TInt, call("json_at", id("arr"), id("idx"))),
        let_("r1", TScanRes, if_(call("json_has", id("item"), lit("type")), [
            call("scan_type_arr64", id("res"), call("json_field", id("item"), lit("type"))),
        ], [id("res")])),
        call("scan_named_types_arr64", id("r1"), id("arr"), bin("+", id("idx"), lit(1)), id("len")),
    ]),
]);

const FN_SCAN_EXPR_WASM_HINT = fnDef("scan_expr_wasm_hint", [
    ["expr", TInt], ["sc", TScopeInfo], ["fnRetMap", TInt], ["bmeta", TInt],
], TInt, [
    if_(bin("<", id("expr"), lit(0)), [lit(0x7F)], [
        let_("k", TStr, call("json_field_str", id("expr"), lit("kind"))),
        match_(
            id("k"),
            arm(litPat("literal"), blk(
                if_(call("json_has", id("expr"), lit("type")), [
                    call("type_to_wasm", call("json_field", id("expr"), lit("type")), id("fnRetMap")),
                ], [
                    let_("v", TInt, call("json_field", id("expr"), lit("value"))),
                    if_(bin("and", bin("==", call("json_kind", id("v")), lit("number")), un("not", call("json_is_int", id("v")))),
                        [lit(0x7C)], [lit(0x7F)]),
                ]),
            )),
            arm(litPat("ident"), blk(
                let_("nm", TStr, call("json_field_str", id("expr"), lit("name"))),
                if_(call("map_has", acc(id("sc"), "wasmTypes"), id("nm")), [
                    call("map_get", acc(id("sc"), "wasmTypes"), id("nm"), lit(0x7F)),
                ], [if_(call("map_has", id("fnRetMap"), id("nm")), [
                    let_("et", TStr, call("map_get", id("fnRetMap"), id("nm"), lit(""))),
                    call("edict_to_wasm", id("et")),
                ], [lit(0x7F)])]),
            )),
            arm(litPat("call"), blk(
                let_("fnN", TInt, call("json_field", id("expr"), lit("fn"))),
                if_(bin("==", call("json_field_str", id("fnN"), lit("kind")), lit("ident")), [
                    let_("cn", TStr, call("json_field_str", id("fnN"), lit("name"))),
                    if_(call("map_has", id("fnRetMap"), id("cn")), [
                        let_("et", TStr, call("map_get", id("fnRetMap"), id("cn"), lit(""))),
                        call("edict_to_wasm", id("et")),
                    ], [
                        let_("bs", TBuiltinSig, call("builtin_sig", id("bmeta"), id("cn"))),
                        if_(acc(id("bs"), "found"), [acc(id("bs"), "retWasm")], [lit(0x7F)]),
                    ]),
                ], [lit(0x7F)]),
            )),
            arm(litPat("unop"), call("scan_expr_wasm_hint", call("json_field", id("expr"), lit("operand")), id("sc"), id("fnRetMap"), id("bmeta"))),
            arm(litPat("binop"), blk(
                let_("lw", TInt, call("scan_expr_wasm_hint", call("json_field", id("expr"), lit("left")), id("sc"), id("fnRetMap"), id("bmeta"))),
                if_(bin("!=", id("lw"), lit(0x7F)), [id("lw")], [
                    call("scan_expr_wasm_hint", call("json_field", id("expr"), lit("right")), id("sc"), id("fnRetMap"), id("bmeta")),
                ]),
            )),
            arm(wildPat(), lit(0x7F)),
        ),
    ]),
]);

const FN_SCAN_ARR_ELS_HINT = fnDef("scan_arr_els_hint", [
    ["res", TScanRes], ["els", TInt], ["idx", TInt], ["len", TInt], ["sc", TScopeInfo],
], TScanRes, [
    if_(bin(">=", id("idx"), id("len")), [id("res")], [
        let_("hw", TInt, call("scan_expr_wasm_hint", call("json_at", id("els"), id("idx")), id("sc"), acc(id("res"), "fnRetMap"), acc(id("res"), "bmeta"))),
        let_("r1", TScanRes, if_(bin("==", id("hw"), lit(0x7C)), [
            updateScan("res", { hasFloatArr: lit(true) }),
        ], [if_(bin("==", id("hw"), lit(0x7E)), [
            updateScan("res", { hasInt64Arr: lit(true) }),
        ], [id("res")])])),
        call("scan_arr_els_hint", id("r1"), id("els"), bin("+", id("idx"), lit(1)), id("len"), id("sc")),
    ]),
]);

const FN_SCAN_ADD_ARR64_HOFS = fnDef("scan_add_arr64_hofs", [["res", TScanRes]], TScanRes, [
    let_("h0", TInt, acc(id("res"), "hofs")),
    let_("hF0", TInt, if_(acc(id("res"), "hasFloatArr"), [
        let_("a1", TInt, if_(call("map_has", id("h0"), lit("array_get")), [call("map_set", id("h0"), lit("array_get_f64"), lit(1))], [id("h0")])),
        let_("a2", TInt, if_(call("map_has", id("h0"), lit("array_push")), [call("map_set", call("map_set", id("a1"), lit("array_push_f64"), lit(1)), lit("__array_push_f64_cow"), lit(1))], [id("a1")])),
        let_("a3", TInt, if_(call("map_has", id("h0"), lit("array_set")), [call("map_set", call("map_set", id("a2"), lit("array_set_f64"), lit(1)), lit("__array_set_f64_cow"), lit(1))], [id("a2")])),
        let_("a4", TInt, if_(call("map_has", id("h0"), lit("array_pop")), [call("map_set", call("map_set", id("a3"), lit("array_pop_f64"), lit(1)), lit("__array_pop_f64_cow"), lit(1))], [id("a3")])),
        let_("a5", TInt, if_(call("map_has", id("h0"), lit("array_concat")), [call("map_set", id("a4"), lit("array_concat_f64"), lit(1))], [id("a4")])),
        let_("a6", TInt, if_(call("map_has", id("h0"), lit("array_slice")), [call("map_set", id("a5"), lit("array_slice_f64"), lit(1))], [id("a5")])),
        let_("a7", TInt, if_(call("map_has", id("h0"), lit("array_reverse")), [call("map_set", id("a6"), lit("array_reverse_f64"), lit(1))], [id("a6")])),
        let_("a8", TInt, if_(call("map_has", id("h0"), lit("array_contains")), [call("map_set", id("a7"), lit("array_contains_f64"), lit(1))], [id("a7")])),
        if_(bin("or", call("map_has", id("h0"), lit("array_sort")), call("map_has", id("h0"), lit("array_sortBy"))), [call("map_set", id("a8"), lit("array_sortBy_f64"), lit(1))], [id("a8")]),
    ], [id("h0")])),
    let_("hI0", TInt, if_(acc(id("res"), "hasInt64Arr"), [
        let_("b1", TInt, if_(call("map_has", id("h0"), lit("array_get")), [call("map_set", id("hF0"), lit("array_get_i64"), lit(1))], [id("hF0")])),
        let_("b2", TInt, if_(call("map_has", id("h0"), lit("array_push")), [call("map_set", call("map_set", id("b1"), lit("array_push_i64"), lit(1)), lit("__array_push_i64_cow"), lit(1))], [id("b1")])),
        let_("b3", TInt, if_(call("map_has", id("h0"), lit("array_set")), [call("map_set", call("map_set", id("b2"), lit("array_set_i64"), lit(1)), lit("__array_set_i64_cow"), lit(1))], [id("b2")])),
        let_("b4", TInt, if_(call("map_has", id("h0"), lit("array_pop")), [call("map_set", call("map_set", id("b3"), lit("array_pop_i64"), lit(1)), lit("__array_pop_i64_cow"), lit(1))], [id("b3")])),
        let_("b5", TInt, if_(call("map_has", id("h0"), lit("array_concat")), [call("map_set", id("b4"), lit("array_concat_i64"), lit(1))], [id("b4")])),
        let_("b6", TInt, if_(call("map_has", id("h0"), lit("array_slice")), [call("map_set", id("b5"), lit("array_slice_i64"), lit(1))], [id("b5")])),
        let_("b7", TInt, if_(call("map_has", id("h0"), lit("array_reverse")), [call("map_set", id("b6"), lit("array_reverse_i64"), lit(1))], [id("b6")])),
        let_("b8", TInt, if_(call("map_has", id("h0"), lit("array_contains")), [call("map_set", id("b7"), lit("array_contains_i64"), lit(1))], [id("b7")])),
        if_(bin("or", call("map_has", id("h0"), lit("array_sort")), call("map_has", id("h0"), lit("array_sortBy"))), [call("map_set", id("b8"), lit("array_sortBy_i64"), lit(1))], [id("b8")]),
    ], [id("hF0")])),
    let_("r1", TScanRes, updateScan("res", { hofs: id("hI0") })),
    let_("r2", TScanRes, if_(call("map_has", id("hI0"), lit("array_sortBy_f64")), [call("scan_add_ind_sig", id("r1"), lit("iff"), lit(0x7F))], [id("r1")])),
    if_(call("map_has", id("hI0"), lit("array_sortBy_i64")), [call("scan_add_ind_sig", id("r2"), lit("ill"), lit(0x7F))], [id("r2")]),
]);

// N-ary String Concatenation Flattening & Pass 1 Scanning Helpers
const FN_IS_STR_LIT = fnDef("is_str_lit", [["expr", TInt]], TBool, [
    if_(bin("<", id("expr"), lit(0)), [lit(false)], [
        bin("and",
            bin("==", call("json_field_str", id("expr"), lit("kind")), lit("literal")),
            bin("==", call("json_kind", call("json_field", id("expr"), lit("value"))), lit("string")),
        ),
    ]),
]);

const FN_CONCAT_PUSH_STR = fnDef("concat_push_str", [["cl", TConcatList], ["s", TStr]], TConcatList, [
    if_(bin("==", id("s"), lit("")), [id("cl")], [
        let_("cnt", TInt, acc(id("cl"), "count")),
        if_(bin("and", bin(">", id("cnt"), lit(0)), bin("==", call("map_get", acc(id("cl"), "kinds"), call("intToString", bin("-", id("cnt"), lit(1))), lit(1)), lit(0))), [
            let_("pkey", TStr, call("intToString", bin("-", id("cnt"), lit(1)))),
            let_("prev", TStr, call("map_get", acc(id("cl"), "strs"), id("pkey"), lit(""))),
            recExpr("ConcatList", {
                kinds: acc(id("cl"), "kinds"),
                strs: call("map_set", acc(id("cl"), "strs"), id("pkey"), bin("+", id("prev"), id("s"))),
                nodes: acc(id("cl"), "nodes"),
                count: id("cnt"),
            }),
        ], [
            let_("key", TStr, call("intToString", id("cnt"))),
            recExpr("ConcatList", {
                kinds: call("map_set", acc(id("cl"), "kinds"), id("key"), lit(0)),
                strs: call("map_set", acc(id("cl"), "strs"), id("key"), id("s")),
                nodes: acc(id("cl"), "nodes"),
                count: bin("+", id("cnt"), lit(1)),
            }),
        ]),
    ]),
]);

const FN_CONCAT_PUSH_NODE = fnDef("concat_push_node", [["cl", TConcatList], ["expr", TInt]], TConcatList, [
    let_("cnt", TInt, acc(id("cl"), "count")),
    let_("key", TStr, call("intToString", id("cnt"))),
    recExpr("ConcatList", {
        kinds: call("map_set", acc(id("cl"), "kinds"), id("key"), lit(1)),
        strs: acc(id("cl"), "strs"),
        nodes: call("map_set", acc(id("cl"), "nodes"), id("key"), id("expr")),
        count: bin("+", id("cnt"), lit(1)),
    }),
]);

const FN_FLATTEN_CONCAT = fnDef("flatten_concat", [["cl", TConcatList], ["expr", TInt]], TConcatList, [
    if_(bin("<", id("expr"), lit(0)), [id("cl")], [
        if_(call("is_str_lit", id("expr")), [
            call("concat_push_str", id("cl"), call("json_str", call("json_field", id("expr"), lit("value")))),
        ], [
            let_("k", TStr, call("json_field_str", id("expr"), lit("kind"))),
            if_(bin("and", bin("==", id("k"), lit("binop")), bin("==", call("json_field_str", id("expr"), lit("op")), lit("+"))), [
                let_("cl1", TConcatList, call("flatten_concat", id("cl"), call("json_field", id("expr"), lit("left")))),
                call("flatten_concat", id("cl1"), call("json_field", id("expr"), lit("right"))),
            ], [if_(bin("==", id("k"), lit("call")), [
                let_("fnN", TInt, call("json_field", id("expr"), lit("fn"))),
                let_("args", TInt, call("json_field", id("expr"), lit("args"))),
                if_(bin("and",
                    bin("==", call("json_field_str", id("fnN"), lit("kind")), lit("ident")),
                    bin("and", bin("==", call("json_field_str", id("fnN"), lit("name")), lit("string_concat")), bin("==", call("json_len", id("args")), lit(2))),
                ), [
                    let_("cl1", TConcatList, call("flatten_concat", id("cl"), call("json_at", id("args"), lit(0)))),
                    call("flatten_concat", id("cl1"), call("json_at", id("args"), lit(1))),
                ], [call("concat_push_node", id("cl"), id("expr"))]),
            ], [call("concat_push_node", id("cl"), id("expr"))])]),
        ]),
    ]),
]);

const FN_SCAN_CONCAT_IDS = fnDef("scan_concat_ids", [["res", TScanRes], ["expr", TInt], ["isRoot", TBool]], TScanRes, [
    if_(bin("or", bin("<", id("expr"), lit(0)), bin("!=", acc(id("res"), "err"), lit(""))), [id("res")], [
        if_(call("is_str_lit", id("expr")), [
            let_("r1", TScanRes, if_(id("isRoot"), [id("res")], [call("scan_id", id("res"), id("expr"))])),
            let_("tf", TInt, call("json_field", id("expr"), lit("type"))),
            let_("te", TStr, if_(bin(">=", id("tf"), lit(0)), [call("v3_val_type", id("tf"))], [lit("")])),
            if_(bin("!=", id("te"), lit("")), [updateScan("r1", { err: id("te") })], [id("r1")]),
        ], [
            let_("k", TStr, call("json_field_str", id("expr"), lit("kind"))),
            if_(bin("and", bin("==", id("k"), lit("binop")), bin("==", call("json_field_str", id("expr"), lit("op")), lit("+"))), [
                let_("r1", TScanRes, if_(id("isRoot"), [id("res")], [call("scan_id", id("res"), id("expr"))])),
                let_("r2", TScanRes, call("scan_concat_ids", id("r1"), call("json_field", id("expr"), lit("left")), lit(false))),
                call("scan_concat_ids", id("r2"), call("json_field", id("expr"), lit("right")), lit(false)),
            ], [if_(bin("==", id("k"), lit("call")), [
                let_("fnN", TInt, call("json_field", id("expr"), lit("fn"))),
                let_("args", TInt, call("json_field", id("expr"), lit("args"))),
                if_(bin("and",
                    bin("==", call("json_field_str", id("fnN"), lit("kind")), lit("ident")),
                    bin("and", bin("==", call("json_field_str", id("fnN"), lit("name")), lit("string_concat")), bin("==", call("json_len", id("args")), lit(2))),
                ), [
                    let_("r1", TScanRes, if_(id("isRoot"), [id("res")], [call("scan_id", call("scan_id", id("res"), id("expr")), id("fnN"))])),
                    let_("r2", TScanRes, call("scan_concat_ids", id("r1"), call("json_at", id("args"), lit(0)), lit(false))),
                    call("scan_concat_ids", id("r2"), call("json_at", id("args"), lit(1)), lit(false)),
                ], [id("res")]),
            ], [id("res")])]),
        ]),
    ]),
]);

const FN_SCAN_CONCAT_PARTS = fnDef("scan_concat_parts", [
    ["res", TScanRes], ["cl", TConcatList], ["idx", TInt], ["len", TInt], ["caller", TStr], ["sc", TScopeInfo],
], TScanRes, [
    if_(bin("or", bin(">=", id("idx"), id("len")), bin("!=", acc(id("res"), "err"), lit(""))), [id("res")], [
        let_("key", TStr, call("intToString", id("idx"))),
        let_("r1", TScanRes, if_(bin("==", call("map_get", acc(id("cl"), "kinds"), id("key"), lit(1)), lit(0)), [
            call("scan_intern", id("res"), call("map_get", acc(id("cl"), "strs"), id("key"), lit(""))),
        ], [
            call("scan_expr", id("res"), call("map_get", acc(id("cl"), "nodes"), id("key"), lit(-1)), id("caller"), id("sc")),
        ])),
        call("scan_concat_parts", id("r1"), id("cl"), bin("+", id("idx"), lit(1)), id("len"), id("caller"), id("sc")),
    ]),
]);

const FN_SCAN_CONCAT_CHAIN = fnDef("scan_concat_chain", [
    ["res", TScanRes], ["expr", TInt], ["caller", TStr], ["sc", TScopeInfo],
], TScanRes, [
    let_("r1", TScanRes, call("scan_concat_ids", id("res"), id("expr"), lit(true))),
    if_(bin("!=", acc(id("r1"), "err"), lit("")), [id("r1")], [
        let_("cl0", TConcatList, recExpr("ConcatList", { kinds: call("map_new"), strs: call("map_new"), nodes: call("map_new"), count: lit(0) })),
        let_("cl", TConcatList, call("flatten_concat", id("cl0"), id("expr"))),
        let_("cnt", TInt, acc(id("cl"), "count")),
        if_(bin("==", id("cnt"), lit(0)), [
            call("scan_intern", id("r1"), lit("")),
        ], [if_(bin("==", id("cnt"), lit(2)), [
            call("scan_concat_parts", call("scan_add_builtin", id("r1"), lit("string_concat")), id("cl"), lit(0), lit(2), id("caller"), id("sc")),
        ], [
            call("scan_concat_parts", id("r1"), id("cl"), lit(0), id("cnt"), id("caller"), id("sc")),
        ])]),
    ]),
]);

const FN_SCAN_COW_SLOT_SEQ = fnDef("scan_cow_slot_seq", [
    ["res", TScanRes], ["arr", TInt], ["idx", TInt], ["len", TInt], ["activeVar", TStr], ["caller", TStr], ["sc", TScopeInfo],
], TScanRes, [
    if_(bin("or", bin(">=", id("idx"), id("len")), bin("!=", acc(id("res"), "err"), lit(""))), [id("res")], [
        let_("e", TInt, call("json_at", id("arr"), id("idx"))),
        let_("isLast", TBool, bin("==", bin("+", id("idx"), lit(1)), id("len"))),
        if_(id("isLast"), [
            call("scan_cow_slot_expr", id("res"), id("e"), id("activeVar"), id("caller"), id("sc")),
        ], [
            let_("r1", TScanRes, call("scan_expr", id("res"), id("e"), id("caller"), id("sc"))),
            let_("ek", TStr, call("json_field_str", id("e"), lit("kind"))),
            let_("scNext", TScopeInfo, if_(bin("==", id("ek"), lit("let")), [
                let_("ln", TStr, call("json_field_str", id("e"), lit("name"))),
                let_("lt", TInt, call("json_field", id("e"), lit("type"))),
                let_("letEt", TStr, if_(
                    bin(">=", id("lt"), lit(0)),
                    [call("type_to_edict", id("lt"), acc(id("r1"), "fnRetMap"))],
                    [call("scan_expr_edict", call("json_field", id("e"), lit("value")), id("sc"), acc(id("r1"), "bmeta"), acc(id("r1"), "fnRetMap"))],
                )),
                let_("letW", TInt, if_(
                    bin(">=", id("lt"), lit(0)),
                    [call("type_to_wasm", id("lt"), acc(id("r1"), "fnRetMap"))],
                    [call("edict_to_wasm", id("letEt"))],
                )),
                recExpr("ScopeInfo", {
                    vars: call("map_set", acc(id("sc"), "vars"), id("ln"), lit(1)),
                    wasmTypes: call("map_set", acc(id("sc"), "wasmTypes"), id("ln"), id("letW")),
                    edictTypes: call("map_set", acc(id("sc"), "edictTypes"), id("ln"), id("letEt")),
                    inTco: acc(id("sc"), "inTco"),
                    cowMap: acc(id("sc"), "cowMap"),
                    cowParamNames: acc(id("sc"), "cowParamNames"),
                    cowLetSlot: acc(id("sc"), "cowLetSlot"),
                    cowLetSrc: acc(id("sc"), "cowLetSrc"),
                    cowCallVar: acc(id("sc"), "cowCallVar"),
                }),
            ], [id("sc")])),
            call("scan_cow_slot_seq", id("r1"), id("arr"), bin("+", id("idx"), lit(1)), id("len"), id("activeVar"), id("caller"), id("scNext")),
        ]),
    ]),
]);

const FN_SCAN_COW_SLOT_ARMS = fnDef("scan_cow_slot_arms", [
    ["res", TScanRes], ["arr", TInt], ["idx", TInt], ["len", TInt], ["activeVar", TStr], ["caller", TStr], ["sc", TScopeInfo], ["tgtN", TInt],
], TScanRes, [
    if_(bin("or", bin(">=", id("idx"), id("len")), bin("!=", acc(id("res"), "err"), lit(""))), [id("res")], [
        let_("a", TInt, call("json_at", id("arr"), id("idx"))),
        let_("r1", TScanRes, call("scan_id", id("res"), id("a"))),
        let_("pat", TInt, call("json_field", id("a"), lit("pattern"))),
        let_("pk", TStr, call("json_field_str", id("pat"), lit("kind"))),
        let_("r2", TScanRes, if_(bin("==", id("pk"), lit("literal_pattern")), [
            let_("pv", TInt, call("json_field", id("pat"), lit("value"))),
            if_(bin("==", call("json_kind", id("pv")), lit("string")), [call("scan_intern", id("r1"), call("json_str", id("pv")))], [id("r1")]),
        ], [id("r1")])),
        let_("armSc", TScopeInfo, if_(
            bin("or", bin("==", id("pk"), lit("binding")), bin("==", id("pk"), lit("constructor"))),
            [call("scan_bind_pat", id("pat"), call("scan_expr_edict", id("tgtN"), id("sc"), acc(id("r2"), "bmeta"), acc(id("r2"), "fnRetMap")), id("sc"))],
            [id("sc")],
        )),
        let_("body", TInt, call("json_field", id("a"), lit("body"))),
        let_("r3", TScanRes, call("scan_cow_slot_seq", id("r2"), id("body"), lit(0), call("json_len", id("body")), id("activeVar"), id("caller"), id("armSc"))),
        call("scan_cow_slot_arms", id("r3"), id("arr"), bin("+", id("idx"), lit(1)), id("len"), id("activeVar"), id("caller"), id("sc"), id("tgtN")),
    ]),
]);

const FN_SCAN_COW_SLOT_EXPR = fnDef("scan_cow_slot_expr", [
    ["res", TScanRes], ["a", TInt], ["activeVar", TStr], ["caller", TStr], ["sc", TScopeInfo],
], TScanRes, [
    if_(bin("or", bin("<", id("a"), lit(0)), bin("!=", acc(id("res"), "err"), lit(""))), [id("res")], [
        let_("roM", TInt, acc(id("res"), "cowRoMap")),
        let_("defN", TInt, acc(id("res"), "defNames")),
        if_(call("cow_is_consuming", id("a"), id("activeVar"), lit(true), id("roM"), id("defN")), [
            let_("rCow", TScanRes, updateScan("res", { hofs: call("map_set", acc(id("res"), "hofs"), lit("__string_concat_cow"), lit(1)) })),
            let_("rId", TScanRes, call("scan_id", id("rCow"), id("a"))),
            if_(bin("==", call("json_field_str", id("a"), lit("kind")), lit("call")), [
                let_("rFn", TScanRes, call("scan_id", id("rId"), call("json_field", id("a"), lit("fn")))),
                let_("cargs", TInt, call("json_field", id("a"), lit("args"))),
                let_("rL", TScanRes, call("scan_expr", id("rFn"), call("json_at", id("cargs"), lit(0)), id("caller"), id("sc"))),
                call("scan_expr", id("rL"), call("json_at", id("cargs"), lit(1)), id("caller"), id("sc")),
            ], [
                let_("rL", TScanRes, call("scan_expr", id("rId"), call("json_field", id("a"), lit("left")), id("caller"), id("sc"))),
                call("scan_expr", id("rL"), call("json_field", id("a"), lit("right")), id("caller"), id("sc")),
            ]),
        ], [
            let_("k", TStr, call("json_field_str", id("a"), lit("kind"))),
            if_(bin("and", bin("==", id("k"), lit("if")), bin("and", call("json_has", id("a"), lit("else")), bin(">", call("json_len", call("json_field", id("a"), lit("else"))), lit(0)))), [
                let_("r0", TScanRes, call("scan_id", id("res"), id("a"))),
                let_("r1", TScanRes, call("scan_expr", id("r0"), call("json_field", id("a"), lit("condition")), id("caller"), id("sc"))),
                let_("th", TInt, call("json_field", id("a"), lit("then"))),
                let_("r2", TScanRes, call("scan_cow_slot_seq", id("r1"), id("th"), lit(0), call("json_len", id("th")), id("activeVar"), id("caller"), id("sc"))),
                let_("el", TInt, call("json_field", id("a"), lit("else"))),
                call("scan_cow_slot_seq", id("r2"), id("el"), lit(0), call("json_len", id("el")), id("activeVar"), id("caller"), id("sc")),
            ], [if_(bin("==", id("k"), lit("match")), [
                let_("r0", TScanRes, call("scan_id", id("res"), id("a"))),
                let_("tgtN", TInt, call("json_field", id("a"), lit("target"))),
                let_("r1", TScanRes, call("scan_expr", id("r0"), id("tgtN"), id("caller"), id("sc"))),
                let_("arms", TInt, call("json_field", id("a"), lit("arms"))),
                call("scan_cow_slot_arms", id("r1"), id("arms"), lit(0), call("json_len", id("arms")), id("activeVar"), id("caller"), id("sc"), id("tgtN")),
            ], [if_(bin("==", id("k"), lit("block")), [
                let_("r0", TScanRes, call("scan_id", id("res"), id("a"))),
                let_("bd", TInt, call("json_field", id("a"), lit("body"))),
                call("scan_cow_slot_seq", id("r0"), id("bd"), lit(0), call("json_len", id("bd")), id("activeVar"), id("caller"), id("sc")),
            ], [
                call("scan_expr", id("res"), id("a"), id("caller"), id("sc")),
            ])])]),
        ]),
    ]),
]);

const FN_SCAN_TCO_CALL_ARGS = fnDef("scan_tco_call_args", [
    ["res", TScanRes], ["callNode", TInt], ["args", TInt], ["idx", TInt], ["len", TInt], ["caller", TStr], ["sc", TScopeInfo],
], TScanRes, [
    if_(bin("or", bin(">=", id("idx"), id("len")), bin("!=", acc(id("res"), "err"), lit(""))), [id("res")], [
        let_("a", TInt, call("json_at", id("args"), id("idx"))),
        let_("idxS", TStr, call("intToString", id("idx"))),
        let_("pname", TStr, call("map_get", acc(id("sc"), "cowParamNames"), id("idxS"), lit(""))),
        let_("isStrCowSlot", TBool, bin("and",
            un("not", acc(id("res"), "strConcatShadowed")),
            bin("and",
                un("not", call("map_has", acc(id("sc"), "vars"), lit("string_concat"))),
                bin("and",
                    bin("!=", id("pname"), lit("")),
                    bin("and",
                        call("map_has", acc(id("sc"), "cowMap"), id("pname")),
                        bin("==", call("map_get", acc(id("sc"), "edictTypes"), id("pname"), lit("")), lit("String")),
                    ),
                ),
            ),
        )),
        let_("r1", TScanRes, if_(id("isStrCowSlot"), [
            let_("ckey", TStr, bin("+", bin("+", call("intToString", id("callNode")), lit("#")), id("idxS"))),
            let_("activeVar", TStr, call("map_get", acc(id("sc"), "cowCallVar"), id("ckey"), id("pname"))),
            call("scan_cow_slot_expr", id("res"), id("a"), id("activeVar"), id("caller"), id("sc")),
        ], [
            call("scan_expr", id("res"), id("a"), id("caller"), id("sc")),
        ])),
        call("scan_tco_call_args", id("r1"), id("callNode"), id("args"), bin("+", id("idx"), lit(1)), id("len"), id("caller"), id("sc")),
    ]),
]);

const FN_SCAN_EXPR = fnDef("scan_expr", [
    ["res", TScanRes], ["expr", TInt], ["caller", TStr], ["sc", TScopeInfo],
], TScanRes, [
    if_(
        bin("or", bin("<", id("expr"), lit(0)), bin("!=", acc(id("res"), "err"), lit(""))),
        [id("res")],
        [
            let_("k", TStr, call("json_field_str", id("expr"), lit("kind"))),
            if_(bin("==", id("k"), lit("")), [
                if_(bin("!=", call("json_kind", id("expr")), lit("object")),
                    [updateScan("res", { err: lit("{\"error\":\"invalid_field_type\",\"expectedFormat\":\"object\"}") })],
                    [updateScan("res", { err: bin("+", bin("+", lit("{\"error\":\"unknown_node_kind\",\"nodeId\":\""), call("v3_json_id", id("expr"))), lit("\",\"received\":\"\"}")) })]),
            ], [
            let_("r0", TScanRes, call("scan_id", id("res"), id("expr"))),
            match_(
                id("k"),
                arm(litPat("ident"), blk(
                    let_("nm", TStr, call("json_field_str", id("expr"), lit("name"))),
                    if_(
                        un("not", call("map_has", acc(id("sc"), "vars"), id("nm"))),
                        [
                            let_("rFc", TScanRes, updateScan("r0", { firstClassFns: call("map_set", acc(id("r0"), "firstClassFns"), id("nm"), lit(1)) })),
                            call("scan_add_edge", id("rFc"), id("caller"), id("nm")),
                        ],
                        [id("r0")],
                    ),
                )),
                arm(litPat("literal"), blk(
                    let_("tf", TInt, call("json_field", id("expr"), lit("type"))),
                    let_("te", TStr, if_(bin(">=", id("tf"), lit(0)), [call("v3_val_type", id("tf"))], [lit("")])),
                    if_(bin("!=", id("te"), lit("")), [updateScan("r0", { err: id("te") })], [
                        let_("v", TInt, call("json_field", id("expr"), lit("value"))),
                        if_(
                            bin("==", call("json_kind", id("v")), lit("string")),
                            [call("scan_intern", id("r0"), call("json_str", id("v")))],
                            [id("r0")],
                        ),
                    ]),
                )),
                arm(litPat("call"), blk(
                    let_("fnNode", TInt, call("json_field", id("expr"), lit("fn"))),
                    let_("fnKind", TStr, call("json_field_str", id("fnNode"), lit("kind"))),
                    let_("fnName", TStr, call("json_field_str", id("fnNode"), lit("name"))),
                    let_("r1", TScanRes, if_(
                        bin("==", id("fnKind"), lit("ident")),
                        [
                            let_("r1i", TScanRes, call("scan_id", id("r0"), id("fnNode"))),
                            if_(un("not", call("map_has", acc(id("sc"), "vars"), id("fnName"))),
                                [call("scan_add_edge", id("r1i"), id("caller"), id("fnName"))],
                                [id("r1i")]),
                        ],
                        [call("scan_expr", id("r0"), id("fnNode"), id("caller"), id("sc"))],
                    )),
                    let_("args", TInt, call("json_field", id("expr"), lit("args"))),
                    let_("alen", TInt, call("json_len", id("args"))),
                    let_("isStrConcatCall", TBool, bin("and",
                        bin("==", id("fnKind"), lit("ident")),
                        bin("and",
                            bin("==", id("fnName"), lit("string_concat")),
                            bin("and",
                                bin("==", id("alen"), lit(2)),
                                bin("and", un("not", acc(id("r1"), "strConcatShadowed")), un("not", call("map_has", acc(id("sc"), "vars"), lit("string_concat")))),
                            ),
                        ),
                    )),
                    if_(
                        id("isStrConcatCall"),
                        [call("scan_concat_chain", id("r1"), id("expr"), id("caller"), id("sc"))],
                        [
                    let_("nfaFn", TStr, if_(bin("==", id("fnKind"), lit("ident")), [call("regex_nfa_name", id("fnName"))], [lit("")])),
                    let_("patIdx", TInt, if_(bin("!=", id("nfaFn"), lit("")), [if_(bin("==", id("fnName"), lit("regexReplace")), [lit(1)], [lit(0)])], [lit(-1)])),
                    let_("patNode", TInt, if_(bin("and", bin(">=", id("patIdx"), lit(0)), bin("<", id("patIdx"), id("alen"))), [call("json_at", id("args"), id("patIdx"))], [lit(-1)])),
                    let_("isStaticRegex", TBool, bin("and",
                        bin(">=", id("patNode"), lit(0)),
                        bin("and",
                            un("not", call("map_has", acc(id("sc"), "vars"), id("fnName"))),
                            bin("and",
                                un("not", call("map_has", acc(id("r1"), "defNames"), id("fnName"))),
                                bin("and",
                                    bin("==", call("json_field_str", id("patNode"), lit("kind")), lit("literal")),
                                    bin("==", call("json_kind", call("json_field", id("patNode"), lit("value"))), lit("string")),
                                ),
                            ),
                        ),
                    )),
                    if_(
                        id("isStaticRegex"),
                        [
                            let_("pat", TStr, call("json_field_str", id("patNode"), lit("value"))),
                            let_("nfaKey", TStr, bin("+", lit("\0nfa:"), id("pat"))),
                            let_("alreadyInterned", TBool, call("map_has", acc(acc(id("r1"), "strTable"), "offsets"), id("nfaKey"))),
                            let_("rb", TInt, if_(
                                id("alreadyInterned"),
                                [call("bytes_new")],
                                [if_(
                                    bin("and", bin(">=", acc(id("r1"), "staticNfas"), lit(0)), call("json_has", acc(id("r1"), "staticNfas"), id("pat"))),
                                    [
                                        let_("b64", TStr, call("json_field_str", acc(id("r1"), "staticNfas"), id("pat"))),
                                        if_(bin("!=", id("b64"), lit("")), [call("bytes_from_base64", id("b64"))], [call("bytes_new")]),
                                    ],
                                    [
                                        let_("rawNfa", TBytes, call("__edict_regex_precompile_static", id("pat"))),
                                        let_("rawLen", TInt, call("bytes_length", id("rawNfa"))),
                                        if_(bin(">", id("rawLen"), lit(0)), [call("copy_wasm_bytes_to_rope", id("rawNfa"), lit(0), id("rawLen"), call("bytes_new"))], [call("bytes_new")]),
                                    ],
                                )],
                            )),
                            let_("rlen", TInt, call("bytes_len", id("rb"))),
                            let_("stNext", TStrTable, if_(
                                bin(">", id("rlen"), lit(0)),
                                [call("str_intern_raw", acc(id("r1"), "strTable"), id("nfaKey"), id("rb"))],
                                [acc(id("r1"), "strTable")],
                            )),
                            let_("nfaFeat", TInt, if_(
                                bin(">=", id("rlen"), lit(40)),
                                [bin("/", call("bit_and", call("bytes_get", id("rb"), lit(39)), lit(112)), lit(16))],
                                [lit(0)],
                            )),
                            let_("hNext", TInt, call("map_set", call("map_set", acc(id("r1"), "hofs"), lit("__regex_exec_compiled"), lit(1)), id("nfaFn"), lit(1))),
                            let_("rSr", TScanRes, updateScan("r1", {
                                strTable: id("stNext"),
                                hofs: id("hNext"),
                                regexFeatMask: call("bit_or", acc(id("r1"), "regexFeatMask"), id("nfaFeat")),
                            })),
                            call("scan_expr_list_skip", id("rSr"), id("args"), lit(0), id("alen"), id("patIdx"), id("caller"), id("sc")),
                        ],
                        [
                            let_("isProvenSafeRead", TBool, bin("and",
                                bin(">=", acc(id("r1"), "provenSafe"), lit(0)),
                                bin("and",
                                    bin("==", id("fnKind"), lit("ident")),
                                    bin("and",
                                        bin("==", id("alen"), lit(2)),
                                        bin("and",
                                            un("not", call("map_has", acc(id("sc"), "vars"), id("fnName"))),
                                            bin("and",
                                                call("is_proven_safe_op", id("fnName")),
                                                call("json_has", acc(id("r1"), "provenSafe"), call("json_field_str", id("expr"), lit("id"))),
                                            ),
                                        ),
                                    ),
                                ),
                            )),
                            if_(
                                id("isProvenSafeRead"),
                                [call("scan_expr_list", id("r1"), id("args"), lit(0), id("alen"), id("caller"), id("sc"))],
                                [
                            let_("isInlineBuiltin", TBool, bin("and",
                                bin("==", id("fnKind"), lit("ident")),
                                bin("and",
                                    un("not", call("map_has", acc(id("sc"), "vars"), id("fnName"))),
                                    bin("or",
                                        bin("and", bin("==", id("alen"), lit(1)), bin("or",
                                            bin("==", id("fnName"), lit("intToFloat")),
                                            bin("or", bin("==", id("fnName"), lit("sqrt")), bin("or",
                                                bin("==", id("fnName"), lit("array_length")),
                                                bin("or",
                                                    bin("==", id("fnName"), lit("string_byte_length")),
                                                    bin("and", acc(id("sc"), "inTco"), bin("==", id("fnName"), lit("floatToInt"))),
                                                ),
                                            )),
                                        )),
                                        bin("and", acc(id("sc"), "inTco"), bin("and", bin("==", id("alen"), lit(2)), bin("==", id("fnName"), lit("array_get")))),
                                    ),
                                ),
                            )),
                            if_(
                                id("isInlineBuiltin"),
                                [call("scan_expr_list", id("r1"), id("args"), lit(0), id("alen"), id("caller"), id("sc"))],
                                [
                            let_("isFloatPowCall", TBool, bin("and",
                                bin("==", id("fnKind"), lit("ident")),
                                bin("and",
                                    bin("==", id("fnName"), lit("float_pow")),
                                    bin("and",
                                        bin("==", id("alen"), lit(2)),
                                        un("not", call("map_has", acc(id("sc"), "vars"), lit("float_pow"))),
                                    ),
                                ),
                            )),
                            let_("fpA0", TInt, if_(id("isFloatPowCall"), [call("json_at", id("args"), lit(0))], [lit(-1)])),
                            let_("fpA1", TInt, if_(id("isFloatPowCall"), [call("json_at", id("args"), lit(1))], [lit(-1)])),
                            let_("fpV0", TInt, if_(bin("and", id("isFloatPowCall"), bin("==", call("json_field_str", id("fpA0"), lit("kind")), lit("literal"))), [call("json_field", id("fpA0"), lit("value"))], [lit(-1)])),
                            let_("fpV1", TInt, if_(bin("and", id("isFloatPowCall"), bin("==", call("json_field_str", id("fpA1"), lit("kind")), lit("literal"))), [call("json_field", id("fpA1"), lit("value"))], [lit(-1)])),
                            let_("fpHasB0", TBool, bin("and", bin(">=", id("fpV0"), lit(0)), bin("==", call("json_kind", id("fpV0")), lit("number")))),
                            let_("fpHasB1", TBool, bin("and", bin(">=", id("fpV1"), lit(0)), bin("==", call("json_kind", id("fpV1")), lit("number")))),
                            let_("fpBase", TFloat, if_(id("fpHasB0"), [call("json_float", id("fpV0"))], [lit(0.0)])),
                            let_("fpExpLit", TFloat, if_(id("fpHasB1"), [call("json_float", id("fpV1"))], [lit(0.0)])),
                            let_("fpFinB0", TBool, bin("and", id("fpHasB0"), bin("==", bin("-", id("fpBase"), id("fpBase")), lit(0.0)))),
                            let_("fpFinB1", TBool, bin("and", id("fpHasB1"), bin("==", bin("-", id("fpExpLit"), id("fpExpLit")), lit(0.0)))),
                            let_("fpFoldVal", TFloat, if_(bin("and", id("fpFinB0"), id("fpFinB1")), [call("float_pow", id("fpBase"), id("fpExpLit"))], [lit(0.0)])),
                            let_("isBothLitFloatPow", TBool, bin("and", bin("and", id("fpFinB0"), id("fpFinB1")), bin("==", bin("-", id("fpFoldVal"), id("fpFoldVal")), lit(0.0)))),
                            let_("isConstPosBasePow", TBool, bin("and", id("fpFinB0"), bin(">", id("fpBase"), lit(0.0)))),
                            if_(
                                id("isBothLitFloatPow"),
                                [id("r1")],
                                [if_(
                                    id("isConstPosBasePow"),
                                    [
                                        let_("rFpExp", TScanRes, call("scan_add_builtin", id("r1"), lit("float_exp"))),
                                        call("scan_expr", id("rFpExp"), id("fpA1"), id("caller"), id("sc")),
                                    ],
                                    [
                            let_("r2", TScanRes, if_(
                                bin("==", id("fnKind"), lit("ident")),
                                [
                                    let_("ra0", TScanRes, if_(
                                        un("not", call("map_has", acc(id("sc"), "vars"), id("fnName"))),
                                        [call("scan_add_builtin", id("r1"), id("fnName"))],
                                        [id("r1")],
                                    )),
                                    let_("ra", TScanRes, if_(
                                        bin("and", bin("==", id("fnName"), lit("__edict_regex_precompile_static")), un("not", call("map_has", acc(id("sc"), "vars"), id("fnName")))),
                                        [updateScan("ra0", {
                                            hofs: call("map_set", call("map_set", acc(id("ra0"), "hofs"), lit("__regex_compile"), lit(1)), lit("__regex_precompile_static"), lit(1)),
                                        })],
                                        [id("ra0")],
                                    )),
                                    let_("rb", TScanRes, call("scan_add_edge", id("ra"), id("caller"), id("fnName"))),
                                    // Infer untyped external import arity if called
                                    let_("rc", TScanRes, if_(
                                        bin("and",
                                            call("map_has", acc(id("rb"), "extImps"), id("fnName")),
                                            un("not", call("map_has", acc(id("rb"), "extImpParams"), id("fnName"))),
                                        ),
                                        [updateScan("rb", {
                                            extImpParams: call("map_set", acc(id("rb"), "extImpParams"), id("fnName"), call("repeat_i", id("alen"), lit(""))),
                                            extImpRetW: call("map_set", acc(id("rb"), "extImpRetW"), id("fnName"), lit(0x7F)),
                                            extImpRetE: call("map_set", acc(id("rb"), "extImpRetE"), id("fnName"), lit("Int")),
                                        })],
                                        [id("rb")],
                                    )),
                                    // If local variable or non-direct fn -> record indirect call signature
                                    let_("rd", TScanRes, if_(
                                        call("map_has", acc(id("sc"), "vars"), id("fnName")),
                                        [call("scan_add_ind_sig", id("rc"), bin("+", lit("i"), call("repeat_i", id("alen"), lit(""))), lit(0x7F))],
                                        [id("rc")],
                                    )),
                                    if_(
                                        bin("or", bin("==", id("fnName"), lit("print")), bin("or", bin("==", id("fnName"), lit("println")), bin("==", id("fnName"), lit("toString")))),
                                        [
                                            let_("rp1", TScanRes, call("scan_add_builtin", id("rd"), lit("intToString"))),
                                            let_("rp2", TScanRes, call("scan_add_builtin", id("rp1"), lit("floatToString"))),
                                            let_("rp3", TScanRes, call("scan_add_builtin", id("rp2"), lit("boolToString"))),
                                            call("scan_add_builtin", id("rp3"), lit("int64ToString")),
                                        ],
                                        [if_(bin("and", bin("==", id("fnName"), lit("array_push")), bin(">=", id("alen"), lit(2))), [
                                            let_("vh", TInt, call("scan_expr_wasm_hint", call("json_at", id("args"), lit(1)), id("sc"), acc(id("rd"), "fnRetMap"), acc(id("rd"), "bmeta"))),
                                            if_(bin("==", id("vh"), lit(0x7C)), [updateScan("rd", { hasFloatArr: lit(true) })], [
                                                if_(bin("==", id("vh"), lit(0x7E)), [updateScan("rd", { hasInt64Arr: lit(true) })], [id("rd")]),
                                            ]),
                                        ], [if_(bin("and", bin("==", id("fnName"), lit("array_set")), bin(">=", id("alen"), lit(3))), [
                                            let_("vh2", TInt, call("scan_expr_wasm_hint", call("json_at", id("args"), lit(2)), id("sc"), acc(id("rd"), "fnRetMap"), acc(id("rd"), "bmeta"))),
                                            if_(bin("==", id("vh2"), lit(0x7C)), [updateScan("rd", { hasFloatArr: lit(true) })], [
                                                if_(bin("==", id("vh2"), lit(0x7E)), [updateScan("rd", { hasInt64Arr: lit(true) })], [id("rd")]),
                                            ]),
                                        ], [id("rd")])])],
                                    ),
                                ],
                                [call("scan_add_ind_sig", id("r1"), bin("+", lit("i"), call("repeat_i", id("alen"), lit(""))), lit(0x7F))],
                            )),
                            if_(
                                bin("and", bin("==", id("fnKind"), lit("ident")), bin("and", bin("==", id("fnName"), id("caller")), bin("and", acc(id("sc"), "inTco"), bin(">", call("map_size", acc(id("sc"), "cowMap")), lit(0))))),
                                [call("scan_tco_call_args", id("r2"), id("expr"), id("args"), lit(0), id("alen"), id("caller"), id("sc"))],
                                [call("scan_expr_list", id("r2"), id("args"), lit(0), id("alen"), id("caller"), id("sc"))],
                            ),
                                    ],
                                )],
                            ),
                                ],
                            ),
                                ],
                            ),
                        ],
                    ),
                        ],
                    ),
                )),
                arm(litPat("let"), blk(
                    let_("tf", TInt, call("json_field", id("expr"), lit("type"))),
                    let_("te", TStr, if_(bin(">=", id("tf"), lit(0)), [call("v3_val_type", id("tf"))], [lit("")])),
                    if_(bin("!=", id("te"), lit("")), [updateScan("r0", { err: id("te") })], [
                        let_("r1", TScanRes, if_(bin(">=", id("tf"), lit(0)), [call("scan_type_arr64", id("r0"), id("tf"))], [id("r0")])),
                        let_("letKey", TStr, call("intToString", id("expr"))),
                        let_("isCowLet", TBool, bin("and",
                            bin(">", call("map_size", acc(id("sc"), "cowLetSlot")), lit(0)),
                            bin("and",
                                call("map_has", acc(id("sc"), "cowLetSlot"), id("letKey")),
                                bin("and", un("not", acc(id("r1"), "strConcatShadowed")), un("not", call("map_has", acc(id("sc"), "vars"), lit("string_concat")))),
                            ),
                        )),
                        if_(id("isCowLet"), [
                            let_("slotIdx", TInt, call("map_get", acc(id("sc"), "cowLetSlot"), id("letKey"), lit(-1))),
                            let_("cowPname", TStr, call("map_get", acc(id("sc"), "cowParamNames"), call("intToString", id("slotIdx")), lit(""))),
                            if_(bin("==", call("map_get", acc(id("sc"), "edictTypes"), id("cowPname"), lit("")), lit("String")), [
                                let_("srcVar", TStr, call("map_get", acc(id("sc"), "cowLetSrc"), id("letKey"), id("cowPname"))),
                                call("scan_cow_slot_expr", id("r1"), call("json_field", id("expr"), lit("value")), id("srcVar"), id("caller"), id("sc")),
                            ], [
                                call("scan_expr", id("r1"), call("json_field", id("expr"), lit("value")), id("caller"), id("sc")),
                            ]),
                        ], [
                            call("scan_expr", id("r1"), call("json_field", id("expr"), lit("value")), id("caller"), id("sc")),
                        ]),
                    ]),
                )),
                arm(litPat("binop"), blk(
                    let_("op", TStr, call("json_field_str", id("expr"), lit("op"))),
                    let_("opOk", TBool, bin("or",
                        bin("or", bin("==", id("op"), lit("+")), bin("or", bin("==", id("op"), lit("-")), bin("or", bin("==", id("op"), lit("*")), bin("or", bin("==", id("op"), lit("/")), bin("==", id("op"), lit("%")))))),
                        bin("or",
                            bin("or", bin("==", id("op"), lit("==")), bin("or", bin("==", id("op"), lit("!=")), bin("or", bin("==", id("op"), lit("<")), bin("or", bin("==", id("op"), lit("<=")), bin("or", bin("==", id("op"), lit(">")), bin("==", id("op"), lit(">="))))))),
                            bin("or", bin("==", id("op"), lit("and")), bin("or", bin("==", id("op"), lit("or")), bin("==", id("op"), lit("implies")))),
                        ),
                    )),
                    if_(un("not", id("opOk")), [
                        updateScan("r0", { err: bin("+", bin("+", bin("+", bin("+", lit("{\"error\":\"invalid_operator\",\"nodeId\":\""), call("v3_json_id", id("expr"))), lit("\",\"received\":\"")), id("op")), lit("\"}")) }),
                    ], [
                        let_("lhs", TInt, call("json_field", id("expr"), lit("left"))),
                        let_("rhs", TInt, call("json_field", id("expr"), lit("right"))),
                        let_("isStrPlus", TBool, bin("and",
                            bin("==", id("op"), lit("+")),
                            bin("and",
                                un("not", acc(id("r0"), "strConcatShadowed")),
                                bin("and",
                                    un("not", call("map_has", acc(id("sc"), "vars"), lit("string_concat"))),
                                    bin("or",
                                        bin("==", call("scan_expr_edict", id("lhs"), id("sc"), acc(id("r0"), "bmeta"), acc(id("r0"), "fnRetMap")), lit("String")),
                                        bin("==", call("scan_expr_edict", id("rhs"), id("sc"), acc(id("r0"), "bmeta"), acc(id("r0"), "fnRetMap")), lit("String")),
                                    ),
                                ),
                            ),
                        )),
                        if_(id("isStrPlus"), [
                            call("scan_concat_chain", id("r0"), id("expr"), id("caller"), id("sc")),
                        ], [
                        let_("r1", TScanRes, if_(
                            bin("and",
                                bin("==", id("op"), lit("+")),
                                bin("and",
                                    un("not", call("map_has", acc(id("r0"), "hofs"), lit("string_concat"))),
                                    bin("and",
                                        call("might_be_string", id("lhs"), id("sc"), acc(id("r0"), "bmeta"), acc(id("r0"), "fnRetMap")),
                                        call("might_be_string", id("rhs"), id("sc"), acc(id("r0"), "bmeta"), acc(id("r0"), "fnRetMap")),
                                    ),
                                ),
                            ),
                            [call("scan_add_builtin", id("r0"), lit("string_concat"))],
                            [id("r0")],
                        )),
                        let_("isRelOp", TBool, bin("or", bin("==", id("op"), lit("<")), bin("or", bin("==", id("op"), lit("<=")), bin("or", bin("==", id("op"), lit(">")), bin("==", id("op"), lit(">=")))))),
                        let_("r1b", TScanRes, if_(
                            bin("and",
                                id("isRelOp"),
                                bin("and",
                                    un("not", call("map_has", acc(id("r1"), "hofs"), lit("__string_cmp"))),
                                    bin("and",
                                        call("might_be_string", id("lhs"), id("sc"), acc(id("r1"), "bmeta"), acc(id("r1"), "fnRetMap")),
                                        call("might_be_string", id("rhs"), id("sc"), acc(id("r1"), "bmeta"), acc(id("r1"), "fnRetMap")),
                                    ),
                                ),
                            ),
                            [updateScan("r1", { hofs: call("map_set", acc(id("r1"), "hofs"), lit("__string_cmp"), lit(1)) })],
                            [id("r1")],
                        )),
                        let_("r2", TScanRes, call("scan_expr", id("r1b"), id("lhs"), id("caller"), id("sc"))),
                        call("scan_expr", id("r2"), id("rhs"), id("caller"), id("sc")),
                        ]),
                    ]),
                )),
                arm(litPat("if"), blk(
                    let_("r1", TScanRes, call("scan_expr", id("r0"), call("json_field", id("expr"), lit("condition")), id("caller"), id("sc"))),
                    let_("th", TInt, call("json_field", id("expr"), lit("then"))),
                    let_("r2", TScanRes, call("scan_expr_list", id("r1"), id("th"), lit(0), call("json_len", id("th")), id("caller"), id("sc"))),
                    let_("el", TInt, call("json_field", id("expr"), lit("else"))),
                    if_(
                        bin(">=", id("el"), lit(0)),
                        [call("scan_expr_list", id("r2"), id("el"), lit(0), call("json_len", id("el")), id("caller"), id("sc"))],
                        [id("r2")],
                    ),
                )),
                arm(litPat("access"), call("scan_expr", id("r0"), call("json_field", id("expr"), lit("target")), id("caller"), id("sc"))),
                arm(litPat("record_expr"), blk(
                    let_("fs", TInt, call("json_field", id("expr"), lit("fields"))),
                    call("scan_field_inits", id("r0"), id("fs"), lit(0), call("json_len", id("fs")), id("caller"), id("sc")),
                )),
                arm(litPat("unop"), blk(
                    let_("op", TStr, call("json_field_str", id("expr"), lit("op"))),
                    if_(bin("or", bin("==", id("op"), lit("-")), bin("==", id("op"), lit("not"))), [
                        call("scan_expr", id("r0"), call("json_field", id("expr"), lit("operand")), id("caller"), id("sc")),
                    ], [
                        updateScan("r0", { err: bin("+", bin("+", bin("+", bin("+", lit("{\"error\":\"invalid_operator\",\"nodeId\":\""), call("v3_json_id", id("expr"))), lit("\",\"received\":\"")), id("op")), lit("\"}")) }),
                    ]),
                )),
                arm(litPat("block"), blk(
                    let_("b", TInt, call("json_field", id("expr"), lit("body"))),
                    call("scan_expr_list", id("r0"), id("b"), lit(0), call("json_len", id("b")), id("caller"), id("sc")),
                )),
                arm(litPat("match"), blk(
                    let_("tgtN", TInt, call("json_field", id("expr"), lit("target"))),
                    let_("r1", TScanRes, call("scan_expr", id("r0"), id("tgtN"), id("caller"), id("sc"))),
                    let_("arms", TInt, call("json_field", id("expr"), lit("arms"))),
                    call("scan_match_arms", id("r1"), id("arms"), lit(0), call("json_len", id("arms")), id("caller"), id("sc"), id("tgtN")),
                )),
                arm(litPat("enum_constructor"), blk(
                    let_("fs", TInt, call("json_field", id("expr"), lit("fields"))),
                    call("scan_field_inits", id("r0"), id("fs"), lit(0), call("json_len", id("fs")), id("caller"), id("sc")),
                )),
                arm(litPat("array"), blk(
                    let_("els", TInt, call("json_field", id("expr"), lit("elements"))),
                    let_("elen", TInt, call("json_len", id("els"))),
                    let_("r1", TScanRes, call("scan_arr_els_hint", id("r0"), id("els"), lit(0), id("elen"), id("sc"))),
                    call("scan_expr_list", id("r1"), id("els"), lit(0), id("elen"), id("caller"), id("sc")),
                )),
                arm(litPat("tuple_expr"), blk(
                    let_("els", TInt, call("json_field", id("expr"), lit("elements"))),
                    call("scan_expr_list", id("r0"), id("els"), lit(0), call("json_len", id("els")), id("caller"), id("sc")),
                )),
                arm(litPat("string_interp"), blk(
                    let_("r1", TScanRes, call("scan_intern", id("r0"), lit(""))),
                    let_("r2", TScanRes, call("scan_add_builtin", id("r1"), lit("string_concat"))),
                    let_("r3", TScanRes, call("scan_add_builtin", id("r2"), lit("intToString"))),
                    let_("r4", TScanRes, call("scan_add_builtin", id("r3"), lit("floatToString"))),
                    let_("r5", TScanRes, call("scan_add_builtin", id("r4"), lit("boolToString"))),
                    let_("r6", TScanRes, call("scan_add_builtin", id("r5"), lit("int64ToString"))),
                    let_("parts", TInt, call("json_field", id("expr"), lit("parts"))),
                    call("scan_expr_list", id("r6"), id("parts"), lit(0), call("json_len", id("parts")), id("caller"), id("sc")),
                )),
                arm(litPat("lambda"), blk(
                    let_("lIdx", TInt, acc(id("r0"), "lamCount")),
                    let_("lIdxS", TStr, call("intToString", id("lIdx"))),
                    let_("lName", TStr, bin("+", lit("__lam_"), id("lIdxS"))),
                    let_("lid", TStr, call("json_field_str", id("expr"), lit("id"))),
                    let_("ps", TInt, call("json_field", id("expr"), lit("params"))),
                    let_("plen", TInt, call("json_len", id("ps"))),
                    let_("r1", TScanRes, call("scan_named_types_arr64", call("scan_ids_list", updateScan("r0", {
                        lamIdMap: call("map_set", acc(id("r0"), "lamIdMap"), id("lid"), id("lName")),
                        lamNodes: call("map_set", acc(id("r0"), "lamNodes"), id("lIdxS"), id("expr")),
                        lamNames: call("map_set", acc(id("r0"), "lamNames"), id("lIdxS"), id("lName")),
                        lamCount: bin("+", id("lIdx"), lit(1)),
                    }), id("ps"), lit(0), id("plen")), id("ps"), lit(0), id("plen"))),
                    let_("r2", TScanRes, call("scan_add_edge", id("r1"), id("caller"), id("lName"))),
                    // Collect captures from enclosing scope
                    let_("inMap", TInt, call("add_params_inner", call("map_new"), id("ps"), lit(0), id("plen"))),
                    let_("lbd", TInt, call("json_field", id("expr"), lit("body"))),
                    let_("r3", TScanRes, call("collect_cap_list", id("r2"), id("lName"), id("sc"), id("inMap"), id("lbd"), lit(0), call("json_len", id("lbd")))),
                    // Scan lambda body with combined scope (for nested lambdas!; lambdas are never TCO)
                    let_("lamScBase", TScopeInfo, recExpr("ScopeInfo", {
                        vars: acc(id("sc"), "vars"),
                        wasmTypes: acc(id("sc"), "wasmTypes"),
                        edictTypes: acc(id("sc"), "edictTypes"),
                        inTco: lit(false),
                        cowMap: call("map_new"),
                        cowParamNames: call("map_new"),
                        cowLetSlot: call("map_new"),
                        cowLetSrc: call("map_new"),
                        cowCallVar: call("map_new"),
                    })),
                    let_("lamSc", TScopeInfo, call("scope_add_params", id("lamScBase"), id("ps"), lit(0), id("plen"), acc(id("r3"), "fnRetMap"))),
                    call("scan_expr_list", id("r3"), id("lbd"), lit(0), call("json_len", id("lbd")), id("lName"), id("lamSc")),
                )),
                arm(litPat("tool_call"), blk(
                    let_("args", TInt, call("json_field", id("expr"), lit("args"))),
                    call("scan_field_inits", id("r0"), id("args"), lit(0), call("json_len", id("args")), id("caller"), id("sc")),
                )),
                arm(litPat("forall"), call("scan_expr", id("r0"), call("json_field", id("expr"), lit("body")), id("caller"), id("sc"))),
                arm(litPat("exists"), call("scan_expr", id("r0"), call("json_field", id("expr"), lit("body")), id("caller"), id("sc"))),
                arm(wildPat(), updateScan("r0", { err: bin("+", bin("+", bin("+", bin("+", lit("{\"error\":\"unknown_node_kind\",\"nodeId\":\""), call("v3_json_id", id("expr"))), lit("\",\"received\":\"")), id("k")), lit("\"}")) })),
            ),
            ]),
        ],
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
            let_("flen", TInt, call("json_len", id("fs"))),
            let_("r2", TScanRes, call("scan_named_types_arr64", call("scan_ids_list", id("r1"), id("fs"), lit(0), id("flen")), id("fs"), lit(0), id("flen"))),
            call("scan_variants", id("r2"), id("arr"), bin("+", id("idx"), lit(1)), id("len")),
        ],
    ),
]);

const FN_SCAN_DEF_MAP = fnDef("scan_def_map", [
    ["res", TScanRes], ["defMap", TInt], ["idx", TInt], ["len", TInt],
], TScanRes, [
    if_(
        bin("or", bin(">=", id("idx"), id("len")), bin("!=", acc(id("res"), "err"), lit(""))),
        [id("res")],
        [
            let_("d", TInt, call("map_get", id("defMap"), call("intToString", id("idx")), lit(-1))),
            let_("r0", TScanRes, call("scan_id", id("res"), id("d"))),
            let_("k", TStr, call("json_field_str", id("d"), lit("kind"))),
            let_("emptySc", TScopeInfo, recExpr("ScopeInfo", { vars: call("map_new"), wasmTypes: call("map_new"), edictTypes: call("map_new"), inTco: lit(false), cowMap: call("map_new"), cowParamNames: call("map_new"), cowLetSlot: call("map_new"), cowLetSrc: call("map_new"), cowCallVar: call("map_new") })),
            let_("rNext", TScanRes, match_(
                id("k"),
                arm(litPat("fn"), blk(
                    let_("fname", TStr, call("json_field_str", id("d"), lit("name"))),
                    let_("r0b", TScanRes, if_(
                        bin("and", acc(id("r0"), "debugMode"), bin("!=", id("fname"), lit("__edict_regex_precompile_static"))),
                        [call("scan_intern", id("r0"), id("fname"))],
                        [id("r0")],
                    )),
                    let_("ps", TInt, call("json_field", id("d"), lit("params"))),
                    let_("plen", TInt, call("json_len", id("ps"))),
                    let_("r1a", TScanRes, call("scan_ids_list", id("r0b"), id("ps"), lit(0), id("plen"))),
                    let_("r1b", TScanRes, call("scan_named_types_arr64", id("r1a"), id("ps"), lit(0), id("plen"))),
                    let_("r1", TScanRes, if_(call("json_has", id("d"), lit("returnType")), [
                        call("scan_type_arr64", id("r1b"), call("json_field", id("d"), lit("returnType"))),
                    ], [id("r1b")])),
                    let_("bd", TInt, call("json_field", id("d"), lit("body"))),
                    let_("fnInTco", TBool, bin("and", un("not", acc(id("r1"), "debugMode")), call("has_tco_body", id("bd"), id("fname")))),
                    let_("fnPlan", TCowPlan, if_(id("fnInTco"), [call("cow_compute_plan", id("ps"), id("plen"), id("bd"), id("fname"), acc(id("r1"), "fnRetMap"), acc(id("r1"), "cowRoMap"), acc(id("r1"), "defNames"))], [recExpr("CowPlan", { cowMap: call("map_new"), letSlot: call("map_new"), letSrc: call("map_new"), callVar: call("map_new"), ok: lit(true) })])),
                    let_("fnCowM", TInt, acc(id("fnPlan"), "cowMap")),
                    let_("fnCowP", TInt, if_(bin(">", call("map_size", id("fnCowM")), lit(0)), [call("collect_param_names", id("ps"), lit(0), id("plen"), call("map_new"))], [call("map_new")])),
                    let_("fnScBase", TScopeInfo, recExpr("ScopeInfo", { vars: call("map_new"), wasmTypes: call("map_new"), edictTypes: call("map_new"), inTco: id("fnInTco"), cowMap: id("fnCowM"), cowParamNames: id("fnCowP"), cowLetSlot: acc(id("fnPlan"), "letSlot"), cowLetSrc: acc(id("fnPlan"), "letSrc"), cowCallVar: acc(id("fnPlan"), "callVar") })),
                    let_("fnSc", TScopeInfo, call("scope_add_params", id("fnScBase"), id("ps"), lit(0), id("plen"), acc(id("r1"), "fnRetMap"))),
                    if_(bin("==", id("fname"), lit("__edict_regex_precompile_static")), [id("r1")], [
                        call("scan_expr_list", id("r1"), id("bd"), lit(0), call("json_len", id("bd")), id("fname"), id("fnSc")),
                    ]),
                )),
                arm(litPat("const"), blk(
                    let_("r1", TScanRes, if_(call("json_has", id("d"), lit("type")), [
                        call("scan_type_arr64", id("r0"), call("json_field", id("d"), lit("type"))),
                    ], [id("r0")])),
                    call("scan_expr", id("r1"), call("json_field", id("d"), lit("value")), lit(""), id("emptySc")),
                )),
                arm(litPat("record"), blk(
                    let_("fs", TInt, call("json_field", id("d"), lit("fields"))),
                    let_("flen", TInt, call("json_len", id("fs"))),
                    call("scan_named_types_arr64", call("scan_ids_list", id("r0"), id("fs"), lit(0), id("flen")), id("fs"), lit(0), id("flen")),
                )),
                arm(litPat("enum"), blk(
                    let_("vs", TInt, call("json_field", id("d"), lit("variants"))),
                    call("scan_variants", id("r0"), id("vs"), lit(0), call("json_len", id("vs"))),
                )),
                arm(litPat("type"), if_(call("json_has", id("d"), lit("definition")), [
                    call("scan_type_arr64", id("r0"), call("json_field", id("d"), lit("definition"))),
                ], [id("r0")])),
                arm(wildPat(), id("r0")),
            )),
            call("scan_def_map", id("rNext"), id("defMap"), bin("+", id("idx"), lit(1)), id("len")),
        ],
    ),
]);

// =============================================================================
// 4. Multi-Module Flattening, External Imports, Reachability DCE, Effect & Contract Check
// =============================================================================

const FN_BUILD_PARAM_STR = fnDef("build_param_str", [
    ["accStr", TStr], ["params", TInt], ["idx", TInt], ["len", TInt], ["aliasMap", TInt],
], TStr, [
    if_(
        bin(">=", id("idx"), id("len")),
        [id("accStr")],
        [
            let_("p", TInt, call("json_at", id("params"), id("idx"))),
            let_("wt", TInt, call("type_to_wasm", call("json_field", id("p"), lit("type")), id("aliasMap"))),
            call("build_param_str", bin("+", id("accStr"), call("wasm_to_char", id("wt"))), id("params"), bin("+", id("idx"), lit(1)), id("len"), id("aliasMap")),
        ],
    ),
]);

const FN_BUILD_FNTYPE_PARAMS = fnDef("build_fntype_params", [
    ["accStr", TStr], ["params", TInt], ["idx", TInt], ["len", TInt], ["aliasMap", TInt],
], TStr, [
    if_(
        bin(">=", id("idx"), id("len")),
        [id("accStr")],
        [
            let_("pt", TInt, call("json_at", id("params"), id("idx"))),
            let_("wt", TInt, call("type_to_wasm", id("pt"), id("aliasMap"))),
            call("build_fntype_params", bin("+", id("accStr"), call("wasm_to_char", id("wt"))), id("params"), bin("+", id("idx"), lit(1)), id("len"), id("aliasMap")),
        ],
    ),
]);

const FN_HAS_IO_EFFECT = fnDef("has_io_effect", [["effs", TInt], ["idx", TInt], ["len", TInt]], TBool, [
    if_(
        bin(">=", id("idx"), id("len")),
        [lit(false)],
        [
            if_(
                bin("==", call("json_str", call("json_at", id("effs"), id("idx"))), lit("io")),
                [lit(true)],
                [call("has_io_effect", id("effs"), bin("+", id("idx"), lit(1)), id("len"))],
            ),
        ],
    ),
]);

const FN_IS_PURE_EFFECTS = fnDef("is_pure_effects", [["effs", TInt], ["idx", TInt], ["len", TInt]], TBool, [
    if_(
        bin(">=", id("idx"), id("len")),
        [lit(true)],
        [
            if_(
                bin("!=", call("json_str", call("json_at", id("effs"), id("idx"))), lit("pure")),
                [lit(false)],
                [call("is_pure_effects", id("effs"), bin("+", id("idx"), lit(1)), id("len"))],
            ),
        ],
    ),
]);

// Register external imports from a module's imports array into ScanRes
const FN_SCAN_IMP_NAMES = fnDef("scan_imp_names", [
    ["res", TScanRes], ["impMod", TStr], ["names", TInt], ["typesObj", TInt],
    ["idx", TInt], ["len", TInt], ["definedNames", TInt],
], TScanRes, [
    if_(bin(">=", id("idx"), id("len")), [id("res")], [
        let_("nm", TStr, call("json_str", call("json_at", id("names"), id("idx")))),
        let_("bsig", TBuiltinSig, call("builtin_sig", acc(id("res"), "bmeta"), id("nm"))),
        let_("rNext", TScanRes, if_(
            bin("or", acc(id("bsig"), "found"), bin("or", call("map_has", id("definedNames"), id("nm")), call("map_has", acc(id("res"), "extImps"), id("nm")))),
            [id("res")],
            [
                let_("c", TInt, acc(id("res"), "extImpCount")),
                let_("hasTyped", TBool, bin("and", bin(">=", id("typesObj"), lit(0)), call("json_has", id("typesObj"), id("nm")))),
                if_(
                    id("hasTyped"),
                    [
                        let_("ft", TInt, call("json_field", id("typesObj"), id("nm"))),
                        let_("rT", TScanRes, call("scan_type_arr64", id("res"), id("ft"))),
                        let_("fps", TInt, call("json_field", id("ft"), lit("params"))),
                        let_("pstr", TStr, call("build_fntype_params", lit(""), id("fps"), lit(0), call("json_len", id("fps")), acc(id("rT"), "fnRetMap"))),
                        let_("rt", TInt, call("json_field", id("ft"), lit("returnType"))),
                        let_("retEd", TStr, call("type_to_edict", id("rt"), acc(id("rT"), "fnRetMap"))),
                        updateScan("rT", {
                            fnRetMap: call("map_set", acc(id("rT"), "fnRetMap"), id("nm"), id("retEd")),
                            extImps: call("map_set", acc(id("rT"), "extImps"), id("nm"), lit(1)),
                            extImpMod: call("map_set", acc(id("rT"), "extImpMod"), id("nm"), id("impMod")),
                            extImpParams: call("map_set", acc(id("rT"), "extImpParams"), id("nm"), id("pstr")),
                            extImpRetW: call("map_set", acc(id("rT"), "extImpRetW"), id("nm"), call("type_to_wasm", id("rt"), acc(id("rT"), "fnRetMap"))),
                            extImpRetE: call("map_set", acc(id("rT"), "extImpRetE"), id("nm"), id("retEd")),
                            extImpList: call("map_set", acc(id("rT"), "extImpList"), call("intToString", id("c")), id("nm")),
                            extImpCount: bin("+", id("c"), lit(1)),
                        }),
                    ],
                    [updateScan("res", {
                        extImps: call("map_set", acc(id("res"), "extImps"), id("nm"), lit(1)),
                        extImpMod: call("map_set", acc(id("res"), "extImpMod"), id("nm"), id("impMod")),
                        extImpList: call("map_set", acc(id("res"), "extImpList"), call("intToString", id("c")), id("nm")),
                        extImpCount: bin("+", id("c"), lit(1)),
                    })],
                ),
            ],
        )),
        call("scan_imp_names", id("rNext"), id("impMod"), id("names"), id("typesObj"), bin("+", id("idx"), lit(1)), id("len"), id("definedNames")),
    ]),
]);

const FN_SCAN_IMP_MAP = fnDef("scan_imp_map", [
    ["res", TScanRes], ["impMap", TInt], ["idx", TInt], ["len", TInt], ["definedNames", TInt],
], TScanRes, [
    if_(bin(">=", id("idx"), id("len")), [id("res")], [
        let_("imp", TInt, call("map_get", id("impMap"), call("intToString", id("idx")), lit(-1))),
        let_("r1", TScanRes, call("scan_id", id("res"), id("imp"))),
        let_("im", TStr, call("json_field_str", id("imp"), lit("module"))),
        let_("nms", TInt, call("json_field", id("imp"), lit("names"))),
        let_("tys", TInt, if_(call("json_has", id("imp"), lit("types")), [call("json_field", id("imp"), lit("types"))], [lit(-1)])),
        let_("r2", TScanRes, call("scan_imp_names", id("r1"), id("im"), id("nms"), id("tys"), lit(0), call("json_len", id("nms")), id("definedNames"))),
        call("scan_imp_map", id("r2"), id("impMap"), bin("+", id("idx"), lit(1)), id("len"), id("definedNames")),
    ]),
]);

// Flatten 1 or N modules into defMap & impMap
const FN_COPY_ARR_TO_MAP = fnDef("copy_arr_to_map", [
    ["m", TInt], ["baseCnt", TInt], ["arr", TInt], ["idx", TInt], ["len", TInt],
], TInt, [
    if_(bin(">=", id("idx"), id("len")), [id("m")], [
        call("copy_arr_to_map",
            call("map_set", id("m"), call("intToString", bin("+", id("baseCnt"), id("idx"))), call("json_at", id("arr"), id("idx"))),
            id("baseCnt"), id("arr"), bin("+", id("idx"), lit(1)), id("len")),
    ]),
]);

const FN_COLLECT_TYPE_ALIASES = fnDef("collect_type_aliases", [
    ["m", TInt], ["defMap", TInt], ["idx", TInt], ["len", TInt],
], TInt, [
    if_(bin(">=", id("idx"), id("len")), [id("m")], [
        let_("d", TInt, call("map_get", id("defMap"), call("intToString", id("idx")), lit(-1))),
        let_("mNext", TInt, if_(bin("==", call("json_field_str", id("d"), lit("kind")), lit("type")), [
            call("map_set", id("m"), bin("+", lit("@"), call("json_field_str", id("d"), lit("name"))),
                call("type_to_edict", call("json_field", id("d"), lit("definition")), id("m"))),
        ], [id("m")])),
        call("collect_type_aliases", id("mNext"), id("defMap"), bin("+", id("idx"), lit(1)), id("len")),
    ]),
]);

const FN_COLLECT_REC_FIELD_EDICTS = fnDef("collect_rec_field_edicts", [
    ["m", TInt], ["rname", TStr], ["fs", TInt], ["idx", TInt], ["len", TInt],
], TInt, [
    if_(bin(">=", id("idx"), id("len")), [id("m")], [
        let_("f", TInt, call("json_at", id("fs"), id("idx"))),
        let_("fnm", TStr, call("json_field_str", id("f"), lit("name"))),
        let_("ft", TInt, call("json_field", id("f"), lit("type"))),
        let_("key", TStr, bin("+", bin("+", id("rname"), lit(".")), id("fnm"))),
        call("collect_rec_field_edicts",
            call("map_set", id("m"), id("key"), call("type_to_edict", id("ft"), id("m"))),
            id("rname"), id("fs"), bin("+", id("idx"), lit(1)), id("len")),
    ]),
]);

const FN_COLLECT_FN_RETS = fnDef("collect_fn_rets", [
    ["m", TInt], ["defMap", TInt], ["idx", TInt], ["len", TInt],
], TInt, [
    if_(bin(">=", id("idx"), id("len")), [id("m")], [
        let_("d", TInt, call("map_get", id("defMap"), call("intToString", id("idx")), lit(-1))),
        let_("k", TStr, call("json_field_str", id("d"), lit("kind"))),
        let_("nm", TStr, call("json_field_str", id("d"), lit("name"))),
        let_("mNext", TInt, if_(bin("==", id("k"), lit("fn")), [
            if_(call("json_has", id("d"), lit("returnType")),
                [call("map_set", id("m"), id("nm"), call("type_to_edict", call("json_field", id("d"), lit("returnType")), id("m")))],
                [id("m")]),
        ], [if_(bin("==", id("k"), lit("const")), [
            call("map_set", id("m"), id("nm"), call("type_to_edict", call("json_field", id("d"), lit("type")), id("m"))),
        ], [if_(bin("==", id("k"), lit("record")), [
            let_("fs", TInt, call("json_field", id("d"), lit("fields"))),
            call("collect_rec_field_edicts", id("m"), id("nm"), id("fs"), lit(0), call("json_len", id("fs"))),
        ], [id("m")])])])),
        call("collect_fn_rets", id("mNext"), id("defMap"), bin("+", id("idx"), lit(1)), id("len")),
    ]),
]);

const FN_COLLECT_DEF_NAMES = fnDef("collect_def_names", [
    ["m", TInt], ["defMap", TInt], ["idx", TInt], ["len", TInt],
], TInt, [
    if_(bin(">=", id("idx"), id("len")), [id("m")], [
        let_("d", TInt, call("map_get", id("defMap"), call("intToString", id("idx")), lit(-1))),
        let_("nm", TStr, call("json_field_str", id("d"), lit("name"))),
        call("collect_def_names", call("map_set", id("m"), id("nm"), lit(1)), id("defMap"), bin("+", id("idx"), lit(1)), id("len")),
    ]),
]);

const FN_IS_EXPORTED_FN = fnDef("is_exported_fn", [["d", TInt]], TBool, [
    if_(bin("!=", call("json_field_str", id("d"), lit("kind")), lit("fn")), [lit(false)], [
        let_("fnm", TStr, call("json_field_str", id("d"), lit("name"))),
        bin("or",
            bin("==", id("fnm"), lit("main")),
            bin("or",
                bin("==", id("fnm"), lit("compile_checked")),
                bin("and",
                    call("json_has", id("d"), lit("export")),
                    bin("and",
                        bin("==", call("json_kind", call("json_field", id("d"), lit("export"))), lit("bool")),
                        call("json_bool", call("json_field", id("d"), lit("export"))),
                    ),
                ),
            ),
        ),
    ]),
]);

const FN_HAS_EXPORT_ROOTS = fnDef("has_export_roots", [["defMap", TInt], ["idx", TInt], ["len", TInt]], TBool, [
    if_(bin(">=", id("idx"), id("len")), [lit(false)], [
        let_("d", TInt, call("map_get", id("defMap"), call("intToString", id("idx")), lit(-1))),
        if_(call("is_exported_fn", id("d")), [lit(true)], [
            call("has_export_roots", id("defMap"), bin("+", id("idx"), lit(1)), id("len")),
        ]),
    ]),
]);

const FN_MARK_REACHABLE_EXPORTS = fnDef("mark_reachable_exports", [
    ["defMap", TInt], ["idx", TInt], ["len", TInt], ["visited", TInt], ["edges", TInt], ["edgeCnt", TInt],
], TInt, [
    if_(bin(">=", id("idx"), id("len")), [id("visited")], [
        let_("d", TInt, call("map_get", id("defMap"), call("intToString", id("idx")), lit(-1))),
        let_("vNext", TInt, if_(call("is_exported_fn", id("d")), [
            call("mark_reachable", id("visited"), call("json_field_str", id("d"), lit("name")), id("edges"), id("edgeCnt")),
        ], [id("visited")])),
        call("mark_reachable_exports", id("defMap"), bin("+", id("idx"), lit(1)), id("len"), id("vNext"), id("edges"), id("edgeCnt")),
    ]),
]);

// Reachability DFS from exported roots (Dead-Function Elimination!)
const FN_MARK_REACHABLE = fnDef("mark_reachable", [
    ["visited", TInt], ["fnName", TStr], ["edges", TInt], ["edgeCnt", TInt],
], TInt, [
    if_(call("map_has", id("visited"), id("fnName")), [id("visited")], [
        let_("v1", TInt, call("map_set", id("visited"), id("fnName"), lit(1))),
        let_("cnt", TInt, call("map_get", id("edgeCnt"), id("fnName"), lit(0))),
        call("mark_reach_edges", id("v1"), id("fnName"), lit(0), id("cnt"), id("edges"), id("edgeCnt")),
    ]),
]);

const FN_MARK_REACH_EDGES = fnDef("mark_reach_edges", [
    ["visited", TInt], ["caller", TStr], ["idx", TInt], ["cnt", TInt], ["edges", TInt], ["edgeCnt", TInt],
], TInt, [
    if_(bin(">=", id("idx"), id("cnt")), [id("visited")], [
        let_("ekey", TStr, bin("+", bin("+", id("caller"), lit("#")), call("intToString", id("idx")))),
        let_("callee", TStr, call("map_get", id("edges"), id("ekey"), lit(""))),
        let_("vNext", TInt, call("mark_reachable", id("visited"), id("callee"), id("edges"), id("edgeCnt"))),
        call("mark_reach_edges", id("vNext"), id("caller"), bin("+", id("idx"), lit(1)), id("cnt"), id("edges"), id("edgeCnt")),
    ]),
]);

// =============================================================================
// 5. Built-in QF-LIA Interval Contract Verifier (written in pure Edict!)
// =============================================================================
// Checks integer parameter bounds from `pre` contracts, propagates exact intervals
// through simple arithmetic bodies, and reports `contract_failure` with a concrete
// counterexample if a `post` contract is provably violated!

const FN_GET_VAR_LO = fnDef("get_var_lo", [["cond", TInt], ["vname", TStr]], TInterval, [
    if_(bin("<", id("cond"), lit(0)), [recExpr("Interval", { known: lit(false), lo: lit(0), hi: lit(0), hasLo: lit(false), hasHi: lit(false) })], [
        let_("k", TStr, call("json_field_str", id("cond"), lit("kind"))),
        if_(
            bin("!=", id("k"), lit("binop")),
            [recExpr("Interval", { known: lit(false), lo: lit(0), hi: lit(0), hasLo: lit(false), hasHi: lit(false) })],
            [
                let_("op", TStr, call("json_field_str", id("cond"), lit("op"))),
                let_("l", TInt, call("json_field", id("cond"), lit("left"))),
                let_("r", TInt, call("json_field", id("cond"), lit("right"))),
                if_(
                    bin("==", id("op"), lit("and")),
                    [
                        let_("i1", TInterval, call("get_var_lo", id("l"), id("vname"))),
                        let_("i2", TInterval, call("get_var_lo", id("r"), id("vname"))),
                        let_("hl", TBool, bin("or", acc(id("i1"), "hasLo"), acc(id("i2"), "hasLo"))),
                        let_("hh", TBool, bin("or", acc(id("i1"), "hasHi"), acc(id("i2"), "hasHi"))),
                        let_("loV", TInt, if_(bin("and", acc(id("i1"), "hasLo"), acc(id("i2"), "hasLo")),
                            [if_(bin(">", acc(id("i1"), "lo"), acc(id("i2"), "lo")), [acc(id("i1"), "lo")], [acc(id("i2"), "lo")])],
                            [if_(acc(id("i1"), "hasLo"), [acc(id("i1"), "lo")], [acc(id("i2"), "lo")])])),
                        let_("hiV", TInt, if_(bin("and", acc(id("i1"), "hasHi"), acc(id("i2"), "hasHi")),
                            [if_(bin("<", acc(id("i1"), "hi"), acc(id("i2"), "hi")), [acc(id("i1"), "hi")], [acc(id("i2"), "hi")])],
                            [if_(acc(id("i1"), "hasHi"), [acc(id("i1"), "hi")], [acc(id("i2"), "hi")])])),
                        recExpr("Interval", { known: bin("or", id("hl"), id("hh")), lo: id("loV"), hi: id("hiV"), hasLo: id("hl"), hasHi: id("hh") }),
                    ],
                    [
                        let_("lk", TStr, call("json_field_str", id("l"), lit("kind"))),
                        let_("rk", TStr, call("json_field_str", id("r"), lit("kind"))),
                        if_(
                            bin("and",
                                bin("==", id("lk"), lit("ident")),
                                bin("and",
                                    bin("==", call("json_field_str", id("l"), lit("name")), id("vname")),
                                    bin("and", bin("==", id("rk"), lit("literal")), call("json_is_int", call("json_field", id("r"), lit("value")))),
                                ),
                            ),
                            [
                                let_("c", TInt, call("json_int", call("json_field", id("r"), lit("value")))),
                                match_(
                                    id("op"),
                                    arm(litPat(">"), recExpr("Interval", { known: lit(true), lo: bin("+", id("c"), lit(1)), hi: lit(0), hasLo: lit(true), hasHi: lit(false) })),
                                    arm(litPat(">="), recExpr("Interval", { known: lit(true), lo: id("c"), hi: lit(0), hasLo: lit(true), hasHi: lit(false) })),
                                    arm(litPat("<"), recExpr("Interval", { known: lit(true), lo: lit(0), hi: bin("-", id("c"), lit(1)), hasLo: lit(false), hasHi: lit(true) })),
                                    arm(litPat("<="), recExpr("Interval", { known: lit(true), lo: lit(0), hi: id("c"), hasLo: lit(false), hasHi: lit(true) })),
                                    arm(litPat("=="), recExpr("Interval", { known: lit(true), lo: id("c"), hi: id("c"), hasLo: lit(true), hasHi: lit(true) })),
                                    arm(wildPat(), recExpr("Interval", { known: lit(false), lo: lit(0), hi: lit(0), hasLo: lit(false), hasHi: lit(false) })),
                                ),
                            ],
                            [recExpr("Interval", { known: lit(false), lo: lit(0), hi: lit(0), hasLo: lit(false), hasHi: lit(false) })],
                        ),
                    ],
                ),
            ],
        ),
    ]),
]);

const FN_MERGE_PRE_CONTRACTS = fnDef("merge_pre_contracts", [
    ["contracts", TInt], ["idx", TInt], ["len", TInt], ["vname", TStr], ["cur", TInterval],
], TInterval, [
    if_(bin(">=", id("idx"), id("len")), [id("cur")], [
        let_("ct", TInt, call("json_at", id("contracts"), id("idx"))),
        let_("next", TInterval, if_(
            bin("and", bin("==", call("json_field_str", id("ct"), lit("kind")), lit("pre")), call("json_has", id("ct"), lit("condition"))),
            [
                let_("i2", TInterval, call("get_var_lo", call("json_field", id("ct"), lit("condition")), id("vname"))),
                let_("hl", TBool, bin("or", acc(id("cur"), "hasLo"), acc(id("i2"), "hasLo"))),
                let_("hh", TBool, bin("or", acc(id("cur"), "hasHi"), acc(id("i2"), "hasHi"))),
                let_("loV", TInt, if_(bin("and", acc(id("cur"), "hasLo"), acc(id("i2"), "hasLo")),
                    [if_(bin(">", acc(id("cur"), "lo"), acc(id("i2"), "lo")), [acc(id("cur"), "lo")], [acc(id("i2"), "lo")])],
                    [if_(acc(id("cur"), "hasLo"), [acc(id("cur"), "lo")], [acc(id("i2"), "lo")])])),
                let_("hiV", TInt, if_(bin("and", acc(id("cur"), "hasHi"), acc(id("i2"), "hasHi")),
                    [if_(bin("<", acc(id("cur"), "hi"), acc(id("i2"), "hi")), [acc(id("cur"), "hi")], [acc(id("i2"), "hi")])],
                    [if_(acc(id("cur"), "hasHi"), [acc(id("cur"), "hi")], [acc(id("i2"), "hi")])])),
                recExpr("Interval", { known: bin("or", id("hl"), id("hh")), lo: id("loV"), hi: id("hiV"), hasLo: id("hl"), hasHi: id("hh") }),
            ],
            [id("cur")],
        )),
        call("merge_pre_contracts", id("contracts"), bin("+", id("idx"), lit(1)), id("len"), id("vname"), id("next")),
    ]),
]);

// Evaluate a simple linear expression at a concrete value x for single-param witness testing
const FN_EVAL_LINEAR = fnDef("eval_linear", [["expr", TInt], ["pname", TStr], ["xVal", TInt]], TInterval, [
    let_("k", TStr, call("json_field_str", id("expr"), lit("kind"))),
    match_(
        id("k"),
        arm(litPat("literal"), blk(
            let_("v", TInt, call("json_field", id("expr"), lit("value"))),
            if_(call("json_is_int", id("v")),
                [let_("iv", TInt, call("json_int", id("v"))), recExpr("Interval", { known: lit(true), lo: id("iv"), hi: id("iv"), hasLo: lit(true), hasHi: lit(true) })],
                [recExpr("Interval", { known: lit(false), lo: lit(0), hi: lit(0), hasLo: lit(false), hasHi: lit(false) })]),
        )),
        arm(litPat("ident"), if_(
            bin("==", call("json_field_str", id("expr"), lit("name")), id("pname")),
            [recExpr("Interval", { known: lit(true), lo: id("xVal"), hi: id("xVal"), hasLo: lit(true), hasHi: lit(true) })],
            [recExpr("Interval", { known: lit(false), lo: lit(0), hi: lit(0), hasLo: lit(false), hasHi: lit(false) })],
        )),
        arm(litPat("binop"), blk(
            let_("op", TStr, call("json_field_str", id("expr"), lit("op"))),
            let_("lv", TInterval, call("eval_linear", call("json_field", id("expr"), lit("left")), id("pname"), id("xVal"))),
            let_("rv", TInterval, call("eval_linear", call("json_field", id("expr"), lit("right")), id("pname"), id("xVal"))),
            if_(bin("and", acc(id("lv"), "known"), acc(id("rv"), "known")), [
                let_("a", TInt, acc(id("lv"), "lo")),
                let_("b", TInt, acc(id("rv"), "lo")),
                match_(
                    id("op"),
                    arm(litPat("+"), recExpr("Interval", { known: lit(true), lo: bin("+", id("a"), id("b")), hi: bin("+", id("a"), id("b")), hasLo: lit(true), hasHi: lit(true) })),
                    arm(litPat("-"), recExpr("Interval", { known: lit(true), lo: bin("-", id("a"), id("b")), hi: bin("-", id("a"), id("b")), hasLo: lit(true), hasHi: lit(true) })),
                    arm(litPat("*"), recExpr("Interval", { known: lit(true), lo: bin("*", id("a"), id("b")), hi: bin("*", id("a"), id("b")), hasLo: lit(true), hasHi: lit(true) })),
                    arm(wildPat(), recExpr("Interval", { known: lit(false), lo: lit(0), hi: lit(0), hasLo: lit(false), hasHi: lit(false) })),
                ),
            ], [recExpr("Interval", { known: lit(false), lo: lit(0), hi: lit(0), hasLo: lit(false), hasHi: lit(false) })]),
        )),
        arm(wildPat(), recExpr("Interval", { known: lit(false), lo: lit(0), hi: lit(0), hasLo: lit(false), hasHi: lit(false) })),
    ),
]);

const FN_CHECK_POST_AT = fnDef("check_post_at", [["postCond", TInt], ["pname", TStr], ["xVal", TInt], ["resVal", TInt]], TBool, [
    let_("k", TStr, call("json_field_str", id("postCond"), lit("kind"))),
    if_(bin("!=", id("k"), lit("binop")), [lit(true)], [
        let_("op", TStr, call("json_field_str", id("postCond"), lit("op"))),
        let_("l", TInt, call("json_field", id("postCond"), lit("left"))),
        let_("r", TInt, call("json_field", id("postCond"), lit("right"))),
        if_(
            bin("and",
                bin("==", call("json_field_str", id("l"), lit("kind")), lit("ident")),
                bin("==", call("json_field_str", id("l"), lit("name")), lit("result")),
            ),
            [
                let_("rv", TInterval, call("eval_linear", id("r"), id("pname"), id("xVal"))),
                if_(un("not", acc(id("rv"), "known")), [lit(true)], [
                    let_("rhs", TInt, acc(id("rv"), "lo")),
                    match_(
                        id("op"),
                        arm(litPat(">"), bin(">", id("resVal"), id("rhs"))),
                        arm(litPat(">="), bin(">=", id("resVal"), id("rhs"))),
                        arm(litPat("<"), bin("<", id("resVal"), id("rhs"))),
                        arm(litPat("<="), bin("<=", id("resVal"), id("rhs"))),
                        arm(litPat("=="), bin("==", id("resVal"), id("rhs"))),
                        arm(litPat("!="), bin("!=", id("resVal"), id("rhs"))),
                        arm(wildPat(), lit(true)),
                    ),
                ]),
            ],
            [lit(true)],
        ),
    ]),
]);

const FN_VERIFY_FN_POSTS = fnDef("verify_fn_posts", [
    ["fname", TStr], ["pname", TStr], ["bodyExpr", TInt], ["contracts", TInt],
    ["idx", TInt], ["len", TInt], ["bounds", TInterval],
], TStr, [
    if_(bin(">=", id("idx"), id("len")), [lit("")], [
        let_("ct", TInt, call("json_at", id("contracts"), id("idx"))),
        let_("err1", TStr, if_(
            bin("and", bin("==", call("json_field_str", id("ct"), lit("kind")), lit("post")), call("json_has", id("ct"), lit("condition"))),
            [
                let_("pcond", TInt, call("json_field", id("ct"), lit("condition"))),
                // Test boundary witness xW: lo if hasLo, hi if hasHi, else 0
                let_("xW", TInt, if_(acc(id("bounds"), "hasLo"), [acc(id("bounds"), "lo")], [
                    if_(acc(id("bounds"), "hasHi"), [acc(id("bounds"), "hi")], [lit(0)]),
                ])),
                let_("ev", TInterval, call("eval_linear", id("bodyExpr"), id("pname"), id("xW"))),
                if_(
                    bin("and", acc(id("ev"), "known"), un("not", call("check_post_at", id("pcond"), id("pname"), id("xW"), acc(id("ev"), "lo")))),
                    [bin("+", bin("+", bin("+", bin("+", bin("+", bin("+", bin("+",
                        lit("{\"error\":\"contract_failure\",\"function\":\""), id("fname")),
                        lit("\",\"counterexample\":{\"")), id("pname")),
                        lit("\":")), call("intToString", id("xW"))),
                        lit(",\"result\":")), bin("+", call("intToString", acc(id("ev"), "lo")), lit("}}")))],
                    [lit("")],
                ),
            ],
            [lit("")],
        )),
        if_(bin("!=", id("err1"), lit("")), [id("err1")], [
            call("verify_fn_posts", id("fname"), id("pname"), id("bodyExpr"), id("contracts"), bin("+", id("idx"), lit(1)), id("len"), id("bounds")),
        ]),
    ]),
]);

const FN_VERIFY_CONTRACTS = fnDef("verify_contracts", [
    ["defMap", TInt], ["idx", TInt], ["len", TInt],
], TStr, [
    if_(bin(">=", id("idx"), id("len")), [lit("")], [
        let_("d", TInt, call("map_get", id("defMap"), call("intToString", id("idx")), lit(-1))),
        let_("err1", TStr, if_(
            bin("==", call("json_field_str", id("d"), lit("kind")), lit("fn")),
            [
                let_("cts", TInt, call("json_field", id("d"), lit("contracts"))),
                let_("clen", TInt, call("json_len", id("cts"))),
                let_("ps", TInt, call("json_field", id("d"), lit("params"))),
                let_("bd", TInt, call("json_field", id("d"), lit("body"))),
                if_(bin("and", bin(">", id("clen"), lit(0)), bin("and", bin("==", call("json_len", id("ps")), lit(1)), bin("==", call("json_len", id("bd")), lit(1)))), [
                    let_("fname", TStr, call("json_field_str", id("d"), lit("name"))),
                    let_("pname", TStr, call("json_field_str", call("json_at", id("ps"), lit(0)), lit("name"))),
                    let_("initI", TInterval, recExpr("Interval", { known: lit(false), lo: lit(0), hi: lit(0), hasLo: lit(false), hasHi: lit(false) })),
                    let_("bnds", TInterval, call("merge_pre_contracts", id("cts"), lit(0), id("clen"), id("pname"), id("initI"))),
                    // Skip unsatisfiable preconditions (lo > hi)
                    if_(bin("and", acc(id("bnds"), "hasLo"), bin("and", acc(id("bnds"), "hasHi"), bin(">", acc(id("bnds"), "lo"), acc(id("bnds"), "hi")))), [lit("")], [
                        call("verify_fn_posts", id("fname"), id("pname"), call("json_at", id("bd"), lit(0)), id("cts"), lit(0), id("clen"), id("bnds")),
                    ]),
                ], [lit("")]),
            ],
            [lit("")],
        )),
        if_(bin("!=", id("err1"), lit("")), [id("err1")], [call("verify_contracts", id("defMap"), bin("+", id("idx"), lit(1)), id("len"))]),
    ]),
]);

// =============================================================================
// 6. Registration into ModCtx & Type Pool
// =============================================================================

const FN_ADD_NAME = fnDef("add_name", [["ctx", TModCtx], ["nm", TStr]], TModCtx, [
    let_("c", TInt, acc(id("ctx"), "allNameCnt")),
    updateModCtx("ctx", {
        allNames: call("map_set", acc(id("ctx"), "allNames"), call("intToString", id("c")), id("nm")),
        allNameCnt: bin("+", id("c"), lit(1)),
    }),
]);

const FN_REG_BUILTINS = fnDef("reg_builtins", [
    ["ctx", TModCtx], ["scan", TScanRes], ["idx", TInt], ["len", TInt],
], TModCtx, [
    if_(bin(">=", id("idx"), id("len")), [id("ctx")], [
        let_("bname", TStr, call("map_get", acc(id("scan"), "builtinList"), call("intToString", id("idx")), lit(""))),
        let_("sig", TBuiltinSig, call("builtin_sig", acc(id("scan"), "bmeta"), id("bname"))),
        let_("fIdx", TInt, acc(id("ctx"), "nextFnIdx")),
        let_("c1", TModCtx, call("add_name", id("ctx"), id("bname"))),
        let_("cNext", TModCtx, updateModCtx("c1", {
            fnIdx: call("map_set", acc(id("c1"), "fnIdx"), id("bname"), id("fIdx")),
            fnRetWasm: call("map_set", acc(id("c1"), "fnRetWasm"), id("bname"), acc(id("sig"), "retWasm")),
            fnRetEdict: call("map_set", acc(id("c1"), "fnRetEdict"), id("bname"), acc(id("sig"), "retEdict")),
            fnParams: call("map_set", acc(id("c1"), "fnParams"), id("bname"), acc(id("sig"), "params")),
            fnIsUser: call("map_set", acc(id("c1"), "fnIsUser"), id("bname"), lit(0)),
            fnIsIo: call("map_set", acc(id("c1"), "fnIsIo"), id("bname"), if_(acc(id("sig"), "isIo"), [lit(1)], [lit(0)])),
            strConcatFnIdx: if_(bin("==", id("bname"), lit("string_concat")), [id("fIdx")], [acc(id("c1"), "strConcatFnIdx")]),
            intToStrFnIdx: if_(bin("==", id("bname"), lit("intToString")), [id("fIdx")], [acc(id("c1"), "intToStrFnIdx")]),
            floatToStrFnIdx: if_(bin("==", id("bname"), lit("floatToString")), [id("fIdx")], [acc(id("c1"), "floatToStrFnIdx")]),
            boolToStrFnIdx: if_(bin("==", id("bname"), lit("boolToString")), [id("fIdx")], [acc(id("c1"), "boolToStrFnIdx")]),
            int64ToStrFnIdx: if_(bin("==", id("bname"), lit("int64ToString")), [id("fIdx")], [acc(id("c1"), "int64ToStrFnIdx")]),
            nextFnIdx: bin("+", id("fIdx"), lit(1)),
        })),
        call("reg_builtins", id("cNext"), id("scan"), bin("+", id("idx"), lit(1)), id("len")),
    ]),
]);

const FN_REG_EXT_IMPS = fnDef("reg_ext_imps", [
    ["ctx", TModCtx], ["scan", TScanRes], ["idx", TInt], ["len", TInt],
], TModCtx, [
    if_(bin(">=", id("idx"), id("len")), [id("ctx")], [
        let_("nm", TStr, call("map_get", acc(id("scan"), "extImpList"), call("intToString", id("idx")), lit(""))),
        let_("pstr", TStr, call("map_get", acc(id("scan"), "extImpParams"), id("nm"), lit(""))),
        let_("retW", TInt, call("map_get", acc(id("scan"), "extImpRetW"), id("nm"), lit(0x7F))),
        let_("retE", TStr, call("map_get", acc(id("scan"), "extImpRetE"), id("nm"), lit("Int"))),
        let_("fIdx", TInt, acc(id("ctx"), "nextFnIdx")),
        let_("c1", TModCtx, call("add_name", id("ctx"), id("nm"))),
        let_("cNext", TModCtx, updateModCtx("c1", {
            fnIdx: call("map_set", acc(id("c1"), "fnIdx"), id("nm"), id("fIdx")),
            fnRetWasm: call("map_set", acc(id("c1"), "fnRetWasm"), id("nm"), id("retW")),
            fnRetEdict: call("map_set", acc(id("c1"), "fnRetEdict"), id("nm"), id("retE")),
            fnParams: call("map_set", acc(id("c1"), "fnParams"), id("nm"), id("pstr")),
            fnIsUser: call("map_set", acc(id("c1"), "fnIsUser"), id("nm"), lit(0)),
            fnIsIo: call("map_set", acc(id("c1"), "fnIsIo"), id("nm"), lit(0)),
            nextFnIdx: bin("+", id("fIdx"), lit(1)),
        })),
        call("reg_ext_imps", id("cNext"), id("scan"), bin("+", id("idx"), lit(1)), id("len")),
    ]),
]);

const FN_REG_HOF_ONE = fnDef("reg_hof_one", [
    ["ctx", TModCtx], ["scan", TScanRes], ["hname", TStr], ["pstr", TStr], ["retE", TStr],
], TModCtx, [
    if_(un("not", call("map_has", acc(id("scan"), "hofs"), id("hname"))), [id("ctx")], [
        let_("fIdx", TInt, acc(id("ctx"), "nextFnIdx")),
        let_("c1", TModCtx, call("add_name", id("ctx"), id("hname"))),
        updateModCtx("c1", {
            fnIdx: call("map_set", acc(id("c1"), "fnIdx"), id("hname"), id("fIdx")),
            fnRetWasm: call("map_set", acc(id("c1"), "fnRetWasm"), id("hname"), call("edict_to_wasm", id("retE"))),
            fnRetEdict: call("map_set", acc(id("c1"), "fnRetEdict"), id("hname"), id("retE")),
            fnParams: call("map_set", acc(id("c1"), "fnParams"), id("hname"), id("pstr")),
            fnIsUser: call("map_set", acc(id("c1"), "fnIsUser"), id("hname"), lit(0)),
            fnIsIo: call("map_set", acc(id("c1"), "fnIsIo"), id("hname"), lit(0)),
            strConcatFnIdx: if_(bin("==", id("hname"), lit("string_concat")), [id("fIdx")], [acc(id("c1"), "strConcatFnIdx")]),
            intToStrFnIdx: if_(bin("==", id("hname"), lit("intToString")), [id("fIdx")], [acc(id("c1"), "intToStrFnIdx")]),
            floatToStrFnIdx: if_(bin("==", id("hname"), lit("floatToString")), [id("fIdx")], [acc(id("c1"), "floatToStrFnIdx")]),
            boolToStrFnIdx: if_(bin("==", id("hname"), lit("boolToString")), [id("fIdx")], [acc(id("c1"), "boolToStrFnIdx")]),
            int64ToStrFnIdx: if_(bin("==", id("hname"), lit("int64ToString")), [id("fIdx")], [acc(id("c1"), "int64ToStrFnIdx")]),
            nextFnIdx: bin("+", id("fIdx"), lit(1)),
        }),
    ]),
]);

const FN_REG_FN_PARAM_EDICTS = fnDef("reg_fn_param_edicts", [
    ["m", TInt], ["fname", TStr], ["ps", TInt], ["idx", TInt], ["len", TInt], ["aliasMap", TInt],
], TInt, [
    if_(bin(">=", id("idx"), id("len")), [id("m")], [
        let_("p", TInt, call("json_at", id("ps"), id("idx"))),
        let_("et", TStr, if_(call("json_has", id("p"), lit("type")), [call("type_to_edict", call("json_field", id("p"), lit("type")), id("aliasMap"))], [lit("")])),
        let_("key", TStr, bin("+", bin("+", id("fname"), lit("#")), call("intToString", id("idx")))),
        call("reg_fn_param_edicts", call("map_set", id("m"), id("key"), id("et")), id("fname"), id("ps"), bin("+", id("idx"), lit(1)), id("len"), id("aliasMap")),
    ]),
]);

const FN_REG_REC_FIELDS = fnDef("reg_rec_fields", [
    ["ctx", TModCtx], ["recName", TStr], ["fs", TInt], ["idx", TInt], ["len", TInt],
], TModCtx, [
    if_(bin(">=", id("idx"), id("len")), [id("ctx")], [
        let_("f", TInt, call("json_at", id("fs"), id("idx"))),
        let_("fname", TStr, call("json_field_str", id("f"), lit("name"))),
        let_("ft", TInt, call("json_field", id("f"), lit("type"))),
        let_("key", TStr, bin("+", bin("+", id("recName"), lit(".")), id("fname"))),
        let_("cNext", TModCtx, updateModCtx("ctx", {
            recFieldOff: call("map_set", acc(id("ctx"), "recFieldOff"), id("key"), bin("*", id("idx"), lit(8))),
            recFieldWasm: call("map_set", acc(id("ctx"), "recFieldWasm"), id("key"), call("type_to_wasm", id("ft"), acc(id("ctx"), "recFieldEdict"))),
            recFieldEdict: call("map_set", acc(id("ctx"), "recFieldEdict"), id("key"), call("type_to_edict", id("ft"), acc(id("ctx"), "recFieldEdict"))),
        })),
        call("reg_rec_fields", id("cNext"), id("recName"), id("fs"), bin("+", id("idx"), lit(1)), id("len")),
    ]),
]);

const FN_REG_VAR_FIELDS = fnDef("reg_var_fields", [
    ["ctx", TModCtx], ["prefix", TStr], ["fs", TInt], ["idx", TInt], ["len", TInt],
], TModCtx, [
    if_(bin(">=", id("idx"), id("len")), [id("ctx")], [
        let_("f", TInt, call("json_at", id("fs"), id("idx"))),
        let_("fname", TStr, call("json_field_str", id("f"), lit("name"))),
        let_("ft", TInt, call("json_field", id("f"), lit("type"))),
        let_("off", TInt, bin("+", lit(8), bin("*", id("idx"), lit(8)))),
        let_("wt", TInt, call("type_to_wasm", id("ft"), acc(id("ctx"), "recFieldEdict"))),
        let_("et", TStr, call("type_to_edict", id("ft"), acc(id("ctx"), "recFieldEdict"))),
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
    ]),
]);

const FN_REG_ENUM_VARIANTS = fnDef("reg_enum_variants", [
    ["ctx", TModCtx], ["enumName", TStr], ["vs", TInt], ["idx", TInt], ["len", TInt],
], TModCtx, [
    if_(bin(">=", id("idx"), id("len")), [id("ctx")], [
        let_("v", TInt, call("json_at", id("vs"), id("idx"))),
        let_("vname", TStr, call("json_field_str", id("v"), lit("name"))),
        let_("fs", TInt, call("json_field", id("v"), lit("fields"))),
        let_("flen", TInt, call("json_len", id("fs"))),
        let_("prefix", TStr, bin("+", bin("+", id("enumName"), lit(".")), id("vname"))),
        let_("c1", TModCtx, updateModCtx("ctx", {
            enumTag: call("map_set", acc(id("ctx"), "enumTag"), id("prefix"), id("idx")),
            enumSize: call("map_set", acc(id("ctx"), "enumSize"), id("prefix"), bin("+", lit(8), bin("*", id("flen"), lit(8)))),
        })),
        let_("c2", TModCtx, call("reg_var_fields", id("c1"), id("prefix"), id("fs"), lit(0), id("flen"))),
        call("reg_enum_variants", id("c2"), id("enumName"), id("vs"), bin("+", id("idx"), lit(1)), id("len")),
    ]),
]);

const FN_REG_DEFS = fnDef("reg_defs", [
    ["ctx", TModCtx], ["defMap", TInt], ["idx", TInt], ["len", TInt], ["useDce", TBool], ["reachable", TInt],
], TModCtx, [
    if_(bin(">=", id("idx"), id("len")), [id("ctx")], [
        let_("d", TInt, call("map_get", id("defMap"), call("intToString", id("idx")), lit(-1))),
        let_("k", TStr, call("json_field_str", id("d"), lit("kind"))),
        let_("cNext", TModCtx, match_(
            id("k"),
            arm(litPat("record"), blk(
                let_("rname", TStr, call("json_field_str", id("d"), lit("name"))),
                let_("fs", TInt, call("json_field", id("d"), lit("fields"))),
                let_("flen", TInt, call("json_len", id("fs"))),
                let_("c1", TModCtx, updateModCtx("ctx", {
                    recSize: call("map_set", acc(id("ctx"), "recSize"), id("rname"), bin("*", id("flen"), lit(8))),
                })),
                call("reg_rec_fields", id("c1"), id("rname"), id("fs"), lit(0), id("flen")),
            )),
            arm(litPat("enum"), blk(
                let_("ename", TStr, call("json_field_str", id("d"), lit("name"))),
                let_("vs", TInt, call("json_field", id("d"), lit("variants"))),
                call("reg_enum_variants", id("ctx"), id("ename"), id("vs"), lit(0), call("json_len", id("vs"))),
            )),
            arm(litPat("const"), blk(
                let_("cname", TStr, call("json_field_str", id("d"), lit("name"))),
                let_("ct", TInt, call("json_field", id("d"), lit("type"))),
                let_("gIdx", TInt, acc(id("ctx"), "nextGlobalIdx")),
                let_("c1", TModCtx, call("add_name", id("ctx"), id("cname"))),
                updateModCtx("c1", {
                    constIdx: call("map_set", acc(id("c1"), "constIdx"), id("cname"), id("gIdx")),
                    constWasm: call("map_set", acc(id("c1"), "constWasm"), id("cname"), call("type_to_wasm", id("ct"), acc(id("c1"), "recFieldEdict"))),
                    constEdict: call("map_set", acc(id("c1"), "constEdict"), id("cname"), call("type_to_edict", id("ct"), acc(id("c1"), "recFieldEdict"))),
                    nextGlobalIdx: bin("+", id("gIdx"), lit(1)),
                }),
            )),
            arm(litPat("fn"), blk(
                let_("fname", TStr, call("json_field_str", id("d"), lit("name"))),
                if_(bin("and", id("useDce"), un("not", call("map_has", id("reachable"), id("fname")))), [id("ctx")], [
                    let_("ps", TInt, call("json_field", id("d"), lit("params"))),
                    let_("plen", TInt, call("json_len", id("ps"))),
                    let_("pstr", TStr, call("build_param_str", lit(""), id("ps"), lit(0), id("plen"), acc(id("ctx"), "recFieldEdict"))),
                    let_("rt", TInt, call("json_field", id("d"), lit("returnType"))),
                    let_("bd", TInt, call("json_field", id("d"), lit("body"))),
                    let_("retW", TInt, if_(bin("==", call("json_len", id("bd")), lit(0)), [lit(0x40)], [call("type_to_wasm", id("rt"), acc(id("ctx"), "recFieldEdict"))])),
                    let_("retE", TStr, call("type_to_edict", id("rt"), acc(id("ctx"), "recFieldEdict"))),
                    let_("effs", TInt, call("json_field", id("d"), lit("effects"))),
                    let_("isIo", TBool, call("has_io_effect", id("effs"), lit(0), call("json_len", id("effs")))),
                    let_("fIdx", TInt, acc(id("ctx"), "nextFnIdx")),
                    let_("tIdx", TInt, acc(id("ctx"), "nextTableIdx")),
                    let_("c1", TModCtx, call("add_name", id("ctx"), id("fname"))),
                    updateModCtx("c1", {
                        fnIdx: call("map_set", acc(id("c1"), "fnIdx"), id("fname"), id("fIdx")),
                        fnRetWasm: call("map_set", acc(id("c1"), "fnRetWasm"), id("fname"), id("retW")),
                        fnRetEdict: call("map_set", acc(id("c1"), "fnRetEdict"), id("fname"), id("retE")),
                        fnParams: call("map_set", acc(id("c1"), "fnParams"), id("fname"), id("pstr")),
                        fnParamEdict: call("reg_fn_param_edicts", acc(id("c1"), "fnParamEdict"), id("fname"), id("ps"), lit(0), id("plen"), acc(id("c1"), "recFieldEdict")),
                        fnIsUser: call("map_set", acc(id("c1"), "fnIsUser"), id("fname"), lit(1)),
                        fnIsIo: call("map_set", acc(id("c1"), "fnIsIo"), id("fname"), if_(id("isIo"), [lit(1)], [lit(0)])),
                        fnTableIdx: call("map_set", acc(id("c1"), "fnTableIdx"), id("fname"), id("tIdx")),
                        nextFnIdx: bin("+", id("fIdx"), lit(1)),
                        nextTableIdx: bin("+", id("tIdx"), lit(1)),
                    }),
                ]),
            )),
            arm(wildPat(), id("ctx")),
        )),
        call("reg_defs", id("cNext"), id("defMap"), bin("+", id("idx"), lit(1)), id("len"), id("useDce"), id("reachable")),
    ]),
]);

const FN_REG_LAMBDAS = fnDef("reg_lambdas", [
    ["ctx", TModCtx], ["scan", TScanRes], ["idx", TInt], ["len", TInt], ["useDce", TBool], ["reachable", TInt],
], TModCtx, [
    if_(bin(">=", id("idx"), id("len")), [id("ctx")], [
        let_("idxS", TStr, call("intToString", id("idx"))),
        let_("lName", TStr, call("map_get", acc(id("scan"), "lamNames"), id("idxS"), lit(""))),
        let_("cNext", TModCtx, if_(bin("and", id("useDce"), un("not", call("map_has", id("reachable"), id("lName")))), [id("ctx")], [
            let_("lNode", TInt, call("map_get", acc(id("scan"), "lamNodes"), id("idxS"), lit(-1))),
            let_("ps", TInt, call("json_field", id("lNode"), lit("params"))),
            let_("pstr", TStr, call("build_param_str", lit(""), id("ps"), lit(0), call("json_len", id("ps")), acc(id("ctx"), "recFieldEdict"))),
            let_("fIdx", TInt, acc(id("ctx"), "nextFnIdx")),
            let_("tIdx", TInt, acc(id("ctx"), "nextTableIdx")),
            updateModCtx("ctx", {
                fnIdx: call("map_set", acc(id("ctx"), "fnIdx"), id("lName"), id("fIdx")),
                fnRetWasm: call("map_set", acc(id("ctx"), "fnRetWasm"), id("lName"), lit(0x7F)),
                fnRetEdict: call("map_set", acc(id("ctx"), "fnRetEdict"), id("lName"), lit("Int")),
                fnParams: call("map_set", acc(id("ctx"), "fnParams"), id("lName"), id("pstr")),
                fnIsUser: call("map_set", acc(id("ctx"), "fnIsUser"), id("lName"), lit(1)),
                fnIsIo: call("map_set", acc(id("ctx"), "fnIsIo"), id("lName"), lit(0)),
                fnTableIdx: call("map_set", acc(id("ctx"), "fnTableIdx"), id("lName"), id("tIdx")),
                nextFnIdx: bin("+", id("fIdx"), lit(1)),
                nextTableIdx: bin("+", id("tIdx"), lit(1)),
            }),
        ])),
        call("reg_lambdas", id("cNext"), id("scan"), bin("+", id("idx"), lit(1)), id("len"), id("useDce"), id("reachable")),
    ]),
]);

// =============================================================================
// 7. Type Pool & WASM Section Builders
// =============================================================================

const FN_ENCODE_PARAM_STR = fnDef("encode_param_str", [
    ["b", TInt], ["pstr", TStr], ["idx", TInt], ["len", TInt],
], TInt, [
    if_(bin(">=", id("idx"), id("len")), [id("b")], [
        let_("ch", TInt, call("string_charCodeAt", id("pstr"), id("idx"))),
        let_("wt", TInt, if_(bin("==", id("ch"), lit(102)), [lit(0x7C)], [
            if_(bin("==", id("ch"), lit(108)), [lit(0x7E)], [lit(0x7F)]),
        ])),
        call("encode_param_str", call("bytes_push", id("b"), id("wt")), id("pstr"), bin("+", id("idx"), lit(1)), id("len")),
    ]),
]);

const FN_TYPE_POOL_ADD = fnDef("type_pool_add", [
    ["pool", TTypePool], ["pstr", TStr], ["retWasm", TInt],
], TTypePool, [
    let_("key", TStr, bin("+", bin("+", id("pstr"), lit("->")), call("intToString", id("retWasm")))),
    if_(call("map_has", acc(id("pool"), "sigMap"), id("key")), [id("pool")], [
        let_("idx", TInt, acc(id("pool"), "count")),
        let_("plen", TInt, call("string_length", id("pstr"))),
        let_("e1", TInt, call("bytes_push", acc(id("pool"), "entries"), lit(0x60))),
        let_("e2", TInt, call("encode_u32", id("e1"), id("plen"))),
        let_("e3", TInt, call("encode_param_str", id("e2"), id("pstr"), lit(0), id("plen"))),
        let_("e4", TInt, if_(bin("==", id("retWasm"), lit(0x40)), [call("bytes_push", id("e3"), lit(0))], [call("bytes_push", pushBytes(id("e3"), 1), id("retWasm"))])),
        recExpr("TypePool", {
            sigMap: call("map_set", acc(id("pool"), "sigMap"), id("key"), id("idx")),
            entries: id("e4"),
            count: bin("+", id("idx"), lit(1)),
        }),
    ]),
]);

const FN_TYPE_POOL_GET = fnDef("type_pool_get", [
    ["sigMap", TInt], ["pstr", TStr], ["retWasm", TInt],
], TInt, [
    let_("key", TStr, bin("+", bin("+", id("pstr"), lit("->")), call("intToString", id("retWasm")))),
    call("map_get", id("sigMap"), id("key"), lit(0)),
]);

const FN_POOL_ADD_IMPS = fnDef("pool_add_imps", [
    ["pool", TTypePool], ["listMap", TInt], ["ctx", TModCtx], ["idx", TInt], ["len", TInt],
], TTypePool, [
    if_(bin(">=", id("idx"), id("len")), [id("pool")], [
        let_("nm", TStr, call("map_get", id("listMap"), call("intToString", id("idx")), lit(""))),
        let_("pstr", TStr, call("map_get", acc(id("ctx"), "fnParams"), id("nm"), lit(""))),
        let_("retW", TInt, call("map_get", acc(id("ctx"), "fnRetWasm"), id("nm"), lit(0x7F))),
        call("pool_add_imps", call("type_pool_add", id("pool"), id("pstr"), id("retW")), id("listMap"), id("ctx"), bin("+", id("idx"), lit(1)), id("len")),
    ]),
]);

const FN_POOL_ADD_IND = fnDef("pool_add_ind", [
    ["pool", TTypePool], ["scan", TScanRes], ["idx", TInt], ["len", TInt],
], TTypePool, [
    if_(bin(">=", id("idx"), id("len")), [id("pool")], [
        let_("idxS", TStr, call("intToString", id("idx"))),
        let_("pstr", TStr, call("map_get", acc(id("scan"), "indSigList"), id("idxS"), lit("i"))),
        let_("retW", TInt, call("map_get", acc(id("scan"), "indSigRet"), id("idxS"), lit(0x7F))),
        call("pool_add_ind", call("type_pool_add", id("pool"), id("pstr"), id("retW")), id("scan"), bin("+", id("idx"), lit(1)), id("len")),
    ]),
]);

const FN_POOL_ADD_USER_FNS = fnDef("pool_add_user_fns", [
    ["pool", TTypePool], ["defMap", TInt], ["ctx", TModCtx], ["idx", TInt], ["len", TInt],
], TTypePool, [
    if_(bin(">=", id("idx"), id("len")), [id("pool")], [
        let_("d", TInt, call("map_get", id("defMap"), call("intToString", id("idx")), lit(-1))),
        let_("k", TStr, call("json_field_str", id("d"), lit("kind"))),
        let_("pNext", TTypePool, if_(
            bin("==", id("k"), lit("fn")),
            [
                let_("fname", TStr, call("json_field_str", id("d"), lit("name"))),
                if_(call("map_has", acc(id("ctx"), "fnIdx"), id("fname")), [
                    let_("pstr", TStr, bin("+", lit("i"), call("map_get", acc(id("ctx"), "fnParams"), id("fname"), lit("")))),
                    let_("retW", TInt, call("map_get", acc(id("ctx"), "fnRetWasm"), id("fname"), lit(0x7F))),
                    call("type_pool_add", id("pool"), id("pstr"), id("retW")),
                ], [id("pool")]),
            ],
            [id("pool")],
        )),
        call("pool_add_user_fns", id("pNext"), id("defMap"), id("ctx"), bin("+", id("idx"), lit(1)), id("len")),
    ]),
]);

const FN_POOL_ADD_LAMBDAS = fnDef("pool_add_lambdas", [
    ["pool", TTypePool], ["scan", TScanRes], ["ctx", TModCtx], ["idx", TInt], ["len", TInt],
], TTypePool, [
    if_(bin(">=", id("idx"), id("len")), [id("pool")], [
        let_("lName", TStr, call("map_get", acc(id("scan"), "lamNames"), call("intToString", id("idx")), lit(""))),
        let_("pNext", TTypePool, if_(call("map_has", acc(id("ctx"), "fnIdx"), id("lName")), [
            let_("pstr", TStr, bin("+", lit("i"), call("map_get", acc(id("ctx"), "fnParams"), id("lName"), lit("")))),
            let_("retW", TInt, call("map_get", acc(id("ctx"), "fnRetWasm"), id("lName"), lit(0x7F))),
            call("type_pool_add", id("pool"), id("pstr"), id("retW")),
        ], [id("pool")])),
        call("pool_add_lambdas", id("pNext"), id("scan"), id("ctx"), bin("+", id("idx"), lit(1)), id("len")),
    ]),
]);

const FN_COUNT_EXPORT_TRAMPS = fnDef("count_export_tramps", [
    ["defMap", TInt], ["ctx", TModCtx], ["idx", TInt], ["len", TInt], ["acc", TInt],
], TInt, [
    if_(bin(">=", id("idx"), id("len")), [id("acc")], [
        let_("d", TInt, call("map_get", id("defMap"), call("intToString", id("idx")), lit(-1))),
        let_("inc", TInt, if_(
            bin("and", call("is_exported_fn", id("d")), call("map_has", acc(id("ctx"), "fnIdx"), call("json_field_str", id("d"), lit("name")))),
            [lit(1)], [lit(0)],
        )),
        call("count_export_tramps", id("defMap"), id("ctx"), bin("+", id("idx"), lit(1)), id("len"), bin("+", id("acc"), id("inc"))),
    ]),
]);

const FN_POOL_ADD_EXPORT_TRAMPS = fnDef("pool_add_export_tramps", [
    ["pool", TTypePool], ["defMap", TInt], ["ctx", TModCtx], ["idx", TInt], ["len", TInt],
], TTypePool, [
    if_(bin(">=", id("idx"), id("len")), [id("pool")], [
        let_("d", TInt, call("map_get", id("defMap"), call("intToString", id("idx")), lit(-1))),
        let_("pNext", TTypePool, if_(call("is_exported_fn", id("d")), [
            let_("fname", TStr, call("json_field_str", id("d"), lit("name"))),
            if_(call("map_has", acc(id("ctx"), "fnIdx"), id("fname")), [
                let_("pstr", TStr, call("map_get", acc(id("ctx"), "fnParams"), id("fname"), lit(""))),
                let_("retW", TInt, call("map_get", acc(id("ctx"), "fnRetWasm"), id("fname"), lit(0x7F))),
                call("type_pool_add", id("pool"), id("pstr"), id("retW")),
            ], [id("pool")]),
        ], [id("pool")])),
        call("pool_add_export_tramps", id("pNext"), id("defMap"), id("ctx"), bin("+", id("idx"), lit(1)), id("len")),
    ]),
]);

const FN_BUILD_FN_SEC_TRAMPS = fnDef("build_fn_sec_tramps", [
    ["b", TInt], ["defMap", TInt], ["ctx", TModCtx], ["idx", TInt], ["len", TInt],
], TInt, [
    if_(bin(">=", id("idx"), id("len")), [id("b")], [
        let_("d", TInt, call("map_get", id("defMap"), call("intToString", id("idx")), lit(-1))),
        let_("bNext", TInt, if_(call("is_exported_fn", id("d")), [
            let_("fname", TStr, call("json_field_str", id("d"), lit("name"))),
            if_(call("map_has", acc(id("ctx"), "fnIdx"), id("fname")), [
                let_("pstr", TStr, call("map_get", acc(id("ctx"), "fnParams"), id("fname"), lit(""))),
                let_("retW", TInt, call("map_get", acc(id("ctx"), "fnRetWasm"), id("fname"), lit(0x7F))),
                call("encode_u32", id("b"), call("type_pool_get", acc(id("ctx"), "typeSigMap"), id("pstr"), id("retW"))),
            ], [id("b")]),
        ], [id("b")])),
        call("build_fn_sec_tramps", id("bNext"), id("defMap"), id("ctx"), bin("+", id("idx"), lit(1)), id("len")),
    ]),
]);

// ABI manifest hash helper: matches src/codegen/ts-bridge.ts computeAbiHash() bit-for-bit
const FN_ABI_STR_LT = fnDef("abi_str_lt", [["a", TStr], ["b", TStr], ["i", TInt]], TBool, [
    let_("la", TInt, call("string_length", id("a"))),
    let_("lb", TInt, call("string_length", id("b"))),
    if_(bin(">=", id("i"), id("la")), [bin("<", id("la"), id("lb"))], [
        if_(bin(">=", id("i"), id("lb")), [lit(false)], [
            let_("ca", TInt, call("string_charCodeAt", id("a"), id("i"))),
            let_("cb", TInt, call("string_charCodeAt", id("b"), id("i"))),
            if_(bin("!=", id("ca"), id("cb")), [bin("<", id("ca"), id("cb"))], [
                call("abi_str_lt", id("a"), id("b"), bin("+", id("i"), lit(1))),
            ]),
        ]),
    ]),
]);

const FN_ABI_PSTR_FMT = fnDef("abi_pstr_fmt", [["pstr", TStr], ["i", TInt], ["acc", TStr]], TStr, [
    if_(bin(">=", id("i"), call("string_length", id("pstr"))), [id("acc")], [
        let_("ch", TInt, call("string_charCodeAt", id("pstr"), id("i"))),
        let_("part", TStr, if_(bin("==", id("ch"), lit(108)), [lit("i64")], [
            if_(bin("==", id("ch"), lit(102)), [lit("f64")], [lit("i32")]),
        ])),
        let_("next", TStr, if_(bin("==", id("acc"), lit("")), [id("part")], [bin("+", bin("+", id("acc"), lit(",")), id("part"))])),
        call("abi_pstr_fmt", id("pstr"), bin("+", id("i"), lit(1)), id("next")),
    ]),
]);

const FN_ABI_RET_FMT = fnDef("abi_ret_fmt", [["retW", TInt]], TStr, [
    if_(bin("==", id("retW"), lit(0x7E)), [lit("i64")], [
        if_(bin("==", id("retW"), lit(0x7C)), [lit("f64")], [
            if_(bin("==", id("retW"), lit(0x40)), [lit("void")], [lit("i32")]),
        ]),
    ]),
]);

const FN_ABI_IS_MANIFEST_EXPORT = fnDef("abi_is_manifest_export", [["d", TInt]], TBool, [
    if_(bin("!=", call("json_field_str", id("d"), lit("kind")), lit("fn")), [lit(false)], [
        let_("fnm", TStr, call("json_field_str", id("d"), lit("name"))),
        bin("or",
            bin("==", id("fnm"), lit("main")),
            bin("and",
                call("json_has", id("d"), lit("export")),
                bin("and",
                    bin("==", call("json_kind", call("json_field", id("d"), lit("export"))), lit("bool")),
                    call("json_bool", call("json_field", id("d"), lit("export"))),
                ),
            ),
        ),
    ]),
]);

const FN_ABI_FIND_MIN_IDX = fnDef("abi_find_min_idx", [
    ["defMap", TInt], ["used", TInt], ["idx", TInt], ["len", TInt], ["bestIdx", TInt], ["bestName", TStr],
], TInt, [
    if_(bin(">=", id("idx"), id("len")), [id("bestIdx")], [
        let_("d", TInt, call("map_get", id("defMap"), call("intToString", id("idx")), lit(-1))),
        if_(call("abi_is_manifest_export", id("d")), [
            let_("nm", TStr, call("json_field_str", id("d"), lit("name"))),
            if_(un("not", call("map_has", id("used"), id("nm"))), [
                if_(bin("or", bin("<", id("bestIdx"), lit(0)), call("abi_str_lt", id("nm"), id("bestName"), lit(0))), [
                    call("abi_find_min_idx", id("defMap"), id("used"), bin("+", id("idx"), lit(1)), id("len"), id("idx"), id("nm")),
                ], [call("abi_find_min_idx", id("defMap"), id("used"), bin("+", id("idx"), lit(1)), id("len"), id("bestIdx"), id("bestName"))]),
            ], [call("abi_find_min_idx", id("defMap"), id("used"), bin("+", id("idx"), lit(1)), id("len"), id("bestIdx"), id("bestName"))]),
        ], [call("abi_find_min_idx", id("defMap"), id("used"), bin("+", id("idx"), lit(1)), id("len"), id("bestIdx"), id("bestName"))]),
    ]),
]);

const FN_ABI_BUILD_CANON = fnDef("abi_build_canon", [
    ["defMap", TInt], ["ctx", TModCtx], ["dlen", TInt], ["used", TInt], ["acc", TStr],
], TStr, [
    let_("mi", TInt, call("abi_find_min_idx", id("defMap"), id("used"), lit(0), id("dlen"), lit(-1), lit(""))),
    if_(bin("<", id("mi"), lit(0)), [id("acc")], [
        let_("d", TInt, call("map_get", id("defMap"), call("intToString", id("mi")), lit(-1))),
        let_("nm", TStr, call("json_field_str", id("d"), lit("name"))),
        let_("pstr", TStr, call("map_get", acc(id("ctx"), "fnParams"), id("nm"), lit(""))),
        let_("retW", TInt, call("map_get", acc(id("ctx"), "fnRetWasm"), id("nm"), lit(0x7F))),
        let_("entry", TStr, bin("+", bin("+", bin("+", bin("+", bin("+", bin("+", lit("\""), id("nm")), lit("\"(")),
            call("abi_pstr_fmt", id("pstr"), lit(0), lit(""))), lit(")->")), call("abi_ret_fmt", id("retW"))), lit(";"))),
        call("abi_build_canon", id("defMap"), id("ctx"), id("dlen"), call("map_set", id("used"), id("nm"), lit(1)), bin("+", id("acc"), id("entry"))),
    ]),
]);

const FN_ABI_FNV1A = fnDef("abi_fnv1a", [["b", TInt], ["i", TInt], ["len", TInt], ["h", TInt]], TInt, [
    if_(bin(">=", id("i"), id("len")), [id("h")], [
        let_("x", TInt, call("bit_xor", id("h"), call("bytes_get", id("b"), id("i")))),
        call("abi_fnv1a", id("b"), bin("+", id("i"), lit(1)), id("len"), bin("*", id("x"), lit(16777619))),
    ]),
]);

const FN_EMIT_ABI_HASH_BODY = fnDef("emit_abi_hash_body", [["abiHash", TInt]], TInt, [
    let_("body", TInt, call("bytes_push", call("encode_i32", pushBytes(call("bytes_new"), 0x00, 0x41), id("abiHash")), lit(0x0B))),
    call("bytes_concat", call("encode_u32", call("bytes_new"), call("bytes_len", id("body"))), id("body")),
]);

const FN_BUILD_EXPORT_TRAMPS = fnDef("build_export_tramps", [
    ["b", TInt], ["defMap", TInt], ["ctx", TModCtx], ["idx", TInt], ["len", TInt], ["trampIdx", TInt],
], TInt, [
    if_(bin(">=", id("idx"), id("len")), [id("b")], [
        let_("d", TInt, call("map_get", id("defMap"), call("intToString", id("idx")), lit(-1))),
        if_(call("is_exported_fn", id("d")), [
            let_("fname", TStr, call("json_field_str", id("d"), lit("name"))),
            if_(call("map_has", acc(id("ctx"), "fnIdx"), id("fname")), [
                let_("b1", TInt, call("add_export", id("b"), id("fname"), lit(0), id("trampIdx"))),
                call("build_export_tramps", id("b1"), id("defMap"), id("ctx"), bin("+", id("idx"), lit(1)), id("len"), bin("+", id("trampIdx"), lit(1))),
            ], [call("build_export_tramps", id("b"), id("defMap"), id("ctx"), bin("+", id("idx"), lit(1)), id("len"), id("trampIdx"))]),
        ], [call("build_export_tramps", id("b"), id("defMap"), id("ctx"), bin("+", id("idx"), lit(1)), id("len"), id("trampIdx"))]),
    ]),
]);

const FN_EMIT_TRAMP_GETS = fnDef("emit_tramp_gets", [["b", TInt], ["i", TInt], ["plen", TInt]], TInt, [
    if_(bin(">=", id("i"), id("plen")), [id("b")], [
        call("emit_tramp_gets", call("emit_local_get", id("b"), id("i")), bin("+", id("i"), lit(1)), id("plen")),
    ]),
]);

const FN_BUILD_TRAMP_BODIES = fnDef("build_tramp_bodies", [
    ["b", TInt], ["defMap", TInt], ["ctx", TModCtx], ["idx", TInt], ["len", TInt],
], TInt, [
    if_(bin(">=", id("idx"), id("len")), [id("b")], [
        let_("d", TInt, call("map_get", id("defMap"), call("intToString", id("idx")), lit(-1))),
        let_("bNext", TInt, if_(call("is_exported_fn", id("d")), [
            let_("fname", TStr, call("json_field_str", id("d"), lit("name"))),
            if_(call("map_has", acc(id("ctx"), "fnIdx"), id("fname")), [
                let_("intIdx", TInt, call("map_get", acc(id("ctx"), "fnIdx"), id("fname"), lit(0))),
                let_("pstr", TStr, call("map_get", acc(id("ctx"), "fnParams"), id("fname"), lit(""))),
                let_("plen", TInt, call("string_length", id("pstr"))),
                let_("t0", TInt, pushBytes(call("bytes_new"), 0x00, 0x41, 0x00)),
                let_("t1", TInt, call("emit_tramp_gets", id("t0"), lit(0), id("plen"))),
                let_("t2", TInt, call("bytes_push", call("emit_call_op", id("t1"), id("intIdx")), lit(0x0B))),
                call("bytes_concat", id("b"), call("wrap_func_body", id("t2"))),
            ], [id("b")]),
        ], [id("b")])),
        call("build_tramp_bodies", id("bNext"), id("defMap"), id("ctx"), bin("+", id("idx"), lit(1)), id("len")),
    ]),
]);

const FN_BUILD_HOST_IMPORTS = fnDef("build_host_imports", [
    ["b", TInt], ["listMap", TInt], ["modMap", TInt], ["defaultMod", TStr], ["ctx", TModCtx], ["idx", TInt], ["len", TInt],
], TInt, [
    if_(bin(">=", id("idx"), id("len")), [id("b")], [
        let_("nm", TStr, call("map_get", id("listMap"), call("intToString", id("idx")), lit(""))),
        let_("modName", TStr, if_(bin("==", id("defaultMod"), lit("")), [call("map_get", id("modMap"), id("nm"), lit("host"))], [id("defaultMod")])),
        let_("pstr", TStr, call("map_get", acc(id("ctx"), "fnParams"), id("nm"), lit(""))),
        let_("retW", TInt, call("map_get", acc(id("ctx"), "fnRetWasm"), id("nm"), lit(0x7F))),
        let_("tIdx", TInt, call("type_pool_get", acc(id("ctx"), "typeSigMap"), id("pstr"), id("retW"))),
        let_("b1", TInt, call("encode_str", id("b"), id("modName"))),
        let_("b2", TInt, call("encode_str", id("b1"), id("nm"))),
        let_("b3", TInt, call("encode_u32", call("bytes_push", id("b2"), lit(0)), id("tIdx"))),
        call("build_host_imports", id("b3"), id("listMap"), id("modMap"), id("defaultMod"), id("ctx"), bin("+", id("idx"), lit(1)), id("len")),
    ]),
]);

const FN_BUILD_FN_SEC_USER = fnDef("build_fn_sec_user", [
    ["b", TInt], ["defMap", TInt], ["ctx", TModCtx], ["idx", TInt], ["len", TInt],
], TInt, [
    if_(bin(">=", id("idx"), id("len")), [id("b")], [
        let_("d", TInt, call("map_get", id("defMap"), call("intToString", id("idx")), lit(-1))),
        let_("bNext", TInt, if_(bin("==", call("json_field_str", id("d"), lit("kind")), lit("fn")), [
            let_("fname", TStr, call("json_field_str", id("d"), lit("name"))),
            if_(call("map_has", acc(id("ctx"), "fnIdx"), id("fname")), [
                let_("pstr", TStr, bin("+", lit("i"), call("map_get", acc(id("ctx"), "fnParams"), id("fname"), lit("")))),
                let_("retW", TInt, call("map_get", acc(id("ctx"), "fnRetWasm"), id("fname"), lit(0x7F))),
                call("encode_u32", id("b"), call("type_pool_get", acc(id("ctx"), "typeSigMap"), id("pstr"), id("retW"))),
            ], [id("b")]),
        ], [id("b")])),
        call("build_fn_sec_user", id("bNext"), id("defMap"), id("ctx"), bin("+", id("idx"), lit(1)), id("len")),
    ]),
]);

const FN_BUILD_FN_SEC_LAMS = fnDef("build_fn_sec_lams", [
    ["b", TInt], ["scan", TScanRes], ["ctx", TModCtx], ["idx", TInt], ["len", TInt],
], TInt, [
    if_(bin(">=", id("idx"), id("len")), [id("b")], [
        let_("lName", TStr, call("map_get", acc(id("scan"), "lamNames"), call("intToString", id("idx")), lit(""))),
        let_("bNext", TInt, if_(call("map_has", acc(id("ctx"), "fnIdx"), id("lName")), [
            let_("pstr", TStr, bin("+", lit("i"), call("map_get", acc(id("ctx"), "fnParams"), id("lName"), lit("")))),
            let_("retW", TInt, call("map_get", acc(id("ctx"), "fnRetWasm"), id("lName"), lit(0x7F))),
            call("encode_u32", id("b"), call("type_pool_get", acc(id("ctx"), "typeSigMap"), id("pstr"), id("retW"))),
        ], [id("b")])),
        call("build_fn_sec_lams", id("bNext"), id("scan"), id("ctx"), bin("+", id("idx"), lit(1)), id("len")),
    ]),
]);

const FN_BUILD_ELEM_USER = fnDef("build_elem_user", [
    ["b", TInt], ["defMap", TInt], ["ctx", TModCtx], ["idx", TInt], ["len", TInt],
], TInt, [
    if_(bin(">=", id("idx"), id("len")), [id("b")], [
        let_("d", TInt, call("map_get", id("defMap"), call("intToString", id("idx")), lit(-1))),
        let_("bNext", TInt, if_(bin("==", call("json_field_str", id("d"), lit("kind")), lit("fn")), [
            let_("fname", TStr, call("json_field_str", id("d"), lit("name"))),
            if_(call("map_has", acc(id("ctx"), "fnIdx"), id("fname")), [
                call("encode_u32", id("b"), call("map_get", acc(id("ctx"), "fnIdx"), id("fname"), lit(0))),
            ], [id("b")]),
        ], [id("b")])),
        call("build_elem_user", id("bNext"), id("defMap"), id("ctx"), bin("+", id("idx"), lit(1)), id("len")),
    ]),
]);

const FN_BUILD_ELEM_LAMS = fnDef("build_elem_lams", [
    ["b", TInt], ["scan", TScanRes], ["ctx", TModCtx], ["idx", TInt], ["len", TInt],
], TInt, [
    if_(bin(">=", id("idx"), id("len")), [id("b")], [
        let_("lName", TStr, call("map_get", acc(id("scan"), "lamNames"), call("intToString", id("idx")), lit(""))),
        let_("bNext", TInt, if_(call("map_has", acc(id("ctx"), "fnIdx"), id("lName")), [
            call("encode_u32", id("b"), call("map_get", acc(id("ctx"), "fnIdx"), id("lName"), lit(0))),
        ], [id("b")])),
        call("build_elem_lams", id("bNext"), id("scan"), id("ctx"), bin("+", id("idx"), lit(1)), id("len")),
    ]),
]);

const FN_BUILD_CONST_GLOBALS = fnDef("build_const_globals", [
    ["b", TInt], ["defMap", TInt], ["ctx", TModCtx], ["idx", TInt], ["len", TInt],
], TInt, [
    if_(bin(">=", id("idx"), id("len")), [id("b")], [
        let_("d", TInt, call("map_get", id("defMap"), call("intToString", id("idx")), lit(-1))),
        let_("bNext", TInt, if_(bin("==", call("json_field_str", id("d"), lit("kind")), lit("const")), [
            let_("ct", TInt, call("json_field", id("d"), lit("type"))),
            let_("wt", TInt, call("type_to_wasm", id("ct"), acc(id("ctx"), "recFieldEdict"))),
            let_("valNode", TInt, call("json_field", id("d"), lit("value"))),
            let_("v", TInt, call("json_field", id("valNode"), lit("value"))),
            let_("vk", TStr, call("json_kind", id("v"))),
            let_("g1", TInt, call("bytes_push", call("bytes_push", id("b"), id("wt")), lit(0))),
            let_("g2", TInt, if_(
                bin("==", id("wt"), lit(0x7C)),
                [call("bytes_concat", call("bytes_push", id("g1"), lit(0x44)), call("bytes_from_f64_le", call("json_float", id("v"))))],
                [if_(
                    bin("==", id("wt"), lit(0x7E)),
                    [call("encode_i32", call("bytes_push", id("g1"), lit(0x42)), call("json_int", id("v")))],
                    [if_(
                        bin("==", id("vk"), lit("string")),
                        [call("encode_i32", call("bytes_push", id("g1"), lit(0x41)), call("map_get", acc(id("ctx"), "strOffsets"), call("json_str", id("v")), lit(0)))],
                        [if_(
                            bin("==", id("vk"), lit("bool")),
                            [call("encode_i32", call("bytes_push", id("g1"), lit(0x41)), if_(call("json_bool", id("v")), [lit(1)], [lit(0)]))],
                            [call("encode_i32", call("bytes_push", id("g1"), lit(0x41)), call("json_int", id("v")))],
                        )],
                    )],
                )],
            )),
            call("bytes_push", id("g2"), lit(0x0B)),
        ], [id("b")])),
        call("build_const_globals", id("bNext"), id("defMap"), id("ctx"), bin("+", id("idx"), lit(1)), id("len")),
    ]),
]);

// =============================================================================
// 8. Internal WASM Runtime Helpers + All 5 WASM-Native HOF Builtins
// =============================================================================

const FN_WRAP_FUNC_BODY = fnDef("wrap_func_body", [["bodyBytes", TInt]], TInt, [
    let_("b1", TInt, call("encode_u32", call("bytes_new"), call("bytes_len", id("bodyBytes")))),
    call("bytes_concat", id("b1"), id("bodyBytes")),
]);

function extractSingleBodyBytes(wasm: Uint8Array): Uint8Array {
    let p = 8; // skip \0asm + version
    const readU32 = (): number => {
        let res = 0, shift = 0;
        while (true) {
            const b = wasm[p++]!;
            res |= (b & 0x7F) << shift;
            if ((b & 0x80) === 0) return res >>> 0;
            shift += 7;
        }
    };
    while (p < wasm.length) {
        const secId = wasm[p++]!;
        const secLen = readU32();
        const secEnd = p + secLen;
        if (secId === 10) {
            const fnCount = readU32();
            if (fnCount !== 1) throw new Error(`Expected 1 code body, got ${fnCount}`);
            const bodyLen = readU32();
            return wasm.subarray(p, p + bodyLen);
        }
        p = secEnd;
    }
    throw new Error("Code section not found in helper module");
}

// Derived directly from Stage 0 `generateAllocHelper` so Stage 0 and Stage 2 `__alloc` are byte-for-byte identical.
const FN_EMIT_ALLOC_BODY = (() => {
    const m = new binaryen.Module();
    m.setMemory(1, 256, "memory");
    // Stage 2 global layout: global 0 = __heap_start (immut), global 1 = __heap_ptr (mut)
    m.addGlobal("__heap_start", binaryen.i32, false, m.i32.const(1024));
    m.addGlobal("__heap_ptr", binaryen.i32, true, m.i32.const(1024));
    generateAllocHelper(m);
    const b64 = Buffer.from(extractSingleBodyBytes(m.emitBinary())).toString("base64");
    return fnDef("emit_alloc_body", [], TInt, [
        call("wrap_func_body", call("bytes_from_base64", lit(b64))),
    ]);
})();

const FN_EMIT_STRING_EQ_BODY = fnDef("emit_string_eq_body", [], TInt, [
    let_("b0", TInt, pushBytes(
        call("bytes_new"),
        0x01, 0x03, 0x7F,
        0x02, 0x40,
        0x20, 0x00, 0x20, 0x01, 0x46, 0x04, 0x40, 0x41, 0x01, 0x21, 0x04, 0x0C, 0x01, 0x0B,
        0x20, 0x00, 0x28, 0x02, 0x00, 0x21, 0x02,
        0x20, 0x02, 0x20, 0x01, 0x28, 0x02, 0x00, 0x47, 0x04, 0x40, 0x41, 0x00, 0x21, 0x04, 0x0C, 0x01, 0x0B,
        0x41, 0x01, 0x21, 0x04, 0x41, 0x00, 0x21, 0x03,
        0x20, 0x02, 0x41, 0x00, 0x4A, 0x04, 0x40, 0x03, 0x40,
        0x20, 0x00, 0x20, 0x03, 0x6A, 0x2D, 0x00, 0x04,
        0x20, 0x01, 0x20, 0x03, 0x6A, 0x2D, 0x00, 0x04,
        0x47, 0x04, 0x40, 0x41, 0x00, 0x21, 0x04, 0x0C, 0x03, 0x0B,
        0x20, 0x03, 0x41, 0x01, 0x6A, 0x21, 0x03,
        0x20, 0x03, 0x20, 0x02, 0x48, 0x0D, 0x00,
        0x0B, 0x0B, 0x0B, 0x20, 0x04, 0x0B,
    )),
    call("wrap_func_body", id("b0")),
]);

const FN_EMIT_HEAP_HELPERS = fnDef("emit_heap_helpers", [], TInt, [
    let_("f0", TInt, call("wrap_func_body", pushBytes(call("bytes_new"), 0x00, 0x23, 0x01, 0x0B))),
    let_("f1", TInt, call("wrap_func_body", pushBytes(call("bytes_new"), 0x00, 0x20, 0x00, 0x24, 0x01, 0x0B))),
    let_("f2", TInt, call("wrap_func_body", pushBytes(call("bytes_new"), 0x00, 0x23, 0x00, 0x24, 0x01, 0x0B))),
    let_("f3", TInt, call("wrap_func_body", pushBytes(call("bytes_new"), 0x00, 0x23, 0x00, 0x0B))),
    call("bytes_concat", call("bytes_concat", id("f0"), id("f1")), call("bytes_concat", id("f2"), id("f3"))),
]);

// WASM-native core array & string builtins (zero JS boundary crossings!)
const FN_EMIT_ARR_LEN = fnDef("emit_arr_len", [], TInt, [
    call("wrap_func_body", pushBytes(call("bytes_new"), 0x00, 0x20, 0x00, 0x28, 0x02, 0x00, 0x0B)),
]);

const FN_EMIT_ARR_EMPTY = fnDef("emit_arr_empty", [], TInt, [
    call("wrap_func_body", pushBytes(call("bytes_new"), 0x00, 0x20, 0x00, 0x28, 0x02, 0x00, 0x45, 0x0B)),
]);

const FN_EMIT_ARR_GET = fnDef("emit_arr_get", [], TInt, [
    call("wrap_func_body", pushBytes(
        call("bytes_new"),
        0x00,
        0x20, 0x01, 0x20, 0x00, 0x28, 0x02, 0x00, 0x4F, // ge_u(idx, len)
        0x04, 0x7F, 0x41, 0x00, 0x05,
        0x20, 0x00, 0x20, 0x01, 0x41, 0x02, 0x74, 0x6A, 0x28, 0x02, 0x04,
        0x0B, 0x0B,
    )),
]);

const FN_EMIT_ARR_PUSH = fnDef("emit_arr_push", [["allocIdx", TInt]], TInt, [
    // params: p=0, val=1; locals: len=2, res=3
    let_("b0", TInt, pushBytes(
        call("bytes_new"),
        0x01, 0x02, 0x7F,
        0x20, 0x00, 0x28, 0x02, 0x00, 0x21, 0x02, // len = load(p, 0)
        0x41, 0x08, 0x20, 0x02, 0x41, 0x02, 0x74, 0x6A, 0x10, // __alloc(8 + (len<<2))
    )),
    let_("b1", TInt, pushBytes(
        call("encode_u32", id("b0"), id("allocIdx")),
        0x21, 0x03,
        0x20, 0x03, 0x20, 0x02, 0x41, 0x01, 0x6A, 0x36, 0x02, 0x00, // store(res, 0, len+1)
        0x20, 0x02, 0x41, 0x00, 0x4A, 0x04, 0x40,
        0x20, 0x03, 0x41, 0x04, 0x6A,
        0x20, 0x00, 0x41, 0x04, 0x6A,
        0x20, 0x02, 0x41, 0x02, 0x74,
        0xFC, 0x0A, 0x00, 0x00, // memory.copy
        0x0B,
        0x20, 0x03, 0x20, 0x02, 0x41, 0x02, 0x74, 0x6A, 0x20, 0x01, 0x36, 0x02, 0x04,
        0x20, 0x03, 0x0B,
    )),
    call("wrap_func_body", id("b1")),
]);

const FN_EMIT_ARR_SET = fnDef("emit_arr_set", [["allocIdx", TInt]], TInt, [
    // params: p=0, idx=1, val=2; locals: len=3, res=4
    let_("b0", TInt, pushBytes(
        call("bytes_new"),
        0x01, 0x02, 0x7F,
        0x20, 0x00, 0x28, 0x02, 0x00, 0x21, 0x03,
        0x41, 0x04, 0x20, 0x03, 0x41, 0x02, 0x74, 0x6A, 0x10,
    )),
    let_("b1", TInt, pushBytes(
        call("encode_u32", id("b0"), id("allocIdx")),
        0x21, 0x04,
        0x20, 0x04, 0x20, 0x03, 0x36, 0x02, 0x00,
        0x20, 0x03, 0x41, 0x00, 0x4A, 0x04, 0x40,
        0x20, 0x04, 0x41, 0x04, 0x6A,
        0x20, 0x00, 0x41, 0x04, 0x6A,
        0x20, 0x03, 0x41, 0x02, 0x74,
        0xFC, 0x0A, 0x00, 0x00,
        0x0B,
        0x20, 0x01, 0x20, 0x03, 0x4F, 0x45, 0x04, 0x40, // if !(idx >=u len)
        0x20, 0x04, 0x20, 0x01, 0x41, 0x02, 0x74, 0x6A, 0x20, 0x02, 0x36, 0x02, 0x04,
        0x0B,
        0x20, 0x04, 0x0B,
    )),
    call("wrap_func_body", id("b1")),
]);

const FN_EMIT_ARR_POP = fnDef("emit_arr_pop", [["allocIdx", TInt]], TInt, [
    // params: p=0; locals: len=1, nlen=2, res=3
    let_("b0", TInt, pushBytes(
        call("bytes_new"),
        0x01, 0x03, 0x7F,
        0x20, 0x00, 0x28, 0x02, 0x00, 0x21, 0x01,
        0x20, 0x01, 0x41, 0x00, 0x4A, 0x04, 0x7F, 0x20, 0x01, 0x41, 0x01, 0x6B, 0x05, 0x41, 0x00, 0x0B, 0x21, 0x02,
        0x41, 0x04, 0x20, 0x02, 0x41, 0x02, 0x74, 0x6A, 0x10,
    )),
    let_("b1", TInt, pushBytes(
        call("encode_u32", id("b0"), id("allocIdx")),
        0x21, 0x03,
        0x20, 0x03, 0x20, 0x02, 0x36, 0x02, 0x00,
        0x20, 0x02, 0x41, 0x00, 0x4A, 0x04, 0x40,
        0x20, 0x03, 0x41, 0x04, 0x6A,
        0x20, 0x00, 0x41, 0x04, 0x6A,
        0x20, 0x02, 0x41, 0x02, 0x74,
        0xFC, 0x0A, 0x00, 0x00,
        0x0B,
        0x20, 0x03, 0x0B,
    )),
    call("wrap_func_body", id("b1")),
]);

const FN_EMIT_ARR_CONCAT = fnDef("emit_arr_concat", [["allocIdx", TInt]], TInt, [
    // params: a=0, b=1; locals: la=2, lb=3, tot=4, res=5
    let_("b0", TInt, pushBytes(
        call("bytes_new"),
        0x01, 0x04, 0x7F,
        0x20, 0x00, 0x28, 0x02, 0x00, 0x21, 0x02,
        0x20, 0x01, 0x28, 0x02, 0x00, 0x21, 0x03,
        0x20, 0x02, 0x20, 0x03, 0x6A, 0x21, 0x04,
        0x41, 0x04, 0x20, 0x04, 0x41, 0x02, 0x74, 0x6A, 0x10,
    )),
    let_("b1", TInt, pushBytes(
        call("encode_u32", id("b0"), id("allocIdx")),
        0x21, 0x05,
        0x20, 0x05, 0x20, 0x04, 0x36, 0x02, 0x00,
        0x20, 0x02, 0x41, 0x00, 0x4A, 0x04, 0x40,
        0x20, 0x05, 0x41, 0x04, 0x6A,
        0x20, 0x00, 0x41, 0x04, 0x6A,
        0x20, 0x02, 0x41, 0x02, 0x74,
        0xFC, 0x0A, 0x00, 0x00,
        0x0B,
        0x20, 0x03, 0x41, 0x00, 0x4A, 0x04, 0x40,
        0x20, 0x05, 0x41, 0x04, 0x6A, 0x20, 0x02, 0x41, 0x02, 0x74, 0x6A,
        0x20, 0x01, 0x41, 0x04, 0x6A,
        0x20, 0x03, 0x41, 0x02, 0x74,
        0xFC, 0x0A, 0x00, 0x00,
        0x0B,
        0x20, 0x05, 0x0B,
    )),
    call("wrap_func_body", id("b1")),
]);

const FN_EMIT_ARR_SLICE = fnDef("emit_arr_slice", [["allocIdx", TInt]], TInt, [
    // params: p=0, s=1, e=2; locals: len=3, nlen=4, res=5
    let_("b0", TInt, pushBytes(
        call("bytes_new"),
        0x01, 0x03, 0x7F,
        0x20, 0x00, 0x28, 0x02, 0x00, 0x21, 0x03,
        0x20, 0x01, 0x41, 0x00, 0x48, 0x04, 0x40, 0x41, 0x00, 0x21, 0x01, 0x0B,
        0x20, 0x01, 0x20, 0x03, 0x4A, 0x04, 0x40, 0x20, 0x03, 0x21, 0x01, 0x0B,
        0x20, 0x02, 0x20, 0x01, 0x48, 0x04, 0x40, 0x20, 0x01, 0x21, 0x02, 0x0B,
        0x20, 0x02, 0x20, 0x03, 0x4A, 0x04, 0x40, 0x20, 0x03, 0x21, 0x02, 0x0B,
        0x20, 0x02, 0x20, 0x01, 0x6B, 0x21, 0x04,
        0x41, 0x04, 0x20, 0x04, 0x41, 0x02, 0x74, 0x6A, 0x10,
    )),
    let_("b1", TInt, pushBytes(
        call("encode_u32", id("b0"), id("allocIdx")),
        0x21, 0x05,
        0x20, 0x05, 0x20, 0x04, 0x36, 0x02, 0x00,
        0x20, 0x04, 0x41, 0x00, 0x4A, 0x04, 0x40,
        0x20, 0x05, 0x41, 0x04, 0x6A,
        0x20, 0x00, 0x41, 0x04, 0x6A, 0x20, 0x01, 0x41, 0x02, 0x74, 0x6A,
        0x20, 0x04, 0x41, 0x02, 0x74,
        0xFC, 0x0A, 0x00, 0x00,
        0x0B,
        0x20, 0x05, 0x0B,
    )),
    call("wrap_func_body", id("b1")),
]);

const FN_EMIT_ARR_CONTAINS = fnDef("emit_arr_contains", [], TInt, [
    // params: p=0, val=1; locals: len=2, i=3, found=4
    call("wrap_func_body", pushBytes(
        call("bytes_new"),
        0x01, 0x03, 0x7F,
        0x02, 0x40,
        0x20, 0x00, 0x28, 0x02, 0x00, 0x21, 0x02,
        0x41, 0x00, 0x21, 0x04,
        0x41, 0x00, 0x21, 0x03,
        0x20, 0x02, 0x41, 0x00, 0x4A, 0x04, 0x40, 0x03, 0x40,
        0x20, 0x00, 0x20, 0x03, 0x41, 0x02, 0x74, 0x6A, 0x28, 0x02, 0x04,
        0x20, 0x01, 0x46, 0x04, 0x40, 0x41, 0x01, 0x21, 0x04, 0x0C, 0x03, 0x0B,
        0x20, 0x03, 0x41, 0x01, 0x6A, 0x21, 0x03,
        0x20, 0x03, 0x20, 0x02, 0x48, 0x0D, 0x00,
        0x0B, 0x0B, 0x0B,
        0x20, 0x04, 0x0B,
    )),
]);

const FN_EMIT_ARR_REVERSE = fnDef("emit_arr_reverse", [["allocIdx", TInt]], TInt, [
    // params: p=0; locals: len=1, res=2, i=3
    let_("b0", TInt, pushBytes(
        call("bytes_new"),
        0x01, 0x03, 0x7F,
        0x20, 0x00, 0x28, 0x02, 0x00, 0x21, 0x01,
        0x41, 0x04, 0x20, 0x01, 0x41, 0x02, 0x74, 0x6A, 0x10,
    )),
    let_("b1", TInt, pushBytes(
        call("encode_u32", id("b0"), id("allocIdx")),
        0x21, 0x02,
        0x20, 0x02, 0x20, 0x01, 0x36, 0x02, 0x00,
        0x41, 0x00, 0x21, 0x03,
        0x20, 0x01, 0x41, 0x00, 0x4A, 0x04, 0x40, 0x03, 0x40,
        0x20, 0x02, 0x20, 0x03, 0x41, 0x02, 0x74, 0x6A,
        0x20, 0x00, 0x20, 0x01, 0x41, 0x01, 0x6B, 0x20, 0x03, 0x6B, 0x41, 0x02, 0x74, 0x6A, 0x28, 0x02, 0x04,
        0x36, 0x02, 0x04,
        0x20, 0x03, 0x41, 0x01, 0x6A, 0x21, 0x03,
        0x20, 0x03, 0x20, 0x01, 0x48, 0x0D, 0x00,
        0x0B, 0x0B,
        0x20, 0x02, 0x0B,
    )),
    call("wrap_func_body", id("b1")),
]);

const FN_EMIT_STR_CONCAT = fnDef("emit_str_concat", [["allocIdx", TInt]], TInt, [
    // params: a=0, b=1; locals: la=2, lb=3, res=4
    let_("b0", TInt, pushBytes(
        call("bytes_new"),
        0x01, 0x03, 0x7F,
        0x20, 0x00, 0x28, 0x02, 0x00, 0x21, 0x02,
        0x20, 0x01, 0x28, 0x02, 0x00, 0x21, 0x03,
        0x41, 0x04, 0x20, 0x02, 0x6A, 0x20, 0x03, 0x6A, 0x10,
    )),
    let_("b1", TInt, pushBytes(
        call("encode_u32", id("b0"), id("allocIdx")),
        0x21, 0x04,
        0x20, 0x04, 0x20, 0x02, 0x20, 0x03, 0x6A, 0x36, 0x02, 0x00,
        0x20, 0x02, 0x41, 0x00, 0x4A, 0x04, 0x40,
        0x20, 0x04, 0x41, 0x04, 0x6A,
        0x20, 0x00, 0x41, 0x04, 0x6A,
        0x20, 0x02,
        0xFC, 0x0A, 0x00, 0x00,
        0x0B,
        0x20, 0x03, 0x41, 0x00, 0x4A, 0x04, 0x40,
        0x20, 0x04, 0x41, 0x04, 0x6A, 0x20, 0x02, 0x6A,
        0x20, 0x01, 0x41, 0x04, 0x6A,
        0x20, 0x03,
        0xFC, 0x0A, 0x00, 0x00,
        0x0B,
        0x20, 0x04, 0x0B,
    )),
    call("wrap_func_body", id("b1")),
]);

// Schema-driven COW helper bytecode extraction directly from wasm-runtime-builtins.ts!
// Compiles each helper against Stage 2's exact global layout (__heap_start=0, __heap_ptr=1)
// with two sentinel __alloc indices to locate and parameterize every `call $__alloc` site.

interface SentinelDepImport {
    name: string;
    params: binaryen.Type[];
    ret: binaryen.Type;
}

function encode2ByteLeb(n: number): [number, number] {
    return [(n & 0x7f) | 0x80, n >>> 7];
}

function buildWasmHelperEmitterCore(
    fnName: string,
    genFn: (mod: binaryen.Module) => void,
    needsAlloc: boolean | "auto" = true,
    depImports: readonly SentinelDepImport[] = [],
): { fnDef: FunctionDef; needsAlloc: boolean; usedDeps: string[] } {
    const allCallees: SentinelDepImport[] = [
        { name: "__alloc", params: [binaryen.i32], ret: binaryen.i32 },
        ...depImports,
    ];
    const compileWithBase = (baseIdx: number): Uint8Array => {
        const m = new binaryen.Module();
        m.setMemory(1, 256, "memory");
        // Stage 2 global layout: global 0 = __heap_start (immut), global 1 = __heap_ptr (mut)
        m.addGlobal("__heap_start", binaryen.i32, false, m.i32.const(1024));
        m.addGlobal("__heap_ptr", binaryen.i32, true, m.i32.const(1024));
        for (let i = 0; i < baseIdx; i++) {
            m.addFunctionImport(`__pad_${i}`, "p", `p${i}`, binaryen.none, binaryen.none);
        }
        for (const dep of allCallees) {
            m.addFunctionImport(
                dep.name,
                "p",
                dep.name,
                dep.params.length > 0 ? binaryen.createType(dep.params) : binaryen.none,
                dep.ret,
            );
        }
        genFn(m);
        return extractSingleBodyBytes(m.emitBinary());
    };
    const bA = compileWithBase(200);
    const bB = compileWithBase(300);
    if (bA.length !== bB.length) throw new Error(`${fnName}: sentinel body length mismatch`);

    const sentinels = allCallees.map((dep, k) => ({
        name: dep.name,
        a: encode2ByteLeb(200 + k),
        b: encode2ByteLeb(300 + k),
    }));

    const chunks: string[] = [];
    const patchCallees: string[] = [];
    let start = 0;
    let i = 0;
    while (i < bA.length) {
        let matchedName: string | null = null;
        if (i + 2 < bA.length && bA[i] === 0x10 && bB[i] === 0x10) {
            for (const s of sentinels) {
                if (bA[i + 1] === s.a[0] && bA[i + 2] === s.a[1] && bB[i + 1] === s.b[0] && bB[i + 2] === s.b[1]) {
                    matchedName = s.name;
                    break;
                }
            }
        }
        if (matchedName !== null) {
            chunks.push(Buffer.from(bA.subarray(start, i + 1)).toString("base64"));
            patchCallees.push(matchedName);
            i += 3;
            start = i;
        } else {
            if (bA[i] !== bB[i]) throw new Error(`${fnName}: unexpected diff at byte ${i}`);
            i++;
        }
    }
    chunks.push(Buffer.from(bA.subarray(start)).toString("base64"));

    const allocSites = patchCallees.filter(n => n === "__alloc").length;
    const actualNeedsAlloc = needsAlloc === "auto" ? allocSites > 0 : needsAlloc;
    if (needsAlloc === true && allocSites === 0) {
        throw new Error(`${fnName}: expected at least 1 __alloc call site, found 0`);
    }
    if (needsAlloc === false && allocSites > 0) {
        throw new Error(`${fnName}: unexpected __alloc call sites (${allocSites})`);
    }

    const usedDeps: string[] = [];
    for (const dep of depImports) {
        if (patchCallees.includes(dep.name)) {
            usedDeps.push(dep.name);
        }
    }

    const paramNameFor = (callee: string): string =>
        callee === "__alloc" ? "allocIdx" : `dep_${callee}`;

    const fnParams: [string, TypeExpr][] = [];
    if (actualNeedsAlloc) fnParams.push(["allocIdx", TInt]);
    for (const depName of usedDeps) fnParams.push([paramNameFor(depName), TInt]);

    let expr: Expression = call("bytes_from_base64", lit(chunks[0]!));
    for (let k = 1; k < chunks.length; k++) {
        expr = call(
            "bytes_concat",
            call("encode_u32", expr, id(paramNameFor(patchCallees[k - 1]!))),
            call("bytes_from_base64", lit(chunks[k]!)),
        );
    }
    return {
        fnDef: fnDef(fnName, fnParams, TInt, [call("wrap_func_body", expr)]),
        needsAlloc: actualNeedsAlloc,
        usedDeps,
    };
}

function buildWasmHelperEmitter(fnName: string, genFn: (mod: binaryen.Module) => void, needsAlloc = true): FunctionDef {
    return buildWasmHelperEmitterCore(fnName, genFn, needsAlloc).fnDef;
}

interface Round3Stage2Spec {
    name: string;
    emitFnName: string;
    wasmParams: string;
    retWasm: number;
    retEdict: string;
    needsAlloc: boolean;
    usedDeps: string[];
    fnDef: FunctionDef;
}

const INTERNAL_HELPER_SIGS: Record<string, { wasmParams: string; retWasm: number; retEdict: string; params: binaryen.Type[]; ret: binaryen.Type; deps: string[] }> = {
    __sha256_raw: { wasmParams: "iii", retWasm: 0x7F, retEdict: "Int", params: [binaryen.i32, binaryen.i32, binaryen.i32], ret: binaryen.i32, deps: [] },
    __sha256_compress: { wasmParams: "ii", retWasm: 0x7F, retEdict: "Int", params: [binaryen.i32, binaryen.i32], ret: binaryen.i32, deps: [] },
    __md5_raw: { wasmParams: "iii", retWasm: 0x7F, retEdict: "Int", params: [binaryen.i32, binaryen.i32, binaryen.i32], ret: binaryen.i32, deps: [] },
    __hmac_core: { wasmParams: "iiii", retWasm: 0x7F, retEdict: "String", params: [binaryen.i32, binaryen.i32, binaryen.i32, binaryen.i32], ret: binaryen.i32, deps: ["__sha256_raw", "__md5_raw"] },
    __regex_compile: { wasmParams: "i", retWasm: 0x7F, retEdict: "Int", params: [binaryen.i32], ret: binaryen.i32, deps: [] },
    __regex_precompile_static: { wasmParams: "i", retWasm: 0x7F, retEdict: "Bytes", params: [binaryen.i32], ret: binaryen.i32, deps: ["__regex_compile"] },
    __regex_exec_compiled: { wasmParams: "iii", retWasm: 0x7F, retEdict: "Int", params: [binaryen.i32, binaryen.i32, binaryen.i32], ret: binaryen.i32, deps: [] },
    __regex_exec_compiled_lean: { wasmParams: "iii", retWasm: 0x7F, retEdict: "Int", params: [binaryen.i32, binaryen.i32, binaryen.i32], ret: binaryen.i32, deps: [] },
    __regex_exec_compiled_cls: { wasmParams: "iii", retWasm: 0x7F, retEdict: "Int", params: [binaryen.i32, binaryen.i32, binaryen.i32], ret: binaryen.i32, deps: [] },
    __regex_exec_compiled_nolazy: { wasmParams: "iii", retWasm: 0x7F, retEdict: "Int", params: [binaryen.i32, binaryen.i32, binaryen.i32], ret: binaryen.i32, deps: [] },
    __regex_test_nfa: { wasmParams: "ii", retWasm: 0x7F, retEdict: "Bool", params: [binaryen.i32, binaryen.i32], ret: binaryen.i32, deps: ["__regex_exec_compiled"] },
    __regex_match_nfa: { wasmParams: "ii", retWasm: 0x7F, retEdict: "String", params: [binaryen.i32, binaryen.i32], ret: binaryen.i32, deps: ["__regex_exec_compiled"] },
    __regex_captures_nfa: { wasmParams: "ii", retWasm: 0x7F, retEdict: "Array:String", params: [binaryen.i32, binaryen.i32], ret: binaryen.i32, deps: ["__regex_exec_compiled"] },
    __regex_captures_at_nfa: { wasmParams: "iii", retWasm: 0x7F, retEdict: "Array:String", params: [binaryen.i32, binaryen.i32, binaryen.i32], ret: binaryen.i32, deps: ["__regex_exec_compiled"] },
    __regex_match_all_nfa: { wasmParams: "ii", retWasm: 0x7F, retEdict: "Array:String", params: [binaryen.i32, binaryen.i32], ret: binaryen.i32, deps: ["__regex_exec_compiled"] },
    __regex_find_all_captures_nfa: { wasmParams: "ii", retWasm: 0x7F, retEdict: "Array:Array:String", params: [binaryen.i32, binaryen.i32], ret: binaryen.i32, deps: ["__regex_exec_compiled"] },
    __regex_replace_nfa: { wasmParams: "iii", retWasm: 0x7F, retEdict: "String", params: [binaryen.i32, binaryen.i32, binaryen.i32], ret: binaryen.i32, deps: ["__regex_exec_compiled"] },
};

const INTERNAL_HELPER_SPECS: Round3Stage2Spec[] = [
    ...WASM_NATIVE_CRYPTO_HELPERS.entries(),
    ...WASM_NATIVE_ROUND19_CRYPTO_HELPERS.entries(),
    ...WASM_NATIVE_REGEX_HELPERS.entries(),
    ["__regex_precompile_static", generateRegexPrecompileStatic] as const,
    ["__regex_exec_compiled_lean", generateRegexExecCompiledLean] as const,
    ["__regex_exec_compiled_cls", generateRegexExecCompiledCls] as const,
    ["__regex_exec_compiled_nolazy", generateRegexExecCompiledNoLazy] as const,
    ...WASM_NATIVE_REGEX_NFA_GENERATORS.entries(),
].map(([name, genFn]) => {
    const sig = INTERNAL_HELPER_SIGS[name];
    if (!sig) throw new Error(`Missing INTERNAL_HELPER_SIGS entry for '${name}'`);
    const emitFnName = `emit_r3_${name}`;
    const depImports: SentinelDepImport[] = sig.deps.map(d => ({
        name: d,
        params: INTERNAL_HELPER_SIGS[d]!.params,
        ret: INTERNAL_HELPER_SIGS[d]!.ret,
    }));
    const built = buildWasmHelperEmitterCore(emitFnName, genFn, "auto", depImports);
    return {
        name,
        emitFnName,
        wasmParams: sig.wasmParams,
        retWasm: sig.retWasm,
        retEdict: sig.retEdict,
        needsAlloc: built.needsAlloc,
        usedDeps: built.usedDeps,
        fnDef: built.fnDef,
    };
});

const ALL_DEP_MAP = new Map<string, readonly string[]>([
    ...WASM_NATIVE_CRYPTO_DEPS.entries(),
    ...WASM_NATIVE_REGEX_DEPS.entries(),
]);

const ROUND3_STAGE2_SPECS: Round3Stage2Spec[] = [
    ...INTERNAL_HELPER_SPECS,
    ...Object.entries({
        ...WASM_NATIVE_ROUND3_GENERATORS,
        ...WASM_NATIVE_ROUND4_GENERATORS,
        ...WASM_NATIVE_ROUND5_GENERATORS,
        ...Object.fromEntries(WASM_NATIVE_ROUND6_GENERATORS),
        ...Object.fromEntries(WASM_NATIVE_BYTES_PUBLIC_GENERATORS),
        ...Object.fromEntries(WASM_NATIVE_ROUND8_BYTES_GENERATORS),
        ...Object.fromEntries(WASM_NATIVE_ROUND8_CRYPTO_GENERATORS),
        ...Object.fromEntries(WASM_NATIVE_ROUND9_BYTES_GENERATORS),
        ...Object.fromEntries(WASM_NATIVE_ROUND15_GENERATORS),
        ...Object.fromEntries(WASM_NATIVE_ROUND16_GENERATORS),
        ...Object.fromEntries(WASM_NATIVE_ROUND19_CRYPTO_GENERATORS),
        ...Object.fromEntries(WASM_NATIVE_ROUND20_STRING_GENERATORS),
        ...Object.fromEntries(WASM_NATIVE_ROUND21_CRYPTO_GENERATORS),
        ...WASM_NATIVE_JSON_GENERATORS,
        ...WASM_NATIVE_JSON_BUILDER_GENERATORS,
        ...Object.fromEntries(WASM_NATIVE_REGEX_GENERATORS),
    }).map(([name, genFn]) => {
        const meta = DERIVED_BUILTINS.find(b => b.name === name);
        if (!meta) throw new Error(`Round 3 Stage 2 builtin '${name}' not found in ALL_BUILTINS`);
        const emitFnName = `emit_r3_${name}`;
        if (name === "bytes_length") {
            // Parameterized on module-specific `extLensPtr` so negative zero-copy Bytes handles
            // resolve their byte length from the 64-slot static sidecar table before __heap_start.
            const fnBytesLengthExt = fnDef(emitFnName, [["extLensPtr", TInt]], TInt, [
                if_(
                    bin(">=", id("extLensPtr"), lit(0)),
                    [
                        let_("b0", TInt, pushBytes(
                            call("bytes_new"),
                            0x00,                   // 0 locals
                            0x20, 0x00,             // local.get 0 (h)
                            0x41, 0x00,             // i32.const 0
                            0x48,                   // i32.lt_s
                            0x04, 0x7F,             // if (result i32)
                            0x41, 0x7F,             //   i32.const -1
                            0x20, 0x00,             //   local.get 0
                            0x6B,                   //   i32.sub -> slot = (-h) - 1
                            0x41, 0xC0, 0x00,       //   i32.const 64
                            0x49,                   //   i32.lt_u
                            0x04, 0x7F,             //   if (result i32)
                            0x41, 0x7F,             //     i32.const -1
                            0x20, 0x00,             //     local.get 0
                            0x6B,                   //     i32.sub
                            0x41, 0x02,             //     i32.const 2
                            0x74,                   //     i32.shl -> slot << 2
                            0x28, 0x02,             //     i32.load align=2 offset=extLensPtr
                        )),
                        let_("b1", TInt, pushBytes(
                            call("encode_u32", id("b0"), id("extLensPtr")),
                            0x05,                   //   else
                            0x41, 0x00,             //     i32.const 0
                            0x0B,                   //   end
                            0x05,                   // else
                            0x20, 0x00,             //   local.get 0
                            0x28, 0x02, 0x00,       //   i32.load align=2 offset=0
                            0x0B,                   // end
                            0x0B,                   // end func
                        )),
                        call("wrap_func_body", id("b1")),
                    ],
                    [call("wrap_func_body", pushBytes(call("bytes_new"), 0x00, 0x20, 0x00, 0x28, 0x02, 0x00, 0x0B))],
                ),
            ]);
            return {
                name,
                emitFnName,
                wasmParams: meta.params.replace(/s/g, "i"),
                retWasm: meta.retWasm,
                retEdict: meta.retEdict,
                needsAlloc: false,
                usedDeps: [],
                fnDef: fnBytesLengthExt,
            };
        }
        const depNames = ALL_DEP_MAP.get(name) ?? [];
        const depImports: SentinelDepImport[] = depNames.map(d => ({
            name: d,
            params: INTERNAL_HELPER_SIGS[d]!.params,
            ret: INTERNAL_HELPER_SIGS[d]!.ret,
        }));
        const built = buildWasmHelperEmitterCore(emitFnName, genFn, "auto", depImports);
        return {
            name,
            emitFnName,
            wasmParams: meta.params.replace(/s/g, "i"),
            retWasm: meta.retWasm,
            retEdict: meta.retEdict,
            needsAlloc: built.needsAlloc,
            usedDeps: built.usedDeps,
            fnDef: built.fnDef,
        };
    }),
];

const FN_EMIT_ARR_PUSH_COW = buildWasmHelperEmitter("emit_arr_push_cow", generateArrayPushCowHelper);
const FN_EMIT_ARR_SET_COW = buildWasmHelperEmitter("emit_arr_set_cow", generateArraySetCowHelper);
const FN_EMIT_ARR_POP_COW = buildWasmHelperEmitter("emit_arr_pop_cow", generateArrayPopCowHelper);
const FN_EMIT_STR_CONCAT_COW = buildWasmHelperEmitter("emit_str_concat_cow", generateStringConcatCowHelper);
const FN_EMIT_STR_CMP = buildWasmHelperEmitter("emit_str_cmp", generateStringCmp, false);
const FN_EMIT_SUBSTRING = buildWasmHelperEmitter("emit_substring", generateSubstring);
const FN_EMIT_INT_TO_STR = buildWasmHelperEmitter("emit_int_to_str", generateIntToString);
const FN_EMIT_STR_CHAR_CODE_AT = buildWasmHelperEmitter("emit_str_char_code_at", generateStringCharCodeAt, false);
const FN_EMIT_STR_TRIM = buildWasmHelperEmitter("emit_str_trim", generateStringTrim);
const FN_EMIT_TO_UPPER = buildWasmHelperEmitter("emit_to_upper", generateToUpperCase);
const FN_EMIT_TO_LOWER = buildWasmHelperEmitter("emit_to_lower", generateToLowerCase);
const FN_EMIT_STR_STARTS_WITH = buildWasmHelperEmitter("emit_str_starts_with", generateStringStartsWith, false);
const FN_EMIT_STR_ENDS_WITH = buildWasmHelperEmitter("emit_str_ends_with", generateStringEndsWith, false);
const FN_EMIT_STR_CONTAINS = buildWasmHelperEmitter("emit_str_contains", generateStringContains, false);
const FN_EMIT_STR_INDEX_OF = buildWasmHelperEmitter("emit_str_index_of", generateStringIndexOf, false);
const FN_EMIT_STR_CONTAINS_CI = buildWasmHelperEmitter("emit_str_contains_ci", generateStringContainsCi, false);
const FN_EMIT_STR_GLOB_MATCH = buildWasmHelperEmitter("emit_str_glob_match", generateStringGlobMatch, false);
const FN_EMIT_MATH_ABS = buildWasmHelperEmitter("emit_math_abs", generateMathAbs, false);
const FN_EMIT_MATH_MIN = buildWasmHelperEmitter("emit_math_min", generateMathMin, false);
const FN_EMIT_MATH_MAX = buildWasmHelperEmitter("emit_math_max", generateMathMax, false);
const FN_EMIT_MATH_FLOOR = buildWasmHelperEmitter("emit_math_floor", generateMathFloor, false);
const FN_EMIT_MATH_CEIL = buildWasmHelperEmitter("emit_math_ceil", generateMathCeil, false);
const FN_EMIT_MATH_ROUND = buildWasmHelperEmitter("emit_math_round", generateMathRound, false);

// Parameterized 64-bit scalar array WASM helpers (Array<Float> & Array<Int64>)
// Exact Stage 0 ABI layout: [base+0: ARRAY_MAGIC][base+4: cap][ptr=base+8: len][elem0: 8B]...
function makeScalar64ArrayGenerators(kind: "f64" | "i64") {
    const isF64 = kind === "f64";
    const i32 = binaryen.i32;
    const elemT = isF64 ? binaryen.f64 : binaryen.i64;
    const zeroVal = (m: binaryen.Module) => (isF64 ? m.f64.const(0) : m.i64.const(0, 0));
    const loadElem = (m: binaryen.Module, ptr: binaryen.ExpressionRef) =>
        (isF64
            ? m.f64.load(4, 0, ptr)
            : (m as unknown as { addNode: (n: Record<string, unknown>) => binaryen.ExpressionRef }).addNode({ op: 0x29, children: [ptr], memOffset: 4, memAlign: 0 }));
    const storeElem = (m: binaryen.Module, ptr: binaryen.ExpressionRef, val: binaryen.ExpressionRef) =>
        (isF64
            ? m.f64.store(4, 0, ptr, val)
            : (m as unknown as { addNode: (n: Record<string, unknown>) => binaryen.ExpressionRef }).addNode({ op: 0x37, children: [ptr, val], memOffset: 4, memAlign: 0 }));
    const eqElem = (m: binaryen.Module, a: binaryen.ExpressionRef, b: binaryen.ExpressionRef) =>
        (isF64 ? m.f64.eq(a, b) : m.i64.eq(a, b));
    const byteSize = (m: binaryen.Module, count: binaryen.ExpressionRef) =>
        m.i32.shl(count, m.i32.const(3));
    const elemAddr = (m: binaryen.Module, basePtr: binaryen.ExpressionRef, idxExpr: binaryen.ExpressionRef) =>
        m.i32.add(basePtr, byteSize(m, idxExpr));

    const genGet = (m: binaryen.Module) => {
        const arrPtr = 0, idx = 1;
        m.addFunction(
            `array_get_${kind}`,
            binaryen.createType([i32, i32]),
            elemT,
            [],
            m.if(
                m.i32.ge_u(m.local.get(idx, i32), m.i32.load(0, 0, m.local.get(arrPtr, i32))),
                zeroVal(m),
                loadElem(m, elemAddr(m, m.local.get(arrPtr, i32), m.local.get(idx, i32))),
            ),
        );
    };

    const genPush = (m: binaryen.Module) => {
        const arrPtr = 0, val = 1, len = 2, newBase = 3, newPtr = 4;
        const body = m.block(null, [
            m.local.set(len, m.i32.load(0, 0, m.local.get(arrPtr, i32))),
            m.local.set(newBase, m.call("__alloc", [
                m.i32.add(m.i32.const(12), byteSize(m, m.i32.add(m.local.get(len, i32), m.i32.const(1)))),
            ], i32)),
            m.i32.store(0, 0, m.local.get(newBase, i32), m.i32.const(ARRAY_MAGIC)),
            m.i32.store(4, 0, m.local.get(newBase, i32), m.i32.add(m.local.get(len, i32), m.i32.const(1))),
            m.local.set(newPtr, m.i32.add(m.local.get(newBase, i32), m.i32.const(8))),
            m.i32.store(0, 0, m.local.get(newPtr, i32), m.i32.add(m.local.get(len, i32), m.i32.const(1))),
            m.if(
                m.i32.gt_s(m.local.get(len, i32), m.i32.const(0)),
                m.mem.copy(
                    m.i32.add(m.local.get(newPtr, i32), m.i32.const(4)),
                    m.i32.add(m.local.get(arrPtr, i32), m.i32.const(4)),
                    byteSize(m, m.local.get(len, i32)),
                ),
            ),
            storeElem(m, elemAddr(m, m.local.get(newPtr, i32), m.local.get(len, i32)), m.local.get(val, elemT)),
            m.local.get(newPtr, i32),
        ], i32);
        m.addFunction(`array_push_${kind}`, binaryen.createType([i32, elemT]), i32, [i32, i32, i32], body);
    };

    const genPushCow = (m: binaryen.Module) => {
        const arrPtr = 0, val = 1, owned = 2;
        const len = 3, cap = 4, newCap = 5, oldAligned = 6, newAligned = 7, newBase = 8, newPtr = 9;
        const allocAndCopy = (capExpr: binaryen.ExpressionRef): binaryen.ExpressionRef => m.block(null, [
            m.local.set(newCap, capExpr),
            m.local.set(newBase, m.call("__alloc", [
                m.i32.add(m.i32.const(12), byteSize(m, m.local.get(newCap, i32))),
            ], i32)),
            m.i32.store(0, 0, m.local.get(newBase, i32), m.i32.const(ARRAY_MAGIC)),
            m.i32.store(4, 0, m.local.get(newBase, i32), m.local.get(newCap, i32)),
            m.local.set(newPtr, m.i32.add(m.local.get(newBase, i32), m.i32.const(8))),
            m.i32.store(0, 0, m.local.get(newPtr, i32), m.i32.add(m.local.get(len, i32), m.i32.const(1))),
            m.if(
                m.i32.gt_s(m.local.get(len, i32), m.i32.const(0)),
                m.mem.copy(
                    m.i32.add(m.local.get(newPtr, i32), m.i32.const(4)),
                    m.i32.add(m.local.get(arrPtr, i32), m.i32.const(4)),
                    byteSize(m, m.local.get(len, i32)),
                ),
            ),
            storeElem(m, elemAddr(m, m.local.get(newPtr, i32), m.local.get(len, i32)), m.local.get(val, elemT)),
            m.local.get(newPtr, i32),
        ], i32);

        const ownedPath = m.block(null, [
            m.local.set(cap, m.i32.load(0, 0, m.i32.sub(m.local.get(arrPtr, i32), m.i32.const(4)))),
            m.if(
                m.i32.lt_s(m.local.get(len, i32), m.local.get(cap, i32)),
                m.block(null, [
                    storeElem(m, elemAddr(m, m.local.get(arrPtr, i32), m.local.get(len, i32)), m.local.get(val, elemT)),
                    m.i32.store(0, 0, m.local.get(arrPtr, i32), m.i32.add(m.local.get(len, i32), m.i32.const(1))),
                    m.local.get(arrPtr, i32),
                ], i32),
                m.block(null, [
                    m.local.set(
                        newCap,
                        m.if(
                            m.i32.lt_s(m.local.get(cap, i32), m.i32.const(8)),
                            m.i32.const(8),
                            m.i32.shl(m.local.get(cap, i32), m.i32.const(1)),
                        ),
                    ),
                    m.local.set(
                        oldAligned,
                        m.i32.and(m.i32.add(m.i32.add(m.i32.const(12), byteSize(m, m.local.get(cap, i32))), m.i32.const(7)), m.i32.const(-8)),
                    ),
                    m.local.set(
                        newAligned,
                        m.i32.and(m.i32.add(m.i32.add(m.i32.const(12), byteSize(m, m.local.get(newCap, i32))), m.i32.const(7)), m.i32.const(-8)),
                    ),
                    m.if(
                        m.i32.eq(
                            m.i32.add(m.i32.sub(m.local.get(arrPtr, i32), m.i32.const(8)), m.local.get(oldAligned, i32)),
                            m.global.get("__heap_ptr", i32),
                        ),
                        m.block(null, [
                            m.if(
                                m.i32.gt_s(m.local.get(newAligned, i32), m.local.get(oldAligned, i32)),
                                m.drop(m.call("__alloc", [m.i32.sub(m.local.get(newAligned, i32), m.local.get(oldAligned, i32))], i32)),
                            ),
                            m.i32.store(0, 0, m.i32.sub(m.local.get(arrPtr, i32), m.i32.const(4)), m.local.get(newCap, i32)),
                            storeElem(m, elemAddr(m, m.local.get(arrPtr, i32), m.local.get(len, i32)), m.local.get(val, elemT)),
                            m.i32.store(0, 0, m.local.get(arrPtr, i32), m.i32.add(m.local.get(len, i32), m.i32.const(1))),
                            m.local.get(arrPtr, i32),
                        ], i32),
                        allocAndCopy(m.local.get(newCap, i32)),
                    ),
                ], i32),
            ),
        ], i32);

        const sharedCapExpr = m.if(
            m.i32.lt_s(m.i32.add(m.local.get(len, i32), m.i32.const(1)), m.i32.const(8)),
            m.i32.const(8),
            m.i32.shl(m.i32.add(m.local.get(len, i32), m.i32.const(1)), m.i32.const(1)),
        );

        const body = m.block(null, [
            m.local.set(len, m.i32.load(0, 0, m.local.get(arrPtr, i32))),
            m.if(
                m.local.get(owned, i32),
                m.if(
                    m.i32.ge_u(m.local.get(arrPtr, i32), m.i32.add(m.global.get("__heap_start", i32), m.i32.const(8))),
                    m.if(
                        m.i32.eq(m.i32.load(0, 0, m.i32.sub(m.local.get(arrPtr, i32), m.i32.const(8))), m.i32.const(ARRAY_MAGIC)),
                        ownedPath,
                        allocAndCopy(sharedCapExpr),
                    ),
                    allocAndCopy(sharedCapExpr),
                ),
                allocAndCopy(sharedCapExpr),
            ),
        ], i32);
        m.addFunction(`__array_push_${kind}_cow`, binaryen.createType([i32, elemT, i32]), i32, [i32, i32, i32, i32, i32, i32, i32], body);
    };

    const genSet = (m: binaryen.Module) => {
        const arrPtr = 0, idx = 1, val = 2, len = 3, newBase = 4, newPtr = 5;
        const body = m.block(null, [
            m.local.set(len, m.i32.load(0, 0, m.local.get(arrPtr, i32))),
            m.local.set(newBase, m.call("__alloc", [m.i32.add(m.i32.const(12), byteSize(m, m.local.get(len, i32)))], i32)),
            m.i32.store(0, 0, m.local.get(newBase, i32), m.i32.const(ARRAY_MAGIC)),
            m.i32.store(4, 0, m.local.get(newBase, i32), m.local.get(len, i32)),
            m.local.set(newPtr, m.i32.add(m.local.get(newBase, i32), m.i32.const(8))),
            m.i32.store(0, 0, m.local.get(newPtr, i32), m.local.get(len, i32)),
            m.if(
                m.i32.gt_s(m.local.get(len, i32), m.i32.const(0)),
                m.mem.copy(
                    m.i32.add(m.local.get(newPtr, i32), m.i32.const(4)),
                    m.i32.add(m.local.get(arrPtr, i32), m.i32.const(4)),
                    byteSize(m, m.local.get(len, i32)),
                ),
            ),
            m.if(
                m.i32.eqz(m.i32.ge_u(m.local.get(idx, i32), m.local.get(len, i32))),
                storeElem(m, elemAddr(m, m.local.get(newPtr, i32), m.local.get(idx, i32)), m.local.get(val, elemT)),
            ),
            m.local.get(newPtr, i32),
        ], i32);
        m.addFunction(`array_set_${kind}`, binaryen.createType([i32, i32, elemT]), i32, [i32, i32, i32], body);
    };

    const genSetCow = (m: binaryen.Module) => {
        const arrPtr = 0, idx = 1, val = 2, owned = 3, len = 4, newBase = 5, newPtr = 6;
        const copyAndSet = m.block(null, [
            m.local.set(newBase, m.call("__alloc", [m.i32.add(m.i32.const(12), byteSize(m, m.local.get(len, i32)))], i32)),
            m.i32.store(0, 0, m.local.get(newBase, i32), m.i32.const(ARRAY_MAGIC)),
            m.i32.store(4, 0, m.local.get(newBase, i32), m.local.get(len, i32)),
            m.local.set(newPtr, m.i32.add(m.local.get(newBase, i32), m.i32.const(8))),
            m.i32.store(0, 0, m.local.get(newPtr, i32), m.local.get(len, i32)),
            m.if(
                m.i32.gt_s(m.local.get(len, i32), m.i32.const(0)),
                m.mem.copy(
                    m.i32.add(m.local.get(newPtr, i32), m.i32.const(4)),
                    m.i32.add(m.local.get(arrPtr, i32), m.i32.const(4)),
                    byteSize(m, m.local.get(len, i32)),
                ),
            ),
            m.if(
                m.i32.eqz(m.i32.ge_u(m.local.get(idx, i32), m.local.get(len, i32))),
                storeElem(m, elemAddr(m, m.local.get(newPtr, i32), m.local.get(idx, i32)), m.local.get(val, elemT)),
            ),
            m.local.get(newPtr, i32),
        ], i32);
        const body = m.block(null, [
            m.local.set(len, m.i32.load(0, 0, m.local.get(arrPtr, i32))),
            m.if(
                m.local.get(owned, i32),
                m.if(
                    m.i32.ge_u(m.local.get(arrPtr, i32), m.i32.add(m.global.get("__heap_start", i32), m.i32.const(8))),
                    m.if(
                        m.i32.eq(m.i32.load(0, 0, m.i32.sub(m.local.get(arrPtr, i32), m.i32.const(8))), m.i32.const(ARRAY_MAGIC)),
                        m.block(null, [
                            m.if(
                                m.i32.eqz(m.i32.ge_u(m.local.get(idx, i32), m.local.get(len, i32))),
                                storeElem(m, elemAddr(m, m.local.get(arrPtr, i32), m.local.get(idx, i32)), m.local.get(val, elemT)),
                            ),
                            m.local.get(arrPtr, i32),
                        ], i32),
                        copyAndSet,
                    ),
                    copyAndSet,
                ),
                copyAndSet,
            ),
        ], i32);
        m.addFunction(`__array_set_${kind}_cow`, binaryen.createType([i32, i32, elemT, i32]), i32, [i32, i32, i32], body);
    };

    const genPop = (m: binaryen.Module) => {
        const arrPtr = 0, len = 1, newLen = 2, newBase = 3, newPtr = 4;
        const body = m.block(null, [
            m.local.set(len, m.i32.load(0, 0, m.local.get(arrPtr, i32))),
            m.local.set(newLen, m.if(m.i32.gt_s(m.local.get(len, i32), m.i32.const(0)), m.i32.sub(m.local.get(len, i32), m.i32.const(1)), m.i32.const(0))),
            m.local.set(newBase, m.call("__alloc", [m.i32.add(m.i32.const(12), byteSize(m, m.local.get(newLen, i32)))], i32)),
            m.i32.store(0, 0, m.local.get(newBase, i32), m.i32.const(ARRAY_MAGIC)),
            m.i32.store(4, 0, m.local.get(newBase, i32), m.local.get(newLen, i32)),
            m.local.set(newPtr, m.i32.add(m.local.get(newBase, i32), m.i32.const(8))),
            m.i32.store(0, 0, m.local.get(newPtr, i32), m.local.get(newLen, i32)),
            m.if(
                m.i32.gt_s(m.local.get(newLen, i32), m.i32.const(0)),
                m.mem.copy(
                    m.i32.add(m.local.get(newPtr, i32), m.i32.const(4)),
                    m.i32.add(m.local.get(arrPtr, i32), m.i32.const(4)),
                    byteSize(m, m.local.get(newLen, i32)),
                ),
            ),
            m.local.get(newPtr, i32),
        ], i32);
        m.addFunction(`array_pop_${kind}`, binaryen.createType([i32]), i32, [i32, i32, i32, i32], body);
    };

    const genPopCow = (m: binaryen.Module) => {
        const arrPtr = 0, owned = 1, len = 2, newLen = 3, newBase = 4, newPtr = 5;
        const copyPop = m.block(null, [
            m.local.set(newBase, m.call("__alloc", [m.i32.add(m.i32.const(12), byteSize(m, m.local.get(newLen, i32)))], i32)),
            m.i32.store(0, 0, m.local.get(newBase, i32), m.i32.const(ARRAY_MAGIC)),
            m.i32.store(4, 0, m.local.get(newBase, i32), m.local.get(newLen, i32)),
            m.local.set(newPtr, m.i32.add(m.local.get(newBase, i32), m.i32.const(8))),
            m.i32.store(0, 0, m.local.get(newPtr, i32), m.local.get(newLen, i32)),
            m.if(
                m.i32.gt_s(m.local.get(newLen, i32), m.i32.const(0)),
                m.mem.copy(
                    m.i32.add(m.local.get(newPtr, i32), m.i32.const(4)),
                    m.i32.add(m.local.get(arrPtr, i32), m.i32.const(4)),
                    byteSize(m, m.local.get(newLen, i32)),
                ),
            ),
            m.local.get(newPtr, i32),
        ], i32);
        const body = m.block(null, [
            m.local.set(len, m.i32.load(0, 0, m.local.get(arrPtr, i32))),
            m.local.set(newLen, m.if(m.i32.gt_s(m.local.get(len, i32), m.i32.const(0)), m.i32.sub(m.local.get(len, i32), m.i32.const(1)), m.i32.const(0))),
            m.if(
                m.local.get(owned, i32),
                m.if(
                    m.i32.ge_u(m.local.get(arrPtr, i32), m.i32.add(m.global.get("__heap_start", i32), m.i32.const(8))),
                    m.if(
                        m.i32.eq(m.i32.load(0, 0, m.i32.sub(m.local.get(arrPtr, i32), m.i32.const(8))), m.i32.const(ARRAY_MAGIC)),
                        m.block(null, [
                            m.i32.store(0, 0, m.local.get(arrPtr, i32), m.local.get(newLen, i32)),
                            m.local.get(arrPtr, i32),
                        ], i32),
                        copyPop,
                    ),
                    copyPop,
                ),
                copyPop,
            ),
        ], i32);
        m.addFunction(`__array_pop_${kind}_cow`, binaryen.createType([i32, i32]), i32, [i32, i32, i32, i32], body);
    };

    const genConcat = (m: binaryen.Module) => {
        const aPtr = 0, bPtr = 1, aLen = 2, bLen = 3, total = 4, newBase = 5, newPtr = 6;
        const body = m.block(null, [
            m.local.set(aLen, m.i32.load(0, 0, m.local.get(aPtr, i32))),
            m.local.set(bLen, m.i32.load(0, 0, m.local.get(bPtr, i32))),
            m.local.set(total, m.i32.add(m.local.get(aLen, i32), m.local.get(bLen, i32))),
            m.local.set(newBase, m.call("__alloc", [m.i32.add(m.i32.const(12), byteSize(m, m.local.get(total, i32)))], i32)),
            m.i32.store(0, 0, m.local.get(newBase, i32), m.i32.const(ARRAY_MAGIC)),
            m.i32.store(4, 0, m.local.get(newBase, i32), m.local.get(total, i32)),
            m.local.set(newPtr, m.i32.add(m.local.get(newBase, i32), m.i32.const(8))),
            m.i32.store(0, 0, m.local.get(newPtr, i32), m.local.get(total, i32)),
            m.if(
                m.i32.gt_s(m.local.get(aLen, i32), m.i32.const(0)),
                m.mem.copy(
                    m.i32.add(m.local.get(newPtr, i32), m.i32.const(4)),
                    m.i32.add(m.local.get(aPtr, i32), m.i32.const(4)),
                    byteSize(m, m.local.get(aLen, i32)),
                ),
            ),
            m.if(
                m.i32.gt_s(m.local.get(bLen, i32), m.i32.const(0)),
                m.mem.copy(
                    m.i32.add(m.i32.add(m.local.get(newPtr, i32), m.i32.const(4)), byteSize(m, m.local.get(aLen, i32))),
                    m.i32.add(m.local.get(bPtr, i32), m.i32.const(4)),
                    byteSize(m, m.local.get(bLen, i32)),
                ),
            ),
            m.local.get(newPtr, i32),
        ], i32);
        m.addFunction(`array_concat_${kind}`, binaryen.createType([i32, i32]), i32, [i32, i32, i32, i32, i32], body);
    };

    const genSlice = (m: binaryen.Module) => {
        const arrPtr = 0, start = 1, end = 2, len = 3, s = 4, e = 5, newLen = 6, newBase = 7, newPtr = 8;
        const body = m.block(null, [
            m.local.set(len, m.i32.load(0, 0, m.local.get(arrPtr, i32))),
            m.local.set(s, m.if(
                m.i32.lt_s(m.local.get(start, i32), m.i32.const(0)),
                m.i32.const(0),
                m.if(m.i32.gt_s(m.local.get(start, i32), m.local.get(len, i32)), m.local.get(len, i32), m.local.get(start, i32)),
            )),
            m.local.set(e, m.if(
                m.i32.lt_s(m.local.get(end, i32), m.local.get(s, i32)),
                m.local.get(s, i32),
                m.if(m.i32.gt_s(m.local.get(end, i32), m.local.get(len, i32)), m.local.get(len, i32), m.local.get(end, i32)),
            )),
            m.local.set(newLen, m.i32.sub(m.local.get(e, i32), m.local.get(s, i32))),
            m.local.set(newBase, m.call("__alloc", [m.i32.add(m.i32.const(12), byteSize(m, m.local.get(newLen, i32)))], i32)),
            m.i32.store(0, 0, m.local.get(newBase, i32), m.i32.const(ARRAY_MAGIC)),
            m.i32.store(4, 0, m.local.get(newBase, i32), m.local.get(newLen, i32)),
            m.local.set(newPtr, m.i32.add(m.local.get(newBase, i32), m.i32.const(8))),
            m.i32.store(0, 0, m.local.get(newPtr, i32), m.local.get(newLen, i32)),
            m.if(
                m.i32.gt_s(m.local.get(newLen, i32), m.i32.const(0)),
                m.mem.copy(
                    m.i32.add(m.local.get(newPtr, i32), m.i32.const(4)),
                    m.i32.add(m.i32.add(m.local.get(arrPtr, i32), m.i32.const(4)), byteSize(m, m.local.get(s, i32))),
                    byteSize(m, m.local.get(newLen, i32)),
                ),
            ),
            m.local.get(newPtr, i32),
        ], i32);
        m.addFunction(`array_slice_${kind}`, binaryen.createType([i32, i32, i32]), i32, [i32, i32, i32, i32, i32, i32], body);
    };

    const genReverse = (m: binaryen.Module) => {
        const arrPtr = 0, len = 1, newBase = 2, newPtr = 3, i = 4;
        const body = m.block(null, [
            m.local.set(len, m.i32.load(0, 0, m.local.get(arrPtr, i32))),
            m.local.set(newBase, m.call("__alloc", [m.i32.add(m.i32.const(12), byteSize(m, m.local.get(len, i32)))], i32)),
            m.i32.store(0, 0, m.local.get(newBase, i32), m.i32.const(ARRAY_MAGIC)),
            m.i32.store(4, 0, m.local.get(newBase, i32), m.local.get(len, i32)),
            m.local.set(newPtr, m.i32.add(m.local.get(newBase, i32), m.i32.const(8))),
            m.i32.store(0, 0, m.local.get(newPtr, i32), m.local.get(len, i32)),
            m.local.set(i, m.i32.const(0)),
            m.if(
                m.i32.gt_s(m.local.get(len, i32), m.i32.const(0)),
                m.loop("__ar64_loop", m.block(null, [
                    storeElem(
                        m,
                        elemAddr(m, m.local.get(newPtr, i32), m.local.get(i, i32)),
                        loadElem(m, elemAddr(m, m.local.get(arrPtr, i32), m.i32.sub(m.i32.sub(m.local.get(len, i32), m.i32.const(1)), m.local.get(i, i32)))),
                    ),
                    m.local.set(i, m.i32.add(m.local.get(i, i32), m.i32.const(1))),
                    m.br("__ar64_loop", m.i32.lt_s(m.local.get(i, i32), m.local.get(len, i32))),
                ], binaryen.none)),
            ),
            m.local.get(newPtr, i32),
        ], i32);
        m.addFunction(`array_reverse_${kind}`, binaryen.createType([i32]), i32, [i32, i32, i32, i32], body);
    };

    const genContains = (m: binaryen.Module) => {
        const arrPtr = 0, val = 1, len = 2, i = 3, found = 4;
        const search = m.block("__ac64_done", [
            m.local.set(len, m.i32.load(0, 0, m.local.get(arrPtr, i32))),
            m.local.set(found, m.i32.const(0)),
            m.local.set(i, m.i32.const(0)),
            m.if(
                m.i32.gt_s(m.local.get(len, i32), m.i32.const(0)),
                m.loop("__ac64_loop", m.block(null, [
                    m.if(
                        eqElem(m, loadElem(m, elemAddr(m, m.local.get(arrPtr, i32), m.local.get(i, i32))), m.local.get(val, elemT)),
                        m.block(null, [m.local.set(found, m.i32.const(1)), m.br("__ac64_done")], binaryen.none),
                    ),
                    m.local.set(i, m.i32.add(m.local.get(i, i32), m.i32.const(1))),
                    m.br("__ac64_loop", m.i32.lt_s(m.local.get(i, i32), m.local.get(len, i32))),
                ], binaryen.none)),
            ),
        ], binaryen.none);
        m.addFunction(`array_contains_${kind}`, binaryen.createType([i32, elemT]), i32, [i32, i32, i32], m.block(null, [search, m.local.get(found, i32)], i32));
    };

    const genSort = (m: binaryen.Module) => {
        // Insertion sort on 8-byte elements; callback signature: (env: i32, a: elemT, b: elemT) -> i32
        const arrPtr = 0, clPtr = 1;
        const len = 2, tbl = 3, env = 4, newBase = 5, res = 6, i = 7, j = 8, key = 9;
        const body = m.block(null, [
            m.local.set(len, m.i32.load(0, 0, m.local.get(arrPtr, i32))),
            m.local.set(tbl, m.i32.load(0, 0, m.local.get(clPtr, i32))),
            m.local.set(env, m.i32.load(4, 0, m.local.get(clPtr, i32))),
            m.local.set(newBase, m.call("__alloc", [m.i32.add(m.i32.const(12), byteSize(m, m.local.get(len, i32)))], i32)),
            m.i32.store(0, 0, m.local.get(newBase, i32), m.i32.const(ARRAY_MAGIC)),
            m.i32.store(4, 0, m.local.get(newBase, i32), m.local.get(len, i32)),
            m.local.set(res, m.i32.add(m.local.get(newBase, i32), m.i32.const(8))),
            m.i32.store(0, 0, m.local.get(res, i32), m.local.get(len, i32)),
            m.if(
                m.i32.gt_s(m.local.get(len, i32), m.i32.const(0)),
                m.mem.copy(
                    m.i32.add(m.local.get(res, i32), m.i32.const(4)),
                    m.i32.add(m.local.get(arrPtr, i32), m.i32.const(4)),
                    byteSize(m, m.local.get(len, i32)),
                ),
            ),
            m.local.set(i, m.i32.const(1)),
            m.if(
                m.i32.gt_s(m.local.get(len, i32), m.i32.const(1)),
                m.loop("__as64_outer", m.block(null, [
                    m.local.set(key, loadElem(m, elemAddr(m, m.local.get(res, i32), m.local.get(i, i32)))),
                    m.local.set(j, m.i32.sub(m.local.get(i, i32), m.i32.const(1))),
                    m.block("__as64_brk", [
                        m.loop("__as64_inner", m.block(null, [
                            m.br("__as64_brk", m.i32.lt_s(m.local.get(j, i32), m.i32.const(0))),
                            m.br("__as64_brk", m.i32.le_s(
                                m.call_indirect(
                                    "0",
                                    m.local.get(tbl, i32),
                                    [m.local.get(env, i32), loadElem(m, elemAddr(m, m.local.get(res, i32), m.local.get(j, i32))), m.local.get(key, elemT)],
                                    binaryen.createType([i32, elemT, elemT]),
                                    i32,
                                ),
                                m.i32.const(0),
                            )),
                            storeElem(
                                m,
                                elemAddr(m, m.local.get(res, i32), m.i32.add(m.local.get(j, i32), m.i32.const(1))),
                                loadElem(m, elemAddr(m, m.local.get(res, i32), m.local.get(j, i32))),
                            ),
                            m.local.set(j, m.i32.sub(m.local.get(j, i32), m.i32.const(1))),
                            m.br("__as64_inner"),
                        ], binaryen.none)),
                    ], binaryen.none),
                    storeElem(m, elemAddr(m, m.local.get(res, i32), m.i32.add(m.local.get(j, i32), m.i32.const(1))), m.local.get(key, elemT)),
                    m.local.set(i, m.i32.add(m.local.get(i, i32), m.i32.const(1))),
                    m.br("__as64_outer", m.i32.lt_s(m.local.get(i, i32), m.local.get(len, i32))),
                ], binaryen.none)),
            ),
            m.local.get(res, i32),
        ], i32);
        m.addFunction(`array_sortBy_${kind}`, binaryen.createType([i32, i32]), i32, [i32, i32, i32, i32, i32, i32, i32, elemT], body);
    };

    return { genGet, genPush, genPushCow, genSet, genSetCow, genPop, genPopCow, genConcat, genSlice, genReverse, genContains, genSort };
}

function buildWasmSort64Emitter(fnName: string, genSort: (mod: binaryen.Module) => void): FunctionDef {
    const compileVariant = (allocIdx: number, extraType: boolean): Uint8Array => {
        const m = new binaryen.Module();
        m.setMemory(1, 256, "memory");
        m.addGlobal("__heap_start", binaryen.i32, false, m.i32.const(1024));
        m.addGlobal("__heap_ptr", binaryen.i32, true, m.i32.const(1024));
        let padCount = allocIdx;
        if (extraType) {
            m.addFunctionImport("__extra_type", "p", "et", binaryen.createType([binaryen.f64, binaryen.f64, binaryen.f64]), binaryen.none);
            padCount -= 1;
        }
        for (let i = 0; i < padCount; i++) {
            m.addFunctionImport(`__pad_${i}`, "p", `p${i}`, binaryen.none, binaryen.none);
        }
        m.addFunctionImport("__alloc", "p", "__alloc", binaryen.createType([binaryen.i32]), binaryen.i32);
        genSort(m);
        return extractSingleBodyBytes(m.emitBinary());
    };
    const bA = compileVariant(200, false);
    const bB = compileVariant(300, false);
    const bC = compileVariant(200, true);
    if (bA.length !== bB.length || bA.length !== bC.length) {
        throw new Error(`${fnName}: sentinel body length mismatch`);
    }

    const parts: { kind: "bytes"; b64: string }[] | ({ kind: "bytes"; b64: string } | { kind: "param"; name: "allocIdx" | "cb2Type" })[] = [];
    const tokens: ({ kind: "bytes"; b64: string } | { kind: "param"; name: "allocIdx" | "cb2Type" })[] = parts;
    let start = 0;
    let i = 0;
    let allocSites = 0;
    let cbSites = 0;
    while (i < bA.length) {
        if (
            i + 2 < bA.length
            && bA[i] === 0x10 && bA[i + 1] === 0xC8 && bA[i + 2] === 0x01
            && bB[i] === 0x10 && bB[i + 1] === 0xAC && bB[i + 2] === 0x02
        ) {
            tokens.push({ kind: "bytes", b64: Buffer.from(bA.subarray(start, i + 1)).toString("base64") });
            tokens.push({ kind: "param", name: "allocIdx" });
            allocSites++;
            i += 3;
            start = i;
        } else if (
            i + 2 < bA.length
            && bA[i] === 0x11 && bC[i] === 0x11
            && bA[i + 1]! + 1 === bC[i + 1]!
            && bA[i + 2] === 0x00 && bC[i + 2] === 0x00
        ) {
            tokens.push({ kind: "bytes", b64: Buffer.from(bA.subarray(start, i + 1)).toString("base64") });
            tokens.push({ kind: "param", name: "cb2Type" });
            cbSites++;
            i += 2; // leave trailing 0x00 table index byte in next static chunk
            start = i;
        } else {
            if (bA[i] !== bB[i] || bA[i] !== bC[i]) {
                throw new Error(`${fnName}: unexpected diff at byte ${i}`);
            }
            i++;
        }
    }
    tokens.push({ kind: "bytes", b64: Buffer.from(bA.subarray(start)).toString("base64") });
    if (allocSites !== 1 || cbSites !== 1) {
        throw new Error(`${fnName}: expected 1 alloc site and 1 cb2 site, got alloc=${allocSites}, cb=${cbSites}`);
    }

    let expr: Expression = call("bytes_from_base64", lit((tokens[0]! as { kind: "bytes"; b64: string }).b64));
    for (let k = 1; k < tokens.length; k++) {
        const tok = tokens[k]!;
        if (tok.kind === "param") {
            expr = call("encode_u32", expr, id(tok.name));
        } else {
            expr = call("bytes_concat", expr, call("bytes_from_base64", lit(tok.b64)));
        }
    }
    return fnDef(fnName, [["allocIdx", TInt], ["cb2Type", TInt]], TInt, [call("wrap_func_body", expr)]);
}

const F64_ARR = makeScalar64ArrayGenerators("f64");
const I64_ARR = makeScalar64ArrayGenerators("i64");

const FN_EMIT_ARR_GET_F64 = buildWasmHelperEmitter("emit_arr_get_f64", F64_ARR.genGet, false);
const FN_EMIT_ARR_PUSH_F64 = buildWasmHelperEmitter("emit_arr_push_f64", F64_ARR.genPush);
const FN_EMIT_ARR_PUSH_F64_COW = buildWasmHelperEmitter("emit_arr_push_f64_cow", F64_ARR.genPushCow);
const FN_EMIT_ARR_SET_F64 = buildWasmHelperEmitter("emit_arr_set_f64", F64_ARR.genSet);
const FN_EMIT_ARR_SET_F64_COW = buildWasmHelperEmitter("emit_arr_set_f64_cow", F64_ARR.genSetCow);
const FN_EMIT_ARR_POP_F64 = buildWasmHelperEmitter("emit_arr_pop_f64", F64_ARR.genPop);
const FN_EMIT_ARR_POP_F64_COW = buildWasmHelperEmitter("emit_arr_pop_f64_cow", F64_ARR.genPopCow);
const FN_EMIT_ARR_CONCAT_F64 = buildWasmHelperEmitter("emit_arr_concat_f64", F64_ARR.genConcat);
const FN_EMIT_ARR_SLICE_F64 = buildWasmHelperEmitter("emit_arr_slice_f64", F64_ARR.genSlice);
const FN_EMIT_ARR_REVERSE_F64 = buildWasmHelperEmitter("emit_arr_reverse_f64", F64_ARR.genReverse);
const FN_EMIT_ARR_CONTAINS_F64 = buildWasmHelperEmitter("emit_arr_contains_f64", F64_ARR.genContains, false);
const FN_EMIT_ARR_SORTBY_F64 = buildWasmSort64Emitter("emit_arr_sortby_f64", F64_ARR.genSort);

const FN_EMIT_ARR_GET_I64 = buildWasmHelperEmitter("emit_arr_get_i64", I64_ARR.genGet, false);
const FN_EMIT_ARR_PUSH_I64 = buildWasmHelperEmitter("emit_arr_push_i64", I64_ARR.genPush);
const FN_EMIT_ARR_PUSH_I64_COW = buildWasmHelperEmitter("emit_arr_push_i64_cow", I64_ARR.genPushCow);
const FN_EMIT_ARR_SET_I64 = buildWasmHelperEmitter("emit_arr_set_i64", I64_ARR.genSet);
const FN_EMIT_ARR_SET_I64_COW = buildWasmHelperEmitter("emit_arr_set_i64_cow", I64_ARR.genSetCow);
const FN_EMIT_ARR_POP_I64 = buildWasmHelperEmitter("emit_arr_pop_i64", I64_ARR.genPop);
const FN_EMIT_ARR_POP_I64_COW = buildWasmHelperEmitter("emit_arr_pop_i64_cow", I64_ARR.genPopCow);
const FN_EMIT_ARR_CONCAT_I64 = buildWasmHelperEmitter("emit_arr_concat_i64", I64_ARR.genConcat);
const FN_EMIT_ARR_SLICE_I64 = buildWasmHelperEmitter("emit_arr_slice_i64", I64_ARR.genSlice);
const FN_EMIT_ARR_REVERSE_I64 = buildWasmHelperEmitter("emit_arr_reverse_i64", I64_ARR.genReverse);
const FN_EMIT_ARR_CONTAINS_I64 = buildWasmHelperEmitter("emit_arr_contains_i64", I64_ARR.genContains, false);
const FN_EMIT_ARR_SORTBY_I64 = buildWasmSort64Emitter("emit_arr_sortby_i64", I64_ARR.genSort);

const FN_EMIT_STR_LEN = fnDef("emit_str_len", [], TInt, [
    // params: p=0; locals: blen=1, i=2, chars=3, b=4
    // Exact UTF-8 -> UTF-16 code unit length
    call("wrap_func_body", pushBytes(
        call("bytes_new"),
        0x01, 0x04, 0x7F,
        0x20, 0x00, 0x28, 0x02, 0x00, 0x21, 0x01,
        0x41, 0x00, 0x21, 0x02,
        0x41, 0x00, 0x21, 0x03,
        0x20, 0x01, 0x41, 0x00, 0x4A, 0x04, 0x40, 0x03, 0x40,
        0x20, 0x00, 0x20, 0x02, 0x6A, 0x2D, 0x00, 0x04, 0x21, 0x04, // b = load8_u(p+i, 4)
        0x20, 0x04, 0x41, 0x80, 0x01, 0x48, 0x04, 0x40, // if b < 0x80
        0x20, 0x03, 0x41, 0x01, 0x6A, 0x21, 0x03,
        0x05,
        0x20, 0x04, 0x41, 0xF0, 0x01, 0x4E, 0x04, 0x40, // else if b >= 0xF0
        0x20, 0x03, 0x41, 0x02, 0x6A, 0x21, 0x03,
        0x05,
        0x20, 0x04, 0x41, 0xC0, 0x01, 0x4E, 0x04, 0x40, // else if b >= 0xC0
        0x20, 0x03, 0x41, 0x01, 0x6A, 0x21, 0x03,
        0x0B, 0x0B, 0x0B,
        0x20, 0x02, 0x41, 0x01, 0x6A, 0x21, 0x02,
        0x20, 0x02, 0x20, 0x01, 0x48, 0x0D, 0x00,
        0x0B, 0x0B,
        0x20, 0x03, 0x0B,
    )),
]);

// WASM-native HOF generators (emitted directly from Edict!)
// array_map(arrPtr=0, clPtr=1) -> i32; locals: len=2, tbl=3, env=4, res=5, i=6
const FN_EMIT_HOF_MAP = fnDef("emit_hof_map", [["allocIdx", TInt], ["cb1Type", TInt]], TInt, [
    let_("b0", TInt, pushBytes(
        call("bytes_new"),
        0x01, 0x05, 0x7F,
        0x20, 0x00, 0x28, 0x02, 0x00, 0x21, 0x02, // len = load(arr, 0)
        0x20, 0x01, 0x28, 0x02, 0x00, 0x21, 0x03, // tbl = load(cl, 0)
        0x20, 0x01, 0x28, 0x02, 0x04, 0x21, 0x04, // env = load(cl, 4)
        0x41, 0x04, 0x20, 0x02, 0x41, 0x04, 0x6C, 0x6A, 0x10, // __alloc(4 + len*4)
    )),
    let_("b1", TInt, pushBytes(
        call("encode_u32", id("b0"), id("allocIdx")),
        0x21, 0x05,
        0x20, 0x05, 0x20, 0x02, 0x36, 0x02, 0x00, // store(res, 0, len)
        0x41, 0x00, 0x21, 0x06, // i = 0
        0x20, 0x02, 0x41, 0x00, 0x4A, 0x04, 0x40, 0x03, 0x40,
        0x20, 0x05, 0x20, 0x06, 0x41, 0x04, 0x6C, 0x6A, // addr = res + i*4
        0x20, 0x04, // env
        0x20, 0x00, 0x20, 0x06, 0x41, 0x04, 0x6C, 0x6A, 0x28, 0x02, 0x04, // arr[i]
        0x20, 0x03, 0x11, // call_indirect cb1Type 0
    )),
    let_("b2", TInt, pushBytes(
        call("encode_u32", id("b1"), id("cb1Type")),
        0x00,
        0x36, 0x02, 0x04, // store(addr, 4, result)
        0x20, 0x06, 0x41, 0x01, 0x6A, 0x21, 0x06,
        0x20, 0x06, 0x20, 0x02, 0x48, 0x0D, 0x00,
        0x0B, 0x0B, 0x20, 0x05, 0x0B,
    )),
    call("wrap_func_body", id("b2")),
]);

// array_filter(arrPtr=0, clPtr=1) -> i32; locals: len=2, tbl=3, env=4, res=5, i=6, cnt=7, elem=8
const FN_EMIT_HOF_FILTER = fnDef("emit_hof_filter", [["allocIdx", TInt], ["cb1Type", TInt]], TInt, [
    let_("b0", TInt, pushBytes(
        call("bytes_new"),
        0x01, 0x07, 0x7F,
        0x20, 0x00, 0x28, 0x02, 0x00, 0x21, 0x02,
        0x20, 0x01, 0x28, 0x02, 0x00, 0x21, 0x03,
        0x20, 0x01, 0x28, 0x02, 0x04, 0x21, 0x04,
        0x41, 0x04, 0x20, 0x02, 0x41, 0x04, 0x6C, 0x6A, 0x10,
    )),
    let_("b1", TInt, pushBytes(
        call("encode_u32", id("b0"), id("allocIdx")),
        0x21, 0x05,
        0x41, 0x00, 0x21, 0x07, // cnt = 0
        0x41, 0x00, 0x21, 0x06, // i = 0
        0x20, 0x02, 0x41, 0x00, 0x4A, 0x04, 0x40, 0x03, 0x40,
        0x20, 0x00, 0x20, 0x06, 0x41, 0x04, 0x6C, 0x6A, 0x28, 0x02, 0x04, 0x21, 0x08, // elem = arr[i]
        0x20, 0x04, 0x20, 0x08, 0x20, 0x03, 0x11,
    )),
    let_("b2", TInt, pushBytes(
        call("encode_u32", id("b1"), id("cb1Type")),
        0x00,
        0x04, 0x40,
        0x20, 0x05, 0x20, 0x07, 0x41, 0x04, 0x6C, 0x6A, 0x20, 0x08, 0x36, 0x02, 0x04,
        0x20, 0x07, 0x41, 0x01, 0x6A, 0x21, 0x07,
        0x0B,
        0x20, 0x06, 0x41, 0x01, 0x6A, 0x21, 0x06,
        0x20, 0x06, 0x20, 0x02, 0x48, 0x0D, 0x00,
        0x0B, 0x0B,
        0x20, 0x05, 0x20, 0x07, 0x36, 0x02, 0x00,
        0x20, 0x05, 0x0B,
    )),
    call("wrap_func_body", id("b2")),
]);

// array_reduce(arrPtr=0, init=1, clPtr=2) -> i32; locals: len=3, tbl=4, env=5, acc=6, i=7
const FN_EMIT_HOF_REDUCE = fnDef("emit_hof_reduce", [["cb2Type", TInt]], TInt, [
    let_("b0", TInt, pushBytes(
        call("bytes_new"),
        0x01, 0x05, 0x7F,
        0x20, 0x00, 0x28, 0x02, 0x00, 0x21, 0x03, // len
        0x20, 0x02, 0x28, 0x02, 0x00, 0x21, 0x04, // tbl
        0x20, 0x02, 0x28, 0x02, 0x04, 0x21, 0x05, // env
        0x20, 0x01, 0x21, 0x06, // acc = init
        0x41, 0x00, 0x21, 0x07, // i = 0
        0x20, 0x03, 0x41, 0x00, 0x4A, 0x04, 0x40, 0x03, 0x40,
        0x20, 0x05, 0x20, 0x06,
        0x20, 0x00, 0x20, 0x07, 0x41, 0x04, 0x6C, 0x6A, 0x28, 0x02, 0x04,
        0x20, 0x04, 0x11,
    )),
    let_("b1", TInt, pushBytes(
        call("encode_u32", id("b0"), id("cb2Type")),
        0x00, 0x21, 0x06,
        0x20, 0x07, 0x41, 0x01, 0x6A, 0x21, 0x07,
        0x20, 0x07, 0x20, 0x03, 0x48, 0x0D, 0x00,
        0x0B, 0x0B, 0x20, 0x06, 0x0B,
    )),
    call("wrap_func_body", id("b1")),
]);

// array_find(arrPtr=0, clPtr=1) -> Option ptr; locals: len=2, tbl=3, env=4, res=5, i=6, elem=7
const FN_EMIT_HOF_FIND = fnDef("emit_hof_find", [["allocIdx", TInt], ["cb1Type", TInt]], TInt, [
    let_("b0", TInt, pushBytes(
        call("bytes_new"),
        0x01, 0x06, 0x7F,
        0x20, 0x00, 0x28, 0x02, 0x00, 0x21, 0x02,
        0x20, 0x01, 0x28, 0x02, 0x00, 0x21, 0x03,
        0x20, 0x01, 0x28, 0x02, 0x04, 0x21, 0x04,
        0x02, 0x40, // block $done
        0x41, 0x00, 0x21, 0x06, // i = 0
        0x20, 0x02, 0x41, 0x00, 0x4A, 0x04, 0x40, 0x03, 0x40,
        0x20, 0x00, 0x20, 0x06, 0x41, 0x04, 0x6C, 0x6A, 0x28, 0x02, 0x04, 0x21, 0x07,
        0x20, 0x04, 0x20, 0x07, 0x20, 0x03, 0x11,
    )),
    let_("b1", TInt, pushBytes(
        call("encode_u32", id("b0"), id("cb1Type")),
        0x00, 0x04, 0x40,
        0x41, 0x10, 0x10, // __alloc(16)
    )),
    let_("b2", TInt, pushBytes(
        call("encode_u32", id("b1"), id("allocIdx")),
        0x21, 0x05,
        0x20, 0x05, 0x41, 0x01, 0x36, 0x02, 0x00, // tag = 1 (Some)
        0x20, 0x05, 0x20, 0x07, 0x36, 0x02, 0x08, // val = elem
        0x0C, 0x03, // br $done (depth: if=0, loop=1, outerIf=2, block=3)
        0x0B,
        0x20, 0x06, 0x41, 0x01, 0x6A, 0x21, 0x06,
        0x20, 0x06, 0x20, 0x02, 0x48, 0x0D, 0x00,
        0x0B, 0x0B,
        // Not found -> None
        0x41, 0x08, 0x10,
    )),
    let_("b3", TInt, pushBytes(
        call("encode_u32", id("b2"), id("allocIdx")),
        0x21, 0x05,
        0x20, 0x05, 0x41, 0x00, 0x36, 0x02, 0x00,
        0x0B, // end $done
        0x20, 0x05, 0x0B,
    )),
    call("wrap_func_body", id("b3")),
]);

// array_sort(arrPtr=0, clPtr=1) -> sorted copy; insertion sort
// locals: len=2, tbl=3, env=4, res=5, i=6, j=7, key=8
const FN_EMIT_HOF_SORT = fnDef("emit_hof_sort", [["allocIdx", TInt], ["cb2Type", TInt]], TInt, [
    let_("b0", TInt, pushBytes(
        call("bytes_new"),
        0x01, 0x07, 0x7F,
        0x20, 0x00, 0x28, 0x02, 0x00, 0x21, 0x02,
        0x20, 0x01, 0x28, 0x02, 0x00, 0x21, 0x03,
        0x20, 0x01, 0x28, 0x02, 0x04, 0x21, 0x04,
        0x41, 0x04, 0x20, 0x02, 0x41, 0x04, 0x6C, 0x6A, 0x10,
    )),
    let_("b1", TInt, pushBytes(
        call("encode_u32", id("b0"), id("allocIdx")),
        0x21, 0x05,
        0x20, 0x05, 0x20, 0x02, 0x36, 0x02, 0x00, // store len
        // Copy arr -> res
        0x41, 0x00, 0x21, 0x06,
        0x20, 0x02, 0x41, 0x00, 0x4A, 0x04, 0x40, 0x03, 0x40,
        0x20, 0x05, 0x20, 0x06, 0x41, 0x04, 0x6C, 0x6A,
        0x20, 0x00, 0x20, 0x06, 0x41, 0x04, 0x6C, 0x6A, 0x28, 0x02, 0x04,
        0x36, 0x02, 0x04,
        0x20, 0x06, 0x41, 0x01, 0x6A, 0x21, 0x06,
        0x20, 0x06, 0x20, 0x02, 0x48, 0x0D, 0x00,
        0x0B, 0x0B,
        // Insertion sort for i = 1 .. len-1
        0x41, 0x01, 0x21, 0x06,
        0x20, 0x02, 0x41, 0x01, 0x4A, 0x04, 0x40, 0x03, 0x40,
        0x20, 0x05, 0x20, 0x06, 0x41, 0x04, 0x6C, 0x6A, 0x28, 0x02, 0x04, 0x21, 0x08, // key = res[i]
        0x20, 0x06, 0x41, 0x01, 0x6B, 0x21, 0x07, // j = i - 1
        0x02, 0x40, 0x03, 0x40, // block $brk; loop $inner
        0x20, 0x07, 0x41, 0x00, 0x48, 0x0D, 0x01, // if j < 0 br $brk
        // cmp(res[j], key) <= 0 -> br $brk
        0x20, 0x04,
        0x20, 0x05, 0x20, 0x07, 0x41, 0x04, 0x6C, 0x6A, 0x28, 0x02, 0x04,
        0x20, 0x08, 0x20, 0x03, 0x11,
    )),
    let_("b2", TInt, pushBytes(
        call("encode_u32", id("b1"), id("cb2Type")),
        0x00, 0x41, 0x00, 0x4C, 0x0D, 0x01, // <= 0 -> br $brk
        // res[j+1] = res[j]
        0x20, 0x05, 0x20, 0x07, 0x41, 0x01, 0x6A, 0x41, 0x04, 0x6C, 0x6A,
        0x20, 0x05, 0x20, 0x07, 0x41, 0x04, 0x6C, 0x6A, 0x28, 0x02, 0x04,
        0x36, 0x02, 0x04,
        0x20, 0x07, 0x41, 0x01, 0x6B, 0x21, 0x07,
        0x0C, 0x00, // br $inner
        0x0B, 0x0B, // end loop, end block
        // res[j+1] = key
        0x20, 0x05, 0x20, 0x07, 0x41, 0x01, 0x6A, 0x41, 0x04, 0x6C, 0x6A,
        0x20, 0x08, 0x36, 0x02, 0x04,
        0x20, 0x06, 0x41, 0x01, 0x6A, 0x21, 0x06,
        0x20, 0x06, 0x20, 0x02, 0x48, 0x0D, 0x00,
        0x0B, 0x0B, 0x20, 0x05, 0x0B,
    )),
    call("wrap_func_body", id("b2")),
]);

// =============================================================================
// 9. Self-TCO Detection & Optimizing Expression / Function Compiler
// =============================================================================

const FN_HAS_TCO_ARMS = fnDef("has_tco_arms", [
    ["arms", TInt], ["idx", TInt], ["len", TInt], ["fnName", TStr],
], TBool, [
    if_(bin(">=", id("idx"), id("len")), [lit(false)], [
        let_("a", TInt, call("json_at", id("arms"), id("idx"))),
        if_(call("has_tco_body", call("json_field", id("a"), lit("body")), id("fnName")), [lit(true)], [
            call("has_tco_arms", id("arms"), bin("+", id("idx"), lit(1)), id("len"), id("fnName")),
        ]),
    ]),
]);

const FN_HAS_TCO_BODY = fnDef("has_tco_body", [["bodyArr", TInt], ["fnName", TStr]], TBool, [
    let_("len", TInt, call("json_len", id("bodyArr"))),
    if_(bin("<=", id("len"), lit(0)), [lit(false)], [
        let_("last", TInt, call("json_at", id("bodyArr"), bin("-", id("len"), lit(1)))),
        let_("k", TStr, call("json_field_str", id("last"), lit("kind"))),
        match_(
            id("k"),
            arm(litPat("call"), blk(
                let_("fnode", TInt, call("json_field", id("last"), lit("fn"))),
                bin("and",
                    bin("==", call("json_field_str", id("fnode"), lit("kind")), lit("ident")),
                    bin("==", call("json_field_str", id("fnode"), lit("name")), id("fnName")),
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
    ]),
]);

const FN_ALLOC_LOCAL = fnDef("alloc_local", [["st", TFnState], ["wt", TInt]], TFnState, [
    updateFnState("st", {
        varTypes: call("bytes_push", acc(id("st"), "varTypes"), id("wt")),
        nextLocal: bin("+", acc(id("st"), "nextLocal"), lit(1)),
    }),
]);

const FN_EMIT_CALL_OP = fnDef("emit_call_op", [["b", TInt], ["fIdx", TInt]], TInt, [
    call("encode_u32", call("bytes_push", id("b"), lit(0x10)), id("fIdx")),
]);

const FN_EMIT_LOCAL_GET = fnDef("emit_local_get", [["b", TInt], ["idx", TInt]], TInt, [
    call("encode_u32", call("bytes_push", id("b"), lit(0x20)), id("idx")),
]);

const FN_EMIT_LOCAL_SET = fnDef("emit_local_set", [["b", TInt], ["idx", TInt]], TInt, [
    call("encode_u32", call("bytes_push", id("b"), lit(0x21)), id("idx")),
]);

const FN_EMIT_I32_CONST = fnDef("emit_i32_const", [["b", TInt], ["v", TInt]], TInt, [
    call("encode_i32", call("bytes_push", id("b"), lit(0x41)), id("v")),
]);

const FN_EMIT_LOAD = fnDef("emit_load", [["b", TInt], ["wt", TInt], ["off", TInt]], TInt, [
    if_(bin("==", id("wt"), lit(0x7C)), [call("encode_u32", pushBytes(id("b"), 0x2B, 0x03), id("off"))], [
        if_(bin("==", id("wt"), lit(0x7E)), [call("encode_u32", pushBytes(id("b"), 0x29, 0x03), id("off"))], [
            call("encode_u32", pushBytes(id("b"), 0x28, 0x02), id("off")),
        ]),
    ]),
]);

const FN_EMIT_STORE = fnDef("emit_store", [["b", TInt], ["wt", TInt], ["off", TInt]], TInt, [
    if_(bin("==", id("wt"), lit(0x7C)), [call("encode_u32", pushBytes(id("b"), 0x39, 0x03), id("off"))], [
        if_(bin("==", id("wt"), lit(0x7E)), [call("encode_u32", pushBytes(id("b"), 0x37, 0x03), id("off"))], [
            call("encode_u32", pushBytes(id("b"), 0x36, 0x02), id("off")),
        ]),
    ]),
]);

// Optimizer helper: check if an expression is a plain Int literal
const FN_IS_INT_LIT = fnDef("is_int_lit", [["e", TInt]], TBool, [
    if_(bin("==", call("json_field_str", id("e"), lit("kind")), lit("literal")), [
        let_("v", TInt, call("json_field", id("e"), lit("value"))),
        bin("and",
            bin("==", call("json_kind", id("v")), lit("number")),
            bin("and",
                call("json_is_int", id("v")),
                un("not", bin("and", call("json_has", id("e"), lit("type")), bin("!=", call("type_to_wasm", call("json_field", id("e"), lit("type")), lit(-1)), lit(0x7F)))),
            ),
        ),
    ], [lit(false)]),
]);

const FN_IS_BOOL_LIT = fnDef("is_bool_lit", [["e", TInt]], TBool, [
    bin("and",
        bin("==", call("json_field_str", id("e"), lit("kind")), lit("literal")),
        bin("==", call("json_kind", call("json_field", id("e"), lit("value"))), lit("bool")),
    ),
]);

const FN_IS_UNANN_INT_LIT = fnDef("is_unann_int_lit", [["e", TInt]], TBool, [
    if_(bin("and", bin("==", call("json_field_str", id("e"), lit("kind")), lit("literal")), un("not", call("json_has", id("e"), lit("type")))), [
        let_("v", TInt, call("json_field", id("e"), lit("value"))),
        bin("and", bin("==", call("json_kind", id("v")), lit("number")), call("json_is_int", id("v"))),
    ], [lit(false)]),
]);

const FN_INFER_ARR_ELEM_LIST = fnDef("infer_arr_elem_list", [
    ["els", TInt], ["idx", TInt], ["len", TInt], ["ctx", TModCtx], ["st", TFnState], ["first", TStr],
], TStr, [
    if_(bin(">=", id("idx"), id("len")), [id("first")], [
        let_("et", TStr, call("infer_expr_edict", call("json_at", id("els"), id("idx")), id("ctx"), id("st"))),
        if_(bin("==", id("et"), lit("Float")), [lit("Float")], [
            let_("nextFirst", TStr, if_(bin("==", id("idx"), lit(0)), [id("et")], [id("first")])),
            call("infer_arr_elem_list", id("els"), bin("+", id("idx"), lit(1)), id("len"), id("ctx"), id("st"), id("nextFirst")),
        ]),
    ]),
]);

const FN_INFER_MATCH_ARMS_EDICT = fnDef("infer_match_arms_edict", [
    ["arms", TInt], ["idx", TInt], ["len", TInt], ["ctx", TModCtx], ["st", TFnState], ["first", TStr],
], TStr, [
    if_(bin(">=", id("idx"), id("len")), [id("first")], [
        let_("bd", TInt, call("json_field", call("json_at", id("arms"), id("idx")), lit("body"))),
        let_("blen", TInt, call("json_len", id("bd"))),
        let_("et", TStr, if_(bin(">", id("blen"), lit(0)), [call("infer_expr_edict", call("json_at", id("bd"), bin("-", id("blen"), lit(1))), id("ctx"), id("st"))], [lit("Int")])),
        if_(bin("==", id("et"), lit("Float")), [lit("Float")], [
            let_("nextFirst", TStr, if_(bin("==", id("idx"), lit(0)), [id("et")], [id("first")])),
            call("infer_match_arms_edict", id("arms"), bin("+", id("idx"), lit(1)), id("len"), id("ctx"), id("st"), id("nextFirst")),
        ]),
    ]),
]);

const FN_INFER_EXPR_EDICT = fnDef("infer_expr_edict", [
    ["expr", TInt], ["ctx", TModCtx], ["st", TFnState],
], TStr, [
    if_(bin("<", id("expr"), lit(0)), [lit("Int")], [
        let_("k", TStr, call("json_field_str", id("expr"), lit("kind"))),
        match_(
            id("k"),
            arm(litPat("literal"), blk(
                if_(call("json_has", id("expr"), lit("type")), [
                    call("type_to_edict", call("json_field", id("expr"), lit("type")), acc(id("ctx"), "recFieldEdict")),
                ], [
                    let_("v", TInt, call("json_field", id("expr"), lit("value"))),
                    let_("vk", TStr, call("json_kind", id("v"))),
                    if_(bin("==", id("vk"), lit("string")), [lit("String")], [
                        if_(bin("==", id("vk"), lit("bool")), [lit("Bool")], [
                            if_(bin("and", bin("==", id("vk"), lit("number")), un("not", call("json_is_int", id("v")))), [lit("Float")], [lit("Int")]),
                        ]),
                    ]),
                ]),
            )),
            arm(litPat("ident"), blk(
                let_("nm", TStr, call("json_field_str", id("expr"), lit("name"))),
                if_(call("map_has", acc(id("st"), "localEdict"), id("nm")), [
                    let_("le", TStr, call("map_get", acc(id("st"), "localEdict"), id("nm"), lit("Int"))),
                    id("le"),
                ], [if_(call("map_has", acc(id("ctx"), "constEdict"), id("nm")), [
                    let_("ce", TStr, call("map_get", acc(id("ctx"), "constEdict"), id("nm"), lit("Int"))),
                    id("ce"),
                ], [lit("Int")])]),
            )),
            arm(litPat("binop"), blk(
                let_("op", TStr, call("json_field_str", id("expr"), lit("op"))),
                let_("isCmpLog", TBool, bin("or",
                    bin("or", bin("==", id("op"), lit("==")), bin("or", bin("==", id("op"), lit("!=")), bin("or", bin("==", id("op"), lit("<")), bin("or", bin("==", id("op"), lit("<=")), bin("or", bin("==", id("op"), lit(">")), bin("==", id("op"), lit(">="))))))),
                    bin("or", bin("==", id("op"), lit("and")), bin("or", bin("==", id("op"), lit("or")), bin("==", id("op"), lit("implies")))),
                )),
                if_(id("isCmpLog"), [lit("Bool")], [
                    let_("lt", TStr, call("infer_expr_edict", call("json_field", id("expr"), lit("left")), id("ctx"), id("st"))),
                    if_(bin("or", bin("==", id("lt"), lit("Float")), bin("or", bin("==", id("lt"), lit("Int64")), bin("==", id("lt"), lit("String")))), [id("lt")], [
                        let_("rt", TStr, call("infer_expr_edict", call("json_field", id("expr"), lit("right")), id("ctx"), id("st"))),
                        if_(bin("or", bin("==", id("rt"), lit("Float")), bin("or", bin("==", id("rt"), lit("Int64")), bin("==", id("rt"), lit("String")))), [id("rt")], [id("lt")]),
                    ]),
                ]),
            )),
            arm(litPat("unop"), if_(
                bin("==", call("json_field_str", id("expr"), lit("op")), lit("not")),
                [lit("Bool")],
                [call("infer_expr_edict", call("json_field", id("expr"), lit("operand")), id("ctx"), id("st"))],
            )),
            arm(litPat("call"), blk(
                let_("fnN", TInt, call("json_field", id("expr"), lit("fn"))),
                if_(bin("==", call("json_field_str", id("fnN"), lit("kind")), lit("ident")), [
                    let_("cn", TStr, call("json_field_str", id("fnN"), lit("name"))),
                    let_("args", TInt, call("json_field", id("expr"), lit("args"))),
                    let_("alen", TInt, call("json_len", id("args"))),
                    if_(bin("and", bin("==", id("cn"), lit("array_get")), bin(">=", id("alen"), lit(1))), [
                        let_("ae", TStr, call("infer_expr_edict", call("json_at", id("args"), lit(0)), id("ctx"), id("st"))),
                        let_("el", TStr, call("arr_elem_edict", id("ae"))),
                        if_(bin("!=", id("el"), lit("")), [id("el")], [lit("Int")]),
                    ], [if_(bin("and", bin(">=", id("alen"), lit(1)), bin("or",
                        bin("or", bin("==", id("cn"), lit("array_push")), bin("or", bin("==", id("cn"), lit("array_set")), bin("or", bin("==", id("cn"), lit("array_pop")), bin("==", id("cn"), lit("array_concat"))))),
                        bin("or", bin("==", id("cn"), lit("array_slice")), bin("or", bin("==", id("cn"), lit("array_reverse")), bin("or", bin("==", id("cn"), lit("array_filter")), bin("or", bin("==", id("cn"), lit("array_sort")), bin("==", id("cn"), lit("array_sortBy")))))),
                    )), [
                        let_("ae0", TStr, call("infer_expr_edict", call("json_at", id("args"), lit(0)), id("ctx"), id("st"))),
                        if_(bin("and", bin("==", id("ae0"), lit("Array")), bin("and", bin("==", id("cn"), lit("array_push")), bin(">=", id("alen"), lit(2)))), [
                            let_("ve", TStr, call("infer_expr_edict", call("json_at", id("args"), lit(1)), id("ctx"), id("st"))),
                            bin("+", lit("Array:"), id("ve")),
                        ], [if_(bin("and", bin("==", id("ae0"), lit("Array")), bin("and", bin("==", id("cn"), lit("array_concat")), bin(">=", id("alen"), lit(2)))), [
                            call("infer_expr_edict", call("json_at", id("args"), lit(1)), id("ctx"), id("st")),
                        ], [id("ae0")])]),
                    ], [if_(call("map_has", acc(id("st"), "localFnRetE"), id("cn")), [
                        let_("re1", TStr, call("map_get", acc(id("st"), "localFnRetE"), id("cn"), lit("Int"))),
                        id("re1"),
                    ], [if_(call("map_has", acc(id("ctx"), "fnRetEdict"), id("cn")), [
                        let_("re2", TStr, call("map_get", acc(id("ctx"), "fnRetEdict"), id("cn"), lit("Int"))),
                        id("re2"),
                    ], [
                        let_("nfaCn", TStr, call("regex_nfa_name", id("cn"))),
                        if_(bin("and", bin("!=", id("nfaCn"), lit("")), call("map_has", acc(id("ctx"), "fnRetEdict"), id("nfaCn"))), [
                            call("map_get", acc(id("ctx"), "fnRetEdict"), id("nfaCn"), lit("Int")),
                        ], [if_(bin("or", bin("==", id("cn"), lit("intToFloat")), bin("==", id("cn"), lit("sqrt"))), [lit("Float")], [
                            if_(bin("or", bin("==", id("cn"), lit("bytes_u32_le_at")), bin("==", id("cn"), lit("bytes_u32_be_at"))), [lit("Int64")], [
                                if_(bin("or", bin("==", id("cn"), lit("toString")), bin("and", bin("==", id("cn"), lit("string_concat")), bin("and", un("not", acc(id("ctx"), "strConcatShadowed")), un("not", call("map_has", acc(id("st"), "locals"), lit("string_concat")))))), [lit("String")], [lit("Int")]),
                            ]),
                        ])]),
                    ])])])]),
                ], [lit("Int")]),
            )),
            arm(litPat("access"), blk(
                let_("te", TStr, call("infer_expr_edict", call("json_field", id("expr"), lit("target")), id("ctx"), id("st"))),
                let_("fnm", TStr, call("json_field_str", id("expr"), lit("field"))),
                if_(call("string_startsWith", id("te"), lit("Tuple:")), [
                    let_("tidx", TInt, call("parse_uint", id("fnm"), lit(0), call("string_length", id("fnm")), lit(0))),
                    let_("tet", TStr, call("colon_part", id("te"), bin("+", id("tidx"), lit(1)), lit(0), lit(0), lit(0), call("string_length", id("te")))),
                    if_(bin("!=", id("tet"), lit("")), [id("tet")], [lit("Int")]),
                ], [
                    let_("key", TStr, bin("+", bin("+", id("te"), lit(".")), id("fnm"))),
                    let_("fe", TStr, call("map_get", acc(id("ctx"), "recFieldEdict"), id("key"), lit("Int"))),
                    id("fe"),
                ]),
            )),
            arm(litPat("record_expr"), call("json_field_str", id("expr"), lit("name"))),
            arm(litPat("enum_constructor"), call("json_field_str", id("expr"), lit("enumName"))),
            arm(litPat("if"), blk(
                let_("th", TInt, call("json_field", id("expr"), lit("then"))),
                let_("tlen", TInt, call("json_len", id("th"))),
                if_(bin("and", call("json_has", id("expr"), lit("else")), bin(">", call("json_len", call("json_field", id("expr"), lit("else"))), lit(0))), [
                    let_("el", TInt, call("json_field", id("expr"), lit("else"))),
                    let_("elen", TInt, call("json_len", id("el"))),
                    let_("t1", TStr, if_(bin(">", id("tlen"), lit(0)), [call("infer_expr_edict", call("json_at", id("th"), bin("-", id("tlen"), lit(1))), id("ctx"), id("st"))], [lit("Int")])),
                    if_(bin("!=", id("t1"), lit("Int")), [id("t1")], [
                        call("infer_expr_edict", call("json_at", id("el"), bin("-", id("elen"), lit(1))), id("ctx"), id("st")),
                    ]),
                ], [
                    if_(bin(">", id("tlen"), lit(0)), [
                        let_("t0", TStr, call("infer_expr_edict", call("json_at", id("th"), bin("-", id("tlen"), lit(1))), id("ctx"), id("st"))),
                        if_(bin("==", id("t0"), lit("Void")), [lit("Void")], [lit("Option")]),
                    ], [lit("Void")]),
                ]),
            )),
            arm(litPat("block"), blk(
                let_("bd", TInt, call("json_field", id("expr"), lit("body"))),
                let_("blen", TInt, call("json_len", id("bd"))),
                if_(bin(">", id("blen"), lit(0)), [call("infer_expr_edict", call("json_at", id("bd"), bin("-", id("blen"), lit(1))), id("ctx"), id("st"))], [lit("Int")]),
            )),
            arm(litPat("match"), blk(
                let_("arms", TInt, call("json_field", id("expr"), lit("arms"))),
                call("infer_match_arms_edict", id("arms"), lit(0), call("json_len", id("arms")), id("ctx"), id("st"), lit("Int")),
            )),
            arm(litPat("array"), blk(
                let_("els", TInt, call("json_field", id("expr"), lit("elements"))),
                let_("alen", TInt, call("json_len", id("els"))),
                if_(bin(">", id("alen"), lit(0)), [
                    bin("+", lit("Array:"), call("infer_arr_elem_list", id("els"), lit(0), id("alen"), id("ctx"), id("st"), lit("Int"))),
                ], [lit("Array")]),
            )),
            arm(litPat("string_interp"), lit("String")),
            arm(wildPat(), lit("Int")),
        ),
    ]),
]);

const FN_RESOLVE_ARR_DISPATCH = fnDef("resolve_arr_dispatch", [["fname", TStr], ["elemEt", TStr]], TStr, [
    let_("suf", TStr, if_(bin("==", id("elemEt"), lit("Float")), [lit("_f64")], [
        if_(bin("==", id("elemEt"), lit("Int64")), [lit("_i64")], [lit("")]),
    ])),
    if_(bin("==", id("suf"), lit("")), [id("fname")], [
        match_(
            id("fname"),
            arm(litPat("array_get"), bin("+", lit("array_get"), id("suf"))),
            arm(litPat("array_push"), bin("+", lit("array_push"), id("suf"))),
            arm(litPat("array_set"), bin("+", lit("array_set"), id("suf"))),
            arm(litPat("array_pop"), bin("+", lit("array_pop"), id("suf"))),
            arm(litPat("array_concat"), bin("+", lit("array_concat"), id("suf"))),
            arm(litPat("array_slice"), bin("+", lit("array_slice"), id("suf"))),
            arm(litPat("array_reverse"), bin("+", lit("array_reverse"), id("suf"))),
            arm(litPat("array_contains"), bin("+", lit("array_contains"), id("suf"))),
            arm(litPat("array_sort"), bin("+", lit("array_sortBy"), id("suf"))),
            arm(litPat("array_sortBy"), bin("+", lit("array_sortBy"), id("suf"))),
            arm(wildPat(), id("fname")),
        ),
    ]),
]);

const FN_COMPILE_EXPR_LIST_EXP = fnDef("compile_expr_list_exp", [
    ["arr", TInt], ["idx", TInt], ["len", TInt], ["ctx", TModCtx], ["st", TFnState], ["inTail", TBool], ["expEdict", TStr],
], TFnState, [
    if_(
        bin("or", bin(">=", id("idx"), id("len")), bin("!=", acc(id("st"), "err"), lit(""))),
        [id("st")],
        [
            let_("e", TInt, call("json_at", id("arr"), id("idx"))),
            let_("isLast", TBool, bin("==", bin("+", id("idx"), lit(1)), id("len"))),
            let_("ek", TStr, call("json_field_str", id("e"), lit("kind"))),
            let_("curExp", TStr, if_(id("isLast"), [id("expEdict")], [lit("")])),
            let_("s1", TFnState, call("compile_expr_exp", id("e"), id("ctx"), id("st"), bin("and", id("isLast"), id("inTail")), id("curExp"))),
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
                        let_("lname", TStr, call("json_field_str", id("e"), lit("name"))),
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
            call("compile_expr_list_exp", id("arr"), bin("+", id("idx"), lit(1)), id("len"), id("ctx"), id("s2"), id("inTail"), id("expEdict")),
        ],
    ),
]);

const FN_COMPILE_EXPR_LIST = fnDef("compile_expr_list", [
    ["arr", TInt], ["idx", TInt], ["len", TInt], ["ctx", TModCtx], ["st", TFnState], ["inTail", TBool],
], TFnState, [
    call("compile_expr_list_exp", id("arr"), id("idx"), id("len"), id("ctx"), id("st"), id("inTail"), lit("")),
]);

const FN_COMPILE_CALL_ARGS = fnDef("compile_call_args", [
    ["args", TInt], ["idx", TInt], ["len", TInt], ["pstr", TStr], ["isPrint", TBool], ["callee", TStr],
    ["ctx", TModCtx], ["st", TFnState],
], TFnState, [
    if_(
        bin("or", bin(">=", id("idx"), id("len")), bin("!=", acc(id("st"), "err"), lit(""))),
        [id("st")],
        [
            let_("a", TInt, call("json_at", id("args"), id("idx"))),
            let_("pChar", TInt, if_(
                bin("<", id("idx"), call("string_length", id("pstr"))),
                [call("string_charCodeAt", id("pstr"), id("idx"))],
                [lit(105)],
            )),
            let_("peKey", TStr, bin("+", bin("+", id("callee"), lit("#")), call("intToString", id("idx")))),
            let_("pEd0", TStr, if_(bin("!=", id("callee"), lit("")), [call("map_get", acc(id("ctx"), "fnParamEdict"), id("peKey"), lit(""))], [lit("")])),
            let_("argExp", TStr, if_(bin("!=", id("pEd0"), lit("")), [id("pEd0")], [if_(bin("==", id("pChar"), lit(102)), [lit("Float")], [lit("")])])),
            let_("s1", TFnState, call("compile_expr_exp", id("a"), id("ctx"), id("st"), lit(false), id("argExp"))),
            let_("s2", TFnState, if_(
                bin("and", id("isPrint"), bin("!=", acc(id("s1"), "lastEdict"), lit("String"))),
                [if_(
                    bin("==", acc(id("s1"), "lastWasm"), lit(0x7C)),
                    [updateFnState("s1", { code: call("emit_call_op", acc(id("s1"), "code"), acc(id("ctx"), "floatToStrFnIdx")), lastWasm: lit(0x7F), lastEdict: lit("String") })],
                    [if_(
                        bin("==", acc(id("s1"), "lastWasm"), lit(0x7E)),
                        [updateFnState("s1", { code: call("emit_call_op", acc(id("s1"), "code"), acc(id("ctx"), "int64ToStrFnIdx")), lastWasm: lit(0x7F), lastEdict: lit("String") })],
                        [if_(
                            bin("==", acc(id("s1"), "lastEdict"), lit("Bool")),
                            [updateFnState("s1", { code: call("emit_call_op", acc(id("s1"), "code"), acc(id("ctx"), "boolToStrFnIdx")), lastWasm: lit(0x7F), lastEdict: lit("String") })],
                            [updateFnState("s1", { code: call("emit_call_op", acc(id("s1"), "code"), acc(id("ctx"), "intToStrFnIdx")), lastWasm: lit(0x7F), lastEdict: lit("String") })],
                        )],
                    )],
                )],
                [if_(
                    bin("and", bin("==", id("pChar"), lit(102)), bin("==", acc(id("s1"), "lastWasm"), lit(0x7F))),
                    [updateFnState("s1", { code: call("bytes_push", acc(id("s1"), "code"), lit(0xB7)), lastWasm: lit(0x7C), lastEdict: lit("Float") })],
                    [id("s1")],
                )],
            )),
            call("compile_call_args", id("args"), bin("+", id("idx"), lit(1)), id("len"), id("pstr"), id("isPrint"), id("callee"), id("ctx"), id("s2")),
        ],
    ),
]);

const FN_COMPILE_STATIC_REGEX_ARGS = fnDef("compile_static_regex_args", [
    ["args", TInt], ["idx", TInt], ["len", TInt], ["patIdx", TInt], ["nfaOff", TInt],
    ["ctx", TModCtx], ["st", TFnState],
], TFnState, [
    if_(
        bin("or", bin(">=", id("idx"), id("len")), bin("!=", acc(id("st"), "err"), lit(""))),
        [id("st")],
        [
            let_("s1", TFnState, if_(
                bin("==", id("idx"), id("patIdx")),
                [updateFnState("st", { code: call("emit_i32_const", acc(id("st"), "code"), id("nfaOff")), lastWasm: lit(0x7F), lastEdict: lit("Int") })],
                [call("compile_expr", call("json_at", id("args"), id("idx")), id("ctx"), id("st"), lit(false))],
            )),
            call("compile_static_regex_args", id("args"), bin("+", id("idx"), lit(1)), id("len"), id("patIdx"), id("nfaOff"), id("ctx"), id("s1")),
        ],
    ),
]);

// Algebraic float_exp(a) * float_exp(b) -> float_exp(a + b) fusion helpers (matches Stage 0 IR optimize.ts)
const FN_IS_EXP_FACTOR = fnDef("is_exp_factor", [
    ["expr", TInt], ["locals", TInt], ["fnIsUser", TInt],
], TBool, [
    if_(bin("<", id("expr"), lit(0)), [lit(false)], [
        let_("k", TStr, call("json_field_str", id("expr"), lit("kind"))),
        if_(bin("==", id("k"), lit("call")), [
            let_("fnode", TInt, call("json_field", id("expr"), lit("fn"))),
            let_("fkind", TStr, call("json_field_str", id("fnode"), lit("kind"))),
            let_("fname", TStr, call("json_field_str", id("fnode"), lit("name"))),
            let_("args", TInt, call("json_field", id("expr"), lit("args"))),
            let_("alen", TInt, call("json_len", id("args"))),
            let_("unshadowed", TBool, bin("and",
                bin("==", id("fkind"), lit("ident")),
                bin("and",
                    un("not", call("map_has", id("locals"), id("fname"))),
                    bin("==", call("map_get", id("fnIsUser"), id("fname"), lit(0)), lit(0)),
                ),
            )),
            if_(bin("and", id("unshadowed"), bin("and", bin("==", id("fname"), lit("float_exp")), bin("==", id("alen"), lit(1)))), [lit(true)], [
                if_(bin("and", id("unshadowed"), bin("and", bin("==", id("fname"), lit("float_pow")), bin("==", id("alen"), lit(2)))), [
                    let_("a0", TInt, call("json_at", id("args"), lit(0))),
                    let_("a1", TInt, call("json_at", id("args"), lit(1))),
                    let_("v0", TInt, if_(bin("==", call("json_field_str", id("a0"), lit("kind")), lit("literal")), [call("json_field", id("a0"), lit("value"))], [lit(-1)])),
                    let_("v1", TInt, if_(bin("==", call("json_field_str", id("a1"), lit("kind")), lit("literal")), [call("json_field", id("a1"), lit("value"))], [lit(-1)])),
                    let_("hasB0", TBool, bin("and", bin(">=", id("v0"), lit(0)), bin("==", call("json_kind", id("v0")), lit("number")))),
                    let_("hasB1", TBool, bin("and", bin(">=", id("v1"), lit(0)), bin("==", call("json_kind", id("v1")), lit("number")))),
                    let_("base", TFloat, if_(id("hasB0"), [call("json_float", id("v0"))], [lit(0.0)])),
                    let_("expLit", TFloat, if_(id("hasB1"), [call("json_float", id("v1"))], [lit(0.0)])),
                    let_("finB0", TBool, bin("and", id("hasB0"), bin("==", bin("-", id("base"), id("base")), lit(0.0)))),
                    let_("finB1", TBool, bin("and", id("hasB1"), bin("==", bin("-", id("expLit"), id("expLit")), lit(0.0)))),
                    let_("foldVal", TFloat, if_(bin("and", id("finB0"), id("finB1")), [call("float_pow", id("base"), id("expLit"))], [lit(0.0)])),
                    let_("bothLit", TBool, bin("and", bin("and", id("finB0"), id("finB1")), bin("==", bin("-", id("foldVal"), id("foldVal")), lit(0.0)))),
                    bin("and", bin("and", id("finB0"), bin(">", id("base"), lit(0.0))), un("not", id("bothLit"))),
                ], [lit(false)]),
            ]),
        ], [
            if_(bin("and", bin("==", id("k"), lit("binop")), bin("==", call("json_field_str", id("expr"), lit("op")), lit("*"))), [
                bin("and",
                    call("is_exp_factor", call("json_field", id("expr"), lit("left")), id("locals"), id("fnIsUser")),
                    call("is_exp_factor", call("json_field", id("expr"), lit("right")), id("locals"), id("fnIsUser")),
                ),
            ], [lit(false)]),
        ]),
    ]),
]);

const FN_COMPILE_EXP_SUM = fnDef("compile_exp_sum", [
    ["expr", TInt], ["ctx", TModCtx], ["st", TFnState],
], TFnState, [
    let_("k", TStr, call("json_field_str", id("expr"), lit("kind"))),
    if_(bin("==", id("k"), lit("binop")), [
        let_("sL", TFnState, call("compile_exp_sum", call("json_field", id("expr"), lit("left")), id("ctx"), id("st"))),
        let_("sR", TFnState, call("compile_exp_sum", call("json_field", id("expr"), lit("right")), id("ctx"), id("sL"))),
        updateFnState("sR", {
            code: call("bytes_push", acc(id("sR"), "code"), lit(0xA0)),
            lastWasm: lit(0x7C),
            lastEdict: lit("Float"),
        }),
    ], [
        let_("fname", TStr, call("json_field_str", call("json_field", id("expr"), lit("fn")), lit("name"))),
        let_("args", TInt, call("json_field", id("expr"), lit("args"))),
        if_(bin("==", id("fname"), lit("float_exp")), [
            let_("sA0", TFnState, call("compile_expr_exp", call("json_at", id("args"), lit(0)), id("ctx"), id("st"), lit(false), lit("Float"))),
            if_(
                bin("==", acc(id("sA0"), "lastWasm"), lit(0x7F)),
                [updateFnState("sA0", { code: call("bytes_push", acc(id("sA0"), "code"), lit(0xB7)), lastWasm: lit(0x7C), lastEdict: lit("Float") })],
                [id("sA0")],
            ),
        ], [
            let_("fpBase", TFloat, call("json_float", call("json_field", call("json_at", id("args"), lit(0)), lit("value")))),
            let_("cFpLn", TInt, call("bytes_concat", call("bytes_push", acc(id("st"), "code"), lit(0x44)), call("bytes_from_f64_le", call("float_log", id("fpBase"))))),
            let_("sFpArg", TFnState, call("compile_expr_exp", call("json_at", id("args"), lit(1)), id("ctx"), updateFnState("st", { code: id("cFpLn") }), lit(false), lit("Float"))),
            let_("cFpArg", TInt, if_(
                bin("==", acc(id("sFpArg"), "lastWasm"), lit(0x7F)),
                [call("bytes_push", acc(id("sFpArg"), "code"), lit(0xB7))],
                [acc(id("sFpArg"), "code")],
            )),
            let_("cFpMul", TInt, call("bytes_push", id("cFpArg"), lit(0xA2))),
            updateFnState("sFpArg", { code: id("cFpMul"), lastWasm: lit(0x7C), lastEdict: lit("Float") }),
        ]),
    ]),
]);

const FN_IS_SELECT_OPERAND = fnDef("is_select_operand", [["e", TInt], ["locals", TInt]], TBool, [
    let_("k", TStr, call("json_field_str", id("e"), lit("kind"))),
    if_(bin("==", id("k"), lit("ident")), [
        call("map_has", id("locals"), call("json_field_str", id("e"), lit("name"))),
    ], [
        if_(bin("==", id("k"), lit("literal")), [
            bin("!=", call("json_kind", call("json_field", id("e"), lit("value"))), lit("string")),
        ], [lit(false)]),
    ]),
]);

// Exact inline floatToInt (JS Math.trunc(x) | 0) inside TCO loops (zero helper call)
const FN_COMPILE_INLINE_FLOAT_TO_INT = fnDef("compile_inline_float_to_int", [
    ["arg0", TInt], ["ctx", TModCtx], ["st", TFnState],
], TFnState, [
    let_("s0", TFnState, call("compile_expr_exp", id("arg0"), id("ctx"), id("st"), lit(false), lit("Float"))),
    let_("c0", TInt, if_(
        bin("==", acc(id("s0"), "lastWasm"), lit(0x7F)),
        [call("bytes_push", acc(id("s0"), "code"), lit(0xB7))],
        [acc(id("s0"), "code")],
    )),
    let_("valLoc", TInt, acc(id("s0"), "nextLocal")),
    let_("s1", TFnState, call("alloc_local", updateFnState("s0", { code: id("c0") }), lit(0x7C))),
    let_("resLoc", TInt, acc(id("s1"), "nextLocal")),
    let_("s2", TFnState, call("alloc_local", id("s1"), lit(0x7F))),
    let_("c1", TInt, call("emit_local_set", acc(id("s2"), "code"), id("valLoc"))),
    let_("c2", TInt, call("emit_local_set", pushBytes(call("emit_local_get", id("c1"), id("valLoc")), 0xFC, 0x02), id("resLoc"))),
    let_("c3", TInt, pushBytes(call("emit_i32_const", pushBytes(call("emit_i32_const", call("emit_local_get", id("c2"), id("resLoc")), lit(2147483647)), 0x6B), lit(2)), 0x49, 0x04, 0x40)),
    let_("c4", TInt, call("emit_local_set", call("bytes_push", call("emit_local_get", id("c3"), id("valLoc")), lit(0x9D)), id("valLoc"))),
    let_("c5", TInt, pushBytes(
        call("emit_local_get", call("emit_local_get", id("c4"), id("valLoc")), id("valLoc")),
        0x44, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xF0, 0x41, // f64.const 4294967296.0
        0xA3, 0x9D,                                           // f64.div; f64.trunc
        0x44, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xF0, 0x41, // f64.const 4294967296.0
        0xA2, 0xA1, 0xFC, 0x06, 0xA7,                         // f64.mul; f64.sub; i64.trunc_sat_f64_s; i32.wrap_i64
    )),
    let_("c6", TInt, call("emit_local_get", call("bytes_push", call("emit_local_set", id("c5"), id("resLoc")), lit(0x0B)), id("resLoc"))),
    updateFnState("s2", { code: id("c6"), lastWasm: lit(0x7F), lastEdict: lit("Int") }),
]);

// Bounds-checked inline array_get inside TCO loops (zero helper call; returns 0 out of bounds)
const FN_COMPILE_INLINE_ARRAY_GET = fnDef("compile_inline_array_get", [
    ["args", TInt], ["ctx", TModCtx], ["st", TFnState], ["expEdict", TStr],
], TFnState, [
    let_("s0", TFnState, call("compile_expr", call("json_at", id("args"), lit(0)), id("ctx"), id("st"), lit(false))),
    let_("arrLoc", TInt, acc(id("s0"), "nextLocal")),
    let_("s0a", TFnState, call("alloc_local", id("s0"), lit(0x7F))),
    let_("c0", TInt, call("emit_local_set", acc(id("s0a"), "code"), id("arrLoc"))),
    let_("s1", TFnState, call("compile_expr", call("json_at", id("args"), lit(1)), id("ctx"), updateFnState("s0a", { code: id("c0") }), lit(false))),
    let_("idxLoc", TInt, acc(id("s1"), "nextLocal")),
    let_("s1a", TFnState, call("alloc_local", id("s1"), lit(0x7F))),
    let_("c1", TInt, call("emit_local_set", acc(id("s1a"), "code"), id("idxLoc"))),
    let_("el0", TStr, call("arr_elem_edict", acc(id("s0"), "lastEdict"))),
    let_("el", TStr, if_(bin("!=", id("el0"), lit("")), [id("el0")], [if_(bin("!=", id("expEdict"), lit("")), [id("expEdict")], [lit("Int")])])),
    let_("ew", TInt, call("edict_to_wasm", id("el"))),
    let_("shAmt", TInt, if_(bin("or", bin("==", id("ew"), lit(0x7C)), bin("==", id("ew"), lit(0x7E))), [lit(3)], [lit(2)])),
    let_("cCond", TInt, pushBytes(
        call("emit_load", call("emit_local_get", call("emit_local_get", id("c1"), id("idxLoc")), id("arrLoc")), lit(0x7F), lit(0)),
        0x49, 0x04,
    )),
    let_("cIf", TInt, call("bytes_push", id("cCond"), id("ew"))),
    let_("cAddr", TInt, pushBytes(
        call("emit_i32_const", call("emit_local_get", call("emit_local_get", id("cIf"), id("arrLoc")), id("idxLoc")), id("shAmt")),
        0x74, 0x6A,
    )),
    let_("cThen", TInt, call("bytes_push", call("emit_load", id("cAddr"), id("ew"), lit(4)), lit(0x05))),
    let_("cElse", TInt, if_(
        bin("==", id("ew"), lit(0x7C)),
        [pushBytes(id("cThen"), 0x44, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x0B)],
        [if_(
            bin("==", id("ew"), lit(0x7E)),
            [pushBytes(id("cThen"), 0x42, 0x00, 0x0B)],
            [pushBytes(id("cThen"), 0x41, 0x00, 0x0B)],
        )],
    )),
    updateFnState("s1a", { code: id("cElse"), lastWasm: id("ew"), lastEdict: id("el") }),
]);

const FN_COMPILE_PROVEN_SAFE_READ = fnDef("compile_proven_safe_read", [
    ["fname", TStr], ["args", TInt], ["ctx", TModCtx], ["st", TFnState], ["expEdict", TStr],
], TFnState, [
    let_("s0", TFnState, call("compile_expr", call("json_at", id("args"), lit(0)), id("ctx"), id("st"), lit(false))),
    let_("s1", TFnState, call("compile_expr", call("json_at", id("args"), lit(1)), id("ctx"), id("s0"), lit(false))),
    match_(
        id("fname"),
        arm(litPat("array_get"), blk(
            let_("el0", TStr, call("arr_elem_edict", acc(id("s0"), "lastEdict"))),
            let_("el", TStr, if_(bin("!=", id("el0"), lit("")), [id("el0")], [if_(bin("!=", id("expEdict"), lit("")), [id("expEdict")], [lit("Int")])])),
            let_("ew", TInt, call("edict_to_wasm", id("el"))),
            let_("is64", TBool, bin("or", bin("==", id("ew"), lit(0x7C)), bin("==", id("ew"), lit(0x7E)))),
            let_("shAmt", TInt, if_(id("is64"), [lit(3)], [lit(2)])),
            let_("cAddr", TInt, pushBytes(call("emit_i32_const", acc(id("s1"), "code"), id("shAmt")), 0x74, 0x6A)),
            let_("cLoad", TInt, if_(
                bin("==", id("ew"), lit(0x7C)),
                [pushBytes(id("cAddr"), 0x2B, 0x00, 0x04)],
                [if_(
                    bin("==", id("ew"), lit(0x7E)),
                    [pushBytes(id("cAddr"), 0x29, 0x00, 0x04)],
                    [pushBytes(id("cAddr"), 0x28, 0x00, 0x04)],
                )],
            )),
            updateFnState("s1", { code: id("cLoad"), lastWasm: id("ew"), lastEdict: id("el") }),
        )),
        arm(litPat("bytes_byte_at"), updateFnState("s1", {
            code: pushBytes(acc(id("s1"), "code"), 0x6A, 0x2D, 0x00, 0x04),
            lastWasm: lit(0x7F),
            lastEdict: lit("Int"),
        })),
        arm(litPat("string_byte_at"), updateFnState("s1", {
            code: pushBytes(acc(id("s1"), "code"), 0x6A, 0x2D, 0x00, 0x04),
            lastWasm: lit(0x7F),
            lastEdict: lit("Int"),
        })),
        arm(litPat("bytes_u16_le_at"), updateFnState("s1", {
            code: pushBytes(acc(id("s1"), "code"), 0x6A, 0x2F, 0x00, 0x04),
            lastWasm: lit(0x7F),
            lastEdict: lit("Int"),
        })),
        arm(litPat("bytes_u32_le_at"), updateFnState("s1", {
            code: pushBytes(acc(id("s1"), "code"), 0x6A, 0x35, 0x00, 0x04),
            lastWasm: lit(0x7E),
            lastEdict: lit("Int64"),
        })),
        arm(litPat("bytes_u16_be_at"), blk(
            let_("tmp", TInt, acc(id("s1"), "nextLocal")),
            let_("sA", TFnState, call("alloc_local", id("s1"), lit(0x7F))),
            let_("c0", TInt, call("emit_local_set", pushBytes(acc(id("sA"), "code"), 0x6A, 0x2F, 0x00, 0x04), id("tmp"))),
            let_("c1", TInt, pushBytes(call("emit_i32_const", pushBytes(call("emit_i32_const", call("emit_local_get", id("c0"), id("tmp")), lit(255)), 0x71), lit(8)), 0x74)),
            let_("c2", TInt, pushBytes(call("emit_i32_const", call("emit_local_get", id("c1"), id("tmp")), lit(8)), 0x76, 0x72)),
            updateFnState("sA", { code: id("c2"), lastWasm: lit(0x7F), lastEdict: lit("Int") }),
        )),
        arm(litPat("bytes_u32_be_at"), blk(
            let_("tmp", TInt, acc(id("s1"), "nextLocal")),
            let_("sA", TFnState, call("alloc_local", id("s1"), lit(0x7F))),
            let_("c0", TInt, call("emit_local_set", pushBytes(acc(id("sA"), "code"), 0x6A, 0x28, 0x00, 0x04), id("tmp"))),
            // ((tmp & 0xFF) << 24) | ((tmp & 0xFF00) << 8)
            let_("c1", TInt, pushBytes(call("emit_i32_const", pushBytes(call("emit_i32_const", call("emit_local_get", id("c0"), id("tmp")), lit(255)), 0x71), lit(24)), 0x74)),
            let_("c2", TInt, pushBytes(call("emit_i32_const", pushBytes(call("emit_i32_const", call("emit_local_get", id("c1"), id("tmp")), lit(65280)), 0x71), lit(8)), 0x74, 0x72)),
            // | ((tmp >>> 8) & 0xFF00) | (tmp >>> 24)
            let_("c3", TInt, pushBytes(call("emit_i32_const", pushBytes(call("emit_i32_const", call("emit_local_get", id("c2"), id("tmp")), lit(8)), 0x76), lit(65280)), 0x71, 0x72)),
            let_("c4", TInt, pushBytes(call("emit_i32_const", call("emit_local_get", id("c3"), id("tmp")), lit(24)), 0x76, 0x72, 0xAD)),
            updateFnState("sA", { code: id("c4"), lastWasm: lit(0x7E), lastEdict: lit("Int64") }),
        )),
        arm(wildPat(), id("s1")),
    ),
]);

// =============================================================================
// Linear Ownership Analysis for Self-TCO Array/String COW Reuse (pure Edict!)
// =============================================================================

const FN_COW_REFS_LIST = fnDef("cow_refs_list", [["arr", TInt], ["i", TInt], ["len", TInt], ["pname", TStr]], TBool, [
    if_(bin(">=", id("i"), id("len")), [lit(false)], [
        if_(call("cow_expr_refs", call("json_at", id("arr"), id("i")), id("pname")), [lit(true)], [
            call("cow_refs_list", id("arr"), bin("+", id("i"), lit(1)), id("len"), id("pname")),
        ]),
    ]),
]);

const FN_COW_REFS_FIELDS = fnDef("cow_refs_fields", [["fs", TInt], ["i", TInt], ["len", TInt], ["pname", TStr]], TBool, [
    if_(bin(">=", id("i"), id("len")), [lit(false)], [
        if_(call("cow_expr_refs", call("json_field", call("json_at", id("fs"), id("i")), lit("value")), id("pname")), [lit(true)], [
            call("cow_refs_fields", id("fs"), bin("+", id("i"), lit(1)), id("len"), id("pname")),
        ]),
    ]),
]);

const FN_COW_REFS_ARMS = fnDef("cow_refs_arms", [["arms", TInt], ["i", TInt], ["len", TInt], ["pname", TStr]], TBool, [
    if_(bin(">=", id("i"), id("len")), [lit(false)], [
        let_("bd", TInt, call("json_field", call("json_at", id("arms"), id("i")), lit("body"))),
        if_(call("cow_refs_list", id("bd"), lit(0), call("json_len", id("bd")), id("pname")), [lit(true)], [
            call("cow_refs_arms", id("arms"), bin("+", id("i"), lit(1)), id("len"), id("pname")),
        ]),
    ]),
]);

const FN_COW_EXPR_REFS = fnDef("cow_expr_refs", [["e", TInt], ["pname", TStr]], TBool, [
    if_(bin("<", id("e"), lit(0)), [lit(false)], [
        let_("k", TStr, call("json_field_str", id("e"), lit("kind"))),
        match_(
            id("k"),
            arm(litPat("literal"), lit(false)),
            arm(litPat("ident"), bin("==", call("json_field_str", id("e"), lit("name")), id("pname"))),
            arm(litPat("binop"), bin("or", call("cow_expr_refs", call("json_field", id("e"), lit("left")), id("pname")), call("cow_expr_refs", call("json_field", id("e"), lit("right")), id("pname")))),
            arm(litPat("unop"), call("cow_expr_refs", call("json_field", id("e"), lit("operand")), id("pname"))),
            arm(litPat("let"), call("cow_expr_refs", call("json_field", id("e"), lit("value")), id("pname"))),
            arm(litPat("call"), blk(
                let_("args", TInt, call("json_field", id("e"), lit("args"))),
                bin("or", call("cow_expr_refs", call("json_field", id("e"), lit("fn")), id("pname")), call("cow_refs_list", id("args"), lit(0), call("json_len", id("args")), id("pname"))),
            )),
            arm(litPat("if"), blk(
                let_("th", TInt, call("json_field", id("e"), lit("then"))),
                let_("el", TInt, call("json_field", id("e"), lit("else"))),
                bin("or", call("cow_expr_refs", call("json_field", id("e"), lit("condition")), id("pname")),
                    bin("or", call("cow_refs_list", id("th"), lit(0), call("json_len", id("th")), id("pname")),
                        if_(bin(">=", id("el"), lit(0)), [call("cow_refs_list", id("el"), lit(0), call("json_len", id("el")), id("pname"))], [lit(false)]))),
            )),
            arm(litPat("block"), blk(
                let_("bd", TInt, call("json_field", id("e"), lit("body"))),
                call("cow_refs_list", id("bd"), lit(0), call("json_len", id("bd")), id("pname")),
            )),
            arm(litPat("match"), blk(
                let_("arms", TInt, call("json_field", id("e"), lit("arms"))),
                bin("or", call("cow_expr_refs", call("json_field", id("e"), lit("target")), id("pname")), call("cow_refs_arms", id("arms"), lit(0), call("json_len", id("arms")), id("pname"))),
            )),
            arm(litPat("array"), blk(let_("els", TInt, call("json_field", id("e"), lit("elements"))), call("cow_refs_list", id("els"), lit(0), call("json_len", id("els")), id("pname")))),
            arm(litPat("tuple_expr"), blk(let_("els", TInt, call("json_field", id("e"), lit("elements"))), call("cow_refs_list", id("els"), lit(0), call("json_len", id("els")), id("pname")))),
            arm(litPat("record_expr"), blk(let_("fs", TInt, call("json_field", id("e"), lit("fields"))), call("cow_refs_fields", id("fs"), lit(0), call("json_len", id("fs")), id("pname")))),
            arm(litPat("enum_constructor"), blk(let_("fs", TInt, call("json_field", id("e"), lit("fields"))), call("cow_refs_fields", id("fs"), lit(0), call("json_len", id("fs")), id("pname")))),
            arm(litPat("access"), call("cow_expr_refs", call("json_field", id("e"), lit("target")), id("pname"))),
            arm(litPat("string_interp"), blk(let_("ps", TInt, call("json_field", id("e"), lit("parts"))), call("cow_refs_list", id("ps"), lit(0), call("json_len", id("ps")), id("pname")))),
            arm(wildPat(), lit(true)),
        ),
    ]),
]);

const FN_COW_REFS_MAP_LIST = fnDef("cow_refs_map_list", [["arr", TInt], ["i", TInt], ["len", TInt], ["deadMap", TInt]], TBool, [
    if_(bin(">=", id("i"), id("len")), [lit(false)], [
        if_(call("cow_expr_refs_map", call("json_at", id("arr"), id("i")), id("deadMap")), [lit(true)], [
            call("cow_refs_map_list", id("arr"), bin("+", id("i"), lit(1)), id("len"), id("deadMap")),
        ]),
    ]),
]);

const FN_COW_REFS_MAP_FIELDS = fnDef("cow_refs_map_fields", [["fs", TInt], ["i", TInt], ["len", TInt], ["deadMap", TInt]], TBool, [
    if_(bin(">=", id("i"), id("len")), [lit(false)], [
        if_(call("cow_expr_refs_map", call("json_field", call("json_at", id("fs"), id("i")), lit("value")), id("deadMap")), [lit(true)], [
            call("cow_refs_map_fields", id("fs"), bin("+", id("i"), lit(1)), id("len"), id("deadMap")),
        ]),
    ]),
]);

const FN_COW_REFS_MAP_ARMS = fnDef("cow_refs_map_arms", [["arms", TInt], ["i", TInt], ["len", TInt], ["deadMap", TInt]], TBool, [
    if_(bin(">=", id("i"), id("len")), [lit(false)], [
        let_("bd", TInt, call("json_field", call("json_at", id("arms"), id("i")), lit("body"))),
        if_(call("cow_refs_map_list", id("bd"), lit(0), call("json_len", id("bd")), id("deadMap")), [lit(true)], [
            call("cow_refs_map_arms", id("arms"), bin("+", id("i"), lit(1)), id("len"), id("deadMap")),
        ]),
    ]),
]);

const FN_COW_EXPR_REFS_MAP = fnDef("cow_expr_refs_map", [["e", TInt], ["deadMap", TInt]], TBool, [
    if_(bin("or", bin("<", id("e"), lit(0)), bin("==", call("map_size", id("deadMap")), lit(0))), [lit(false)], [
        let_("k", TStr, call("json_field_str", id("e"), lit("kind"))),
        match_(
            id("k"),
            arm(litPat("literal"), lit(false)),
            arm(litPat("ident"), call("map_has", id("deadMap"), call("json_field_str", id("e"), lit("name")))),
            arm(litPat("binop"), bin("or", call("cow_expr_refs_map", call("json_field", id("e"), lit("left")), id("deadMap")), call("cow_expr_refs_map", call("json_field", id("e"), lit("right")), id("deadMap")))),
            arm(litPat("unop"), call("cow_expr_refs_map", call("json_field", id("e"), lit("operand")), id("deadMap"))),
            arm(litPat("let"), call("cow_expr_refs_map", call("json_field", id("e"), lit("value")), id("deadMap"))),
            arm(litPat("call"), blk(
                let_("args", TInt, call("json_field", id("e"), lit("args"))),
                bin("or", call("cow_expr_refs_map", call("json_field", id("e"), lit("fn")), id("deadMap")), call("cow_refs_map_list", id("args"), lit(0), call("json_len", id("args")), id("deadMap"))),
            )),
            arm(litPat("if"), blk(
                let_("th", TInt, call("json_field", id("e"), lit("then"))),
                let_("el", TInt, call("json_field", id("e"), lit("else"))),
                bin("or", call("cow_expr_refs_map", call("json_field", id("e"), lit("condition")), id("deadMap")),
                    bin("or", call("cow_refs_map_list", id("th"), lit(0), call("json_len", id("th")), id("deadMap")),
                        if_(bin(">=", id("el"), lit(0)), [call("cow_refs_map_list", id("el"), lit(0), call("json_len", id("el")), id("deadMap"))], [lit(false)]))),
            )),
            arm(litPat("block"), blk(
                let_("bd", TInt, call("json_field", id("e"), lit("body"))),
                call("cow_refs_map_list", id("bd"), lit(0), call("json_len", id("bd")), id("deadMap")),
            )),
            arm(litPat("match"), blk(
                let_("arms", TInt, call("json_field", id("e"), lit("arms"))),
                bin("or", call("cow_expr_refs_map", call("json_field", id("e"), lit("target")), id("deadMap")), call("cow_refs_map_arms", id("arms"), lit(0), call("json_len", id("arms")), id("deadMap"))),
            )),
            arm(litPat("array"), blk(let_("els", TInt, call("json_field", id("e"), lit("elements"))), call("cow_refs_map_list", id("els"), lit(0), call("json_len", id("els")), id("deadMap")))),
            arm(litPat("tuple_expr"), blk(let_("els", TInt, call("json_field", id("e"), lit("elements"))), call("cow_refs_map_list", id("els"), lit(0), call("json_len", id("els")), id("deadMap")))),
            arm(litPat("record_expr"), blk(let_("fs", TInt, call("json_field", id("e"), lit("fields"))), call("cow_refs_map_fields", id("fs"), lit(0), call("json_len", id("fs")), id("deadMap")))),
            arm(litPat("enum_constructor"), blk(let_("fs", TInt, call("json_field", id("e"), lit("fields"))), call("cow_refs_map_fields", id("fs"), lit(0), call("json_len", id("fs")), id("deadMap")))),
            arm(litPat("access"), call("cow_expr_refs_map", call("json_field", id("e"), lit("target")), id("deadMap"))),
            arm(litPat("string_interp"), blk(let_("ps", TInt, call("json_field", id("e"), lit("parts"))), call("cow_refs_map_list", id("ps"), lit(0), call("json_len", id("ps")), id("deadMap")))),
            arm(wildPat(), lit(true)),
        ),
    ]),
]);

const FN_COW_PAT_BINDS_LIST = fnDef("cow_pat_binds_list", [["fs", TInt], ["i", TInt], ["len", TInt], ["pname", TStr]], TBool, [
    if_(bin(">=", id("i"), id("len")), [lit(false)], [
        if_(call("cow_pat_binds", call("json_at", id("fs"), id("i")), id("pname")), [lit(true)], [
            call("cow_pat_binds_list", id("fs"), bin("+", id("i"), lit(1)), id("len"), id("pname")),
        ]),
    ]),
]);

const FN_COW_PAT_BINDS = fnDef("cow_pat_binds", [["pat", TInt], ["pname", TStr]], TBool, [
    if_(bin("<", id("pat"), lit(0)), [lit(false)], [
        let_("pk", TStr, call("json_field_str", id("pat"), lit("kind"))),
        if_(bin("==", id("pk"), lit("binding")), [bin("==", call("json_field_str", id("pat"), lit("name")), id("pname"))], [
            if_(bin("==", id("pk"), lit("constructor")), [
                let_("fs", TInt, call("json_field", id("pat"), lit("fields"))),
                call("cow_pat_binds_list", id("fs"), lit(0), call("json_len", id("fs")), id("pname")),
            ], [lit(false)]),
        ]),
    ]),
]);

const FN_COW_PAT_BINDS_MAP_LIST = fnDef("cow_pat_binds_map_list", [["fs", TInt], ["i", TInt], ["len", TInt], ["deadMap", TInt]], TBool, [
    if_(bin(">=", id("i"), id("len")), [lit(false)], [
        if_(call("cow_pat_binds_map", call("json_at", id("fs"), id("i")), id("deadMap")), [lit(true)], [
            call("cow_pat_binds_map_list", id("fs"), bin("+", id("i"), lit(1)), id("len"), id("deadMap")),
        ]),
    ]),
]);

const FN_COW_PAT_BINDS_MAP = fnDef("cow_pat_binds_map", [["pat", TInt], ["deadMap", TInt]], TBool, [
    if_(bin("or", bin("<", id("pat"), lit(0)), bin("==", call("map_size", id("deadMap")), lit(0))), [lit(false)], [
        let_("pk", TStr, call("json_field_str", id("pat"), lit("kind"))),
        if_(bin("==", id("pk"), lit("binding")), [call("map_has", id("deadMap"), call("json_field_str", id("pat"), lit("name")))], [
            if_(bin("==", id("pk"), lit("constructor")), [
                let_("fs", TInt, call("json_field", id("pat"), lit("fields"))),
                call("cow_pat_binds_map_list", id("fs"), lit(0), call("json_len", id("fs")), id("deadMap")),
            ], [lit(false)]),
        ]),
    ]),
]);

const FN_IS_PURE_RO_BUILTIN = fnDef("is_pure_ro_builtin", [["fnm", TStr]], TBool, [
    match_(
        id("fnm"),
        arm(litPat("array_length"), lit(true)),
        arm(litPat("array_get"), lit(true)),
        arm(litPat("array_isEmpty"), lit(true)),
        arm(litPat("array_contains"), lit(true)),
        arm(litPat("string_length"), lit(true)),
        arm(litPat("string_byte_length"), lit(true)),
        arm(litPat("string_byte_at"), lit(true)),
        arm(litPat("string_contains"), lit(true)),
        arm(litPat("string_contains_ci"), lit(true)),
        arm(litPat("string_startsWith"), lit(true)),
        arm(litPat("string_endsWith"), lit(true)),
        arm(litPat("string_indexOf"), lit(true)),
        arm(litPat("string_equals"), lit(true)),
        arm(litPat("bytes_length"), lit(true)),
        arm(litPat("bytes_byte_at"), lit(true)),
        arm(litPat("bytes_ct_eq"), lit(true)),
        arm(litPat("bytes_is_valid_base64"), lit(true)),
        arm(litPat("bytes_is_valid_base64_strict"), lit(true)),
        arm(wildPat(), lit(false)),
    ),
]);

const FN_IS_PURE_SCALAR_EDICT = fnDef("is_pure_scalar_edict", [["et", TStr]], TBool, [
    bin("or", bin("==", id("et"), lit("Int")),
        bin("or", bin("==", id("et"), lit("Int64")),
            bin("or", bin("==", id("et"), lit("Float")), bin("==", id("et"), lit("Bool"))))),
]);

const FN_IS_COW_REUSABLE_EDICT = fnDef("is_cow_reusable_edict", [["et", TStr]], TBool, [
    bin("or", bin("==", id("et"), lit("Array")),
        bin("or", call("string_startsWith", id("et"), lit("Array:")), bin("==", id("et"), lit("String")))),
]);

const FN_COW_RO_LIST = fnDef("cow_ro_list", [["arr", TInt], ["i", TInt], ["len", TInt], ["pname", TStr], ["roMap", TInt], ["defNames", TInt]], TBool, [
    if_(bin(">=", id("i"), id("len")), [lit(true)], [
        if_(un("not", call("cow_expr_ro", call("json_at", id("arr"), id("i")), id("pname"), id("roMap"), id("defNames"))), [lit(false)], [
            call("cow_ro_list", id("arr"), bin("+", id("i"), lit(1)), id("len"), id("pname"), id("roMap"), id("defNames")),
        ]),
    ]),
]);

const FN_COW_RO_FIELDS = fnDef("cow_ro_fields", [["fs", TInt], ["i", TInt], ["len", TInt], ["pname", TStr], ["roMap", TInt], ["defNames", TInt]], TBool, [
    if_(bin(">=", id("i"), id("len")), [lit(true)], [
        if_(un("not", call("cow_expr_ro", call("json_field", call("json_at", id("fs"), id("i")), lit("value")), id("pname"), id("roMap"), id("defNames"))), [lit(false)], [
            call("cow_ro_fields", id("fs"), bin("+", id("i"), lit(1)), id("len"), id("pname"), id("roMap"), id("defNames")),
        ]),
    ]),
]);

const FN_COW_RO_ARMS = fnDef("cow_ro_arms", [["arms", TInt], ["i", TInt], ["len", TInt], ["pname", TStr], ["roMap", TInt], ["defNames", TInt]], TBool, [
    if_(bin(">=", id("i"), id("len")), [lit(true)], [
        let_("a", TInt, call("json_at", id("arms"), id("i"))),
        let_("pat", TInt, call("json_field", id("a"), lit("pattern"))),
        if_(call("cow_pat_binds", id("pat"), id("pname")), [lit(false)], [
            let_("bd", TInt, call("json_field", id("a"), lit("body"))),
            if_(un("not", call("cow_ro_list", id("bd"), lit(0), call("json_len", id("bd")), id("pname"), id("roMap"), id("defNames"))), [lit(false)], [
                call("cow_ro_arms", id("arms"), bin("+", id("i"), lit(1)), id("len"), id("pname"), id("roMap"), id("defNames")),
            ]),
        ]),
    ]),
]);

const FN_COW_RO_ARGS_ALLOW = fnDef("cow_ro_args_allow", [["arr", TInt], ["i", TInt], ["len", TInt], ["pname", TStr], ["roMap", TInt], ["defNames", TInt]], TBool, [
    if_(bin(">=", id("i"), id("len")), [lit(true)], [
        let_("a", TInt, call("json_at", id("arr"), id("i"))),
        let_("ok", TBool, bin("or",
            bin("and", bin("==", call("json_field_str", id("a"), lit("kind")), lit("ident")), bin("==", call("json_field_str", id("a"), lit("name")), id("pname"))),
            call("cow_expr_ro", id("a"), id("pname"), id("roMap"), id("defNames")),
        )),
        if_(un("not", id("ok")), [lit(false)], [call("cow_ro_args_allow", id("arr"), bin("+", id("i"), lit(1)), id("len"), id("pname"), id("roMap"), id("defNames"))]),
    ]),
]);

const FN_COW_RO_USER_ARGS = fnDef("cow_ro_user_args", [["arr", TInt], ["i", TInt], ["len", TInt], ["fnm", TStr], ["pname", TStr], ["roMap", TInt], ["defNames", TInt]], TBool, [
    if_(bin(">=", id("i"), id("len")), [lit(true)], [
        let_("a", TInt, call("json_at", id("arr"), id("i"))),
        let_("isP", TBool, bin("and", bin("==", call("json_field_str", id("a"), lit("kind")), lit("ident")), bin("==", call("json_field_str", id("a"), lit("name")), id("pname")))),
        let_("ok", TBool, if_(id("isP"), [
            call("map_has", id("roMap"), bin("+", bin("+", id("fnm"), lit("#")), call("intToString", id("i")))),
        ], [
            call("cow_expr_ro", id("a"), id("pname"), id("roMap"), id("defNames")),
        ])),
        if_(un("not", id("ok")), [lit(false)], [call("cow_ro_user_args", id("arr"), bin("+", id("i"), lit(1)), id("len"), id("fnm"), id("pname"), id("roMap"), id("defNames"))]),
    ]),
]);

const FN_COW_EXPR_RO = fnDef("cow_expr_ro", [["e", TInt], ["pname", TStr], ["roMap", TInt], ["defNames", TInt]], TBool, [
    if_(bin("<", id("e"), lit(0)), [lit(true)], [
        let_("k", TStr, call("json_field_str", id("e"), lit("kind"))),
        match_(
            id("k"),
            arm(litPat("literal"), lit(true)),
            arm(litPat("ident"), bin("!=", call("json_field_str", id("e"), lit("name")), id("pname"))),
            arm(litPat("binop"), blk(
                let_("op", TStr, call("json_field_str", id("e"), lit("op"))),
                let_("l", TInt, call("json_field", id("e"), lit("left"))),
                let_("r", TInt, call("json_field", id("e"), lit("right"))),
                let_("isCmp", TBool, bin("or", bin("==", id("op"), lit("==")),
                    bin("or", bin("==", id("op"), lit("!=")),
                        bin("or", bin("==", id("op"), lit("<")),
                            bin("or", bin("==", id("op"), lit("<=")),
                                bin("or", bin("==", id("op"), lit(">")), bin("==", id("op"), lit(">=")))))))),
                if_(id("isCmp"), [
                    let_("lOk", TBool, bin("or", bin("and", bin("==", call("json_field_str", id("l"), lit("kind")), lit("ident")), bin("==", call("json_field_str", id("l"), lit("name")), id("pname"))), call("cow_expr_ro", id("l"), id("pname"), id("roMap"), id("defNames")))),
                    let_("rOk", TBool, bin("or", bin("and", bin("==", call("json_field_str", id("r"), lit("kind")), lit("ident")), bin("==", call("json_field_str", id("r"), lit("name")), id("pname"))), call("cow_expr_ro", id("r"), id("pname"), id("roMap"), id("defNames")))),
                    bin("and", id("lOk"), id("rOk")),
                ], [bin("and", call("cow_expr_ro", id("l"), id("pname"), id("roMap"), id("defNames")), call("cow_expr_ro", id("r"), id("pname"), id("roMap"), id("defNames")))]),
            )),
            arm(litPat("unop"), call("cow_expr_ro", call("json_field", id("e"), lit("operand")), id("pname"), id("roMap"), id("defNames"))),
            arm(litPat("call"), blk(
                let_("fnN", TInt, call("json_field", id("e"), lit("fn"))),
                let_("args", TInt, call("json_field", id("e"), lit("args"))),
                let_("alen", TInt, call("json_len", id("args"))),
                let_("isIdFn", TBool, bin("==", call("json_field_str", id("fnN"), lit("kind")), lit("ident"))),
                let_("fnm", TStr, if_(id("isIdFn"), [call("json_field_str", id("fnN"), lit("name"))], [lit("")])),
                let_("isRoBi", TBool, bin("and", id("isIdFn"), bin("and", un("not", call("map_has", id("defNames"), id("fnm"))), call("is_pure_ro_builtin", id("fnm"))))),
                if_(id("isRoBi"), [call("cow_ro_args_allow", id("args"), lit(0), id("alen"), id("pname"), id("roMap"), id("defNames"))], [
                    if_(bin("and", id("isIdFn"), bin("and", bin("!=", id("fnm"), id("pname")), bin(">", call("map_size", id("roMap")), lit(0)))), [
                        call("cow_ro_user_args", id("args"), lit(0), id("alen"), id("fnm"), id("pname"), id("roMap"), id("defNames")),
                    ], [
                        bin("and", call("cow_expr_ro", id("fnN"), id("pname"), id("roMap"), id("defNames")), call("cow_ro_list", id("args"), lit(0), id("alen"), id("pname"), id("roMap"), id("defNames"))),
                    ]),
                ]),
            )),
            arm(litPat("let"), if_(bin("==", call("json_field_str", id("e"), lit("name")), id("pname")), [lit(false)], [call("cow_expr_ro", call("json_field", id("e"), lit("value")), id("pname"), id("roMap"), id("defNames"))])),
            arm(litPat("if"), blk(
                let_("th", TInt, call("json_field", id("e"), lit("then"))),
                let_("el", TInt, call("json_field", id("e"), lit("else"))),
                bin("and", call("cow_expr_ro", call("json_field", id("e"), lit("condition")), id("pname"), id("roMap"), id("defNames")),
                    bin("and", call("cow_ro_list", id("th"), lit(0), call("json_len", id("th")), id("pname"), id("roMap"), id("defNames")),
                        if_(bin(">=", id("el"), lit(0)), [call("cow_ro_list", id("el"), lit(0), call("json_len", id("el")), id("pname"), id("roMap"), id("defNames"))], [lit(true)]))),
            )),
            arm(litPat("block"), blk(let_("bd", TInt, call("json_field", id("e"), lit("body"))), call("cow_ro_list", id("bd"), lit(0), call("json_len", id("bd")), id("pname"), id("roMap"), id("defNames")))),
            arm(litPat("match"), blk(
                let_("arms", TInt, call("json_field", id("e"), lit("arms"))),
                bin("and", call("cow_expr_ro", call("json_field", id("e"), lit("target")), id("pname"), id("roMap"), id("defNames")), call("cow_ro_arms", id("arms"), lit(0), call("json_len", id("arms")), id("pname"), id("roMap"), id("defNames"))),
            )),
            arm(litPat("array"), blk(let_("els", TInt, call("json_field", id("e"), lit("elements"))), call("cow_ro_list", id("els"), lit(0), call("json_len", id("els")), id("pname"), id("roMap"), id("defNames")))),
            arm(litPat("tuple_expr"), blk(let_("els", TInt, call("json_field", id("e"), lit("elements"))), call("cow_ro_list", id("els"), lit(0), call("json_len", id("els")), id("pname"), id("roMap"), id("defNames")))),
            arm(litPat("record_expr"), blk(let_("fs", TInt, call("json_field", id("e"), lit("fields"))), call("cow_ro_fields", id("fs"), lit(0), call("json_len", id("fs")), id("pname"), id("roMap"), id("defNames")))),
            arm(litPat("enum_constructor"), blk(let_("fs", TInt, call("json_field", id("e"), lit("fields"))), call("cow_ro_fields", id("fs"), lit(0), call("json_len", id("fs")), id("pname"), id("roMap"), id("defNames")))),
            arm(litPat("access"), call("cow_expr_ro", call("json_field", id("e"), lit("target")), id("pname"), id("roMap"), id("defNames"))),
            arm(litPat("string_interp"), blk(let_("ps", TInt, call("json_field", id("e"), lit("parts"))), call("cow_ro_list", id("ps"), lit(0), call("json_len", id("ps")), id("pname"), id("roMap"), id("defNames")))),
            arm(wildPat(), un("not", call("cow_expr_refs", id("e"), id("pname")))),
        ),
    ]),
]);

const FN_COW_RO_INIT_PARAMS = fnDef("cow_ro_init_params", [
    ["ps", TInt], ["j", TInt], ["plen", TInt], ["fname", TStr], ["aliasMap", TInt], ["roMap", TInt],
], TInt, [
    if_(bin(">=", id("j"), id("plen")), [id("roMap")], [
        let_("p", TInt, call("json_at", id("ps"), id("j"))),
        let_("hasT", TBool, call("json_has", id("p"), lit("type"))),
        let_("et", TStr, if_(id("hasT"), [call("type_to_edict", call("json_field", id("p"), lit("type")), id("aliasMap"))], [lit("")])),
        let_("nextRo", TInt, if_(bin("or", un("not", id("hasT")), call("is_cow_reusable_edict", id("et"))), [
            call("map_set", id("roMap"), bin("+", bin("+", id("fname"), lit("#")), call("intToString", id("j"))), lit(1)),
        ], [id("roMap")])),
        call("cow_ro_init_params", id("ps"), bin("+", id("j"), lit(1)), id("plen"), id("fname"), id("aliasMap"), id("nextRo")),
    ]),
]);

const FN_COW_RO_INIT = fnDef("cow_ro_init", [
    ["defMap", TInt], ["idx", TInt], ["dlen", TInt], ["aliasMap", TInt], ["roMap", TInt],
], TInt, [
    if_(bin(">=", id("idx"), id("dlen")), [id("roMap")], [
        let_("d", TInt, call("map_get", id("defMap"), call("intToString", id("idx")), lit(-1))),
        let_("nextRo", TInt, if_(bin("==", call("json_field_str", id("d"), lit("kind")), lit("fn")), [
            let_("effs", TInt, call("json_field", id("d"), lit("effects"))),
            if_(bin("and", call("is_pure_effects", id("effs"), lit(0), call("json_len", id("effs"))), call("json_has", id("d"), lit("returnType"))), [
                let_("retEd", TStr, call("type_to_edict", call("json_field", id("d"), lit("returnType")), id("aliasMap"))),
                if_(call("is_pure_scalar_edict", id("retEd")), [
                    let_("fname", TStr, call("json_field_str", id("d"), lit("name"))),
                    let_("ps", TInt, call("json_field", id("d"), lit("params"))),
                    call("cow_ro_init_params", id("ps"), lit(0), call("json_len", id("ps")), id("fname"), id("aliasMap"), id("roMap")),
                ], [id("roMap")]),
            ], [id("roMap")]),
        ], [id("roMap")])),
        call("cow_ro_init", id("defMap"), bin("+", id("idx"), lit(1)), id("dlen"), id("aliasMap"), id("nextRo")),
    ]),
]);

const FN_COW_RO_PASS_PARAMS = fnDef("cow_ro_pass_params", [
    ["ps", TInt], ["j", TInt], ["plen", TInt], ["fname", TStr], ["body", TInt], ["roMap", TInt], ["defNames", TInt], ["nextRo", TInt],
], TInt, [
    if_(bin(">=", id("j"), id("plen")), [id("nextRo")], [
        let_("key", TStr, bin("+", bin("+", id("fname"), lit("#")), call("intToString", id("j")))),
        let_("nRo", TInt, if_(call("map_has", id("roMap"), id("key")), [
            let_("pname", TStr, call("json_field_str", call("json_at", id("ps"), id("j")), lit("name"))),
            if_(call("cow_ro_list", id("body"), lit(0), call("json_len", id("body")), id("pname"), id("roMap"), id("defNames")), [
                call("map_set", id("nextRo"), id("key"), lit(1)),
            ], [id("nextRo")]),
        ], [id("nextRo")])),
        call("cow_ro_pass_params", id("ps"), bin("+", id("j"), lit(1)), id("plen"), id("fname"), id("body"), id("roMap"), id("defNames"), id("nRo")),
    ]),
]);

const FN_COW_RO_PASS = fnDef("cow_ro_pass", [
    ["defMap", TInt], ["idx", TInt], ["dlen", TInt], ["roMap", TInt], ["defNames", TInt], ["nextRo", TInt],
], TInt, [
    if_(bin(">=", id("idx"), id("dlen")), [id("nextRo")], [
        let_("d", TInt, call("map_get", id("defMap"), call("intToString", id("idx")), lit(-1))),
        let_("nRo", TInt, if_(bin("==", call("json_field_str", id("d"), lit("kind")), lit("fn")), [
            let_("fname", TStr, call("json_field_str", id("d"), lit("name"))),
            let_("ps", TInt, call("json_field", id("d"), lit("params"))),
            let_("bd", TInt, call("json_field", id("d"), lit("body"))),
            call("cow_ro_pass_params", id("ps"), lit(0), call("json_len", id("ps")), id("fname"), id("bd"), id("roMap"), id("defNames"), id("nextRo")),
        ], [id("nextRo")])),
        call("cow_ro_pass", id("defMap"), bin("+", id("idx"), lit(1)), id("dlen"), id("roMap"), id("defNames"), id("nRo")),
    ]),
]);

const FN_COW_RO_FIXPOINT = fnDef("cow_ro_fixpoint", [
    ["defMap", TInt], ["dlen", TInt], ["roMap", TInt], ["defNames", TInt],
], TInt, [
    let_("nextRo", TInt, call("cow_ro_pass", id("defMap"), lit(0), id("dlen"), id("roMap"), id("defNames"), call("map_new"))),
    if_(bin("<", call("map_size", id("nextRo")), call("map_size", id("roMap"))), [
        call("cow_ro_fixpoint", id("defMap"), id("dlen"), id("nextRo"), id("defNames")),
    ], [id("nextRo")]),
]);

const FN_COW_COMPUTE_RO_MAP = fnDef("cow_compute_ro_map", [
    ["defMap", TInt], ["dlen", TInt], ["aliasMap", TInt], ["defNames", TInt],
], TInt, [
    let_("ro0", TInt, call("cow_ro_init", id("defMap"), lit(0), id("dlen"), id("aliasMap"), call("map_new"))),
    if_(bin("==", call("map_size", id("ro0")), lit(0)), [id("ro0")], [
        call("cow_ro_fixpoint", id("defMap"), id("dlen"), id("ro0"), id("defNames")),
    ]),
]);

const FN_COW_IS_CONSUMING = fnDef("cow_is_consuming", [["e", TInt], ["pname", TStr], ["isStr", TBool], ["roMap", TInt], ["defNames", TInt]], TBool, [
    let_("k", TStr, call("json_field_str", id("e"), lit("kind"))),
    if_(bin("==", id("k"), lit("call")), [
        let_("fnN", TInt, call("json_field", id("e"), lit("fn"))),
        if_(bin("!=", call("json_field_str", id("fnN"), lit("kind")), lit("ident")), [lit(false)], [
            let_("fnm", TStr, call("json_field_str", id("fnN"), lit("name"))),
            if_(call("map_has", id("defNames"), id("fnm")), [lit(false)], [
                let_("args", TInt, call("json_field", id("e"), lit("args"))),
                let_("alen", TInt, call("json_len", id("args"))),
                if_(bin("and", un("not", id("isStr")), bin("and", bin("==", id("alen"), lit(2)), bin("==", id("fnm"), lit("array_push")))), [
                    let_("a0", TInt, call("json_at", id("args"), lit(0))),
                    bin("and",
                        bin("and", bin("==", call("json_field_str", id("a0"), lit("kind")), lit("ident")), bin("==", call("json_field_str", id("a0"), lit("name")), id("pname"))),
                        call("cow_expr_ro", call("json_at", id("args"), lit(1)), id("pname"), id("roMap"), id("defNames")),
                    ),
                ], [if_(bin("and", id("isStr"), bin("and", bin("==", id("alen"), lit(2)), bin("==", id("fnm"), lit("string_concat")))), [
                    let_("a0", TInt, call("json_at", id("args"), lit(0))),
                    bin("and",
                        bin("and", bin("==", call("json_field_str", id("a0"), lit("kind")), lit("ident")), bin("==", call("json_field_str", id("a0"), lit("name")), id("pname"))),
                        call("cow_expr_ro", call("json_at", id("args"), lit(1)), id("pname"), id("roMap"), id("defNames")),
                    ),
                ], [if_(bin("and", un("not", id("isStr")), bin("and", bin("==", id("alen"), lit(3)), bin("==", id("fnm"), lit("array_set")))), [
                    let_("a0", TInt, call("json_at", id("args"), lit(0))),
                    bin("and",
                        bin("and", bin("==", call("json_field_str", id("a0"), lit("kind")), lit("ident")), bin("==", call("json_field_str", id("a0"), lit("name")), id("pname"))),
                        bin("and", call("cow_expr_ro", call("json_at", id("args"), lit(1)), id("pname"), id("roMap"), id("defNames")), call("cow_expr_ro", call("json_at", id("args"), lit(2)), id("pname"), id("roMap"), id("defNames"))),
                    ),
                ], [if_(bin("and", un("not", id("isStr")), bin("and", bin("==", id("alen"), lit(1)), bin("==", id("fnm"), lit("array_pop")))), [
                    let_("a0", TInt, call("json_at", id("args"), lit(0))),
                    bin("and", bin("==", call("json_field_str", id("a0"), lit("kind")), lit("ident")), bin("==", call("json_field_str", id("a0"), lit("name")), id("pname"))),
                ], [lit(false)])])])]),
            ]),
        ]),
    ], [if_(bin("and", id("isStr"), bin("and", un("not", call("map_has", id("defNames"), lit("string_concat"))), bin("and", bin("==", id("k"), lit("binop")), bin("==", call("json_field_str", id("e"), lit("op")), lit("+"))))), [
        let_("l", TInt, call("json_field", id("e"), lit("left"))),
        bin("and",
            bin("and", bin("==", call("json_field_str", id("l"), lit("kind")), lit("ident")), bin("==", call("json_field_str", id("l"), lit("name")), id("pname"))),
            call("cow_expr_ro", call("json_field", id("e"), lit("right")), id("pname"), id("roMap"), id("defNames")),
        ),
    ], [lit(false)])]),
]);

const FN_COW_SLOT_ARMS = fnDef("cow_slot_arms", [
    ["arms", TInt], ["i", TInt], ["len", TInt], ["pname", TStr], ["isStr", TBool], ["roMap", TInt], ["defNames", TInt],
], TBool, [
    if_(bin(">=", id("i"), id("len")), [lit(true)], [
        let_("a", TInt, call("json_at", id("arms"), id("i"))),
        let_("pat", TInt, call("json_field", id("a"), lit("pattern"))),
        let_("bd", TInt, call("json_field", id("a"), lit("body"))),
        let_("blen", TInt, call("json_len", id("bd"))),
        if_(bin("or", bin("==", id("blen"), lit(0)), call("cow_pat_binds", id("pat"), id("pname"))), [lit(false)], [
            if_(bin("and",
                call("cow_ro_list", id("bd"), lit(0), bin("-", id("blen"), lit(1)), id("pname"), id("roMap"), id("defNames")),
                call("cow_is_slot_expr", call("json_at", id("bd"), bin("-", id("blen"), lit(1))), id("pname"), id("isStr"), id("roMap"), id("defNames")),
            ), [
                call("cow_slot_arms", id("arms"), bin("+", id("i"), lit(1)), id("len"), id("pname"), id("isStr"), id("roMap"), id("defNames")),
            ], [lit(false)]),
        ]),
    ]),
]);

const FN_COW_IS_SLOT_EXPR = fnDef("cow_is_slot_expr", [
    ["e", TInt], ["pname", TStr], ["isStr", TBool], ["roMap", TInt], ["defNames", TInt],
], TBool, [
    let_("k", TStr, call("json_field_str", id("e"), lit("kind"))),
    if_(bin("and", bin("==", id("k"), lit("ident")), bin("==", call("json_field_str", id("e"), lit("name")), id("pname"))), [lit(true)], [
        if_(call("cow_is_consuming", id("e"), id("pname"), id("isStr"), id("roMap"), id("defNames")), [lit(true)], [
            if_(bin("==", id("k"), lit("if")), [
                let_("th", TInt, call("json_field", id("e"), lit("then"))),
                let_("tlen", TInt, call("json_len", id("th"))),
                let_("hasEl", TBool, call("json_has", id("e"), lit("else"))),
                let_("el", TInt, if_(id("hasEl"), [call("json_field", id("e"), lit("else"))], [lit(-1)])),
                let_("elen", TInt, if_(bin(">=", id("el"), lit(0)), [call("json_len", id("el"))], [lit(0)])),
                if_(bin("or", bin("==", id("tlen"), lit(0)), bin("==", id("elen"), lit(0))), [lit(false)], [
                    bin("and",
                        call("cow_expr_ro", call("json_field", id("e"), lit("condition")), id("pname"), id("roMap"), id("defNames")),
                        bin("and",
                            call("cow_ro_list", id("th"), lit(0), bin("-", id("tlen"), lit(1)), id("pname"), id("roMap"), id("defNames")),
                            bin("and",
                                call("cow_ro_list", id("el"), lit(0), bin("-", id("elen"), lit(1)), id("pname"), id("roMap"), id("defNames")),
                                bin("and",
                                    call("cow_is_slot_expr", call("json_at", id("th"), bin("-", id("tlen"), lit(1))), id("pname"), id("isStr"), id("roMap"), id("defNames")),
                                    call("cow_is_slot_expr", call("json_at", id("el"), bin("-", id("elen"), lit(1))), id("pname"), id("isStr"), id("roMap"), id("defNames")),
                                ),
                            ),
                        ),
                    ),
                ]),
            ], [if_(bin("==", id("k"), lit("match")), [
                let_("arms", TInt, call("json_field", id("e"), lit("arms"))),
                let_("alen", TInt, call("json_len", id("arms"))),
                if_(bin("==", id("alen"), lit(0)), [lit(false)], [
                    bin("and",
                        call("cow_expr_ro", call("json_field", id("e"), lit("target")), id("pname"), id("roMap"), id("defNames")),
                        call("cow_slot_arms", id("arms"), lit(0), id("alen"), id("pname"), id("isStr"), id("roMap"), id("defNames")),
                    ),
                ]),
            ], [if_(bin("==", id("k"), lit("block")), [
                let_("bd", TInt, call("json_field", id("e"), lit("body"))),
                let_("blen", TInt, call("json_len", id("bd"))),
                if_(bin("==", id("blen"), lit(0)), [lit(false)], [
                    bin("and",
                        call("cow_ro_list", id("bd"), lit(0), bin("-", id("blen"), lit(1)), id("pname"), id("roMap"), id("defNames")),
                        call("cow_is_slot_expr", call("json_at", id("bd"), bin("-", id("blen"), lit(1))), id("pname"), id("isStr"), id("roMap"), id("defNames")),
                    ),
                ]),
            ], [
                call("cow_expr_ro", id("e"), id("pname"), id("roMap"), id("defNames")),
            ])])]),
        ]),
    ]),
]);

const FN_COW_CONTAINS_CONSUMING_ARMS = fnDef("cow_contains_consuming_arms", [
    ["arms", TInt], ["i", TInt], ["len", TInt], ["pname", TStr], ["isStr", TBool], ["roMap", TInt], ["defNames", TInt],
], TBool, [
    if_(bin(">=", id("i"), id("len")), [lit(false)], [
        let_("bd", TInt, call("json_field", call("json_at", id("arms"), id("i")), lit("body"))),
        let_("blen", TInt, call("json_len", id("bd"))),
        if_(bin("and", bin(">", id("blen"), lit(0)), call("cow_contains_consuming", call("json_at", id("bd"), bin("-", id("blen"), lit(1))), id("pname"), id("isStr"), id("roMap"), id("defNames"))), [lit(true)], [
            call("cow_contains_consuming_arms", id("arms"), bin("+", id("i"), lit(1)), id("len"), id("pname"), id("isStr"), id("roMap"), id("defNames")),
        ]),
    ]),
]);

const FN_COW_CONTAINS_CONSUMING = fnDef("cow_contains_consuming", [
    ["e", TInt], ["pname", TStr], ["isStr", TBool], ["roMap", TInt], ["defNames", TInt],
], TBool, [
    if_(call("cow_is_consuming", id("e"), id("pname"), id("isStr"), id("roMap"), id("defNames")), [lit(true)], [
        let_("k", TStr, call("json_field_str", id("e"), lit("kind"))),
        if_(bin("==", id("k"), lit("if")), [
            let_("th", TInt, call("json_field", id("e"), lit("then"))),
            let_("tlen", TInt, call("json_len", id("th"))),
            let_("hasEl", TBool, call("json_has", id("e"), lit("else"))),
            let_("el", TInt, if_(id("hasEl"), [call("json_field", id("e"), lit("else"))], [lit(-1)])),
            let_("elen", TInt, if_(bin(">=", id("el"), lit(0)), [call("json_len", id("el"))], [lit(0)])),
            if_(bin("and", bin(">", id("tlen"), lit(0)), bin(">", id("elen"), lit(0))), [
                bin("or",
                    call("cow_contains_consuming", call("json_at", id("th"), bin("-", id("tlen"), lit(1))), id("pname"), id("isStr"), id("roMap"), id("defNames")),
                    call("cow_contains_consuming", call("json_at", id("el"), bin("-", id("elen"), lit(1))), id("pname"), id("isStr"), id("roMap"), id("defNames")),
                ),
            ], [lit(false)]),
        ], [if_(bin("==", id("k"), lit("match")), [
            let_("arms", TInt, call("json_field", id("e"), lit("arms"))),
            call("cow_contains_consuming_arms", id("arms"), lit(0), call("json_len", id("arms")), id("pname"), id("isStr"), id("roMap"), id("defNames")),
        ], [if_(bin("==", id("k"), lit("block")), [
            let_("bd", TInt, call("json_field", id("e"), lit("body"))),
            let_("blen", TInt, call("json_len", id("bd"))),
            if_(bin(">", id("blen"), lit(0)), [
                call("cow_contains_consuming", call("json_at", id("bd"), bin("-", id("blen"), lit(1))), id("pname"), id("isStr"), id("roMap"), id("defNames")),
            ], [lit(false)]),
        ], [lit(false)])])]),
    ]),
]);

const FN_COW_COLLECT_PARAM_SET = fnDef("cow_collect_param_set", [["ps", TInt], ["i", TInt], ["len", TInt], ["m", TInt]], TInt, [
    if_(bin(">=", id("i"), id("len")), [id("m")], [
        call("cow_collect_param_set", id("ps"), bin("+", id("i"), lit(1)), id("len"),
            call("map_set", id("m"), call("json_field_str", call("json_at", id("ps"), id("i")), lit("name")), lit(1))),
    ]),
]);

const FN_COW_LIST_LINEAR = fnDef("cow_list_linear", [
    ["arr", TInt], ["i", TInt], ["len", TInt], ["fnName", TStr], ["curVar", TStr], ["pidx", TInt], ["isStr", TBool], ["inTail", TBool],
    ["deadMap", TInt], ["paramSet", TInt], ["aliasMap", TInt], ["roMap", TInt], ["defNames", TInt], ["plan", TCowPlan],
], TCowPlan, [
    if_(bin("or", bin(">=", id("i"), id("len")), un("not", acc(id("plan"), "ok"))), [id("plan")], [
        let_("e", TInt, call("json_at", id("arr"), id("i"))),
        let_("isLast", TBool, bin("==", bin("+", id("i"), lit(1)), id("len"))),
        if_(call("cow_expr_refs_map", id("e"), id("deadMap")), [
            recExpr("CowPlan", { cowMap: acc(id("plan"), "cowMap"), letSlot: acc(id("plan"), "letSlot"), letSrc: acc(id("plan"), "letSrc"), callVar: acc(id("plan"), "callVar"), ok: lit(false) }),
        ], [
            let_("ek", TStr, call("json_field_str", id("e"), lit("kind"))),
            if_(bin("==", id("ek"), lit("let")), [
                let_("lname", TStr, call("json_field_str", id("e"), lit("name"))),
                let_("lval", TInt, call("json_field", id("e"), lit("value"))),
                if_(bin("or", bin("==", id("lname"), id("curVar")), call("map_has", id("deadMap"), id("lname"))), [
                    recExpr("CowPlan", { cowMap: acc(id("plan"), "cowMap"), letSlot: acc(id("plan"), "letSlot"), letSrc: acc(id("plan"), "letSrc"), callVar: acc(id("plan"), "callVar"), ok: lit(false) }),
                ], [if_(call("cow_expr_ro", id("lval"), id("curVar"), id("roMap"), id("defNames")), [
                    call("cow_list_linear", id("arr"), bin("+", id("i"), lit(1)), id("len"), id("fnName"), id("curVar"), id("pidx"), id("isStr"), id("inTail"), id("deadMap"), id("paramSet"), id("aliasMap"), id("roMap"), id("defNames"), id("plan")),
                ], [
                    let_("letKey", TStr, call("intToString", id("e"))),
                    let_("hasAnn", TBool, call("json_has", id("e"), lit("type"))),
                    let_("annOk", TBool, if_(id("hasAnn"), [call("is_cow_reusable_edict", call("type_to_edict", call("json_field", id("e"), lit("type")), id("aliasMap")))], [lit(true)])),
                    let_("isMoveId", TBool, bin("and", bin("==", call("json_field_str", id("lval"), lit("kind")), lit("ident")), bin("==", call("json_field_str", id("lval"), lit("name")), id("curVar")))),
                    let_("canLetCow", TBool, bin("and",
                        id("inTail"),
                        bin("and",
                            un("not", id("isLast")),
                            bin("and",
                                un("not", call("map_has", id("paramSet"), id("lname"))),
                                bin("and",
                                    un("not", call("map_has", acc(id("plan"), "letSlot"), id("letKey"))),
                                    bin("and",
                                        id("annOk"),
                                        bin("and",
                                            call("cow_expr_refs", id("lval"), id("curVar")),
                                            bin("and",
                                                call("cow_is_slot_expr", id("lval"), id("curVar"), id("isStr"), id("roMap"), id("defNames")),
                                                bin("or", call("cow_contains_consuming", id("lval"), id("curVar"), id("isStr"), id("roMap"), id("defNames")), id("isMoveId")),
                                            ),
                                        ),
                                    ),
                                ),
                            ),
                        ),
                    )),
                    if_(id("canLetCow"), [
                        let_("pNext", TCowPlan, recExpr("CowPlan", {
                            cowMap: acc(id("plan"), "cowMap"),
                            letSlot: call("map_set", acc(id("plan"), "letSlot"), id("letKey"), id("pidx")),
                            letSrc: call("map_set", acc(id("plan"), "letSrc"), id("letKey"), id("curVar")),
                            callVar: acc(id("plan"), "callVar"),
                            ok: lit(true),
                        })),
                        let_("deadNext", TInt, call("map_set", id("deadMap"), id("curVar"), lit(1))),
                        call("cow_list_linear", id("arr"), bin("+", id("i"), lit(1)), id("len"), id("fnName"), id("lname"), id("pidx"), id("isStr"), id("inTail"), id("deadNext"), id("paramSet"), id("aliasMap"), id("roMap"), id("defNames"), id("pNext")),
                    ], [
                        recExpr("CowPlan", { cowMap: acc(id("plan"), "cowMap"), letSlot: acc(id("plan"), "letSlot"), letSrc: acc(id("plan"), "letSrc"), callVar: acc(id("plan"), "callVar"), ok: lit(false) }),
                    ]),
                ])]),
            ], [
                let_("p1", TCowPlan, call("cow_expr_linear", id("e"), id("fnName"), id("curVar"), id("pidx"), id("isStr"), bin("and", id("inTail"), id("isLast")), id("deadMap"), id("paramSet"), id("aliasMap"), id("roMap"), id("defNames"), id("plan"))),
                if_(un("not", acc(id("p1"), "ok")), [id("p1")], [
                    call("cow_list_linear", id("arr"), bin("+", id("i"), lit(1)), id("len"), id("fnName"), id("curVar"), id("pidx"), id("isStr"), id("inTail"), id("deadMap"), id("paramSet"), id("aliasMap"), id("roMap"), id("defNames"), id("p1")),
                ]),
            ]),
        ]),
    ]),
]);

const FN_COW_ARMS_LINEAR = fnDef("cow_arms_linear", [
    ["arms", TInt], ["i", TInt], ["len", TInt], ["fnName", TStr], ["curVar", TStr], ["pidx", TInt], ["isStr", TBool], ["inTail", TBool],
    ["deadMap", TInt], ["paramSet", TInt], ["aliasMap", TInt], ["roMap", TInt], ["defNames", TInt], ["plan", TCowPlan],
], TCowPlan, [
    if_(bin("or", bin(">=", id("i"), id("len")), un("not", acc(id("plan"), "ok"))), [id("plan")], [
        let_("a", TInt, call("json_at", id("arms"), id("i"))),
        let_("pat", TInt, call("json_field", id("a"), lit("pattern"))),
        if_(bin("or", call("cow_pat_binds", id("pat"), id("curVar")), call("cow_pat_binds_map", id("pat"), id("deadMap"))), [
            recExpr("CowPlan", { cowMap: acc(id("plan"), "cowMap"), letSlot: acc(id("plan"), "letSlot"), letSrc: acc(id("plan"), "letSrc"), callVar: acc(id("plan"), "callVar"), ok: lit(false) }),
        ], [
            let_("bd", TInt, call("json_field", id("a"), lit("body"))),
            let_("p1", TCowPlan, call("cow_list_linear", id("bd"), lit(0), call("json_len", id("bd")), id("fnName"), id("curVar"), id("pidx"), id("isStr"), id("inTail"), id("deadMap"), id("paramSet"), id("aliasMap"), id("roMap"), id("defNames"), id("plan"))),
            if_(un("not", acc(id("p1"), "ok")), [id("p1")], [
                call("cow_arms_linear", id("arms"), bin("+", id("i"), lit(1)), id("len"), id("fnName"), id("curVar"), id("pidx"), id("isStr"), id("inTail"), id("deadMap"), id("paramSet"), id("aliasMap"), id("roMap"), id("defNames"), id("p1")),
            ]),
        ]),
    ]),
]);

const FN_COW_ARGS_AFTER_CLEAN = fnDef("cow_args_after_clean", [["args", TInt], ["j", TInt], ["len", TInt], ["pname", TStr]], TBool, [
    if_(bin(">=", id("j"), id("len")), [lit(true)], [
        if_(call("cow_expr_refs", call("json_at", id("args"), id("j")), id("pname")), [lit(false)], [
            call("cow_args_after_clean", id("args"), bin("+", id("j"), lit(1)), id("len"), id("pname")),
        ]),
    ]),
]);

const FN_COW_EXPR_LINEAR = fnDef("cow_expr_linear", [
    ["e", TInt], ["fnName", TStr], ["curVar", TStr], ["pidx", TInt], ["isStr", TBool], ["inTail", TBool],
    ["deadMap", TInt], ["paramSet", TInt], ["aliasMap", TInt], ["roMap", TInt], ["defNames", TInt], ["plan", TCowPlan],
], TCowPlan, [
    if_(call("cow_expr_refs_map", id("e"), id("deadMap")), [
        recExpr("CowPlan", { cowMap: acc(id("plan"), "cowMap"), letSlot: acc(id("plan"), "letSlot"), letSrc: acc(id("plan"), "letSrc"), callVar: acc(id("plan"), "callVar"), ok: lit(false) }),
    ], [
        let_("k", TStr, call("json_field_str", id("e"), lit("kind"))),
        let_("failP", TCowPlan, recExpr("CowPlan", { cowMap: acc(id("plan"), "cowMap"), letSlot: acc(id("plan"), "letSlot"), letSrc: acc(id("plan"), "letSrc"), callVar: acc(id("plan"), "callVar"), ok: lit(false) })),
        match_(
            id("k"),
            arm(litPat("literal"), id("plan")),
            arm(litPat("ident"), if_(bin("==", call("json_field_str", id("e"), lit("name")), id("curVar")), [if_(id("inTail"), [id("plan")], [id("failP")])], [id("plan")])),
            arm(litPat("let"), if_(bin("or", bin("==", call("json_field_str", id("e"), lit("name")), id("curVar")), call("map_has", id("deadMap"), call("json_field_str", id("e"), lit("name")))), [id("failP")], [
                if_(call("cow_expr_ro", call("json_field", id("e"), lit("value")), id("curVar"), id("roMap"), id("defNames")), [id("plan")], [id("failP")]),
            ])),
            arm(litPat("block"), blk(
                if_(un("not", id("inTail")), [
                    if_(call("cow_expr_ro", id("e"), id("curVar"), id("roMap"), id("defNames")), [id("plan")], [id("failP")]),
                ], [
                    let_("bd", TInt, call("json_field", id("e"), lit("body"))),
                    call("cow_list_linear", id("bd"), lit(0), call("json_len", id("bd")), id("fnName"), id("curVar"), id("pidx"), id("isStr"), lit(true), id("deadMap"), id("paramSet"), id("aliasMap"), id("roMap"), id("defNames"), id("plan")),
                ]),
            )),
            arm(litPat("if"), blk(
                if_(un("not", id("inTail")), [
                    if_(call("cow_expr_ro", id("e"), id("curVar"), id("roMap"), id("defNames")), [id("plan")], [id("failP")]),
                ], [if_(un("not", call("cow_expr_ro", call("json_field", id("e"), lit("condition")), id("curVar"), id("roMap"), id("defNames"))), [id("failP")], [
                    let_("th", TInt, call("json_field", id("e"), lit("then"))),
                    let_("el", TInt, call("json_field", id("e"), lit("else"))),
                    if_(bin("or", bin("<", id("el"), lit(0)), bin("==", call("json_len", id("el")), lit(0))), [
                        if_(call("cow_ro_list", id("th"), lit(0), call("json_len", id("th")), id("curVar"), id("roMap"), id("defNames")), [id("plan")], [id("failP")]),
                    ], [
                        let_("pTh", TCowPlan, call("cow_list_linear", id("th"), lit(0), call("json_len", id("th")), id("fnName"), id("curVar"), id("pidx"), id("isStr"), lit(true), id("deadMap"), id("paramSet"), id("aliasMap"), id("roMap"), id("defNames"), id("plan"))),
                        if_(un("not", acc(id("pTh"), "ok")), [id("pTh")], [
                            call("cow_list_linear", id("el"), lit(0), call("json_len", id("el")), id("fnName"), id("curVar"), id("pidx"), id("isStr"), lit(true), id("deadMap"), id("paramSet"), id("aliasMap"), id("roMap"), id("defNames"), id("pTh")),
                        ]),
                    ]),
                ])]),
            )),
            arm(litPat("match"), blk(
                if_(un("not", id("inTail")), [
                    if_(call("cow_expr_ro", id("e"), id("curVar"), id("roMap"), id("defNames")), [id("plan")], [id("failP")]),
                ], [if_(un("not", call("cow_expr_ro", call("json_field", id("e"), lit("target")), id("curVar"), id("roMap"), id("defNames"))), [id("failP")], [
                    let_("arms", TInt, call("json_field", id("e"), lit("arms"))),
                    call("cow_arms_linear", id("arms"), lit(0), call("json_len", id("arms")), id("fnName"), id("curVar"), id("pidx"), id("isStr"), lit(true), id("deadMap"), id("paramSet"), id("aliasMap"), id("roMap"), id("defNames"), id("plan")),
                ])]),
            )),
            arm(litPat("call"), blk(
                let_("fnN", TInt, call("json_field", id("e"), lit("fn"))),
                let_("args", TInt, call("json_field", id("e"), lit("args"))),
                let_("alen", TInt, call("json_len", id("args"))),
                if_(bin("and", id("inTail"), bin("and", bin("==", call("json_field_str", id("fnN"), lit("kind")), lit("ident")), bin("and", bin("==", call("json_field_str", id("fnN"), lit("name")), id("fnName")), bin("<", id("pidx"), id("alen"))))), [
                    let_("beforeOk", TBool, call("cow_ro_list", id("args"), lit(0), id("pidx"), id("curVar"), id("roMap"), id("defNames"))),
                    let_("afterOk", TBool, call("cow_args_after_clean", id("args"), bin("+", id("pidx"), lit(1)), id("alen"), id("curVar"))),
                    let_("slot", TInt, call("json_at", id("args"), id("pidx"))),
                    let_("slotOk", TBool, call("cow_is_slot_expr", id("slot"), id("curVar"), id("isStr"), id("roMap"), id("defNames"))),
                    if_(bin("and", id("beforeOk"), bin("and", id("afterOk"), id("slotOk"))), [
                        let_("ckey", TStr, bin("+", bin("+", call("intToString", id("e")), lit("#")), call("intToString", id("pidx")))),
                        recExpr("CowPlan", {
                            cowMap: acc(id("plan"), "cowMap"),
                            letSlot: acc(id("plan"), "letSlot"),
                            letSrc: acc(id("plan"), "letSrc"),
                            callVar: call("map_set", acc(id("plan"), "callVar"), id("ckey"), id("curVar")),
                            ok: lit(true),
                        }),
                    ], [id("failP")]),
                ], [if_(call("cow_expr_ro", id("e"), id("curVar"), id("roMap"), id("defNames")), [id("plan")], [id("failP")])]),
            )),
            arm(wildPat(), if_(call("cow_expr_ro", id("e"), id("curVar"), id("roMap"), id("defNames")), [id("plan")], [id("failP")])),
        ),
    ]),
]);

const FN_COW_COMPUTE_PLAN_LOOP = fnDef("cow_compute_plan_loop", [
    ["ps", TInt], ["i", TInt], ["len", TInt], ["body", TInt], ["fnName", TStr],
    ["paramSet", TInt], ["aliasMap", TInt], ["roMap", TInt], ["defNames", TInt], ["plan", TCowPlan],
], TCowPlan, [
    if_(bin(">=", id("i"), id("len")), [id("plan")], [
        let_("p", TInt, call("json_at", id("ps"), id("i"))),
        let_("et", TStr, call("type_to_edict", call("json_field", id("p"), lit("type")), id("aliasMap"))),
        let_("isArr", TBool, bin("or", bin("==", id("et"), lit("Array")), call("string_startsWith", id("et"), lit("Array:")))),
        let_("isStr", TBool, bin("==", id("et"), lit("String"))),
        let_("pname", TStr, call("json_field_str", id("p"), lit("name"))),
        let_("nextPlan", TCowPlan, if_(bin("or", id("isArr"), id("isStr")), [
            let_("cand", TCowPlan, call("cow_list_linear", id("body"), lit(0), call("json_len", id("body")), id("fnName"), id("pname"), id("i"), id("isStr"), lit(true), call("map_new"), id("paramSet"), id("aliasMap"), id("roMap"), id("defNames"), id("plan"))),
            if_(acc(id("cand"), "ok"), [
                recExpr("CowPlan", {
                    cowMap: call("map_set", acc(id("cand"), "cowMap"), id("pname"), lit(1)),
                    letSlot: acc(id("cand"), "letSlot"),
                    letSrc: acc(id("cand"), "letSrc"),
                    callVar: acc(id("cand"), "callVar"),
                    ok: lit(true),
                }),
            ], [id("plan")]),
        ], [id("plan")])),
        call("cow_compute_plan_loop", id("ps"), bin("+", id("i"), lit(1)), id("len"), id("body"), id("fnName"), id("paramSet"), id("aliasMap"), id("roMap"), id("defNames"), id("nextPlan")),
    ]),
]);

const FN_COW_COMPUTE_PLAN = fnDef("cow_compute_plan", [
    ["ps", TInt], ["len", TInt], ["body", TInt], ["fnName", TStr], ["aliasMap", TInt], ["roMap", TInt], ["defNames", TInt],
], TCowPlan, [
    let_("paramSet", TInt, call("cow_collect_param_set", id("ps"), lit(0), id("len"), call("map_new"))),
    let_("p0", TCowPlan, recExpr("CowPlan", {
        cowMap: call("map_new"),
        letSlot: call("map_new"),
        letSrc: call("map_new"),
        callVar: call("map_new"),
        ok: lit(true),
    })),
    call("cow_compute_plan_loop", id("ps"), lit(0), id("len"), id("body"), id("fnName"), id("paramSet"), id("aliasMap"), id("roMap"), id("defNames"), id("p0")),
]);

const FN_ALLOC_TCO_OWNED = fnDef("alloc_tco_owned", [["idx", TInt], ["len", TInt], ["st", TFnState]], TFnState, [
    if_(bin(">=", id("idx"), id("len")), [id("st")], [
        call("alloc_tco_owned", bin("+", id("idx"), lit(1)), id("len"), call("alloc_local", id("st"), lit(0x7F))),
    ]),
]);

const FN_COLLECT_PARAM_NAMES = fnDef("collect_param_names", [["ps", TInt], ["i", TInt], ["len", TInt], ["m", TInt]], TInt, [
    if_(bin(">=", id("i"), id("len")), [id("m")], [
        call("collect_param_names", id("ps"), bin("+", id("i"), lit(1)), id("len"),
            call("map_set", id("m"), call("intToString", id("i")), call("json_field_str", call("json_at", id("ps"), id("i")), lit("name")))),
    ]),
]);

const FN_IS_TCO_UNCHANGED = fnDef("is_tco_unchanged", [["a", TInt], ["idx", TInt], ["locals", TInt]], TBool, [
    if_(bin("!=", call("json_field_str", id("a"), lit("kind")), lit("ident")), [lit(false)], [
        let_("nm", TStr, call("json_field_str", id("a"), lit("name"))),
        bin("and",
            call("map_has", id("locals"), id("nm")),
            bin("==", call("map_get", id("locals"), id("nm"), lit(-1)), bin("+", id("idx"), lit(1))),
        ),
    ]),
]);

const FN_IS_TCO_INLINE_SET = fnDef("is_tco_inline_set", [
    ["callNode", TInt], ["a", TInt], ["idx", TInt], ["ctx", TModCtx], ["st", TFnState],
], TBool, [
    if_(bin("<", acc(id("st"), "tcoAcquireSlot"), lit(0)), [lit(false)], [
        let_("idxS", TStr, call("intToString", id("idx"))),
        let_("pname", TStr, call("map_get", acc(id("st"), "tcoParamNames"), id("idxS"), lit(""))),
        if_(bin("or", bin("==", id("pname"), lit("")), un("not", call("map_has", acc(id("st"), "tcoCowMap"), id("pname")))), [lit(false)], [
            let_("ckey", TStr, bin("+", bin("+", call("intToString", id("callNode")), lit("#")), id("idxS"))),
            let_("activeVar", TStr, call("map_get", acc(id("st"), "tcoCowCallVar"), id("ckey"), id("pname"))),
            if_(bin("!=", id("activeVar"), id("pname")), [lit(false)], [
                let_("pEd", TStr, call("map_get", acc(id("st"), "localEdict"), id("pname"), lit(""))),
                if_(bin("or", bin("==", id("pEd"), lit("String")), bin("==", id("pEd"), lit("Array:Int64"))), [lit(false)], [
                    if_(bin("or", call("map_has", acc(id("st"), "locals"), lit("array_set")), bin("!=", call("map_get", acc(id("ctx"), "fnIsUser"), lit("array_set"), lit(0)), lit(0))), [lit(false)], [
                        if_(bin("!=", call("map_get", acc(id("st"), "locals"), id("pname"), lit(-1)), bin("+", id("idx"), lit(1))), [lit(false)], [
                            if_(bin("and", bin("==", call("json_field_str", id("a"), lit("kind")), lit("call")), call("cow_is_consuming", id("a"), id("pname"), lit(false), acc(id("ctx"), "cowRoMap"), acc(id("ctx"), "defNames"))), [
                                let_("fnN", TInt, call("json_field", id("a"), lit("fn"))),
                                bin("and", bin("==", call("json_field_str", id("fnN"), lit("kind")), lit("ident")), bin("==", call("json_field_str", id("fnN"), lit("name")), lit("array_set"))),
                            ], [lit(false)]),
                        ]),
                    ]),
                ]),
            ]),
        ]),
    ]),
]);

// Emit leaveToAcquire checks before any in-place write in a pure TCO self-call
const FN_EMIT_TCO_ACQUIRES = fnDef("emit_tco_acquires", [
    ["callNode", TInt], ["args", TInt], ["idx", TInt], ["len", TInt], ["ctx", TModCtx], ["st", TFnState],
], TFnState, [
    if_(
        bin("or", bin("<", acc(id("st"), "tcoAcquireSlot"), lit(0)), bin(">=", id("idx"), id("len"))),
        [id("st")],
        [
            let_("a", TInt, call("json_at", id("args"), id("idx"))),
            let_("sNext", TFnState, if_(call("is_tco_inline_set", id("callNode"), id("a"), id("idx"), id("ctx"), id("st")), [
                let_("pname", TStr, call("map_get", acc(id("st"), "tcoParamNames"), call("intToString", id("idx")), lit(""))),
                let_("pEd", TStr, call("map_get", acc(id("st"), "localEdict"), id("pname"), lit(""))),
                let_("ew", TInt, if_(bin("==", id("pEd"), lit("Array:Float")), [lit(0x7C)], [lit(0x7F)])),
                let_("ownLoc", TInt, bin("+", acc(id("st"), "tcoOwnedBase"), id("idx"))),
                let_("c1", TInt, pushBytes(call("emit_local_get", acc(id("st"), "code"), id("ownLoc")), 0x45, 0x04, 0x40)),
                let_("c2", TInt, call("emit_local_set", call("emit_i32_const", id("c1"), bin("+", id("idx"), lit(1))), acc(id("st"), "tcoAcquireSlot"))),
                let_("c3", TInt, call("bytes_push", call("encode_u32", call("bytes_push", id("c2"), lit(0x0C)), bin("+", acc(id("st"), "tcoDepth"), lit(2))), lit(0x0B))),
                updateFnState("st", {
                    code: id("c3"),
                    tcoAcquireMap: call("map_set", acc(id("st"), "tcoAcquireMap"), call("intToString", id("idx")), id("ew")),
                }),
            ], [id("st")])),
            call("emit_tco_acquires", id("callNode"), id("args"), bin("+", id("idx"), lit(1)), id("len"), id("ctx"), id("sNext")),
        ],
    ),
]);

// Emit out-of-loop copy handlers for wrapWithAcquire (one per acquired slot, deterministic numeric order)
const FN_EMIT_TCO_ACQUIRE_COPIES = fnDef("emit_tco_acquire_copies", [
    ["b", TInt], ["slot", TInt], ["plen", TInt], ["acqMap", TInt], ["acqSlot", TInt], ["ownedBase", TInt], ["ctx", TModCtx],
], TInt, [
    if_(bin(">=", id("slot"), id("plen")), [id("b")], [
        let_("key", TStr, call("intToString", id("slot"))),
        let_("bNext", TInt, if_(call("map_has", id("acqMap"), id("key")), [
            let_("ew", TInt, call("map_get", id("acqMap"), id("key"), lit(0x7F))),
            let_("cowName", TStr, if_(bin("==", id("ew"), lit(0x7C)), [lit("__array_set_f64_cow")], [lit("__array_set_cow")])),
            let_("cowIdx", TInt, call("map_get", acc(id("ctx"), "fnIdx"), id("cowName"), lit(0))),
            let_("pLoc", TInt, bin("+", id("slot"), lit(1))),
            let_("ownLoc", TInt, bin("+", id("ownedBase"), id("slot"))),
            let_("c1", TInt, pushBytes(call("emit_i32_const", call("emit_local_get", id("b"), id("acqSlot")), id("pLoc")), 0x46, 0x04, 0x40)),
            let_("c2", TInt, pushBytes(call("emit_local_get", id("c1"), id("pLoc")), 0x41, 0x7F)), // paramLocal, -1
            let_("c3", TInt, if_(
                bin("==", id("ew"), lit(0x7C)),
                [pushBytes(id("c2"), 0x44, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x41, 0x00)],
                [pushBytes(id("c2"), 0x41, 0x00, 0x41, 0x00)],
            )),
            let_("c4", TInt, call("emit_local_set", call("emit_call_op", id("c3"), id("cowIdx")), id("pLoc"))),
            call("bytes_push", call("emit_local_set", pushBytes(id("c4"), 0x41, 0x01), id("ownLoc")), lit(0x0B)),
        ], [id("b")])),
        call("emit_tco_acquire_copies", id("bNext"), bin("+", id("slot"), lit(1)), id("plen"), id("acqMap"), id("acqSlot"), id("ownedBase"), id("ctx")),
    ]),
]);

// Branch-aware COW slot expression compiler: leaves i32 pointer on stack,
// sets ownLoc=1 inside COW-consuming branches, preserves ownLoc on passthrough,
// and resets ownLoc=0 on non-COW fallback branches.
const FN_COMPILE_COW_SLOT_SEQ = fnDef("compile_cow_slot_seq", [
    ["arr", TInt], ["idx", TInt], ["len", TInt], ["activeVar", TStr], ["ownLoc", TInt], ["pEd", TStr],
    ["ctx", TModCtx], ["st", TFnState],
], TFnState, [
    if_(bin("or", bin(">=", id("idx"), id("len")), bin("!=", acc(id("st"), "err"), lit(""))), [id("st")], [
        let_("e", TInt, call("json_at", id("arr"), id("idx"))),
        let_("isLast", TBool, bin("==", bin("+", id("idx"), lit(1)), id("len"))),
        if_(id("isLast"), [
            call("compile_cow_slot_expr", id("e"), id("activeVar"), id("ownLoc"), id("pEd"), id("ctx"), id("st")),
        ], [
            let_("ek", TStr, call("json_field_str", id("e"), lit("kind"))),
            let_("s1", TFnState, call("compile_expr", id("e"), id("ctx"), id("st"), lit(false))),
            let_("s2", TFnState, if_(bin("and", bin("!=", id("ek"), lit("let")), bin("!=", acc(id("s1"), "lastWasm"), lit(0x40))), [
                updateFnState("s1", { code: call("bytes_push", acc(id("s1"), "code"), lit(0x1A)) }),
            ], [id("s1")])),
            call("compile_cow_slot_seq", id("arr"), bin("+", id("idx"), lit(1)), id("len"), id("activeVar"), id("ownLoc"), id("pEd"), id("ctx"), id("s2")),
        ]),
    ]),
]);

const FN_COMPILE_COW_SLOT_MATCH_ARMS = fnDef("compile_cow_slot_match_arms", [
    ["arms", TInt], ["idx", TInt], ["len", TInt], ["tgtLocal", TInt], ["tgtWasm", TInt], ["tgtEdict", TStr],
    ["activeVar", TStr], ["ownLoc", TInt], ["pEd", TStr], ["ctx", TModCtx], ["st", TFnState],
], TFnState, [
    if_(bin(">=", id("idx"), id("len")), [updateFnState("st", {
        code: call("bytes_push", call("bytes_new"), lit(0x00)),
        lastWasm: lit(0x7F),
        lastEdict: id("pEd"),
    })], [
        let_("a", TInt, call("json_at", id("arms"), id("idx"))),
        let_("pat", TInt, call("json_field", id("a"), lit("pattern"))),
        let_("pk", TStr, call("json_field_str", id("pat"), lit("kind"))),
        let_("body", TInt, call("json_field", id("a"), lit("body"))),
        let_("blen", TInt, call("json_len", id("body"))),
        if_(bin("==", id("pk"), lit("wildcard")), [
            let_("sFresh", TFnState, updateFnState("st", { code: call("bytes_new"), lastWasm: lit(0x40), lastEdict: lit("Void") })),
            let_("sB", TFnState, call("compile_cow_slot_seq", id("body"), lit(0), id("blen"), id("activeVar"), id("ownLoc"), id("pEd"), id("ctx"), id("sFresh"))),
            updateFnState("sB", { locals: acc(id("st"), "locals"), localWasm: acc(id("st"), "localWasm"), localEdict: acc(id("st"), "localEdict") }),
        ], [if_(bin("==", id("pk"), lit("binding")), [
            let_("bname", TStr, call("json_field_str", id("pat"), lit("name"))),
            let_("sFresh", TFnState, updateFnState("st", {
                code: call("bytes_new"),
                locals: call("map_set", acc(id("st"), "locals"), id("bname"), id("tgtLocal")),
                localWasm: call("map_set", acc(id("st"), "localWasm"), id("bname"), id("tgtWasm")),
                localEdict: call("map_set", acc(id("st"), "localEdict"), id("bname"), id("tgtEdict")),
                lastWasm: lit(0x40),
                lastEdict: lit("Void"),
            })),
            let_("sBody", TFnState, call("compile_cow_slot_seq", id("body"), lit(0), id("blen"), id("activeVar"), id("ownLoc"), id("pEd"), id("ctx"), id("sFresh"))),
            updateFnState("sBody", { locals: acc(id("st"), "locals"), localWasm: acc(id("st"), "localWasm"), localEdict: acc(id("st"), "localEdict") }),
        ], [
            let_("condCode", TInt, if_(bin("==", id("pk"), lit("literal_pattern")), [
                let_("pv", TInt, call("json_field", id("pat"), lit("value"))),
                let_("pvk", TStr, call("json_kind", id("pv"))),
                let_("g0", TInt, call("emit_local_get", call("bytes_new"), id("tgtLocal"))),
                if_(bin("==", id("tgtWasm"), lit(0x7E)), [
                    call("bytes_push", call("encode_i32", call("bytes_push", id("g0"), lit(0x42)), call("json_int", id("pv"))), lit(0x51)),
                ], [if_(bin("==", id("pvk"), lit("string")), [
                    call("emit_call_op", call("emit_i32_const", id("g0"), call("map_get", acc(id("ctx"), "strOffsets"), call("json_str", id("pv")), lit(0))), acc(id("ctx"), "strEqFnIdx")),
                ], [if_(bin("==", id("pvk"), lit("bool")), [
                    call("bytes_push", call("emit_i32_const", id("g0"), if_(call("json_bool", id("pv")), [lit(1)], [lit(0)])), lit(0x46)),
                ], [
                    call("bytes_push", call("emit_i32_const", id("g0"), call("json_int", id("pv"))), lit(0x46)),
                ])])]),
            ], [
                let_("vname", TStr, call("json_field_str", id("pat"), lit("name"))),
                let_("baseE", TStr, call("colon_part", id("tgtEdict"), lit(0), lit(0), lit(0), lit(0), call("string_length", id("tgtEdict")))),
                let_("prefix", TStr, bin("+", bin("+", id("baseE"), lit(".")), id("vname"))),
                let_("tag", TInt, call("map_get", acc(id("ctx"), "enumTag"), id("prefix"), lit(0))),
                let_("g0", TInt, call("emit_load", call("emit_local_get", call("bytes_new"), id("tgtLocal")), lit(0x7F), lit(0))),
                call("bytes_push", call("emit_i32_const", id("g0"), id("tag")), lit(0x46)),
            ])),
            let_("sArmBase", TFnState, updateFnState("st", { code: call("bytes_new"), lastWasm: lit(0x40), lastEdict: lit("Void") })),
            let_("sArmBound", TFnState, if_(bin("==", id("pk"), lit("constructor")), [
                let_("vname2", TStr, call("json_field_str", id("pat"), lit("name"))),
                let_("baseE2", TStr, call("colon_part", id("tgtEdict"), lit(0), lit(0), lit(0), lit(0), call("string_length", id("tgtEdict")))),
                let_("prefix2", TStr, bin("+", bin("+", id("baseE2"), lit(".")), id("vname2"))),
                let_("pfs", TInt, call("json_field", id("pat"), lit("fields"))),
                call("bind_pat_fields", id("prefix2"), id("tgtEdict"), id("pfs"), lit(0), call("json_len", id("pfs")), id("tgtLocal"), id("ctx"), id("sArmBase")),
            ], [id("sArmBase")])),
            let_("sArm", TFnState, call("compile_cow_slot_seq", id("body"), lit(0), id("blen"), id("activeVar"), id("ownLoc"), id("pEd"), id("ctx"), id("sArmBound"))),
            let_("sRestBase", TFnState, updateFnState("st", {
                code: call("bytes_new"),
                varTypes: acc(id("sArm"), "varTypes"),
                nextLocal: acc(id("sArm"), "nextLocal"),
                tcoAcquireMap: acc(id("sArm"), "tcoAcquireMap"),
                err: acc(id("sArm"), "err"),
            })),
            let_("sRest", TFnState, call("compile_cow_slot_match_arms", id("arms"), bin("+", id("idx"), lit(1)), id("len"), id("tgtLocal"), id("tgtWasm"), id("tgtEdict"), id("activeVar"), id("ownLoc"), id("pEd"), id("ctx"), id("sRestBase"))),
            let_("c1", TInt, pushBytes(id("condCode"), 0x04, 0x7F)),
            let_("c2", TInt, call("bytes_concat", id("c1"), acc(id("sArm"), "code"))),
            let_("c3", TInt, call("bytes_push", id("c2"), lit(0x05))),
            let_("c4", TInt, call("bytes_concat", id("c3"), acc(id("sRest"), "code"))),
            let_("c5", TInt, call("bytes_push", id("c4"), lit(0x0B))),
            updateFnState("st", {
                code: id("c5"),
                varTypes: acc(id("sRest"), "varTypes"),
                nextLocal: acc(id("sRest"), "nextLocal"),
                tcoAcquireMap: acc(id("sRest"), "tcoAcquireMap"),
                lastWasm: lit(0x7F),
                lastEdict: id("pEd"),
                err: acc(id("sRest"), "err"),
            }),
        ])]),
    ]),
]);

const FN_COMPILE_COW_SLOT_EXPR = fnDef("compile_cow_slot_expr", [
    ["a", TInt], ["activeVar", TStr], ["ownLoc", TInt], ["pEd", TStr], ["ctx", TModCtx], ["st", TFnState],
], TFnState, [
    let_("ak", TStr, call("json_field_str", id("a"), lit("kind"))),
    // 1. Passthrough: ident(activeVar) -> leave ownLoc untouched
    if_(bin("and", bin("==", id("ak"), lit("ident")), bin("==", call("json_field_str", id("a"), lit("name")), id("activeVar"))), [
        call("compile_expr", id("a"), id("ctx"), id("st"), lit(false)),
    ], [
        let_("isStrP", TBool, bin("==", id("pEd"), lit("String"))),
        let_("canStrCow", TBool, bin("or", un("not", id("isStrP")), bin("and", un("not", acc(id("ctx"), "strConcatShadowed")), un("not", call("map_has", acc(id("st"), "locals"), lit("string_concat")))))),
        let_("isConsuming", TBool, bin("and", id("canStrCow"), call("cow_is_consuming", id("a"), id("activeVar"), id("isStrP"), acc(id("ctx"), "cowRoMap"), acc(id("ctx"), "defNames")))),
        let_("notShadowed", TBool, if_(bin("and", id("isConsuming"), bin("==", id("ak"), lit("call"))), [
            un("not", call("map_has", acc(id("st"), "locals"), call("json_field_str", call("json_field", id("a"), lit("fn")), lit("name")))),
        ], [lit(true)])),
        // 2. Direct COW-consuming update -> call COW helper with ownLoc, then set ownLoc=1 inside this branch
        if_(bin("and", id("isConsuming"), id("notShadowed")), [
            let_("sCow", TFnState, if_(bin("==", id("ak"), lit("call")), [
                let_("cfn", TStr, call("json_field_str", call("json_field", id("a"), lit("fn")), lit("name"))),
                let_("cargs", TInt, call("json_field", id("a"), lit("args"))),
                if_(bin("==", id("cfn"), lit("array_push")), [
                    let_("cowPushFn", TStr, if_(bin("==", id("pEd"), lit("Array:Float")), [lit("__array_push_f64_cow")], [if_(bin("==", id("pEd"), lit("Array:Int64")), [lit("__array_push_i64_cow")], [lit("__array_push_cow")])])),
                    let_("valExpP", TStr, if_(bin("==", id("pEd"), lit("Array:Float")), [lit("Float")], [lit("")])),
                    let_("s1", TFnState, call("compile_expr", call("json_at", id("cargs"), lit(0)), id("ctx"), id("st"), lit(false))),
                    let_("s2", TFnState, call("compile_expr_exp", call("json_at", id("cargs"), lit(1)), id("ctx"), id("s1"), lit(false), id("valExpP"))),
                    let_("cVal", TInt, if_(bin("and", bin("==", id("pEd"), lit("Array:Float")), bin("==", acc(id("s2"), "lastWasm"), lit(0x7F))), [call("bytes_push", acc(id("s2"), "code"), lit(0xB7))], [acc(id("s2"), "code")])),
                    let_("c1", TInt, call("emit_call_op", call("emit_local_get", id("cVal"), id("ownLoc")), call("map_get", acc(id("ctx"), "fnIdx"), id("cowPushFn"), lit(0)))),
                    updateFnState("s2", { code: id("c1") }),
                ], [if_(bin("==", id("cfn"), lit("array_set")), [
                    let_("cowSetFn", TStr, if_(bin("==", id("pEd"), lit("Array:Float")), [lit("__array_set_f64_cow")], [if_(bin("==", id("pEd"), lit("Array:Int64")), [lit("__array_set_i64_cow")], [lit("__array_set_cow")])])),
                    let_("valExpS", TStr, if_(bin("==", id("pEd"), lit("Array:Float")), [lit("Float")], [lit("")])),
                    let_("s1", TFnState, call("compile_expr", call("json_at", id("cargs"), lit(0)), id("ctx"), id("st"), lit(false))),
                    let_("s2", TFnState, call("compile_expr", call("json_at", id("cargs"), lit(1)), id("ctx"), id("s1"), lit(false))),
                    let_("s3", TFnState, call("compile_expr_exp", call("json_at", id("cargs"), lit(2)), id("ctx"), id("s2"), lit(false), id("valExpS"))),
                    let_("cVal", TInt, if_(bin("and", bin("==", id("pEd"), lit("Array:Float")), bin("==", acc(id("s3"), "lastWasm"), lit(0x7F))), [call("bytes_push", acc(id("s3"), "code"), lit(0xB7))], [acc(id("s3"), "code")])),
                    let_("c1", TInt, call("emit_call_op", call("emit_local_get", id("cVal"), id("ownLoc")), call("map_get", acc(id("ctx"), "fnIdx"), id("cowSetFn"), lit(0)))),
                    updateFnState("s3", { code: id("c1") }),
                ], [if_(bin("==", id("cfn"), lit("array_pop")), [
                    let_("cowPopFn", TStr, if_(bin("==", id("pEd"), lit("Array:Float")), [lit("__array_pop_f64_cow")], [if_(bin("==", id("pEd"), lit("Array:Int64")), [lit("__array_pop_i64_cow")], [lit("__array_pop_cow")])])),
                    let_("s1", TFnState, call("compile_expr", call("json_at", id("cargs"), lit(0)), id("ctx"), id("st"), lit(false))),
                    let_("c1", TInt, call("emit_call_op", call("emit_local_get", acc(id("s1"), "code"), id("ownLoc")), call("map_get", acc(id("ctx"), "fnIdx"), id("cowPopFn"), lit(0)))),
                    updateFnState("s1", { code: id("c1") }),
                ], [
                    let_("s1", TFnState, call("compile_expr", call("json_at", id("cargs"), lit(0)), id("ctx"), id("st"), lit(false))),
                    let_("s2", TFnState, call("compile_expr", call("json_at", id("cargs"), lit(1)), id("ctx"), id("s1"), lit(false))),
                    let_("c1", TInt, call("emit_call_op", call("emit_local_get", acc(id("s2"), "code"), id("ownLoc")), call("map_get", acc(id("ctx"), "fnIdx"), lit("__string_concat_cow"), lit(0)))),
                    updateFnState("s2", { code: id("c1") }),
                ])])]),
            ], [
                let_("s1", TFnState, call("compile_expr", call("json_field", id("a"), lit("left")), id("ctx"), id("st"), lit(false))),
                let_("s2", TFnState, call("compile_expr", call("json_field", id("a"), lit("right")), id("ctx"), id("s1"), lit(false))),
                let_("c1", TInt, call("emit_call_op", call("emit_local_get", acc(id("s2"), "code"), id("ownLoc")), call("map_get", acc(id("ctx"), "fnIdx"), lit("__string_concat_cow"), lit(0)))),
                updateFnState("s2", { code: id("c1") }),
            ])),
            let_("resLoc", TInt, acc(id("sCow"), "nextLocal")),
            let_("sA", TFnState, call("alloc_local", id("sCow"), lit(0x7F))),
            let_("cDone", TInt, call("emit_local_get", call("emit_local_set", call("emit_i32_const", call("emit_local_set", acc(id("sA"), "code"), id("resLoc")), lit(1)), id("ownLoc")), id("resLoc"))),
            updateFnState("sA", { code: id("cDone"), lastWasm: lit(0x7F), lastEdict: id("pEd") }),
        ], [
            // 3. Conditional if/else
            if_(bin("and", bin("==", id("ak"), lit("if")), bin("and", bin(">", call("json_len", call("json_field", id("a"), lit("then"))), lit(0)), bin("and", call("json_has", id("a"), lit("else")), bin(">", call("json_len", call("json_field", id("a"), lit("else"))), lit(0))))), [
                let_("sCond", TFnState, call("compile_expr", call("json_field", id("a"), lit("condition")), id("ctx"), id("st"), lit(false))),
                let_("th", TInt, call("json_field", id("a"), lit("then"))),
                let_("el", TInt, call("json_field", id("a"), lit("else"))),
                let_("sThBase", TFnState, updateFnState("sCond", { code: call("bytes_new"), lastWasm: lit(0x40), lastEdict: lit("Void") })),
                let_("sTh", TFnState, call("compile_cow_slot_seq", id("th"), lit(0), call("json_len", id("th")), id("activeVar"), id("ownLoc"), id("pEd"), id("ctx"), id("sThBase"))),
                let_("sElBase", TFnState, updateFnState("sCond", {
                    code: call("bytes_new"),
                    varTypes: acc(id("sTh"), "varTypes"),
                    nextLocal: acc(id("sTh"), "nextLocal"),
                    tcoAcquireMap: acc(id("sTh"), "tcoAcquireMap"),
                    lastWasm: lit(0x40),
                    lastEdict: lit("Void"),
                    err: acc(id("sTh"), "err"),
                })),
                let_("sEl", TFnState, call("compile_cow_slot_seq", id("el"), lit(0), call("json_len", id("el")), id("activeVar"), id("ownLoc"), id("pEd"), id("ctx"), id("sElBase"))),
                let_("c1", TInt, pushBytes(acc(id("sCond"), "code"), 0x04, 0x7F)),
                let_("c2", TInt, call("bytes_concat", id("c1"), acc(id("sTh"), "code"))),
                let_("c3", TInt, call("bytes_push", id("c2"), lit(0x05))),
                let_("c4", TInt, call("bytes_concat", id("c3"), acc(id("sEl"), "code"))),
                let_("c5", TInt, call("bytes_push", id("c4"), lit(0x0B))),
                updateFnState("sCond", {
                    code: id("c5"),
                    varTypes: acc(id("sEl"), "varTypes"),
                    nextLocal: acc(id("sEl"), "nextLocal"),
                    tcoAcquireMap: acc(id("sEl"), "tcoAcquireMap"),
                    lastWasm: lit(0x7F),
                    lastEdict: id("pEd"),
                    err: acc(id("sEl"), "err"),
                }),
            ], [
                // 4. Pattern match
                if_(bin("and", bin("==", id("ak"), lit("match")), bin(">", call("json_len", call("json_field", id("a"), lit("arms"))), lit(0))), [
                    let_("sT", TFnState, call("compile_expr", call("json_field", id("a"), lit("target")), id("ctx"), id("st"), lit(false))),
                    let_("tW", TInt, acc(id("sT"), "lastWasm")),
                    let_("tE", TStr, acc(id("sT"), "lastEdict")),
                    let_("tIdx", TInt, acc(id("sT"), "nextLocal")),
                    let_("sA", TFnState, call("alloc_local", id("sT"), id("tW"))),
                    let_("cSet", TInt, call("emit_local_set", acc(id("sA"), "code"), id("tIdx"))),
                    let_("arms", TInt, call("json_field", id("a"), lit("arms"))),
                    let_("sM", TFnState, call("compile_cow_slot_match_arms", id("arms"), lit(0), call("json_len", id("arms")), id("tIdx"), id("tW"), id("tE"), id("activeVar"), id("ownLoc"), id("pEd"), id("ctx"), updateFnState("sA", { code: call("bytes_new") }))),
                    updateFnState("sM", { code: call("bytes_concat", id("cSet"), acc(id("sM"), "code")), lastWasm: lit(0x7F), lastEdict: id("pEd") }),
                ], [
                    // 5. Block
                    if_(bin("and", bin("==", id("ak"), lit("block")), bin(">", call("json_len", call("json_field", id("a"), lit("body"))), lit(0))), [
                        let_("bd", TInt, call("json_field", id("a"), lit("body"))),
                        let_("sB", TFnState, call("compile_cow_slot_seq", id("bd"), lit(0), call("json_len", id("bd")), id("activeVar"), id("ownLoc"), id("pEd"), id("ctx"), id("st"))),
                        updateFnState("sB", { locals: acc(id("st"), "locals"), localWasm: acc(id("st"), "localWasm"), localEdict: acc(id("st"), "localEdict") }),
                    ], [
                        // 6. Non-COW fallback expression: conservatively clear ownLoc = 0
                        let_("sFb", TFnState, call("compile_expr_exp", id("a"), id("ctx"), id("st"), lit(false), id("pEd"))),
                        let_("fbLoc", TInt, acc(id("sFb"), "nextLocal")),
                        let_("sA", TFnState, call("alloc_local", id("sFb"), lit(0x7F))),
                        let_("cDone", TInt, call("emit_local_get", call("emit_local_set", call("emit_i32_const", call("emit_local_set", acc(id("sA"), "code"), id("fbLoc")), lit(0)), id("ownLoc")), id("fbLoc"))),
                        updateFnState("sA", { code: id("cDone"), lastWasm: lit(0x7F), lastEdict: id("pEd") }),
                    ]),
                ]),
            ]),
        ]),
    ]),
]);

// Compile TCO args into temps, then copy to user param locals 1..plen (preserving local 0 = __env!)
// Skips unchanged params, inlines owned array_set when acquire is enabled, and routes other COW ops (incl. conditional/match/block) via compile_cow_slot_expr.
const FN_COMPILE_TCO_ARGS = fnDef("compile_tco_args", [
    ["callNode", TInt], ["args", TInt], ["idx", TInt], ["len", TInt], ["pstr", TStr], ["ctx", TModCtx], ["st", TFnState],
], TFnState, [
    if_(
        bin("or", bin(">=", id("idx"), id("len")), bin("!=", acc(id("st"), "err"), lit(""))),
        [id("st")],
        [
            let_("a", TInt, call("json_at", id("args"), id("idx"))),
            let_("sNext", TFnState, if_(call("is_tco_unchanged", id("a"), id("idx"), acc(id("st"), "locals")), [
                id("st"),
            ], [if_(call("is_tco_inline_set", id("callNode"), id("a"), id("idx"), id("ctx"), id("st")), [
                let_("pname", TStr, call("map_get", acc(id("st"), "tcoParamNames"), call("intToString", id("idx")), lit(""))),
                let_("pEd", TStr, call("map_get", acc(id("st"), "localEdict"), id("pname"), lit(""))),
                let_("isF64", TBool, bin("==", id("pEd"), lit("Array:Float"))),
                let_("valExpS", TStr, if_(id("isF64"), [lit("Float")], [lit("")])),
                let_("cargs", TInt, call("json_field", id("a"), lit("args"))),
                let_("pLoc", TInt, bin("+", id("idx"), lit(1))),
                let_("s1", TFnState, call("compile_expr", call("json_at", id("cargs"), lit(1)), id("ctx"), id("st"), lit(false))),
                let_("idxLoc", TInt, acc(id("s1"), "nextLocal")),
                let_("s1a", TFnState, call("alloc_local", id("s1"), lit(0x7F))),
                let_("c1", TInt, call("emit_local_set", acc(id("s1a"), "code"), id("idxLoc"))),
                let_("s2", TFnState, call("compile_expr_exp", call("json_at", id("cargs"), lit(2)), id("ctx"), updateFnState("s1a", { code: id("c1") }), lit(false), id("valExpS"))),
                let_("c2a", TInt, if_(
                    bin("and", id("isF64"), bin("==", acc(id("s2"), "lastWasm"), lit(0x7F))),
                    [call("bytes_push", acc(id("s2"), "code"), lit(0xB7))],
                    [acc(id("s2"), "code")],
                )),
                let_("valLoc", TInt, acc(id("s2"), "nextLocal")),
                let_("valW", TInt, if_(id("isF64"), [lit(0x7C)], [lit(0x7F)])),
                let_("s2a", TFnState, call("alloc_local", updateFnState("s2", { code: id("c2a") }), id("valW"))),
                let_("c2", TInt, call("emit_local_set", acc(id("s2a"), "code"), id("valLoc"))),
                let_("isProven", TBool, bin("and",
                    bin(">=", acc(id("ctx"), "provenSafe"), lit(0)),
                    call("json_has", acc(id("ctx"), "provenSafe"), call("json_field_str", id("a"), lit("id"))),
                )),
                let_("shAmt", TInt, if_(id("isF64"), [lit(3)], [lit(2)])),
                let_("cPre", TInt, if_(id("isProven"), [id("c2")], [
                    pushBytes(
                        call("emit_load", call("emit_local_get", call("emit_local_get", id("c2"), id("idxLoc")), id("pLoc")), lit(0x7F), lit(0)),
                        0x49, 0x04, 0x40,
                    ),
                ])),
                let_("cAddr", TInt, pushBytes(
                    call("emit_i32_const", call("emit_local_get", call("emit_local_get", id("cPre"), id("pLoc")), id("idxLoc")), id("shAmt")),
                    0x74, 0x6A,
                )),
                let_("cStore", TInt, call("emit_store", call("emit_local_get", id("cAddr"), id("valLoc")), id("valW"), lit(4))),
                let_("cDone", TInt, if_(id("isProven"), [id("cStore")], [call("bytes_push", id("cStore"), lit(0x0B))])),
                updateFnState("s2a", { code: id("cDone") }),
            ], [
                let_("tmpIdx", TInt, bin("+", acc(id("st"), "tcoTempBase"), id("idx"))),
                let_("idxS", TStr, call("intToString", id("idx"))),
                let_("pname", TStr, if_(
                    bin(">", call("map_size", acc(id("st"), "tcoCowMap")), lit(0)),
                    [call("map_get", acc(id("st"), "tcoParamNames"), id("idxS"), lit(""))],
                    [lit("")],
                )),
                let_("isCow", TBool, bin("and", bin("!=", id("pname"), lit("")), call("map_has", acc(id("st"), "tcoCowMap"), id("pname")))),
                if_(id("isCow"), [
                    let_("ownLoc", TInt, bin("+", acc(id("st"), "tcoOwnedBase"), id("idx"))),
                    let_("pEd", TStr, call("map_get", acc(id("st"), "localEdict"), id("pname"), lit(""))),
                    let_("ckey", TStr, bin("+", bin("+", call("intToString", id("callNode")), lit("#")), id("idxS"))),
                    let_("activeVar", TStr, call("map_get", acc(id("st"), "tcoCowCallVar"), id("ckey"), id("pname"))),
                    let_("sSlot", TFnState, call("compile_cow_slot_expr", id("a"), id("activeVar"), id("ownLoc"), id("pEd"), id("ctx"), id("st"))),
                    updateFnState("sSlot", { code: call("emit_local_set", acc(id("sSlot"), "code"), id("tmpIdx")) }),
                ], [
                    let_("pChar", TInt, call("string_charCodeAt", id("pstr"), id("idx"))),
                    let_("s1", TFnState, call("compile_expr_exp", id("a"), id("ctx"), id("st"), lit(false), if_(bin("==", id("pChar"), lit(102)), [lit("Float")], [lit("")]))),
                    let_("c1", TInt, if_(
                        bin("and", bin("==", id("pChar"), lit(102)), bin("==", acc(id("s1"), "lastWasm"), lit(0x7F))),
                        [call("bytes_push", acc(id("s1"), "code"), lit(0xB7))],
                        [acc(id("s1"), "code")],
                    )),
                    updateFnState("s1", { code: call("emit_local_set", id("c1"), id("tmpIdx")) }),
                ]),
            ])])),
            call("compile_tco_args", id("callNode"), id("args"), bin("+", id("idx"), lit(1)), id("len"), id("pstr"), id("ctx"), id("sNext")),
        ],
    ),
]);

const FN_COPY_TCO_TEMPS = fnDef("copy_tco_temps", [
    ["b", TInt], ["callNode", TInt], ["args", TInt], ["idx", TInt], ["len", TInt], ["tempBase", TInt], ["ctx", TModCtx], ["st", TFnState],
], TInt, [
    if_(bin(">=", id("idx"), id("len")), [id("b")], [
        let_("a", TInt, call("json_at", id("args"), id("idx"))),
        let_("bNext", TInt, if_(
            bin("or", call("is_tco_unchanged", id("a"), id("idx"), acc(id("st"), "locals")), call("is_tco_inline_set", id("callNode"), id("a"), id("idx"), id("ctx"), id("st"))),
            [id("b")],
            [
                let_("b1", TInt, call("emit_local_get", id("b"), bin("+", id("tempBase"), id("idx")))),
                call("emit_local_set", id("b1"), bin("+", id("idx"), lit(1))), // +1 skips __env!
            ],
        )),
        call("copy_tco_temps", id("bNext"), id("callNode"), id("args"), bin("+", id("idx"), lit(1)), id("len"), id("tempBase"), id("ctx"), id("st")),
    ]),
]);

const FN_STORE_CAPTURES = fnDef("store_captures", [
    ["b", TInt], ["lName", TStr], ["idx", TInt], ["cnt", TInt], ["envLocal", TInt], ["ctx", TModCtx], ["st", TFnState],
], TInt, [
    if_(bin(">=", id("idx"), id("cnt")), [id("b")], [
        let_("ikey", TStr, bin("+", bin("+", id("lName"), lit("#")), call("intToString", id("idx")))),
        let_("vname", TStr, call("map_get", acc(id("ctx"), "lamCapName"), id("ikey"), lit(""))),
        let_("wt", TInt, call("map_get", acc(id("ctx"), "lamCapWasm"), id("ikey"), lit(0x7F))),
        let_("b1", TInt, call("emit_local_get", id("b"), id("envLocal"))),
        let_("b2", TInt, if_(
            call("map_has", acc(id("st"), "locals"), id("vname")),
            [call("emit_local_get", id("b1"), call("map_get", acc(id("st"), "locals"), id("vname"), lit(0)))],
            [call("emit_i32_const", id("b1"), lit(0))],
        )),
        let_("b3", TInt, call("emit_store", id("b2"), id("wt"), bin("*", id("idx"), lit(8)))),
        call("store_captures", id("b3"), id("lName"), bin("+", id("idx"), lit(1)), id("cnt"), id("envLocal"), id("ctx"), id("st")),
    ]),
]);

const FN_COMPILE_REC_FIELDS = fnDef("compile_rec_fields", [
    ["recName", TStr], ["fs", TInt], ["idx", TInt], ["len", TInt], ["ptrLocal", TInt],
    ["ctx", TModCtx], ["st", TFnState],
], TFnState, [
    if_(bin("or", bin(">=", id("idx"), id("len")), bin("!=", acc(id("st"), "err"), lit(""))), [id("st")], [
        let_("fi", TInt, call("json_at", id("fs"), id("idx"))),
        let_("fname", TStr, call("json_field_str", id("fi"), lit("name"))),
        let_("key", TStr, bin("+", bin("+", id("recName"), lit(".")), id("fname"))),
        let_("off", TInt, call("map_get", acc(id("ctx"), "recFieldOff"), id("key"), lit(0))),
        let_("wt", TInt, call("map_get", acc(id("ctx"), "recFieldWasm"), id("key"), lit(0x7F))),
        let_("fEd", TStr, call("map_get", acc(id("ctx"), "recFieldEdict"), id("key"), lit(""))),
        let_("s0", TFnState, updateFnState("st", { code: call("emit_local_get", acc(id("st"), "code"), id("ptrLocal")) })),
        let_("s1", TFnState, call("compile_expr_exp", call("json_field", id("fi"), lit("value")), id("ctx"), id("s0"), lit(false), id("fEd"))),
        let_("s2", TFnState, updateFnState("s1", { code: call("emit_store", acc(id("s1"), "code"), id("wt"), id("off")) })),
        call("compile_rec_fields", id("recName"), id("fs"), bin("+", id("idx"), lit(1)), id("len"), id("ptrLocal"), id("ctx"), id("s2")),
    ]),
]);

const FN_COMPILE_ENUM_FIELDS = fnDef("compile_enum_fields", [
    ["prefix", TStr], ["fs", TInt], ["idx", TInt], ["len", TInt], ["ptrLocal", TInt],
    ["ctx", TModCtx], ["st", TFnState],
], TFnState, [
    if_(bin("or", bin(">=", id("idx"), id("len")), bin("!=", acc(id("st"), "err"), lit(""))), [id("st")], [
        let_("fi", TInt, call("json_at", id("fs"), id("idx"))),
        let_("fname", TStr, call("json_field_str", id("fi"), lit("name"))),
        let_("key", TStr, bin("+", bin("+", id("prefix"), lit(".")), id("fname"))),
        let_("off", TInt, call("map_get", acc(id("ctx"), "enumFieldOff"), id("key"), lit(8))),
        let_("wt", TInt, call("map_get", acc(id("ctx"), "enumFieldWasm"), id("key"), lit(0x7F))),
        let_("s0", TFnState, updateFnState("st", { code: call("emit_local_get", acc(id("st"), "code"), id("ptrLocal")) })),
        let_("s1", TFnState, call("compile_expr_exp", call("json_field", id("fi"), lit("value")), id("ctx"), id("s0"), lit(false), if_(bin("==", id("wt"), lit(0x7C)), [lit("Float")], [lit("")]))),
        let_("s2", TFnState, updateFnState("s1", { code: call("emit_store", acc(id("s1"), "code"), id("wt"), id("off")) })),
        call("compile_enum_fields", id("prefix"), id("fs"), bin("+", id("idx"), lit(1)), id("len"), id("ptrLocal"), id("ctx"), id("s2")),
    ]),
]);

const FN_COMPILE_ARR_ELEMS = fnDef("compile_arr_elems", [
    ["els", TInt], ["idx", TInt], ["len", TInt], ["ptrLocal", TInt], ["elemW", TInt], ["stride", TInt], ["elemEt", TStr],
    ["ctx", TModCtx], ["st", TFnState],
], TFnState, [
    if_(bin("or", bin(">=", id("idx"), id("len")), bin("!=", acc(id("st"), "err"), lit(""))), [id("st")], [
        let_("s0", TFnState, updateFnState("st", { code: call("emit_local_get", acc(id("st"), "code"), id("ptrLocal")) })),
        let_("s1", TFnState, call("compile_expr_exp", call("json_at", id("els"), id("idx")), id("ctx"), id("s0"), lit(false), id("elemEt"))),
        let_("s2", TFnState, updateFnState("s1", { code: call("emit_store", acc(id("s1"), "code"), id("elemW"), bin("+", lit(4), bin("*", id("idx"), id("stride")))) })),
        call("compile_arr_elems", id("els"), bin("+", id("idx"), lit(1)), id("len"), id("ptrLocal"), id("elemW"), id("stride"), id("elemEt"), id("ctx"), id("s2")),
    ]),
]);

const FN_COMPILE_TUPLE_ELEMS = fnDef("compile_tuple_elems", [
    ["els", TInt], ["idx", TInt], ["len", TInt], ["ptrLocal", TInt],
    ["ctx", TModCtx], ["st", TFnState], ["accTypes", TStr],
], TFnState, [
    if_(bin("or", bin(">=", id("idx"), id("len")), bin("!=", acc(id("st"), "err"), lit(""))), [updateFnState("st", { lastEdict: id("accTypes") })], [
        let_("s0", TFnState, updateFnState("st", { code: call("emit_local_get", acc(id("st"), "code"), id("ptrLocal")) })),
        let_("s1", TFnState, call("compile_expr", call("json_at", id("els"), id("idx")), id("ctx"), id("s0"), lit(false))),
        let_("s2", TFnState, updateFnState("s1", { code: call("emit_store", acc(id("s1"), "code"), acc(id("s1"), "lastWasm"), bin("*", id("idx"), lit(8))) })),
        let_("nextTypes", TStr, bin("+", bin("+", id("accTypes"), lit(":")), acc(id("s1"), "lastEdict"))),
        call("compile_tuple_elems", id("els"), bin("+", id("idx"), lit(1)), id("len"), id("ptrLocal"), id("ctx"), id("s2"), id("nextTypes")),
    ]),
]);

const FN_COMPILE_INTERP_PARTS = fnDef("compile_interp_parts", [
    ["parts", TInt], ["idx", TInt], ["len", TInt], ["ctx", TModCtx], ["st", TFnState],
], TFnState, [
    if_(bin("or", bin(">=", id("idx"), id("len")), bin("!=", acc(id("st"), "err"), lit(""))), [id("st")], [
        let_("p", TInt, call("json_at", id("parts"), id("idx"))),
        let_("s1", TFnState, call("compile_expr", id("p"), id("ctx"), id("st"), lit(false))),
        let_("c1", TInt, if_(
            bin("==", acc(id("s1"), "lastEdict"), lit("String")),
            [acc(id("s1"), "code")],
            [if_(
                bin("==", acc(id("s1"), "lastWasm"), lit(0x7C)),
                [call("emit_call_op", acc(id("s1"), "code"), acc(id("ctx"), "floatToStrFnIdx"))],
                [if_(
                    bin("==", acc(id("s1"), "lastWasm"), lit(0x7E)),
                    [call("emit_call_op", acc(id("s1"), "code"), acc(id("ctx"), "int64ToStrFnIdx"))],
                    [if_(
                        bin("==", acc(id("s1"), "lastEdict"), lit("Bool")),
                        [call("emit_call_op", acc(id("s1"), "code"), acc(id("ctx"), "boolToStrFnIdx"))],
                        [call("emit_call_op", acc(id("s1"), "code"), acc(id("ctx"), "intToStrFnIdx"))],
                    )],
                )],
            )],
        )),
        let_("c2", TInt, if_(bin("==", id("idx"), lit(0)), [id("c1")], [call("emit_call_op", id("c1"), acc(id("ctx"), "strConcatFnIdx"))])),
        let_("s2", TFnState, updateFnState("s1", { code: id("c2"), lastWasm: lit(0x7F), lastEdict: lit("String") })),
        call("compile_interp_parts", id("parts"), bin("+", id("idx"), lit(1)), id("len"), id("ctx"), id("s2")),
    ]),
]);

const FN_BIND_PAT_FIELDS = fnDef("bind_pat_fields", [
    ["prefix", TStr], ["tgtEdict", TStr], ["pfields", TInt], ["idx", TInt], ["len", TInt], ["tgtLocal", TInt],
    ["ctx", TModCtx], ["st", TFnState],
], TFnState, [
    if_(bin(">=", id("idx"), id("len")), [id("st")], [
        let_("pf", TInt, call("json_at", id("pfields"), id("idx"))),
        let_("pfk", TStr, call("json_field_str", id("pf"), lit("kind"))),
        let_("sNext", TFnState, if_(
            bin("==", id("pfk"), lit("binding")),
            [
                let_("bname", TStr, call("json_field_str", id("pf"), lit("name"))),
                let_("ikey", TStr, bin("+", bin("+", id("prefix"), lit("#")), call("intToString", id("idx")))),
                let_("off", TInt, call("map_get", acc(id("ctx"), "enumIdxOff"), id("ikey"), lit(8))),
                let_("genEt", TStr, if_(
                    bin("==", id("prefix"), lit("Result.Ok")),
                    [call("colon_part", id("tgtEdict"), lit(1), lit(0), lit(0), lit(0), call("string_length", id("tgtEdict")))],
                    [if_(
                        bin("==", id("prefix"), lit("Result.Err")),
                        [call("colon_part", id("tgtEdict"), lit(2), lit(0), lit(0), lit(0), call("string_length", id("tgtEdict")))],
                        [if_(
                            bin("==", id("prefix"), lit("Option.Some")),
                            [call("colon_part", id("tgtEdict"), lit(1), lit(0), lit(0), lit(0), call("string_length", id("tgtEdict")))],
                            [lit("")],
                        )],
                    )],
                )),
                let_("et", TStr, if_(bin("!=", id("genEt"), lit("")), [id("genEt")], [call("map_get", acc(id("ctx"), "enumIdxEdict"), id("ikey"), lit("Int"))])),
                let_("wt", TInt, if_(bin("!=", id("genEt"), lit("")), [call("edict_to_wasm", id("genEt"))], [call("map_get", acc(id("ctx"), "enumIdxWasm"), id("ikey"), lit(0x7F))])),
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
        call("bind_pat_fields", id("prefix"), id("tgtEdict"), id("pfields"), bin("+", id("idx"), lit(1)), id("len"), id("tgtLocal"), id("ctx"), id("sNext")),
    ]),
]);

const FN_COMPILE_MATCH_ARMS = fnDef("compile_match_arms", [
    ["arms", TInt], ["idx", TInt], ["len", TInt], ["tgtLocal", TInt], ["tgtWasm", TInt], ["tgtEdict", TStr],
    ["ctx", TModCtx], ["st", TFnState], ["inTail", TBool], ["expEdict", TStr],
], TFnState, [
    if_(bin(">=", id("idx"), id("len")), [updateFnState("st", {
        code: call("bytes_push", call("bytes_new"), lit(0x00)),
        lastWasm: if_(id("inTail"), [acc(id("st"), "fnRetWasm")], [if_(bin("!=", id("expEdict"), lit("")), [call("edict_to_wasm", id("expEdict"))], [lit(0x7F)])]),
        lastEdict: if_(id("inTail"), [acc(id("st"), "fnRetEdict")], [if_(bin("!=", id("expEdict"), lit("")), [id("expEdict")], [lit("Int")])]),
    })], [
        let_("a", TInt, call("json_at", id("arms"), id("idx"))),
        let_("pat", TInt, call("json_field", id("a"), lit("pattern"))),
        let_("pk", TStr, call("json_field_str", id("pat"), lit("kind"))),
        let_("body", TInt, call("json_field", id("a"), lit("body"))),
        let_("blen", TInt, call("json_len", id("body"))),
        if_(
            bin("==", id("pk"), lit("wildcard")),
            [
                let_("sFresh", TFnState, updateFnState("st", { code: call("bytes_new"), lastWasm: lit(0x40), lastEdict: lit("Void") })),
                call("compile_expr_list_exp", id("body"), lit(0), id("blen"), id("ctx"), id("sFresh"), id("inTail"), id("expEdict")),
            ],
            [if_(
                bin("==", id("pk"), lit("binding")),
                [
                    let_("bname", TStr, call("json_field_str", id("pat"), lit("name"))),
                    let_("sFresh", TFnState, updateFnState("st", {
                        code: call("bytes_new"),
                        locals: call("map_set", acc(id("st"), "locals"), id("bname"), id("tgtLocal")),
                        localWasm: call("map_set", acc(id("st"), "localWasm"), id("bname"), id("tgtWasm")),
                        localEdict: call("map_set", acc(id("st"), "localEdict"), id("bname"), id("tgtEdict")),
                        lastWasm: lit(0x40),
                        lastEdict: lit("Void"),
                    })),
                    let_("sBody", TFnState, call("compile_expr_list_exp", id("body"), lit(0), id("blen"), id("ctx"), id("sFresh"), id("inTail"), id("expEdict"))),
                    updateFnState("sBody", {
                        locals: acc(id("st"), "locals"),
                        localWasm: acc(id("st"), "localWasm"),
                        localEdict: acc(id("st"), "localEdict"),
                    }),
                ],
                [
                    let_("condCode", TInt, if_(
                        bin("==", id("pk"), lit("literal_pattern")),
                        [
                            let_("pv", TInt, call("json_field", id("pat"), lit("value"))),
                            let_("pvk", TStr, call("json_kind", id("pv"))),
                            let_("g0", TInt, call("emit_local_get", call("bytes_new"), id("tgtLocal"))),
                            if_(
                                bin("==", id("tgtWasm"), lit(0x7E)),
                                [call("bytes_push", call("encode_i32", call("bytes_push", id("g0"), lit(0x42)), call("json_int", id("pv"))), lit(0x51))],
                                [if_(
                                    bin("==", id("pvk"), lit("string")),
                                    [call("emit_call_op", call("emit_i32_const", id("g0"), call("map_get", acc(id("ctx"), "strOffsets"), call("json_str", id("pv")), lit(0))), acc(id("ctx"), "strEqFnIdx"))],
                                    [if_(
                                        bin("==", id("pvk"), lit("bool")),
                                        [call("bytes_push", call("emit_i32_const", id("g0"), if_(call("json_bool", id("pv")), [lit(1)], [lit(0)])), lit(0x46))],
                                        [call("bytes_push", call("emit_i32_const", id("g0"), call("json_int", id("pv"))), lit(0x46))],
                                    )],
                                )],
                            ),
                        ],
                        [
                            let_("vname", TStr, call("json_field_str", id("pat"), lit("name"))),
                            let_("baseE", TStr, call("colon_part", id("tgtEdict"), lit(0), lit(0), lit(0), lit(0), call("string_length", id("tgtEdict")))),
                            let_("prefix", TStr, bin("+", bin("+", id("baseE"), lit(".")), id("vname"))),
                            let_("tag", TInt, call("map_get", acc(id("ctx"), "enumTag"), id("prefix"), lit(0))),
                            let_("g0", TInt, call("emit_load", call("emit_local_get", call("bytes_new"), id("tgtLocal")), lit(0x7F), lit(0))),
                            call("bytes_push", call("emit_i32_const", id("g0"), id("tag")), lit(0x46)),
                        ],
                    )),
                    let_("sArmBase", TFnState, updateFnState("st", {
                        code: call("bytes_new"),
                        tcoDepth: bin("+", acc(id("st"), "tcoDepth"), lit(1)),
                        lastWasm: lit(0x40),
                        lastEdict: lit("Void"),
                    })),
                    let_("sArmBound", TFnState, if_(
                        bin("==", id("pk"), lit("constructor")),
                        [
                            let_("vname2", TStr, call("json_field_str", id("pat"), lit("name"))),
                            let_("baseE2", TStr, call("colon_part", id("tgtEdict"), lit(0), lit(0), lit(0), lit(0), call("string_length", id("tgtEdict")))),
                            let_("prefix2", TStr, bin("+", bin("+", id("baseE2"), lit(".")), id("vname2"))),
                            let_("pfs", TInt, call("json_field", id("pat"), lit("fields"))),
                            call("bind_pat_fields", id("prefix2"), id("tgtEdict"), id("pfs"), lit(0), call("json_len", id("pfs")), id("tgtLocal"), id("ctx"), id("sArmBase")),
                        ],
                        [id("sArmBase")],
                    )),
                    let_("sArm0", TFnState, call("compile_expr_list_exp", id("body"), lit(0), id("blen"), id("ctx"), id("sArmBound"), id("inTail"), id("expEdict"))),
                    let_("restExp", TStr, if_(bin("!=", id("expEdict"), lit("")), [id("expEdict")], [if_(bin("==", acc(id("sArm0"), "lastWasm"), lit(0x7C)), [lit("Float")], [lit("")])])),
                    let_("sRestBase0", TFnState, updateFnState("st", {
                        code: call("bytes_new"),
                        varTypes: acc(id("sArm0"), "varTypes"),
                        nextLocal: acc(id("sArm0"), "nextLocal"),
                        tcoDepth: bin("+", acc(id("st"), "tcoDepth"), lit(1)),
                        tcoAcquireMap: acc(id("sArm0"), "tcoAcquireMap"),
                        err: acc(id("sArm0"), "err"),
                    })),
                    let_("sRest0", TFnState, call("compile_match_arms", id("arms"), bin("+", id("idx"), lit(1)), id("len"), id("tgtLocal"), id("tgtWasm"), id("tgtEdict"), id("ctx"), id("sRestBase0"), id("inTail"), id("restExp"))),
                    // If a later arm turned out to be Float while this arm compiled as Int (e.g. None => 0, Some(v) => v), recompile this arm and rest with Float expectation!
                    let_("needReArm", TBool, bin("and", bin("==", acc(id("sRest0"), "lastWasm"), lit(0x7C)), bin("==", acc(id("sArm0"), "lastWasm"), lit(0x7F)))),
                    let_("sArm", TFnState, if_(id("needReArm"), [call("compile_expr_list_exp", id("body"), lit(0), id("blen"), id("ctx"), id("sArmBound"), id("inTail"), lit("Float"))], [id("sArm0")])),
                    let_("sRest", TFnState, if_(id("needReArm"), [
                        let_("sRestBaseR", TFnState, updateFnState("st", {
                            code: call("bytes_new"),
                            varTypes: acc(id("sArm"), "varTypes"),
                            nextLocal: acc(id("sArm"), "nextLocal"),
                            tcoDepth: bin("+", acc(id("st"), "tcoDepth"), lit(1)),
                            tcoAcquireMap: acc(id("sArm"), "tcoAcquireMap"),
                            err: acc(id("sArm"), "err"),
                        })),
                        call("compile_match_arms", id("arms"), bin("+", id("idx"), lit(1)), id("len"), id("tgtLocal"), id("tgtWasm"), id("tgtEdict"), id("ctx"), id("sRestBaseR"), id("inTail"), lit("Float")),
                    ], [id("sRest0")])),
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
                        tcoAcquireMap: acc(id("sRest"), "tcoAcquireMap"),
                        lastWasm: id("resW"),
                        lastEdict: id("resE"),
                        err: acc(id("sRest"), "err"),
                    }),
                ],
            )],
        ),
    ]),
]);

// Core Optimizing Expression Compiler (dispatched in frequency order!)
// =============================================================================
// N-ary String Concat Fusion & Tiny Pure Leaf-Helper Inlining Codegen Helpers
// =============================================================================

const FN_EVAL_CONCAT_PARTS = fnDef("eval_concat_parts", [
    ["cl", TConcatList], ["idx", TInt], ["len", TInt], ["ctx", TModCtx], ["ce", TConcatEval],
], TConcatEval, [
    if_(bin("or", bin(">=", id("idx"), id("len")), bin("!=", acc(acc(id("ce"), "st"), "err"), lit(""))), [id("ce")], [
        let_("key", TStr, call("intToString", id("idx"))),
        let_("ceNext", TConcatEval, if_(bin("==", call("map_get", acc(id("cl"), "kinds"), id("key"), lit(1)), lit(0)), [
            let_("s", TStr, call("map_get", acc(id("cl"), "strs"), id("key"), lit(""))),
            let_("slen", TInt, call("bytes_len", call("bytes_from_string", id("s")))),
            recExpr("ConcatEval", {
                st: acc(id("ce"), "st"),
                ptrMap: acc(id("ce"), "ptrMap"),
                lenMap: acc(id("ce"), "lenMap"),
                constLenSum: bin("+", acc(id("ce"), "constLenSum"), id("slen")),
                dynCount: acc(id("ce"), "dynCount"),
            }),
        ], [
            let_("node", TInt, call("map_get", acc(id("cl"), "nodes"), id("key"), lit(-1))),
            let_("s1", TFnState, call("compile_expr_exp", id("node"), id("ctx"), acc(id("ce"), "st"), lit(false), lit("String"))),
            let_("ptrLoc", TInt, acc(id("s1"), "nextLocal")),
            let_("s2", TFnState, call("alloc_local", id("s1"), lit(0x7F))),
            let_("lenLoc", TInt, acc(id("s2"), "nextLocal")),
            let_("s3", TFnState, call("alloc_local", id("s2"), lit(0x7F))),
            let_("c1", TInt, call("emit_local_set", acc(id("s3"), "code"), id("ptrLoc"))),
            let_("c2", TInt, call("emit_local_set", call("emit_load", call("emit_local_get", id("c1"), id("ptrLoc")), lit(0x7F), lit(0)), id("lenLoc"))),
            recExpr("ConcatEval", {
                st: updateFnState("s3", { code: id("c2") }),
                ptrMap: call("map_set", acc(id("ce"), "ptrMap"), id("key"), id("ptrLoc")),
                lenMap: call("map_set", acc(id("ce"), "lenMap"), id("key"), id("lenLoc")),
                constLenSum: acc(id("ce"), "constLenSum"),
                dynCount: bin("+", acc(id("ce"), "dynCount"), lit(1)),
            }),
        ])),
        call("eval_concat_parts", id("cl"), bin("+", id("idx"), lit(1)), id("len"), id("ctx"), id("ceNext")),
    ]),
]);

const FN_EMIT_CONCAT_LEN_SUM = fnDef("emit_concat_len_sum", [
    ["code", TInt], ["cl", TConcatList], ["lenMap", TInt], ["idx", TInt], ["len", TInt], ["hasTerm", TBool],
], TInt, [
    if_(bin(">=", id("idx"), id("len")), [id("code")], [
        let_("key", TStr, call("intToString", id("idx"))),
        if_(bin("==", call("map_get", acc(id("cl"), "kinds"), id("key"), lit(1)), lit(1)), [
            let_("lLoc", TInt, call("map_get", id("lenMap"), id("key"), lit(0))),
            let_("c1", TInt, call("emit_local_get", id("code"), id("lLoc"))),
            let_("c2", TInt, if_(id("hasTerm"), [call("bytes_push", id("c1"), lit(0x6A))], [id("c1")])),
            call("emit_concat_len_sum", id("c2"), id("cl"), id("lenMap"), bin("+", id("idx"), lit(1)), id("len"), lit(true)),
        ], [
            call("emit_concat_len_sum", id("code"), id("cl"), id("lenMap"), bin("+", id("idx"), lit(1)), id("len"), id("hasTerm")),
        ]),
    ]),
]);

const FN_EMIT_CONCAT_COPIES = fnDef("emit_concat_copies", [
    ["code", TInt], ["cl", TConcatList], ["ptrMap", TInt], ["lenMap", TInt], ["dstLoc", TInt], ["idx", TInt], ["len", TInt], ["ctx", TModCtx],
], TInt, [
    if_(bin(">=", id("idx"), id("len")), [id("code")], [
        let_("key", TStr, call("intToString", id("idx"))),
        let_("isLast", TBool, bin("==", bin("+", id("idx"), lit(1)), id("len"))),
        let_("cNext", TInt, if_(bin("==", call("map_get", acc(id("cl"), "kinds"), id("key"), lit(1)), lit(0)), [
            let_("s", TStr, call("map_get", acc(id("cl"), "strs"), id("key"), lit(""))),
            let_("off", TInt, call("map_get", acc(id("ctx"), "strOffsets"), id("s"), lit(0))),
            let_("slen", TInt, call("bytes_len", call("bytes_from_string", id("s")))),
            let_("c1", TInt, pushBytes(call("emit_i32_const", call("emit_i32_const", call("emit_local_get", id("code"), id("dstLoc")), bin("+", id("off"), lit(4))), id("slen")), 0xFC, 0x0A, 0x00, 0x00)),
            if_(id("isLast"), [id("c1")], [
                call("emit_local_set", call("bytes_push", call("emit_i32_const", call("emit_local_get", id("c1"), id("dstLoc")), id("slen")), lit(0x6A)), id("dstLoc")),
            ]),
        ], [
            let_("pLoc", TInt, call("map_get", id("ptrMap"), id("key"), lit(0))),
            let_("lLoc", TInt, call("map_get", id("lenMap"), id("key"), lit(0))),
            let_("cSrc", TInt, call("bytes_push", call("emit_i32_const", call("emit_local_get", call("emit_local_get", id("code"), id("dstLoc")), id("pLoc")), lit(4)), lit(0x6A))),
            let_("c1", TInt, pushBytes(call("emit_local_get", id("cSrc"), id("lLoc")), 0xFC, 0x0A, 0x00, 0x00)),
            if_(id("isLast"), [id("c1")], [
                call("emit_local_set", call("bytes_push", call("emit_local_get", call("emit_local_get", id("c1"), id("dstLoc")), id("lLoc")), lit(0x6A)), id("dstLoc")),
            ]),
        ])),
        call("emit_concat_copies", id("cNext"), id("cl"), id("ptrMap"), id("lenMap"), id("dstLoc"), bin("+", id("idx"), lit(1)), id("len"), id("ctx")),
    ]),
]);

const FN_COMPILE_CONCAT_PART = fnDef("compile_concat_part", [
    ["cl", TConcatList], ["idx", TInt], ["ctx", TModCtx], ["st", TFnState],
], TFnState, [
    let_("key", TStr, call("intToString", id("idx"))),
    if_(bin("==", call("map_get", acc(id("cl"), "kinds"), id("key"), lit(1)), lit(0)), [
        let_("s", TStr, call("map_get", acc(id("cl"), "strs"), id("key"), lit(""))),
        updateFnState("st", {
            code: call("emit_i32_const", acc(id("st"), "code"), call("map_get", acc(id("ctx"), "strOffsets"), id("s"), lit(0))),
            lastWasm: lit(0x7F),
            lastEdict: lit("String"),
        }),
    ], [
        call("compile_expr_exp", call("map_get", acc(id("cl"), "nodes"), id("key"), lit(-1)), id("ctx"), id("st"), lit(false), lit("String")),
    ]),
]);

const FN_COMPILE_CONCAT_CHAIN = fnDef("compile_concat_chain", [
    ["expr", TInt], ["ctx", TModCtx], ["st", TFnState],
], TFnState, [
    let_("cl0", TConcatList, recExpr("ConcatList", { kinds: call("map_new"), strs: call("map_new"), nodes: call("map_new"), count: lit(0) })),
    let_("cl", TConcatList, call("flatten_concat", id("cl0"), id("expr"))),
    let_("cnt", TInt, acc(id("cl"), "count")),
    if_(bin("==", id("cnt"), lit(0)), [
        updateFnState("st", {
            code: call("emit_i32_const", acc(id("st"), "code"), call("map_get", acc(id("ctx"), "strOffsets"), lit(""), lit(0))),
            lastWasm: lit(0x7F),
            lastEdict: lit("String"),
        }),
    ], [if_(bin("==", id("cnt"), lit(1)), [
        call("compile_concat_part", id("cl"), lit(0), id("ctx"), id("st")),
    ], [if_(bin("==", id("cnt"), lit(2)), [
        let_("s0", TFnState, call("compile_concat_part", id("cl"), lit(0), id("ctx"), id("st"))),
        let_("s1", TFnState, call("compile_concat_part", id("cl"), lit(1), id("ctx"), id("s0"))),
        updateFnState("s1", {
            code: call("emit_call_op", acc(id("s1"), "code"), acc(id("ctx"), "strConcatFnIdx")),
            lastWasm: lit(0x7F),
            lastEdict: lit("String"),
        }),
    ], [
        let_("ce0", TConcatEval, recExpr("ConcatEval", {
            st: id("st"),
            ptrMap: call("map_new"),
            lenMap: call("map_new"),
            constLenSum: lit(0),
            dynCount: lit(0),
        })),
        let_("ce", TConcatEval, call("eval_concat_parts", id("cl"), lit(0), id("cnt"), id("ctx"), id("ce0"))),
        let_("sEv", TFnState, acc(id("ce"), "st")),
        if_(bin("!=", acc(id("sEv"), "err"), lit("")), [id("sEv")], [
            let_("totLoc", TInt, acc(id("sEv"), "nextLocal")),
            let_("sA1", TFnState, call("alloc_local", id("sEv"), lit(0x7F))),
            let_("outLoc", TInt, acc(id("sA1"), "nextLocal")),
            let_("sA2", TFnState, call("alloc_local", id("sA1"), lit(0x7F))),
            let_("dstLoc", TInt, acc(id("sA2"), "nextLocal")),
            let_("sA3", TFnState, call("alloc_local", id("sA2"), lit(0x7F))),
            let_("cSum0", TInt, call("emit_concat_len_sum", acc(id("sA3"), "code"), id("cl"), acc(id("ce"), "lenMap"), lit(0), id("cnt"), lit(false))),
            let_("cLen", TInt, acc(id("ce"), "constLenSum")),
            let_("dCnt", TInt, acc(id("ce"), "dynCount")),
            let_("cSum1", TInt, if_(bin(">", id("cLen"), lit(0)), [
                if_(bin(">", id("dCnt"), lit(0)),
                    [call("bytes_push", call("emit_i32_const", id("cSum0"), id("cLen")), lit(0x6A))],
                    [call("emit_i32_const", id("cSum0"), id("cLen"))]),
            ], [if_(bin("==", id("dCnt"), lit(0)), [call("emit_i32_const", id("cSum0"), lit(0))], [id("cSum0")])])),
            let_("cTot", TInt, call("emit_local_set", id("cSum1"), id("totLoc"))),
            let_("cAlloc", TInt, call("emit_local_set", call("emit_call_op", call("bytes_push", call("emit_local_get", call("emit_i32_const", id("cTot"), lit(4)), id("totLoc")), lit(0x6A)), acc(id("ctx"), "allocFnIdx")), id("outLoc"))),
            let_("cHdr", TInt, call("emit_store", call("emit_local_get", call("emit_local_get", id("cAlloc"), id("outLoc")), id("totLoc")), lit(0x7F), lit(0))),
            let_("cDst", TInt, call("emit_local_set", call("bytes_push", call("emit_i32_const", call("emit_local_get", id("cHdr"), id("outLoc")), lit(4)), lit(0x6A)), id("dstLoc"))),
            let_("cCopies", TInt, call("emit_concat_copies", id("cDst"), id("cl"), acc(id("ce"), "ptrMap"), acc(id("ce"), "lenMap"), id("dstLoc"), lit(0), id("cnt"), id("ctx"))),
            updateFnState("sA3", {
                code: call("emit_local_get", id("cCopies"), id("outLoc")),
                lastWasm: lit(0x7F),
                lastEdict: lit("String"),
            }),
        ]),
    ])])]),
]);

// Tiny pure leaf-helper eligibility:
//   - <= 15 AST nodes for general pure leaf helpers (non-recursive, leaf, pure, no lambda/match)
//   - <= 32 AST nodes for strictly pure scalar-only leaf helpers (all params & returnType
//     in Int/Int64/Float/Bool, 0 allocations, only non-allocating scalar builtins)
const FN_LEAF_COLLECT_PARAMS = fnDef("leaf_collect_params", [
    ["ps", TInt], ["idx", TInt], ["len", TInt], ["m", TInt],
], TInt, [
    if_(bin(">=", id("idx"), id("len")), [id("m")], [
        let_("p", TInt, call("json_at", id("ps"), id("idx"))),
        let_("pn", TStr, call("json_field_str", id("p"), lit("name"))),
        if_(bin("or", un("not", call("json_has", id("p"), lit("type"))), bin("or", bin("==", id("pn"), lit("")), call("map_has", id("m"), id("pn")))), [lit(-1)], [
            call("leaf_collect_params", id("ps"), bin("+", id("idx"), lit(1)), id("len"), call("map_set", id("m"), id("pn"), lit(1))),
        ]),
    ]),
]);

const FN_LEAF_PARAMS_ALL_SCALAR = fnDef("leaf_params_all_scalar", [
    ["ps", TInt], ["idx", TInt], ["len", TInt], ["recFieldEdict", TInt],
], TBool, [
    if_(bin(">=", id("idx"), id("len")), [lit(true)], [
        let_("p", TInt, call("json_at", id("ps"), id("idx"))),
        if_(un("not", call("json_has", id("p"), lit("type"))), [lit(false)], [
            let_("et", TStr, call("type_to_edict", call("json_field", id("p"), lit("type")), id("recFieldEdict"))),
            if_(un("not", call("is_pure_scalar_edict", id("et"))), [lit(false)], [
                call("leaf_params_all_scalar", id("ps"), bin("+", id("idx"), lit(1)), id("len"), id("recFieldEdict")),
            ]),
        ]),
    ]),
]);

const FN_IS_NON_ALLOC_SCALAR_BUILTIN = fnDef("is_non_alloc_scalar_builtin", [["fnm", TStr]], TBool, [
    match_(
        id("fnm"),
        arm(litPat("bit_and"), lit(true)),
        arm(litPat("bit_or"), lit(true)),
        arm(litPat("bit_xor"), lit(true)),
        arm(litPat("bit_shl"), lit(true)),
        arm(litPat("bit_shr"), lit(true)),
        arm(litPat("bit_ushr"), lit(true)),
        arm(litPat("bit_not"), lit(true)),
        arm(litPat("intToFloat"), lit(true)),
        arm(litPat("floatToInt"), lit(true)),
        arm(litPat("intToInt64"), lit(true)),
        arm(litPat("int64ToInt"), lit(true)),
        arm(litPat("int64ToFloat"), lit(true)),
        arm(litPat("floatToInt64"), lit(true)),
        arm(litPat("abs"), lit(true)),
        arm(litPat("min"), lit(true)),
        arm(litPat("max"), lit(true)),
        arm(litPat("floor"), lit(true)),
        arm(litPat("ceil"), lit(true)),
        arm(litPat("round"), lit(true)),
        arm(litPat("sqrt"), lit(true)),
        arm(litPat("pow"), lit(true)),
        arm(litPat("float_abs"), lit(true)),
        arm(litPat("float_min"), lit(true)),
        arm(litPat("float_max"), lit(true)),
        arm(litPat("float_floor"), lit(true)),
        arm(litPat("float_ceil"), lit(true)),
        arm(litPat("float_round"), lit(true)),
        arm(litPat("float_sqrt"), lit(true)),
        arm(litPat("float_pow"), lit(true)),
        arm(litPat("float_exp"), lit(true)),
        arm(litPat("float_log"), lit(true)),
        arm(litPat("float_sin"), lit(true)),
        arm(litPat("float_cos"), lit(true)),
        arm(litPat("float_tan"), lit(true)),
        arm(litPat("float_atan2"), lit(true)),
        arm(litPat("float_is_nan"), lit(true)),
        arm(litPat("float_is_finite"), lit(true)),
        arm(litPat("int64_abs"), lit(true)),
        arm(litPat("int64_min"), lit(true)),
        arm(litPat("int64_max"), lit(true)),
        arm(wildPat(), lit(false)),
    ),
]);

const FN_LEAF_COUNT_LIST = fnDef("leaf_count_list", [
    ["arr", TInt], ["idx", TInt], ["len", TInt], ["cnt", TInt], ["defNames", TInt], ["extImps", TInt], ["locals", TInt], ["bmeta", TInt], ["maxNodes", TInt], ["scalarOnly", TBool],
], TInt, [
    if_(bin("or", bin("<", id("cnt"), lit(0)), bin(">=", id("idx"), id("len"))), [id("cnt")], [
        let_("c1", TInt, call("leaf_count_expr", call("json_at", id("arr"), id("idx")), id("cnt"), id("defNames"), id("extImps"), id("locals"), id("bmeta"), id("maxNodes"), id("scalarOnly"))),
        call("leaf_count_list", id("arr"), bin("+", id("idx"), lit(1)), id("len"), id("c1"), id("defNames"), id("extImps"), id("locals"), id("bmeta"), id("maxNodes"), id("scalarOnly")),
    ]),
]);

const FN_LEAF_COUNT_BODY = fnDef("leaf_count_body", [
    ["arr", TInt], ["idx", TInt], ["len", TInt], ["cnt", TInt], ["defNames", TInt], ["extImps", TInt], ["locals", TInt], ["bmeta", TInt], ["maxNodes", TInt], ["scalarOnly", TBool],
], TInt, [
    if_(bin("or", bin("<", id("cnt"), lit(0)), bin(">=", id("idx"), id("len"))), [id("cnt")], [
        let_("e", TInt, call("json_at", id("arr"), id("idx"))),
        let_("c1", TInt, call("leaf_count_expr", id("e"), id("cnt"), id("defNames"), id("extImps"), id("locals"), id("bmeta"), id("maxNodes"), id("scalarOnly"))),
        let_("nextLocals", TInt, if_(bin("==", call("json_field_str", id("e"), lit("kind")), lit("let")), [
            call("map_set", id("locals"), call("json_field_str", id("e"), lit("name")), lit(1)),
        ], [id("locals")])),
        call("leaf_count_body", id("arr"), bin("+", id("idx"), lit(1)), id("len"), id("c1"), id("defNames"), id("extImps"), id("nextLocals"), id("bmeta"), id("maxNodes"), id("scalarOnly")),
    ]),
]);

const FN_LEAF_COUNT_FIELDS = fnDef("leaf_count_fields", [
    ["arr", TInt], ["idx", TInt], ["len", TInt], ["cnt", TInt], ["defNames", TInt], ["extImps", TInt], ["locals", TInt], ["bmeta", TInt], ["maxNodes", TInt], ["scalarOnly", TBool],
], TInt, [
    if_(bin("or", bin("<", id("cnt"), lit(0)), bin(">=", id("idx"), id("len"))), [id("cnt")], [
        let_("fi", TInt, call("json_at", id("arr"), id("idx"))),
        let_("c1", TInt, call("leaf_count_expr", call("json_field", id("fi"), lit("value")), id("cnt"), id("defNames"), id("extImps"), id("locals"), id("bmeta"), id("maxNodes"), id("scalarOnly"))),
        call("leaf_count_fields", id("arr"), bin("+", id("idx"), lit(1)), id("len"), id("c1"), id("defNames"), id("extImps"), id("locals"), id("bmeta"), id("maxNodes"), id("scalarOnly")),
    ]),
]);

const FN_LEAF_COUNT_EXPR = fnDef("leaf_count_expr", [
    ["expr", TInt], ["cnt", TInt], ["defNames", TInt], ["extImps", TInt], ["locals", TInt], ["bmeta", TInt], ["maxNodes", TInt], ["scalarOnly", TBool],
], TInt, [
    if_(bin("or", bin("<", id("cnt"), lit(0)), bin("or", bin("<", id("expr"), lit(0)), bin(">=", id("cnt"), id("maxNodes")))), [lit(-1)], [
        let_("c1", TInt, bin("+", id("cnt"), lit(1))),
        let_("k", TStr, call("json_field_str", id("expr"), lit("kind"))),
        match_(
            id("k"),
            arm(litPat("literal"), if_(bin("and", id("scalarOnly"), bin("==", call("json_kind", call("json_field", id("expr"), lit("value"))), lit("string"))), [lit(-1)], [id("c1")])),
            arm(litPat("ident"), id("c1")),
            arm(litPat("binop"), blk(
                let_("c2", TInt, call("leaf_count_expr", call("json_field", id("expr"), lit("left")), id("c1"), id("defNames"), id("extImps"), id("locals"), id("bmeta"), id("maxNodes"), id("scalarOnly"))),
                call("leaf_count_expr", call("json_field", id("expr"), lit("right")), id("c2"), id("defNames"), id("extImps"), id("locals"), id("bmeta"), id("maxNodes"), id("scalarOnly")),
            )),
            arm(litPat("unop"), call("leaf_count_expr", call("json_field", id("expr"), lit("operand")), id("c1"), id("defNames"), id("extImps"), id("locals"), id("bmeta"), id("maxNodes"), id("scalarOnly"))),
            arm(litPat("let"), call("leaf_count_expr", call("json_field", id("expr"), lit("value")), id("c1"), id("defNames"), id("extImps"), id("locals"), id("bmeta"), id("maxNodes"), id("scalarOnly"))),
            arm(litPat("access"), if_(id("scalarOnly"), [lit(-1)], [call("leaf_count_expr", call("json_field", id("expr"), lit("target")), id("c1"), id("defNames"), id("extImps"), id("locals"), id("bmeta"), id("maxNodes"), id("scalarOnly"))])),
            arm(litPat("block"), blk(
                let_("bd", TInt, call("json_field", id("expr"), lit("body"))),
                call("leaf_count_body", id("bd"), lit(0), call("json_len", id("bd")), id("c1"), id("defNames"), id("extImps"), id("locals"), id("bmeta"), id("maxNodes"), id("scalarOnly")),
            )),
            arm(litPat("if"), blk(
                let_("c2", TInt, call("leaf_count_expr", call("json_field", id("expr"), lit("condition")), id("c1"), id("defNames"), id("extImps"), id("locals"), id("bmeta"), id("maxNodes"), id("scalarOnly"))),
                let_("th", TInt, call("json_field", id("expr"), lit("then"))),
                let_("c3", TInt, call("leaf_count_body", id("th"), lit(0), call("json_len", id("th")), id("c2"), id("defNames"), id("extImps"), id("locals"), id("bmeta"), id("maxNodes"), id("scalarOnly"))),
                if_(call("json_has", id("expr"), lit("else")), [
                    let_("el", TInt, call("json_field", id("expr"), lit("else"))),
                    call("leaf_count_body", id("el"), lit(0), call("json_len", id("el")), id("c3"), id("defNames"), id("extImps"), id("locals"), id("bmeta"), id("maxNodes"), id("scalarOnly")),
                ], [id("c3")]),
            )),
            arm(litPat("call"), blk(
                let_("fnN", TInt, call("json_field", id("expr"), lit("fn"))),
                if_(bin("!=", call("json_field_str", id("fnN"), lit("kind")), lit("ident")), [lit(-1)], [
                    let_("fnm", TStr, call("json_field_str", id("fnN"), lit("name"))),
                    if_(bin("or", bin("==", id("fnm"), lit("exit")), bin("or", call("map_has", id("locals"), id("fnm")), bin("or", call("map_has", id("defNames"), id("fnm")), call("map_has", id("extImps"), id("fnm"))))), [lit(-1)], [
                        let_("bs", TBuiltinSig, call("builtin_sig", id("bmeta"), id("fnm"))),
                        if_(bin("or", un("not", acc(id("bs"), "found")), bin("or", acc(id("bs"), "isIo"), bin("and", id("scalarOnly"), un("not", call("is_non_alloc_scalar_builtin", id("fnm")))))), [lit(-1)], [
                            let_("c2", TInt, bin("+", id("c1"), lit(1))),
                            if_(bin(">", id("c2"), id("maxNodes")), [lit(-1)], [
                                let_("args", TInt, call("json_field", id("expr"), lit("args"))),
                                call("leaf_count_list", id("args"), lit(0), call("json_len", id("args")), id("c2"), id("defNames"), id("extImps"), id("locals"), id("bmeta"), id("maxNodes"), id("scalarOnly")),
                            ]),
                        ]),
                    ]),
                ]),
            )),
            arm(litPat("array"), if_(id("scalarOnly"), [lit(-1)], [blk(
                let_("els", TInt, call("json_field", id("expr"), lit("elements"))),
                call("leaf_count_list", id("els"), lit(0), call("json_len", id("els")), id("c1"), id("defNames"), id("extImps"), id("locals"), id("bmeta"), id("maxNodes"), id("scalarOnly")),
            )])),
            arm(litPat("tuple_expr"), if_(id("scalarOnly"), [lit(-1)], [blk(
                let_("els", TInt, call("json_field", id("expr"), lit("elements"))),
                call("leaf_count_list", id("els"), lit(0), call("json_len", id("els")), id("c1"), id("defNames"), id("extImps"), id("locals"), id("bmeta"), id("maxNodes"), id("scalarOnly")),
            )])),
            arm(litPat("record_expr"), if_(id("scalarOnly"), [lit(-1)], [blk(
                let_("fs", TInt, call("json_field", id("expr"), lit("fields"))),
                call("leaf_count_fields", id("fs"), lit(0), call("json_len", id("fs")), id("c1"), id("defNames"), id("extImps"), id("locals"), id("bmeta"), id("maxNodes"), id("scalarOnly")),
            )])),
            arm(litPat("enum_constructor"), if_(id("scalarOnly"), [lit(-1)], [blk(
                let_("fs", TInt, call("json_field", id("expr"), lit("fields"))),
                call("leaf_count_fields", id("fs"), lit(0), call("json_len", id("fs")), id("c1"), id("defNames"), id("extImps"), id("locals"), id("bmeta"), id("maxNodes"), id("scalarOnly")),
            )])),
            arm(litPat("string_interp"), if_(id("scalarOnly"), [lit(-1)], [blk(
                let_("ps", TInt, call("json_field", id("expr"), lit("parts"))),
                call("leaf_count_list", id("ps"), lit(0), call("json_len", id("ps")), id("c1"), id("defNames"), id("extImps"), id("locals"), id("bmeta"), id("maxNodes"), id("scalarOnly")),
            )])),
            arm(wildPat(), lit(-1)),
        ),
    ]),
]);

const FN_COLLECT_LEAF_DEFS = fnDef("collect_leaf_defs", [
    ["m", TInt], ["defMap", TInt], ["idx", TInt], ["len", TInt], ["ctx", TModCtx], ["defNames", TInt], ["firstClassFns", TInt], ["extImps", TInt], ["bmeta", TInt],
], TInt, [
    if_(bin(">=", id("idx"), id("len")), [id("m")], [
        let_("d", TInt, call("map_get", id("defMap"), call("intToString", id("idx")), lit(-1))),
        let_("mNext", TInt, if_(bin("==", call("json_field_str", id("d"), lit("kind")), lit("fn")), [
            let_("fname", TStr, call("json_field_str", id("d"), lit("name"))),
            if_(bin("and",
                bin("!=", id("fname"), lit("__edict_regex_precompile_static")),
                bin("and",
                    call("map_has", acc(id("ctx"), "fnIdx"), id("fname")),
                    bin("and",
                        bin("==", call("map_get", acc(id("ctx"), "fnIsUser"), id("fname"), lit(0)), lit(1)),
                        un("not", call("map_has", id("firstClassFns"), id("fname"))),
                    ),
                ),
            ), [
                let_("effs", TInt, call("json_field", id("d"), lit("effects"))),
                let_("retW", TInt, call("map_get", acc(id("ctx"), "fnRetWasm"), id("fname"), lit(0x40))),
                let_("retE", TStr, call("map_get", acc(id("ctx"), "fnRetEdict"), id("fname"), lit(""))),
                let_("ps", TInt, call("json_field", id("d"), lit("params"))),
                let_("plen", TInt, call("json_len", id("ps"))),
                let_("bd", TInt, call("json_field", id("d"), lit("body"))),
                let_("blen", TInt, call("json_len", id("bd"))),
                if_(bin("and",
                    call("is_pure_effects", id("effs"), lit(0), call("json_len", id("effs"))),
                    bin("and", bin("!=", id("retW"), lit(0x40)), bin("and", bin("<=", id("plen"), lit(6)), bin(">", id("blen"), lit(0)))),
                ), [
                    let_("pMap", TInt, call("leaf_collect_params", id("ps"), lit(0), id("plen"), call("map_new"))),
                    if_(bin(">=", id("pMap"), lit(0)), [
                        let_("isScalarSig", TBool, bin("and",
                            call("is_pure_scalar_edict", id("retE")),
                            call("leaf_params_all_scalar", id("ps"), lit(0), id("plen"), acc(id("ctx"), "recFieldEdict")),
                        )),
                        let_("okScalar", TBool, if_(id("isScalarSig"), [
                            bin(">", call("leaf_count_body", id("bd"), lit(0), id("blen"), lit(0), id("defNames"), id("extImps"), id("pMap"), id("bmeta"), lit(32), lit(true)), lit(0)),
                        ], [lit(false)])),
                        let_("okLeaf", TBool, if_(id("okScalar"), [lit(true)], [
                            bin(">", call("leaf_count_body", id("bd"), lit(0), id("blen"), lit(0), id("defNames"), id("extImps"), id("pMap"), id("bmeta"), lit(15), lit(false)), lit(0)),
                        ])),
                        if_(id("okLeaf"), [call("map_set", id("m"), id("fname"), id("d"))], [id("m")]),
                    ], [id("m")]),
                ], [id("m")]),
            ], [id("m")]),
        ], [id("m")])),
        call("collect_leaf_defs", id("mNext"), id("defMap"), bin("+", id("idx"), lit(1)), id("len"), id("ctx"), id("defNames"), id("firstClassFns"), id("extImps"), id("bmeta")),
    ]),
]);

const FN_BIND_INLINE_ARGS = fnDef("bind_inline_args", [
    ["args", TInt], ["ps", TInt], ["idx", TInt], ["len", TInt], ["ctx", TModCtx], ["ib", TInlineBind],
], TInlineBind, [
    if_(bin("or", bin(">=", id("idx"), id("len")), bin("!=", acc(acc(id("ib"), "st"), "err"), lit(""))), [id("ib")], [
        let_("a", TInt, call("json_at", id("args"), id("idx"))),
        let_("p", TInt, call("json_at", id("ps"), id("idx"))),
        let_("pname", TStr, call("json_field_str", id("p"), lit("name"))),
        let_("pt", TInt, call("json_field", id("p"), lit("type"))),
        let_("pwt", TInt, call("type_to_wasm", id("pt"), acc(id("ctx"), "recFieldEdict"))),
        let_("pet", TStr, call("type_to_edict", id("pt"), acc(id("ctx"), "recFieldEdict"))),
        let_("stCur", TFnState, acc(id("ib"), "st")),
        let_("ak", TStr, call("json_field_str", id("a"), lit("kind"))),
        let_("aName", TStr, if_(bin("==", id("ak"), lit("ident")), [call("json_field_str", id("a"), lit("name"))], [lit("")])),
        let_("reuseLoc", TBool, bin("and",
            bin("==", id("ak"), lit("ident")),
            bin("and",
                call("map_has", acc(id("stCur"), "locals"), id("aName")),
                bin("==", call("map_get", acc(id("stCur"), "localWasm"), id("aName"), lit(0)), id("pwt")),
            ),
        )),
        let_("ibNext", TInlineBind, if_(id("reuseLoc"), [
            let_("cLoc", TInt, call("map_get", acc(id("stCur"), "locals"), id("aName"), lit(0))),
            let_("cEd", TStr, call("map_get", acc(id("stCur"), "localEdict"), id("aName"), lit("Int"))),
            let_("bEd", TStr, if_(bin("!=", id("pet"), lit("")), [id("pet")], [id("cEd")])),
            recExpr("InlineBind", {
                st: id("stCur"),
                locals: call("map_set", acc(id("ib"), "locals"), id("pname"), id("cLoc")),
                localWasm: call("map_set", acc(id("ib"), "localWasm"), id("pname"), id("pwt")),
                localEdict: call("map_set", acc(id("ib"), "localEdict"), id("pname"), id("bEd")),
            }),
        ], [
            let_("argExp", TStr, if_(bin("!=", id("pet"), lit("")), [id("pet")], [if_(bin("==", id("pwt"), lit(0x7C)), [lit("Float")], [lit("")])])),
            let_("s1", TFnState, call("compile_expr_exp", id("a"), id("ctx"), id("stCur"), lit(false), id("argExp"))),
            let_("c1", TInt, if_(bin("and", bin("==", id("pwt"), lit(0x7C)), bin("==", acc(id("s1"), "lastWasm"), lit(0x7F))), [call("bytes_push", acc(id("s1"), "code"), lit(0xB7))], [acc(id("s1"), "code")])),
            let_("lIdx", TInt, acc(id("s1"), "nextLocal")),
            let_("s2", TFnState, call("alloc_local", updateFnState("s1", { code: id("c1") }), id("pwt"))),
            let_("c2", TInt, call("emit_local_set", acc(id("s2"), "code"), id("lIdx"))),
            let_("bEd", TStr, if_(bin("!=", id("pet"), lit("")), [id("pet")], [acc(id("s1"), "lastEdict")])),
            recExpr("InlineBind", {
                st: updateFnState("s2", { code: id("c2") }),
                locals: call("map_set", acc(id("ib"), "locals"), id("pname"), id("lIdx")),
                localWasm: call("map_set", acc(id("ib"), "localWasm"), id("pname"), id("pwt")),
                localEdict: call("map_set", acc(id("ib"), "localEdict"), id("pname"), id("bEd")),
            }),
        ])),
        call("bind_inline_args", id("args"), id("ps"), bin("+", id("idx"), lit(1)), id("len"), id("ctx"), id("ibNext")),
    ]),
]);

const FN_COMPILE_INLINE_LEAF = fnDef("compile_inline_leaf", [
    ["fname", TStr], ["args", TInt], ["alen", TInt], ["ctx", TModCtx], ["st", TFnState],
], TFnState, [
    let_("d", TInt, call("map_get", acc(id("ctx"), "leafDefs"), id("fname"), lit(-1))),
    let_("ps", TInt, call("json_field", id("d"), lit("params"))),
    let_("bd", TInt, call("json_field", id("d"), lit("body"))),
    let_("retW", TInt, call("map_get", acc(id("ctx"), "fnRetWasm"), id("fname"), lit(0x7F))),
    let_("retE", TStr, call("map_get", acc(id("ctx"), "fnRetEdict"), id("fname"), lit("Int"))),
    let_("ib0", TInlineBind, recExpr("InlineBind", {
        st: id("st"),
        locals: call("map_new"),
        localWasm: call("map_new"),
        localEdict: call("map_new"),
    })),
    let_("ibDone", TInlineBind, call("bind_inline_args", id("args"), id("ps"), lit(0), id("alen"), id("ctx"), id("ib0"))),
    let_("stA", TFnState, acc(id("ibDone"), "st")),
    if_(bin("!=", acc(id("stA"), "err"), lit("")), [id("stA")], [
        let_("stCallee", TFnState, rawUpdateFnState("stA", {
            locals: acc(id("ibDone"), "locals"),
            localWasm: acc(id("ibDone"), "localWasm"),
            localEdict: acc(id("ibDone"), "localEdict"),
            localFnRetW: call("map_new"),
            localFnRetE: call("map_new"),
            fnRetWasm: id("retW"),
            fnRetEdict: id("retE"),
            tcoFnName: lit(""),
            tcoParamCount: lit(0),
            tcoTempBase: lit(0),
            tcoOwnedBase: lit(0),
            tcoCowMap: call("map_new"),
            tcoParamNames: call("map_new"),
            tcoCowLetSlot: call("map_new"),
            tcoCowLetSrc: call("map_new"),
            tcoCowCallVar: call("map_new"),
            tcoDepth: lit(0),
            tcoAcquireSlot: lit(-1),
        })),
        let_("sBody", TFnState, call("compile_expr_list_exp", id("bd"), lit(0), call("json_len", id("bd")), id("ctx"), id("stCallee"), lit(false), id("retE"))),
        let_("cOut", TInt, if_(bin("and", bin("==", id("retW"), lit(0x7C)), bin("==", acc(id("sBody"), "lastWasm"), lit(0x7F))), [call("bytes_push", acc(id("sBody"), "code"), lit(0xB7))], [acc(id("sBody"), "code")])),
        let_("wOut", TInt, if_(bin("==", id("retW"), lit(0x7C)), [lit(0x7C)], [acc(id("sBody"), "lastWasm")])),
        rawUpdateFnState("st", {
            code: id("cOut"),
            varTypes: acc(id("sBody"), "varTypes"),
            nextLocal: acc(id("sBody"), "nextLocal"),
            lastWasm: id("wOut"),
            lastEdict: id("retE"),
            tcoAcquireMap: acc(id("sBody"), "tcoAcquireMap"),
            err: acc(id("sBody"), "err"),
        }),
    ]),
]);

const FN_COMPILE_EXPR = fnDef("compile_expr", [
    ["expr", TInt], ["ctx", TModCtx], ["st", TFnState], ["inTail", TBool],
], TFnState, [
    call("compile_expr_exp", id("expr"), id("ctx"), id("st"), id("inTail"), lit("")),
]);

const FN_COMPILE_EXPR_EXP = fnDef("compile_expr_exp", [
    ["expr", TInt], ["ctx", TModCtx], ["st", TFnState], ["inTail", TBool], ["expEdict", TStr],
], TFnState, [
    if_(
        bin("or", bin("<", id("expr"), lit(0)), bin("!=", acc(id("st"), "err"), lit(""))),
        [id("st")],
        [
            let_("k", TStr, call("json_field_str", id("expr"), lit("kind"))),
            match_(
                id("k"),
                // ── ident (most frequent!) ────────────────────────────
                arm(litPat("ident"), blk(
                    let_("name", TStr, call("json_field_str", id("expr"), lit("name"))),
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
                            [if_(
                                call("map_has", acc(id("ctx"), "fnTableIdx"), id("name")),
                                [
                                    // Function-as-value: allocate closure pair [tableIdx, 0]
                                    let_("tIdx", TInt, call("map_get", acc(id("ctx"), "fnTableIdx"), id("name"), lit(0))),
                                    let_("clLocal", TInt, acc(id("st"), "nextLocal")),
                                    let_("sA", TFnState, call("alloc_local", id("st"), lit(0x7F))),
                                    let_("c1", TInt, call("emit_local_set", call("emit_call_op", call("emit_i32_const", acc(id("sA"), "code"), lit(8)), acc(id("ctx"), "allocFnIdx")), id("clLocal"))),
                                    let_("c2", TInt, call("emit_store", call("emit_i32_const", call("emit_local_get", id("c1"), id("clLocal")), id("tIdx")), lit(0x7F), lit(0))),
                                    let_("c3", TInt, call("emit_store", call("emit_i32_const", call("emit_local_get", id("c2"), id("clLocal")), lit(0)), lit(0x7F), lit(4))),
                                    updateFnState("sA", { code: call("emit_local_get", id("c3"), id("clLocal")), lastWasm: lit(0x7F), lastEdict: lit("__fn") }),
                                ],
                                [updateFnState("st", { err: call("make_undef_err", id("name"), id("ctx")) })],
                            )],
                        )],
                    ),
                )),

                // ── literal ───────────────────────────────────────────
                arm(litPat("literal"), blk(
                    let_("v", TInt, call("json_field", id("expr"), lit("value"))),
                    let_("vk", TStr, call("json_kind", id("v"))),
                    let_("tf", TInt, call("json_field", id("expr"), lit("type"))),
                    let_("hintW", TInt, if_(bin(">=", id("tf"), lit(0)), [call("type_to_wasm", id("tf"), acc(id("ctx"), "recFieldEdict"))], [lit(0x7F)])),
                    if_(bin("==", id("hintW"), lit(0x7E)), [
                        let_("i64Str", TStr, if_(bin("==", id("vk"), lit("string")), [call("json_str", id("v"))], [call("floatToString", call("json_float", id("v")))])),
                        updateFnState("st", {
                            code: call("bytes_concat", call("bytes_push", acc(id("st"), "code"), lit(0x42)), call("bytes_from_i64_leb", id("i64Str"))),
                            lastWasm: lit(0x7E), lastEdict: lit("Int64"),
                        }),
                    ], [
                    match_(
                        id("vk"),
                        arm(litPat("number"), blk(
                            if_(bin("or", bin("==", id("hintW"), lit(0x7C)), bin("or", un("not", call("json_is_int", id("v"))), bin("and", bin("<", id("tf"), lit(0)), bin("==", id("expEdict"), lit("Float"))))), [updateFnState("st", {
                                code: call("bytes_concat", call("bytes_push", acc(id("st"), "code"), lit(0x44)), call("bytes_from_f64_le", call("json_float", id("v")))),
                                lastWasm: lit(0x7C), lastEdict: lit("Float"),
                            })], [updateFnState("st", {
                                code: call("emit_i32_const", acc(id("st"), "code"), call("json_int", id("v"))),
                                lastWasm: lit(0x7F), lastEdict: lit("Int"),
                            })]),
                        )),
                        arm(litPat("string"), updateFnState("st", {
                            code: call("emit_i32_const", acc(id("st"), "code"), call("map_get", acc(id("ctx"), "strOffsets"), call("json_str", id("v")), lit(0))),
                            lastWasm: lit(0x7F), lastEdict: lit("String"),
                        })),
                        arm(litPat("bool"), updateFnState("st", {
                            code: call("emit_i32_const", acc(id("st"), "code"), if_(call("json_bool", id("v")), [lit(1)], [lit(0)])),
                            lastWasm: lit(0x7F), lastEdict: lit("Bool"),
                        })),
                        arm(wildPat(), updateFnState("st", {
                            code: call("emit_i32_const", acc(id("st"), "code"), lit(0)),
                            lastWasm: lit(0x7F), lastEdict: lit("Int"),
                        })),
                    ),
                    ]),
                )),

                // ── call (direct user, builtin, external import, OR indirect closure!) ──
                arm(litPat("call"), blk(
                    let_("fnode", TInt, call("json_field", id("expr"), lit("fn"))),
                    let_("fkind", TStr, call("json_field_str", id("fnode"), lit("kind"))),
                    let_("fname", TStr, call("json_field_str", id("fnode"), lit("name"))),
                    let_("args", TInt, call("json_field", id("expr"), lit("args"))),
                    let_("alen", TInt, call("json_len", id("args"))),
                    let_("nfaFn", TStr, if_(bin("==", id("fkind"), lit("ident")), [call("regex_nfa_name", id("fname"))], [lit("")])),
                    let_("patIdx", TInt, if_(bin("!=", id("nfaFn"), lit("")), [if_(bin("==", id("fname"), lit("regexReplace")), [lit(1)], [lit(0)])], [lit(-1)])),
                    let_("patNode", TInt, if_(bin("and", bin(">=", id("patIdx"), lit(0)), bin("<", id("patIdx"), id("alen"))), [call("json_at", id("args"), id("patIdx"))], [lit(-1)])),
                    let_("isStaticRegex", TBool, bin("and",
                        bin(">=", id("patNode"), lit(0)),
                        bin("and",
                            un("not", call("map_has", acc(id("st"), "locals"), id("fname"))),
                            bin("and",
                                bin("==", call("map_get", acc(id("ctx"), "fnIsUser"), id("fname"), lit(0)), lit(0)),
                                bin("and",
                                    call("map_has", acc(id("ctx"), "fnIdx"), id("nfaFn")),
                                    bin("and",
                                        bin("==", call("json_field_str", id("patNode"), lit("kind")), lit("literal")),
                                        bin("==", call("json_kind", call("json_field", id("patNode"), lit("value"))), lit("string")),
                                    ),
                                ),
                            ),
                        ),
                    )),
                    if_(
                        id("isStaticRegex"),
                        [
                            let_("pat", TStr, call("json_field_str", id("patNode"), lit("value"))),
                            let_("nfaOff", TInt, call("map_get", acc(id("ctx"), "strOffsets"), bin("+", lit("\0nfa:"), id("pat")), lit(0))),
                            let_("sSrArgs", TFnState, call("compile_static_regex_args", id("args"), lit(0), id("alen"), id("patIdx"), id("nfaOff"), id("ctx"), id("st"))),
                            let_("nfaIdx", TInt, call("map_get", acc(id("ctx"), "fnIdx"), id("nfaFn"), lit(0))),
                            let_("nfaRetE", TStr, call("map_get", acc(id("ctx"), "fnRetEdict"), id("nfaFn"), lit("Int"))),
                            updateFnState("sSrArgs", {
                                code: call("emit_call_op", acc(id("sSrArgs"), "code"), id("nfaIdx")),
                                lastWasm: lit(0x7F),
                                lastEdict: id("nfaRetE"),
                            }),
                        ],
                        [
                    let_("isProvenSafeRead", TBool, bin("and",
                        bin(">=", acc(id("ctx"), "provenSafe"), lit(0)),
                        bin("and",
                            bin("==", id("fkind"), lit("ident")),
                            bin("and",
                                bin("==", id("alen"), lit(2)),
                                bin("and",
                                    un("not", call("map_has", acc(id("st"), "locals"), id("fname"))),
                                    bin("and",
                                        call("is_proven_safe_op", id("fname")),
                                        call("json_has", acc(id("ctx"), "provenSafe"), call("json_field_str", id("expr"), lit("id"))),
                                    ),
                                ),
                            ),
                        ),
                    )),
                    if_(
                        id("isProvenSafeRead"),
                        [call("compile_proven_safe_read", id("fname"), id("args"), id("ctx"), id("st"), id("expEdict"))],
                        [
                    let_("isUnshadowedBuiltin", TBool, bin("and",
                        bin("==", id("fkind"), lit("ident")),
                        bin("and",
                            un("not", call("map_has", acc(id("st"), "locals"), id("fname"))),
                            bin("==", call("map_get", acc(id("ctx"), "fnIsUser"), id("fname"), lit(0)), lit(0)),
                        ),
                    )),
                    let_("inTcoFn", TBool, bin("!=", acc(id("st"), "tcoFnName"), lit(""))),
                    if_(bin("and", id("isUnshadowedBuiltin"), bin("and", un("not", acc(id("ctx"), "strConcatShadowed")), bin("and", bin("==", id("fname"), lit("string_concat")), bin("==", id("alen"), lit(2))))), [
                        call("compile_concat_chain", id("expr"), id("ctx"), id("st")),
                    ], [if_(bin("and", id("isUnshadowedBuiltin"), bin("and", bin("==", id("fname"), lit("intToFloat")), bin("==", id("alen"), lit(1)))), [
                        let_("sItf", TFnState, call("compile_expr", call("json_at", id("args"), lit(0)), id("ctx"), id("st"), lit(false))),
                        updateFnState("sItf", { code: call("bytes_push", acc(id("sItf"), "code"), lit(0xB7)), lastWasm: lit(0x7C), lastEdict: lit("Float") }),
                    ], [if_(bin("and", id("isUnshadowedBuiltin"), bin("and", bin("==", id("fname"), lit("sqrt")), bin("==", id("alen"), lit(1)))), [
                        let_("sSq", TFnState, call("compile_expr_exp", call("json_at", id("args"), lit(0)), id("ctx"), id("st"), lit(false), lit("Float"))),
                        let_("cSq0", TInt, if_(bin("==", acc(id("sSq"), "lastWasm"), lit(0x7F)), [call("bytes_push", acc(id("sSq"), "code"), lit(0xB7))], [acc(id("sSq"), "code")])),
                        updateFnState("sSq", { code: call("bytes_push", id("cSq0"), lit(0x9F)), lastWasm: lit(0x7C), lastEdict: lit("Float") }),
                    ], [if_(bin("and", id("isUnshadowedBuiltin"), bin("and", bin("==", id("fname"), lit("array_length")), bin("==", id("alen"), lit(1)))), [
                        let_("sAl", TFnState, call("compile_expr", call("json_at", id("args"), lit(0)), id("ctx"), id("st"), lit(false))),
                        updateFnState("sAl", { code: call("emit_load", acc(id("sAl"), "code"), lit(0x7F), lit(0)), lastWasm: lit(0x7F), lastEdict: lit("Int") }),
                    ], [if_(bin("and", id("isUnshadowedBuiltin"), bin("and", bin("==", id("fname"), lit("string_byte_length")), bin("==", id("alen"), lit(1)))), [
                        let_("sSbl", TFnState, call("compile_expr", call("json_at", id("args"), lit(0)), id("ctx"), id("st"), lit(false))),
                        updateFnState("sSbl", { code: call("emit_load", acc(id("sSbl"), "code"), lit(0x7F), lit(0)), lastWasm: lit(0x7F), lastEdict: lit("Int") }),
                    ], [if_(bin("and", id("isUnshadowedBuiltin"), bin("and", id("inTcoFn"), bin("and", bin("==", id("fname"), lit("floatToInt")), bin("==", id("alen"), lit(1))))), [
                        call("compile_inline_float_to_int", call("json_at", id("args"), lit(0)), id("ctx"), id("st")),
                    ], [if_(bin("and", id("isUnshadowedBuiltin"), bin("and", id("inTcoFn"), bin("and", bin("==", id("fname"), lit("array_get")), bin("==", id("alen"), lit(2))))), [
                        call("compile_inline_array_get", id("args"), id("ctx"), id("st"), id("expEdict")),
                    ], [
                    let_("isFloatPowCall", TBool, bin("and",
                        bin("==", id("fkind"), lit("ident")),
                        bin("and",
                            bin("==", id("fname"), lit("float_pow")),
                            bin("and",
                                bin("==", id("alen"), lit(2)),
                                un("not", call("map_has", acc(id("st"), "locals"), lit("float_pow"))),
                            ),
                        ),
                    )),
                    let_("fpA0", TInt, if_(id("isFloatPowCall"), [call("json_at", id("args"), lit(0))], [lit(-1)])),
                    let_("fpA1", TInt, if_(id("isFloatPowCall"), [call("json_at", id("args"), lit(1))], [lit(-1)])),
                    let_("fpV0", TInt, if_(bin("and", id("isFloatPowCall"), bin("==", call("json_field_str", id("fpA0"), lit("kind")), lit("literal"))), [call("json_field", id("fpA0"), lit("value"))], [lit(-1)])),
                    let_("fpV1", TInt, if_(bin("and", id("isFloatPowCall"), bin("==", call("json_field_str", id("fpA1"), lit("kind")), lit("literal"))), [call("json_field", id("fpA1"), lit("value"))], [lit(-1)])),
                    let_("fpHasB0", TBool, bin("and", bin(">=", id("fpV0"), lit(0)), bin("==", call("json_kind", id("fpV0")), lit("number")))),
                    let_("fpHasB1", TBool, bin("and", bin(">=", id("fpV1"), lit(0)), bin("==", call("json_kind", id("fpV1")), lit("number")))),
                    let_("fpBase", TFloat, if_(id("fpHasB0"), [call("json_float", id("fpV0"))], [lit(0.0)])),
                    let_("fpExpLit", TFloat, if_(id("fpHasB1"), [call("json_float", id("fpV1"))], [lit(0.0)])),
                    let_("fpFinB0", TBool, bin("and", id("fpHasB0"), bin("==", bin("-", id("fpBase"), id("fpBase")), lit(0.0)))),
                    let_("fpFinB1", TBool, bin("and", id("fpHasB1"), bin("==", bin("-", id("fpExpLit"), id("fpExpLit")), lit(0.0)))),
                    let_("fpFoldVal", TFloat, if_(bin("and", id("fpFinB0"), id("fpFinB1")), [call("float_pow", id("fpBase"), id("fpExpLit"))], [lit(0.0)])),
                    let_("isBothLitFloatPow", TBool, bin("and", bin("and", id("fpFinB0"), id("fpFinB1")), bin("==", bin("-", id("fpFoldVal"), id("fpFoldVal")), lit(0.0)))),
                    let_("isConstPosBasePow", TBool, bin("and", id("fpFinB0"), bin(">", id("fpBase"), lit(0.0)))),
                    if_(
                        id("isBothLitFloatPow"),
                        [
                            let_("cFpLit", TInt, call("bytes_concat", call("bytes_push", acc(id("st"), "code"), lit(0x44)), call("bytes_from_f64_le", id("fpFoldVal")))),
                            updateFnState("st", { code: id("cFpLit"), lastWasm: lit(0x7C), lastEdict: lit("Float") }),
                        ],
                        [if_(
                            id("isConstPosBasePow"),
                            [
                                let_("cFpLn", TInt, call("bytes_concat", call("bytes_push", acc(id("st"), "code"), lit(0x44)), call("bytes_from_f64_le", call("float_log", id("fpBase"))))),
                                let_("sFpArg", TFnState, call("compile_expr", id("fpA1"), id("ctx"), updateFnState("st", { code: id("cFpLn") }), lit(false))),
                                let_("cFpArg", TInt, if_(
                                    bin("==", acc(id("sFpArg"), "lastWasm"), lit(0x7F)),
                                    [call("bytes_push", acc(id("sFpArg"), "code"), lit(0xB7))],
                                    [acc(id("sFpArg"), "code")],
                                )),
                                let_("cFpMul", TInt, call("bytes_push", id("cFpArg"), lit(0xA2))),
                                let_("cFpCall", TInt, call("emit_call_op", id("cFpMul"), call("map_get", acc(id("ctx"), "fnIdx"), lit("float_exp"), lit(0)))),
                                updateFnState("sFpArg", { code: id("cFpCall"), lastWasm: lit(0x7C), lastEdict: lit("Float") }),
                            ],
                            [
                    let_("isDirect", TBool, bin("and",
                        bin("==", id("fkind"), lit("ident")),
                        bin("and",
                            un("not", call("map_has", acc(id("st"), "locals"), id("fname"))),
                            call("map_has", acc(id("ctx"), "fnIdx"), id("fname")),
                        ),
                    )),
                    if_(
                        id("isDirect"),
                        [
                            let_("pstr", TStr, call("map_get", acc(id("ctx"), "fnParams"), id("fname"), lit(""))),
                            let_("retW", TInt, call("map_get", acc(id("ctx"), "fnRetWasm"), id("fname"), lit(0x7F))),
                            let_("retE", TStr, call("map_get", acc(id("ctx"), "fnRetEdict"), id("fname"), lit("Int"))),
                            let_("isUser", TBool, bin("==", call("map_get", acc(id("ctx"), "fnIsUser"), id("fname"), lit(0)), lit(1))),
                            if_(
                                bin("and", id("inTail"), bin("and", bin("==", id("fname"), acc(id("st"), "tcoFnName")), bin("==", id("alen"), acc(id("st"), "tcoParamCount")))),
                                [
                                    let_("sT0", TFnState, call("emit_tco_acquires", id("expr"), id("args"), lit(0), id("alen"), id("ctx"), id("st"))),
                                    let_("sT1", TFnState, call("compile_tco_args", id("expr"), id("args"), lit(0), id("alen"), id("pstr"), id("ctx"), id("sT0"))),
                                    let_("cT1", TInt, call("copy_tco_temps", acc(id("sT1"), "code"), id("expr"), id("args"), lit(0), id("alen"), acc(id("sT1"), "tcoTempBase"), id("ctx"), id("sT1"))),
                                    let_("cT2", TInt, call("encode_u32", call("bytes_push", id("cT1"), lit(0x0C)), acc(id("sT1"), "tcoDepth"))),
                                    updateFnState("sT1", { code: id("cT2"), lastWasm: id("retW"), lastEdict: id("retE") }),
                                ],
                                [
                                    // Tiny pure leaf-helper inlining (direct user call, non-recursive, <= 15 AST nodes)
                                    if_(bin("and",
                                        id("isUser"),
                                        bin("and",
                                            bin("!=", id("fname"), acc(id("st"), "tcoFnName")),
                                            bin("and",
                                                call("map_has", acc(id("ctx"), "leafDefs"), id("fname")),
                                                bin("==", id("alen"), call("json_len", call("json_field", call("map_get", acc(id("ctx"), "leafDefs"), id("fname"), lit(-1)), lit("params")))),
                                            ),
                                        ),
                                    ), [
                                        call("compile_inline_leaf", id("fname"), id("args"), id("alen"), id("ctx"), id("st")),
                                    ], [
                                    // Inline 32-bit bitwise builtins as single WASM instructions (zero host call)
                                    let_("bitOp", TInt, match_(
                                        id("fname"),
                                        arm(litPat("bit_and"), lit(0x71)),
                                        arm(litPat("bit_or"), lit(0x72)),
                                        arm(litPat("bit_xor"), lit(0x73)),
                                        arm(litPat("bit_shl"), lit(0x74)),
                                        arm(litPat("bit_shr"), lit(0x75)),
                                        arm(litPat("bit_ushr"), lit(0x76)),
                                        arm(litPat("bit_not"), lit(-2)),
                                        arm(wildPat(), lit(0)),
                                    )),
                                    if_(bin("!=", id("bitOp"), lit(0)), [
                                        let_("sBArgs", TFnState, call("compile_call_args", id("args"), lit(0), id("alen"), id("pstr"), lit(false), lit(""), id("ctx"), id("st"))),
                                        let_("cBit", TInt, if_(
                                            bin("==", id("bitOp"), lit(-2)),
                                            [pushBytes(acc(id("sBArgs"), "code"), 0x41, 0x7F, 0x73)],
                                            [call("bytes_push", acc(id("sBArgs"), "code"), id("bitOp"))],
                                        )),
                                        updateFnState("sBArgs", { code: id("cBit"), lastWasm: lit(0x7F), lastEdict: lit("Int") }),
                                    ], [
                                        if_(bin("and", bin("==", id("fname"), lit("toString")), bin("==", id("alen"), lit(1))), [
                                            let_("sTs", TFnState, call("compile_expr", call("json_at", id("args"), lit(0)), id("ctx"), id("st"), lit(false))),
                                            let_("cTs", TInt, if_(
                                                bin("==", acc(id("sTs"), "lastEdict"), lit("String")),
                                                [acc(id("sTs"), "code")],
                                                [if_(
                                                    bin("==", acc(id("sTs"), "lastWasm"), lit(0x7C)),
                                                    [call("emit_call_op", acc(id("sTs"), "code"), acc(id("ctx"), "floatToStrFnIdx"))],
                                                    [if_(
                                                        bin("==", acc(id("sTs"), "lastWasm"), lit(0x7E)),
                                                        [call("emit_call_op", acc(id("sTs"), "code"), acc(id("ctx"), "int64ToStrFnIdx"))],
                                                        [if_(
                                                            bin("==", acc(id("sTs"), "lastEdict"), lit("Bool")),
                                                            [call("emit_call_op", acc(id("sTs"), "code"), acc(id("ctx"), "boolToStrFnIdx"))],
                                                            [call("emit_call_op", acc(id("sTs"), "code"), acc(id("ctx"), "intToStrFnIdx"))],
                                                        )],
                                                    )],
                                                )],
                                            )),
                                            updateFnState("sTs", { code: id("cTs"), lastWasm: lit(0x7F), lastEdict: lit("String") }),
                                        ], [
                                        // Polymorphic array builtin dispatch (64-bit Float/Int64 arrays + element type propagation!)
                                        let_("isArrOp", TBool, bin("and", bin(">=", id("alen"), lit(1)), bin("or",
                                            bin("or", bin("==", id("fname"), lit("array_get")), bin("or", bin("==", id("fname"), lit("array_push")), bin("or", bin("==", id("fname"), lit("array_set")), bin("or", bin("==", id("fname"), lit("array_pop")), bin("==", id("fname"), lit("array_concat")))))),
                                            bin("or", bin("==", id("fname"), lit("array_slice")), bin("or", bin("==", id("fname"), lit("array_reverse")), bin("or", bin("==", id("fname"), lit("array_contains")), bin("or", bin("==", id("fname"), lit("array_sort")), bin("or", bin("==", id("fname"), lit("array_sortBy")), bin("==", id("fname"), lit("array_filter"))))))),
                                        ))),
                                        let_("arrEd0", TStr, if_(id("isArrOp"), [call("infer_expr_edict", call("json_at", id("args"), lit(0)), id("ctx"), id("st"))], [lit("")])),
                                        let_("arrEd", TStr, if_(un("not", id("isArrOp")), [lit("")], [
                                            if_(bin("and", bin("==", id("arrEd0"), lit("Array")), bin("and", bin("==", id("fname"), lit("array_push")), bin(">=", id("alen"), lit(2)))), [
                                                bin("+", lit("Array:"), call("infer_expr_edict", call("json_at", id("args"), lit(1)), id("ctx"), id("st"))),
                                            ], [if_(bin("and", bin("==", id("arrEd0"), lit("Array")), bin("and", bin("==", id("fname"), lit("array_concat")), bin(">=", id("alen"), lit(2)))), [
                                                call("infer_expr_edict", call("json_at", id("args"), lit(1)), id("ctx"), id("st")),
                                            ], [if_(bin("and", bin("==", id("arrEd0"), lit("Array")), call("string_startsWith", id("expEdict"), lit("Array:"))), [
                                                id("expEdict"),
                                            ], [id("arrEd0")])])]),
                                        ])),
                                        let_("arrElem", TStr, if_(id("isArrOp"), [call("arr_elem_edict", id("arrEd"))], [lit("")])),
                                        let_("dispCand", TStr, if_(id("isArrOp"), [call("resolve_arr_dispatch", id("fname"), id("arrElem"))], [id("fname")])),
                                        let_("callName", TStr, if_(call("map_has", acc(id("ctx"), "fnIdx"), id("dispCand")), [id("dispCand")], [id("fname")])),
                                        let_("callPstr", TStr, call("map_get", acc(id("ctx"), "fnParams"), id("callName"), id("pstr"))),
                                        let_("outRetE", TStr, if_(id("isArrOp"), [
                                            if_(bin("==", id("fname"), lit("array_get")), [
                                                if_(bin("!=", id("arrElem"), lit("")), [id("arrElem")], [id("retE")]),
                                            ], [if_(bin("==", id("fname"), lit("array_contains")), [lit("Bool")], [
                                                if_(call("string_startsWith", id("arrEd"), lit("Array:")), [id("arrEd")], [id("retE")]),
                                            ])]),
                                        ], [id("retE")])),
                                        let_("outRetW", TInt, if_(bin("and", id("isArrOp"), bin("==", id("fname"), lit("array_get"))), [call("edict_to_wasm", id("outRetE"))], [id("retW")])),
                                        // Prepend __env = 0 for user functions (not builtins/imports/HOFs)
                                        let_("sPrep", TFnState, if_(id("isUser"), [updateFnState("st", { code: call("emit_i32_const", acc(id("st"), "code"), lit(0)) })], [id("st")])),
                                        let_("isPr", TBool, bin("or", bin("==", id("fname"), lit("print")), bin("==", id("fname"), lit("println")))),
                                        let_("sArgs", TFnState, call("compile_call_args", id("args"), lit(0), id("alen"), id("callPstr"), id("isPr"), if_(id("isUser"), [id("fname")], [lit("")]), id("ctx"), id("sPrep"))),
                                        let_("fIdx", TInt, call("map_get", acc(id("ctx"), "fnIdx"), id("callName"), lit(0))),
                                        updateFnState("sArgs", {
                                            code: call("emit_call_op", acc(id("sArgs"), "code"), id("fIdx")),
                                            lastWasm: id("outRetW"),
                                            lastEdict: id("outRetE"),
                                        }),
                                        ]),
                                    ]),
                                    ]),
                                ],
                            ),
                        ],
                        [
                            // Indirect call through closure pair [tableIdx, envPtr] (or error if unknown ident)
                            if_(bin("and", bin("==", id("fkind"), lit("ident")), un("not", call("map_has", acc(id("st"), "locals"), id("fname")))),
                                [updateFnState("st", { err: call("make_undef_err", id("fname"), id("ctx")) })],
                                [
                                    let_("sFn", TFnState, call("compile_expr", id("fnode"), id("ctx"), id("st"), lit(false))),
                                    let_("clIdx", TInt, acc(id("sFn"), "nextLocal")),
                                    let_("sA", TFnState, call("alloc_local", id("sFn"), lit(0x7F))),
                                    let_("cSet", TInt, call("emit_local_set", acc(id("sA"), "code"), id("clIdx"))),
                                    // Push __env = i32.load(clIdx, 4)
                                    let_("cEnv", TInt, call("emit_load", call("emit_local_get", id("cSet"), id("clIdx")), lit(0x7F), lit(4))),
                                    let_("indPstr", TStr, bin("+", lit("i"), call("repeat_i", id("alen"), lit("")))),
                                    let_("sArgs", TFnState, call("compile_call_args", id("args"), lit(0), id("alen"), call("repeat_i", id("alen"), lit("")), lit(false), lit(""), id("ctx"), updateFnState("sA", { code: id("cEnv") }))),
                                    // Push tableIdx = i32.load(clIdx, 0)
                                    let_("cTbl", TInt, call("emit_load", call("emit_local_get", acc(id("sArgs"), "code"), id("clIdx")), lit(0x7F), lit(0))),
                                    let_("iRetW", TInt, if_(bin("==", id("fkind"), lit("ident")), [call("map_get", acc(id("st"), "localFnRetW"), id("fname"), lit(0x7F))], [lit(0x7F)])),
                                    let_("iRetE", TStr, if_(bin("==", id("fkind"), lit("ident")), [call("map_get", acc(id("st"), "localFnRetE"), id("fname"), lit("Int"))], [lit("Int")])),
                                    let_("tIdx", TInt, call("type_pool_get", acc(id("ctx"), "typeSigMap"), id("indPstr"), id("iRetW"))),
                                    let_("cCall", TInt, call("bytes_push", call("encode_u32", call("bytes_push", id("cTbl"), lit(0x11)), id("tIdx")), lit(0x00))),
                                    updateFnState("sArgs", { code: id("cCall"), lastWasm: id("iRetW"), lastEdict: id("iRetE") }),
                                ]),
                        ],
                    ),
                            ],
                        )],
                    ),
                    ])])])])])])]),
                        ],
                    ),
                        ],
                    ),
                )),

                // ── let ───────────────────────────────────────────────
                arm(litPat("let"), blk(
                    let_("lname", TStr, call("json_field_str", id("expr"), lit("name"))),
                    let_("hasAnn", TBool, call("json_has", id("expr"), lit("type"))),
                    let_("tNode", TInt, if_(id("hasAnn"), [call("json_field", id("expr"), lit("type"))], [lit(-1)])),
                    let_("annE", TStr, if_(id("hasAnn"), [call("type_to_edict", id("tNode"), acc(id("ctx"), "recFieldEdict"))], [lit("")])),
                    let_("letKey", TStr, call("intToString", id("expr"))),
                    let_("isCowLet", TBool, bin("and", bin(">", call("map_size", acc(id("st"), "tcoCowLetSlot")), lit(0)), call("map_has", acc(id("st"), "tcoCowLetSlot"), id("letKey")))),
                    let_("sVal", TFnState, if_(id("isCowLet"), [
                        let_("cowSlot", TInt, call("map_get", acc(id("st"), "tcoCowLetSlot"), id("letKey"), lit(0))),
                        let_("cowPname", TStr, call("map_get", acc(id("st"), "tcoParamNames"), call("intToString", id("cowSlot")), lit(""))),
                        let_("cowSrc", TStr, call("map_get", acc(id("st"), "tcoCowLetSrc"), id("letKey"), id("cowPname"))),
                        let_("cowOwnLoc", TInt, bin("+", acc(id("st"), "tcoOwnedBase"), id("cowSlot"))),
                        let_("cowPEd", TStr, call("map_get", acc(id("st"), "localEdict"), id("cowPname"), lit(""))),
                        call("compile_cow_slot_expr", call("json_field", id("expr"), lit("value")), id("cowSrc"), id("cowOwnLoc"), id("cowPEd"), id("ctx"), id("st")),
                    ], [
                        call("compile_expr_exp", call("json_field", id("expr"), lit("value")), id("ctx"), id("st"), lit(false), id("annE")),
                    ])),
                    let_("wt", TInt, if_(id("hasAnn"), [call("type_to_wasm", id("tNode"), acc(id("ctx"), "recFieldEdict"))], [acc(id("sVal"), "lastWasm")])),
                    let_("et0", TStr, if_(id("hasAnn"), [id("annE")], [acc(id("sVal"), "lastEdict")])),
                    let_("et", TStr, if_(
                        bin("or",
                            bin("and", bin("==", id("et0"), lit("Result")), call("string_startsWith", acc(id("sVal"), "lastEdict"), lit("Result:"))),
                            bin("or",
                                bin("and", bin("==", id("et0"), lit("Option")), call("string_startsWith", acc(id("sVal"), "lastEdict"), lit("Option:"))),
                                bin("and", bin("==", id("et0"), lit("Array")), call("string_startsWith", acc(id("sVal"), "lastEdict"), lit("Array:"))),
                            ),
                        ),
                        [acc(id("sVal"), "lastEdict")],
                        [id("et0")],
                    )),
                    let_("isFnT", TBool, bin("and", id("hasAnn"), bin("==", call("json_field_str", id("tNode"), lit("kind")), lit("fn_type")))),
                    let_("fnRW", TInt, if_(id("isFnT"), [call("type_to_wasm", call("json_field", id("tNode"), lit("returnType")), acc(id("ctx"), "recFieldEdict"))], [lit(0x7F)])),
                    let_("fnRE", TStr, if_(id("isFnT"), [call("type_to_edict", call("json_field", id("tNode"), lit("returnType")), acc(id("ctx"), "recFieldEdict"))], [lit("Int")])),
                    let_("lIdx", TInt, acc(id("sVal"), "nextLocal")),
                    let_("sA", TFnState, call("alloc_local", id("sVal"), id("wt"))),
                    updateFnState("sA", {
                        code: call("emit_local_set", acc(id("sA"), "code"), id("lIdx")),
                        locals: call("map_set", acc(id("sA"), "locals"), id("lname"), id("lIdx")),
                        localWasm: call("map_set", acc(id("sA"), "localWasm"), id("lname"), id("wt")),
                        localEdict: call("map_set", acc(id("sA"), "localEdict"), id("lname"), id("et")),
                        localFnRetW: if_(id("isFnT"), [call("map_set", acc(id("sA"), "localFnRetW"), id("lname"), id("fnRW"))], [acc(id("sA"), "localFnRetW")]),
                        localFnRetE: if_(id("isFnT"), [call("map_set", acc(id("sA"), "localFnRetE"), id("lname"), id("fnRE"))], [acc(id("sA"), "localFnRetE")]),
                        lastWasm: lit(0x40),
                        lastEdict: id("et"),
                    }),
                )),

                // ── binop (with constant folding, algebraic identities, strength reduction, Int64, Float, String!) ──
                arm(litPat("binop"), blk(
                    let_("op", TStr, call("json_field_str", id("expr"), lit("op"))),
                    let_("lNode", TInt, call("json_field", id("expr"), lit("left"))),
                    let_("rNode", TInt, call("json_field", id("expr"), lit("right"))),
                    let_("lIsInt", TBool, call("is_int_lit", id("lNode"))),
                    let_("rIsInt", TBool, call("is_int_lit", id("rNode"))),
                    if_(
                        bin("and", bin("!=", id("expEdict"), lit("Float")), bin("and", id("lIsInt"), id("rIsInt"))),
                        [
                            // Constant folding on Int literals!
                            let_("lv", TInt, call("json_int", call("json_field", id("lNode"), lit("value")))),
                            let_("rv", TInt, call("json_int", call("json_field", id("rNode"), lit("value")))),
                            match_(
                                id("op"),
                                arm(litPat("+"), updateFnState("st", { code: call("emit_i32_const", acc(id("st"), "code"), bin("+", id("lv"), id("rv"))), lastWasm: lit(0x7F), lastEdict: lit("Int") })),
                                arm(litPat("-"), updateFnState("st", { code: call("emit_i32_const", acc(id("st"), "code"), bin("-", id("lv"), id("rv"))), lastWasm: lit(0x7F), lastEdict: lit("Int") })),
                                arm(litPat("*"), updateFnState("st", { code: call("emit_i32_const", acc(id("st"), "code"), bin("*", id("lv"), id("rv"))), lastWasm: lit(0x7F), lastEdict: lit("Int") })),
                                arm(litPat("=="), updateFnState("st", { code: call("emit_i32_const", acc(id("st"), "code"), if_(bin("==", id("lv"), id("rv")), [lit(1)], [lit(0)])), lastWasm: lit(0x7F), lastEdict: lit("Bool") })),
                                arm(litPat("!="), updateFnState("st", { code: call("emit_i32_const", acc(id("st"), "code"), if_(bin("!=", id("lv"), id("rv")), [lit(1)], [lit(0)])), lastWasm: lit(0x7F), lastEdict: lit("Bool") })),
                                arm(litPat("<"), updateFnState("st", { code: call("emit_i32_const", acc(id("st"), "code"), if_(bin("<", id("lv"), id("rv")), [lit(1)], [lit(0)])), lastWasm: lit(0x7F), lastEdict: lit("Bool") })),
                                arm(litPat(">"), updateFnState("st", { code: call("emit_i32_const", acc(id("st"), "code"), if_(bin(">", id("lv"), id("rv")), [lit(1)], [lit(0)])), lastWasm: lit(0x7F), lastEdict: lit("Bool") })),
                                arm(litPat("<="), updateFnState("st", { code: call("emit_i32_const", acc(id("st"), "code"), if_(bin("<=", id("lv"), id("rv")), [lit(1)], [lit(0)])), lastWasm: lit(0x7F), lastEdict: lit("Bool") })),
                                arm(litPat(">="), updateFnState("st", { code: call("emit_i32_const", acc(id("st"), "code"), if_(bin(">=", id("lv"), id("rv")), [lit(1)], [lit(0)])), lastWasm: lit(0x7F), lastEdict: lit("Bool") })),
                                arm(wildPat(), blk(
                                    // Fallback (e.g. / or % where rv might be 0)
                                    let_("sL0", TFnState, call("compile_expr", id("lNode"), id("ctx"), id("st"), lit(false))),
                                    let_("sR0", TFnState, call("compile_expr", id("rNode"), id("ctx"), id("sL0"), lit(false))),
                                    let_("opByte", TInt, if_(bin("==", id("op"), lit("/")), [lit(0x6D)], [lit(0x6F)])),
                                    updateFnState("sR0", { code: call("bytes_push", acc(id("sR0"), "code"), id("opByte")), lastWasm: lit(0x7F), lastEdict: lit("Int") }),
                                )),
                            ),
                        ],
                        [
                            // Infer operand types for whole-number Float literal coercion & guard Int-only opts!
                            let_("lEd", TStr, call("infer_expr_edict", id("lNode"), id("ctx"), id("st"))),
                            let_("rEd", TStr, call("infer_expr_edict", id("rNode"), id("ctx"), id("st"))),
                            let_("isStrConcatPlus", TBool, bin("and",
                                bin("==", id("op"), lit("+")),
                                bin("and",
                                    un("not", acc(id("ctx"), "strConcatShadowed")),
                                    bin("and",
                                        un("not", call("map_has", acc(id("st"), "locals"), lit("string_concat"))),
                                        bin("or", bin("==", id("lEd"), lit("String")), bin("==", id("rEd"), lit("String"))),
                                    ),
                                ),
                            )),
                            if_(id("isStrConcatPlus"), [
                                call("compile_concat_chain", id("expr"), id("ctx"), id("st")),
                            ], [if_(bin("==", id("op"), lit("and")), [
                                // Short-circuit boolean `a and b`: a; if (result i32) { b } else { i32.const 0 }
                                let_("sAndL", TFnState, call("compile_expr", id("lNode"), id("ctx"), id("st"), lit(false))),
                                let_("cAndIf", TInt, pushBytes(acc(id("sAndL"), "code"), 0x04, 0x7F)),
                                let_("sAndR", TFnState, call("compile_expr", id("rNode"), id("ctx"), updateFnState("sAndL", {
                                    code: id("cAndIf"),
                                    tcoDepth: bin("+", acc(id("sAndL"), "tcoDepth"), lit(1)),
                                }), lit(false))),
                                let_("cAndEnd", TInt, pushBytes(acc(id("sAndR"), "code"), 0x05, 0x41, 0x00, 0x0B)),
                                updateFnState("sAndR", {
                                    code: id("cAndEnd"),
                                    tcoDepth: acc(id("sAndL"), "tcoDepth"),
                                    lastWasm: lit(0x7F),
                                    lastEdict: lit("Bool"),
                                }),
                            ], [if_(bin("==", id("op"), lit("or")), [
                                // Short-circuit boolean `a or b`: a; if (result i32) { i32.const 1 } else { b }
                                let_("sOrL", TFnState, call("compile_expr", id("lNode"), id("ctx"), id("st"), lit(false))),
                                let_("cOrIf", TInt, pushBytes(acc(id("sOrL"), "code"), 0x04, 0x7F, 0x41, 0x01, 0x05)),
                                let_("sOrR", TFnState, call("compile_expr", id("rNode"), id("ctx"), updateFnState("sOrL", {
                                    code: id("cOrIf"),
                                    tcoDepth: bin("+", acc(id("sOrL"), "tcoDepth"), lit(1)),
                                }), lit(false))),
                                let_("cOrEnd", TInt, call("bytes_push", acc(id("sOrR"), "code"), lit(0x0B))),
                                updateFnState("sOrR", {
                                    code: id("cOrEnd"),
                                    tcoDepth: acc(id("sOrL"), "tcoDepth"),
                                    lastWasm: lit(0x7F),
                                    lastEdict: lit("Bool"),
                                }),
                            ], [
                            let_("isLogOp", TBool, bin("or", bin("==", id("op"), lit("and")), bin("or", bin("==", id("op"), lit("or")), bin("==", id("op"), lit("implies"))))),
                            let_("isFloatBin", TBool, bin("and", un("not", id("isLogOp")), bin("or", bin("==", id("expEdict"), lit("Float")), bin("or", bin("==", id("lEd"), lit("Float")), bin("==", id("rEd"), lit("Float")))))),
                            let_("isFusedExp", TBool, bin("and",
                                bin("==", id("op"), lit("*")),
                                bin("and",
                                    call("map_has", acc(id("ctx"), "fnIdx"), lit("float_exp")),
                                    bin("and",
                                        call("is_exp_factor", id("lNode"), acc(id("st"), "locals"), acc(id("ctx"), "fnIsUser")),
                                        call("is_exp_factor", id("rNode"), acc(id("st"), "locals"), acc(id("ctx"), "fnIsUser")),
                                    ),
                                ),
                            )),
                            if_(
                                id("isFusedExp"),
                                [
                                    let_("sFusedSum", TFnState, call("compile_exp_sum", id("expr"), id("ctx"), id("st"))),
                                    let_("cFusedCall", TInt, call("emit_call_op", acc(id("sFusedSum"), "code"), call("map_get", acc(id("ctx"), "fnIdx"), lit("float_exp"), lit(0)))),
                                    updateFnState("sFusedSum", { code: id("cFusedCall"), lastWasm: lit(0x7C), lastEdict: lit("Float") }),
                                ],
                                [
                            let_("canIntOpt", TBool, bin("and", id("rIsInt"), bin("and", un("not", id("isFloatBin")), bin("!=", id("lEd"), lit("Int64"))))),
                            // Algebraic identities & strength reduction when right operand is an Int literal (Int-only!)
                            let_("rvOpt", TInt, if_(id("rIsInt"), [call("json_int", call("json_field", id("rNode"), lit("value")))], [lit(-999999)])),
                            if_(
                                bin("and", id("canIntOpt"), bin("or",
                                    bin("and", bin("or", bin("==", id("op"), lit("+")), bin("==", id("op"), lit("-"))), bin("==", id("rvOpt"), lit(0))),
                                    bin("and", bin("or", bin("==", id("op"), lit("*")), bin("==", id("op"), lit("/"))), bin("==", id("rvOpt"), lit(1))),
                                )),
                                [call("compile_expr", id("lNode"), id("ctx"), id("st"), lit(false))],
                                [if_(
                                    bin("and", id("canIntOpt"), bin("and", bin("==", id("op"), lit("*")), bin("or", bin("==", id("rvOpt"), lit(2)), bin("or", bin("==", id("rvOpt"), lit(4)), bin("==", id("rvOpt"), lit(8)))))),
                                    [
                                        // Strength reduction: x * {2,4,8} -> i32.shl(x, {1,2,3})
                                        let_("sLsh", TFnState, call("compile_expr", id("lNode"), id("ctx"), id("st"), lit(false))),
                                        let_("shAmt", TInt, if_(bin("==", id("rvOpt"), lit(2)), [lit(1)], [if_(bin("==", id("rvOpt"), lit(4)), [lit(2)], [lit(3)])])),
                                        if_(bin("==", acc(id("sLsh"), "lastWasm"), lit(0x7F)),
                                            [updateFnState("sLsh", { code: call("bytes_push", call("emit_i32_const", acc(id("sLsh"), "code"), id("shAmt")), lit(0x74)), lastWasm: lit(0x7F), lastEdict: lit("Int") })],
                                            [if_(bin("==", acc(id("sLsh"), "lastWasm"), lit(0x7C)), [
                                                let_("sRshF", TFnState, call("compile_expr_exp", id("rNode"), id("ctx"), id("sLsh"), lit(false), lit("Float"))),
                                                updateFnState("sRshF", { code: call("bytes_push", acc(id("sRshF"), "code"), lit(0xA2)), lastWasm: lit(0x7C), lastEdict: lit("Float") }),
                                            ], [
                                                let_("sRsh", TFnState, call("compile_expr", id("rNode"), id("ctx"), id("sLsh"), lit(false))),
                                                updateFnState("sRsh", { code: call("bytes_push", acc(id("sRsh"), "code"), lit(0x7E)), lastWasm: lit(0x7E), lastEdict: lit("Int64") }),
                                            ])]),
                                    ],
                                    [
                                        let_("sL", TFnState, call("compile_expr_exp", id("lNode"), id("ctx"), id("st"), lit(false), if_(id("isFloatBin"), [lit("Float")], [lit("")]))),
                                        let_("lW", TInt, acc(id("sL"), "lastWasm")),
                                        let_("sR", TFnState, call("compile_expr_exp", id("rNode"), id("ctx"), id("sL"), lit(false), if_(bin("or", id("isFloatBin"), bin("==", id("lW"), lit(0x7C))), [lit("Float")], [lit("")]))),
                                        if_(
                                            bin("or", bin("==", acc(id("sL"), "lastEdict"), lit("String")), bin("==", acc(id("sR"), "lastEdict"), lit("String"))),
                                            [
                                                let_("strCmpIdx", TInt, call("map_get", acc(id("ctx"), "fnIdx"), lit("__string_cmp"), lit(0))),
                                                match_(
                                                    id("op"),
                                                    arm(litPat("+"), updateFnState("sR", { code: call("emit_call_op", acc(id("sR"), "code"), acc(id("ctx"), "strConcatFnIdx")), lastWasm: lit(0x7F), lastEdict: lit("String") })),
                                                    arm(litPat("=="), updateFnState("sR", { code: call("emit_call_op", acc(id("sR"), "code"), acc(id("ctx"), "strEqFnIdx")), lastWasm: lit(0x7F), lastEdict: lit("Bool") })),
                                                    arm(litPat("!="), updateFnState("sR", { code: call("bytes_push", call("emit_call_op", acc(id("sR"), "code"), acc(id("ctx"), "strEqFnIdx")), lit(0x45)), lastWasm: lit(0x7F), lastEdict: lit("Bool") })),
                                                    arm(litPat("<"), updateFnState("sR", { code: call("bytes_push", call("emit_i32_const", call("emit_call_op", acc(id("sR"), "code"), id("strCmpIdx")), lit(0)), lit(0x48)), lastWasm: lit(0x7F), lastEdict: lit("Bool") })),
                                                    arm(litPat(">"), updateFnState("sR", { code: call("bytes_push", call("emit_i32_const", call("emit_call_op", acc(id("sR"), "code"), id("strCmpIdx")), lit(0)), lit(0x4A)), lastWasm: lit(0x7F), lastEdict: lit("Bool") })),
                                                    arm(litPat("<="), updateFnState("sR", { code: call("bytes_push", call("emit_i32_const", call("emit_call_op", acc(id("sR"), "code"), id("strCmpIdx")), lit(0)), lit(0x4C)), lastWasm: lit(0x7F), lastEdict: lit("Bool") })),
                                                    arm(litPat(">="), updateFnState("sR", { code: call("bytes_push", call("emit_i32_const", call("emit_call_op", acc(id("sR"), "code"), id("strCmpIdx")), lit(0)), lit(0x4E)), lastWasm: lit(0x7F), lastEdict: lit("Bool") })),
                                                    arm(wildPat(), updateFnState("sR", { code: call("bytes_push", acc(id("sR"), "code"), lit(0x46)), lastWasm: lit(0x7F), lastEdict: lit("Bool") })),
                                                ),
                                            ],
                                            [if_(
                                                bin("==", id("lW"), lit(0x7C)),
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
                                                    arm(wildPat(), updateFnState("sR", { err: lit("{\"error\":\"wasm_validation_error\"}") })),
                                                )],
                                                [if_(
                                                    bin("==", id("lW"), lit(0x7E)),
                                                    [match_(
                                                        id("op"),
                                                        arm(litPat("+"), updateFnState("sR", { code: call("bytes_push", acc(id("sR"), "code"), lit(0x7C)), lastWasm: lit(0x7E), lastEdict: lit("Int64") })),
                                                        arm(litPat("-"), updateFnState("sR", { code: call("bytes_push", acc(id("sR"), "code"), lit(0x7D)), lastWasm: lit(0x7E), lastEdict: lit("Int64") })),
                                                        arm(litPat("*"), updateFnState("sR", { code: call("bytes_push", acc(id("sR"), "code"), lit(0x7E)), lastWasm: lit(0x7E), lastEdict: lit("Int64") })),
                                                        arm(litPat("/"), updateFnState("sR", { code: call("bytes_push", acc(id("sR"), "code"), lit(0x7F)), lastWasm: lit(0x7E), lastEdict: lit("Int64") })),
                                                        arm(litPat("%"), updateFnState("sR", { code: call("bytes_push", acc(id("sR"), "code"), lit(0x81)), lastWasm: lit(0x7E), lastEdict: lit("Int64") })),
                                                        arm(litPat("=="), updateFnState("sR", { code: call("bytes_push", acc(id("sR"), "code"), lit(0x51)), lastWasm: lit(0x7F), lastEdict: lit("Bool") })),
                                                        arm(litPat("!="), updateFnState("sR", { code: call("bytes_push", acc(id("sR"), "code"), lit(0x52)), lastWasm: lit(0x7F), lastEdict: lit("Bool") })),
                                                        arm(litPat("<"), updateFnState("sR", { code: call("bytes_push", acc(id("sR"), "code"), lit(0x53)), lastWasm: lit(0x7F), lastEdict: lit("Bool") })),
                                                        arm(litPat(">"), updateFnState("sR", { code: call("bytes_push", acc(id("sR"), "code"), lit(0x55)), lastWasm: lit(0x7F), lastEdict: lit("Bool") })),
                                                        arm(litPat("<="), updateFnState("sR", { code: call("bytes_push", acc(id("sR"), "code"), lit(0x57)), lastWasm: lit(0x7F), lastEdict: lit("Bool") })),
                                                        arm(litPat(">="), updateFnState("sR", { code: call("bytes_push", acc(id("sR"), "code"), lit(0x59)), lastWasm: lit(0x7F), lastEdict: lit("Bool") })),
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
                                                            let_("sA", TFnState, call("compile_expr", id("lNode"), id("ctx"), id("st"), lit(false))),
                                                            let_("sA2", TFnState, updateFnState("sA", { code: call("bytes_push", acc(id("sA"), "code"), lit(0x45)) })),
                                                            let_("sB", TFnState, call("compile_expr", id("rNode"), id("ctx"), id("sA2"), lit(false))),
                                                            updateFnState("sB", { code: call("bytes_push", acc(id("sB"), "code"), lit(0x72)), lastWasm: lit(0x7F), lastEdict: lit("Bool") }),
                                                        )),
                                                        arm(wildPat(), updateFnState("sR", { err: lit("{\"error\":\"unsupported_binop\"}") })),
                                                    )],
                                                )],
                                            )],
                                        ),
                                    ],
                                )],
                            ),
                                ],
                            ),
                            ])])]),
                        ],
                    ),
                )),

                // ── if (with dead-branch elimination on constant Bool condition!) ──
                arm(litPat("if"), blk(
                    let_("cNode", TInt, call("json_field", id("expr"), lit("condition"))),
                    let_("th", TInt, call("json_field", id("expr"), lit("then"))),
                    let_("hasElse", TBool, bin("and",
                        call("json_has", id("expr"), lit("else")),
                        bin(">", call("json_len", call("json_field", id("expr"), lit("else"))), lit(0)),
                    )),
                    if_(
                        bin("and", id("hasElse"), call("is_bool_lit", id("cNode"))),
                        [
                            // Dead-branch elimination (preserving Float coercion from other branch or expEdict)!
                            let_("elD", TInt, call("json_field", id("expr"), lit("else"))),
                            let_("tTaken", TBool, call("json_bool", call("json_field", id("cNode"), lit("value")))),
                            let_("taken", TInt, if_(id("tTaken"), [id("th")], [id("elD")])),
                            let_("other", TInt, if_(id("tTaken"), [id("elD")], [id("th")])),
                            let_("oLen", TInt, call("json_len", id("other"))),
                            let_("oEd", TStr, if_(bin(">", id("oLen"), lit(0)), [call("infer_expr_edict", call("json_at", id("other"), bin("-", id("oLen"), lit(1))), id("ctx"), id("st"))], [lit("")])),
                            let_("dExp", TStr, if_(bin("!=", id("expEdict"), lit("")), [id("expEdict")], [if_(bin("==", id("oEd"), lit("Float")), [lit("Float")], [lit("")])])),
                            let_("sOpt", TFnState, call("compile_expr_list_exp", id("taken"), lit(0), call("json_len", id("taken")), id("ctx"), id("st"), id("inTail"), id("dExp"))),
                            updateFnState("sOpt", { locals: acc(id("st"), "locals"), localWasm: acc(id("st"), "localWasm"), localEdict: acc(id("st"), "localEdict") }),
                        ],
                        [
                            // Pure trivial scalar if/else -> branch-free WASM select (0x1B)
                            let_("elSel", TInt, if_(id("hasElse"), [call("json_field", id("expr"), lit("else"))], [lit(-1)])),
                            let_("canTrySel", TBool, bin("and",
                                id("hasElse"),
                                bin("and",
                                    bin("==", call("json_len", id("th")), lit(1)),
                                    bin("and",
                                        bin("==", call("json_len", id("elSel")), lit(1)),
                                        bin("and",
                                            bin("or", un("not", id("inTail")), bin("!=", acc(id("st"), "fnRetWasm"), lit(0x40))),
                                            bin("and",
                                                call("is_select_operand", call("json_at", id("th"), lit(0)), acc(id("st"), "locals")),
                                                call("is_select_operand", call("json_at", id("elSel"), lit(0)), acc(id("st"), "locals")),
                                            ),
                                        ),
                                    ),
                                ),
                            )),
                            let_("selThN", TInt, if_(id("canTrySel"), [call("json_at", id("th"), lit(0))], [lit(-1)])),
                            let_("selElN", TInt, if_(id("canTrySel"), [call("json_at", id("elSel"), lit(0))], [lit(-1)])),
                            let_("selThInf", TStr, if_(id("canTrySel"), [call("infer_expr_edict", id("selThN"), id("ctx"), id("st"))], [lit("")])),
                            let_("selElInf", TStr, if_(id("canTrySel"), [call("infer_expr_edict", id("selElN"), id("ctx"), id("st"))], [lit("")])),
                            let_("selExp", TStr, if_(bin("!=", id("expEdict"), lit("")), [id("expEdict")], [
                                if_(bin("and", id("inTail"), bin("==", acc(id("st"), "fnRetEdict"), lit("Float"))), [lit("Float")], [
                                    if_(bin("or", bin("==", id("selThInf"), lit("Float")), bin("==", id("selElInf"), lit("Float"))), [lit("Float")], [lit("")]),
                                ]),
                            ])),
                            let_("sSelBase", TFnState, updateFnState("st", { code: call("bytes_new"), lastWasm: lit(0x40), lastEdict: lit("Void") })),
                            let_("sSelTh", TFnState, if_(id("canTrySel"), [call("compile_expr_exp", id("selThN"), id("ctx"), id("sSelBase"), lit(false), id("selExp"))], [id("sSelBase")])),
                            let_("sSelEl", TFnState, if_(id("canTrySel"), [call("compile_expr_exp", id("selElN"), id("ctx"), id("sSelBase"), lit(false), id("selExp"))], [id("sSelBase")])),
                            let_("doSel", TBool, bin("and",
                                id("canTrySel"),
                                bin("and",
                                    bin("!=", acc(id("sSelTh"), "lastWasm"), lit(0x40)),
                                    bin("and",
                                        bin("==", acc(id("sSelTh"), "lastWasm"), acc(id("sSelEl"), "lastWasm")),
                                        bin("and",
                                            bin("or", un("not", id("inTail")), bin("==", acc(id("sSelTh"), "lastWasm"), acc(id("st"), "fnRetWasm"))),
                                            bin("and", bin("==", acc(id("sSelTh"), "err"), lit("")), bin("==", acc(id("sSelEl"), "err"), lit(""))),
                                        ),
                                    ),
                                ),
                            )),
                            if_(
                                id("doSel"),
                                [
                                    let_("cSelOps", TInt, call("bytes_concat", call("bytes_concat", acc(id("st"), "code"), acc(id("sSelTh"), "code")), acc(id("sSelEl"), "code"))),
                                    let_("sSelCond", TFnState, call("compile_expr", id("cNode"), id("ctx"), updateFnState("st", { code: id("cSelOps") }), lit(false))),
                                    let_("selResE", TStr, if_(id("inTail"), [acc(id("st"), "fnRetEdict")], [acc(id("sSelTh"), "lastEdict")])),
                                    updateFnState("sSelCond", {
                                        code: call("bytes_push", acc(id("sSelCond"), "code"), lit(0x1B)),
                                        lastWasm: acc(id("sSelTh"), "lastWasm"),
                                        lastEdict: id("selResE"),
                                    }),
                                ],
                                [
                            let_("sCond", TFnState, call("compile_expr", id("cNode"), id("ctx"), id("st"), lit(false))),
                            if_(
                                id("hasElse"),
                                [
                                    let_("el", TInt, call("json_field", id("expr"), lit("else"))),
                                    let_("elLen", TInt, call("json_len", id("el"))),
                                    let_("elInf", TStr, if_(bin(">", id("elLen"), lit(0)), [call("infer_expr_edict", call("json_at", id("el"), bin("-", id("elLen"), lit(1))), id("ctx"), id("sCond"))], [lit("")])),
                                    let_("thExp0", TStr, if_(bin("!=", id("expEdict"), lit("")), [id("expEdict")], [if_(bin("==", id("elInf"), lit("Float")), [lit("Float")], [lit("")])])),
                                    let_("sThBase", TFnState, updateFnState("sCond", { code: call("bytes_new"), tcoDepth: bin("+", acc(id("sCond"), "tcoDepth"), lit(1)), lastWasm: lit(0x40), lastEdict: lit("Void") })),
                                    let_("sTh0", TFnState, call("compile_expr_list_exp", id("th"), lit(0), call("json_len", id("th")), id("ctx"), id("sThBase"), id("inTail"), id("thExp0"))),
                                    let_("elExp0", TStr, if_(bin("!=", id("expEdict"), lit("")), [id("expEdict")], [if_(bin("==", acc(id("sTh0"), "lastWasm"), lit(0x7C)), [lit("Float")], [lit("")])])),
                                    let_("sElBase0", TFnState, updateFnState("sCond", {
                                        code: call("bytes_new"),
                                        varTypes: acc(id("sTh0"), "varTypes"),
                                        nextLocal: acc(id("sTh0"), "nextLocal"),
                                        tcoDepth: bin("+", acc(id("sCond"), "tcoDepth"), lit(1)),
                                        tcoAcquireMap: acc(id("sTh0"), "tcoAcquireMap"),
                                        lastWasm: lit(0x40),
                                        lastEdict: lit("Void"),
                                        err: acc(id("sTh0"), "err"),
                                    })),
                                    let_("sEl0", TFnState, call("compile_expr_list_exp", id("el"), lit(0), id("elLen"), id("ctx"), id("sElBase0"), id("inTail"), id("elExp0"))),
                                    // If else turned out to be Float while then compiled as Int (e.g. if c { 0 } else { let y = 1.5; y }), recompile then with Float expectation!
                                    let_("needReTh", TBool, bin("and", bin("==", acc(id("sEl0"), "lastWasm"), lit(0x7C)), bin("==", acc(id("sTh0"), "lastWasm"), lit(0x7F)))),
                                    let_("sTh", TFnState, if_(id("needReTh"), [call("compile_expr_list_exp", id("th"), lit(0), call("json_len", id("th")), id("ctx"), id("sThBase"), id("inTail"), lit("Float"))], [id("sTh0")])),
                                    let_("sEl", TFnState, if_(id("needReTh"), [
                                        let_("sElBaseR", TFnState, updateFnState("sCond", {
                                            code: call("bytes_new"),
                                            varTypes: acc(id("sTh"), "varTypes"),
                                            nextLocal: acc(id("sTh"), "nextLocal"),
                                            tcoDepth: bin("+", acc(id("sCond"), "tcoDepth"), lit(1)),
                                            tcoAcquireMap: acc(id("sTh"), "tcoAcquireMap"),
                                            lastWasm: lit(0x40),
                                            lastEdict: lit("Void"),
                                            err: acc(id("sTh"), "err"),
                                        })),
                                        call("compile_expr_list_exp", id("el"), lit(0), id("elLen"), id("ctx"), id("sElBaseR"), id("inTail"), lit("Float")),
                                    ], [id("sEl0")])),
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
                                        tcoAcquireMap: acc(id("sEl"), "tcoAcquireMap"),
                                        lastWasm: id("resW"),
                                        lastEdict: id("resE"),
                                        err: acc(id("sEl"), "err"),
                                    }),
                                ],
                                [
                                    let_("sThBase2", TFnState, updateFnState("sCond", { code: call("bytes_new"), lastWasm: lit(0x40), lastEdict: lit("Void") })),
                                    let_("sTh2", TFnState, call("compile_expr_list", id("th"), lit(0), call("json_len", id("th")), id("ctx"), id("sThBase2"), lit(false))),
                                    if_(bin("==", acc(id("sTh2"), "lastWasm"), lit(0x40)), [
                                        let_("cV1", TInt, pushBytes(acc(id("sCond"), "code"), 0x04, 0x40)),
                                        let_("cV2", TInt, call("bytes_push", call("bytes_concat", id("cV1"), acc(id("sTh2"), "code")), lit(0x0B))),
                                        updateFnState("sCond", {
                                            code: id("cV2"),
                                            varTypes: acc(id("sTh2"), "varTypes"),
                                            nextLocal: acc(id("sTh2"), "nextLocal"),
                                            tcoAcquireMap: acc(id("sTh2"), "tcoAcquireMap"),
                                            lastWasm: lit(0x40),
                                            lastEdict: lit("Void"),
                                            err: acc(id("sTh2"), "err"),
                                        }),
                                    ], [
                                        let_("optIdx", TInt, acc(id("sTh2"), "nextLocal")),
                                        let_("sA", TFnState, call("alloc_local", updateFnState("sCond", {
                                            varTypes: acc(id("sTh2"), "varTypes"),
                                            nextLocal: acc(id("sTh2"), "nextLocal"),
                                            tcoAcquireMap: acc(id("sTh2"), "tcoAcquireMap"),
                                            err: acc(id("sTh2"), "err"),
                                        }), lit(0x7F))),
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
                                            lastWasm: lit(0x7F),
                                            lastEdict: lit("Option"),
                                        }),
                                    ]),
                                ],
                            ),
                                ],
                            ),
                        ],
                    ),
                )),

                // ── access ────────────────────────────────────────────
                arm(litPat("access"), blk(
                    let_("sT", TFnState, call("compile_expr", call("json_field", id("expr"), lit("target")), id("ctx"), id("st"), lit(false))),
                    let_("fname", TStr, call("json_field_str", id("expr"), lit("field"))),
                    let_("rname", TStr, acc(id("sT"), "lastEdict")),
                    if_(call("string_startsWith", id("rname"), lit("Tuple:")), [
                        let_("tidx", TInt, call("parse_uint", id("fname"), lit(0), call("string_length", id("fname")), lit(0))),
                        let_("toff", TInt, bin("*", id("tidx"), lit(8))),
                        let_("tet", TStr, call("colon_part", id("rname"), bin("+", id("tidx"), lit(1)), lit(0), lit(0), lit(0), call("string_length", id("rname")))),
                        let_("tet2", TStr, if_(bin("!=", id("tet"), lit("")), [id("tet")], [lit("Int")])),
                        let_("twt", TInt, call("edict_to_wasm", id("tet2"))),
                        updateFnState("sT", { code: call("emit_load", acc(id("sT"), "code"), id("twt"), id("toff")), lastWasm: id("twt"), lastEdict: id("tet2") }),
                    ], [
                        let_("key", TStr, bin("+", bin("+", id("rname"), lit(".")), id("fname"))),
                        let_("off", TInt, call("map_get", acc(id("ctx"), "recFieldOff"), id("key"), lit(0))),
                        let_("wt", TInt, call("map_get", acc(id("ctx"), "recFieldWasm"), id("key"), lit(0x7F))),
                        let_("et", TStr, call("map_get", acc(id("ctx"), "recFieldEdict"), id("key"), lit("Int"))),
                        updateFnState("sT", { code: call("emit_load", acc(id("sT"), "code"), id("wt"), id("off")), lastWasm: id("wt"), lastEdict: id("et") }),
                    ]),
                )),

                // ── record_expr ───────────────────────────────────────
                arm(litPat("record_expr"), blk(
                    let_("rname", TStr, call("json_field_str", id("expr"), lit("name"))),
                    let_("sz", TInt, call("map_get", acc(id("ctx"), "recSize"), id("rname"), lit(8))),
                    let_("ptrIdx", TInt, acc(id("st"), "nextLocal")),
                    let_("sA", TFnState, call("alloc_local", id("st"), lit(0x7F))),
                    let_("c1", TInt, call("emit_local_set", call("emit_call_op", call("emit_i32_const", acc(id("sA"), "code"), id("sz")), acc(id("ctx"), "allocFnIdx")), id("ptrIdx"))),
                    let_("fs", TInt, call("json_field", id("expr"), lit("fields"))),
                    let_("sF", TFnState, call("compile_rec_fields", id("rname"), id("fs"), lit(0), call("json_len", id("fs")), id("ptrIdx"), id("ctx"), updateFnState("sA", { code: id("c1") }))),
                    updateFnState("sF", { code: call("emit_local_get", acc(id("sF"), "code"), id("ptrIdx")), lastWasm: lit(0x7F), lastEdict: id("rname") }),
                )),

                // ── unop (with constant folding!) ─────────────────────
                arm(litPat("unop"), blk(
                    let_("op", TStr, call("json_field_str", id("expr"), lit("op"))),
                    let_("opd", TInt, call("json_field", id("expr"), lit("operand"))),
                    if_(
                        bin("==", id("op"), lit("not")),
                        [if_(call("is_bool_lit", id("opd")), [updateFnState("st", {
                            code: call("emit_i32_const", acc(id("st"), "code"), if_(call("json_bool", call("json_field", id("opd"), lit("value"))), [lit(0)], [lit(1)])),
                            lastWasm: lit(0x7F), lastEdict: lit("Bool"),
                        })], [
                            let_("s1", TFnState, call("compile_expr", id("opd"), id("ctx"), id("st"), lit(false))),
                            updateFnState("s1", { code: call("bytes_push", acc(id("s1"), "code"), lit(0x45)), lastWasm: lit(0x7F), lastEdict: lit("Bool") }),
                        ])],
                        [if_(bin("and", bin("==", id("expEdict"), lit("Float")), call("is_unann_int_lit", id("opd"))), [updateFnState("st", {
                            code: call("bytes_push", call("bytes_concat", call("bytes_push", acc(id("st"), "code"), lit(0x44)), call("bytes_from_f64_le", call("json_float", call("json_field", id("opd"), lit("value"))))), lit(0x9A)),
                            lastWasm: lit(0x7C), lastEdict: lit("Float"),
                        })], [if_(call("is_int_lit", id("opd")), [updateFnState("st", {
                            code: call("emit_i32_const", acc(id("st"), "code"), bin("-", lit(0), call("json_int", call("json_field", id("opd"), lit("value"))))),
                            lastWasm: lit(0x7F), lastEdict: lit("Int"),
                        })], [
                            let_("sProbe", TFnState, call("compile_expr", id("opd"), id("ctx"), updateFnState("st", { code: call("bytes_new") }), lit(false))),
                            if_(bin("==", acc(id("sProbe"), "lastWasm"), lit(0x7C)), [updateFnState("sProbe", {
                                code: call("bytes_push", call("bytes_concat", acc(id("st"), "code"), acc(id("sProbe"), "code")), lit(0x9A)),
                                lastWasm: lit(0x7C), lastEdict: lit("Float"),
                            })], [if_(bin("==", acc(id("sProbe"), "lastWasm"), lit(0x7E)), [updateFnState("sProbe", {
                                code: call("bytes_push", call("bytes_concat", pushBytes(acc(id("st"), "code"), 0x42, 0x00), acc(id("sProbe"), "code")), lit(0x7D)),
                                lastWasm: lit(0x7E), lastEdict: lit("Int64"),
                            })], [updateFnState("sProbe", {
                                code: call("bytes_push", call("bytes_concat", call("emit_i32_const", acc(id("st"), "code"), lit(0)), acc(id("sProbe"), "code")), lit(0x6B)),
                                lastWasm: lit(0x7F), lastEdict: lit("Int"),
                            })])]),
                        ])])],
                    ),
                )),

                // ── block ─────────────────────────────────────────────
                arm(litPat("block"), blk(
                    let_("bd", TInt, call("json_field", id("expr"), lit("body"))),
                    let_("blen", TInt, call("json_len", id("bd"))),
                    if_(bin("==", id("blen"), lit(0)), [
                        updateFnState("st", { lastWasm: lit(0x40), lastEdict: lit("Void") }),
                    ], [
                        let_("sB", TFnState, call("compile_expr_list_exp", id("bd"), lit(0), id("blen"), id("ctx"), id("st"), id("inTail"), id("expEdict"))),
                        updateFnState("sB", { locals: acc(id("st"), "locals"), localWasm: acc(id("st"), "localWasm"), localEdict: acc(id("st"), "localEdict") }),
                    ]),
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
                    let_("sM", TFnState, call("compile_match_arms", id("arms"), lit(0), call("json_len", id("arms")), id("tIdx"), id("tW"), id("tE"), id("ctx"), updateFnState("sA", { code: call("bytes_new") }), id("inTail"), id("expEdict"))),
                    updateFnState("sM", { code: call("bytes_concat", id("cSet"), acc(id("sM"), "code")) }),
                )),

                // ── enum_constructor ──────────────────────────────────
                arm(litPat("enum_constructor"), blk(
                    let_("ename", TStr, call("json_field_str", id("expr"), lit("enumName"))),
                    let_("vname", TStr, call("json_field_str", id("expr"), lit("variant"))),
                    let_("prefix", TStr, bin("+", bin("+", id("ename"), lit(".")), id("vname"))),
                    let_("tag", TInt, call("map_get", acc(id("ctx"), "enumTag"), id("prefix"), lit(0))),
                    let_("sz", TInt, call("map_get", acc(id("ctx"), "enumSize"), id("prefix"), lit(8))),
                    let_("ptrIdx", TInt, acc(id("st"), "nextLocal")),
                    let_("sA", TFnState, call("alloc_local", id("st"), lit(0x7F))),
                    let_("c1", TInt, call("emit_local_set", call("emit_call_op", call("emit_i32_const", acc(id("sA"), "code"), id("sz")), acc(id("ctx"), "allocFnIdx")), id("ptrIdx"))),
                    let_("c2", TInt, call("emit_store", call("emit_i32_const", call("emit_local_get", id("c1"), id("ptrIdx")), id("tag")), lit(0x7F), lit(0))),
                    let_("fs", TInt, call("json_field", id("expr"), lit("fields"))),
                    let_("sF", TFnState, call("compile_enum_fields", id("prefix"), id("fs"), lit(0), call("json_len", id("fs")), id("ptrIdx"), id("ctx"), updateFnState("sA", { code: id("c2") }))),
                    updateFnState("sF", { code: call("emit_local_get", acc(id("sF"), "code"), id("ptrIdx")), lastWasm: lit(0x7F), lastEdict: id("ename") }),
                )),

                // ── array (with growable [ARRAY_MAGIC][cap] header for COW & 8B stride for Float/Int64!) ──
                arm(litPat("array"), blk(
                    let_("els", TInt, call("json_field", id("expr"), lit("elements"))),
                    let_("alen", TInt, call("json_len", id("els"))),
                    let_("expEl", TStr, call("arr_elem_edict", id("expEdict"))),
                    let_("elemEt", TStr, if_(bin("!=", id("expEl"), lit("")), [id("expEl")], [
                        if_(bin(">", id("alen"), lit(0)), [call("infer_arr_elem_list", id("els"), lit(0), id("alen"), id("ctx"), id("st"), lit("Int"))], [lit("")]),
                    ])),
                    let_("elemW", TInt, if_(bin("!=", id("elemEt"), lit("")), [call("edict_to_wasm", id("elemEt"))], [lit(0x7F)])),
                    let_("stride", TInt, if_(bin("or", bin("==", id("elemW"), lit(0x7C)), bin("==", id("elemW"), lit(0x7E))), [lit(8)], [lit(4)])),
                    let_("sz", TInt, bin("+", lit(12), bin("*", id("alen"), id("stride")))),
                    let_("ptrIdx", TInt, acc(id("st"), "nextLocal")),
                    let_("sA", TFnState, call("alloc_local", id("st"), lit(0x7F))),
                    let_("c1", TInt, call("emit_local_set", call("emit_call_op", call("emit_i32_const", acc(id("sA"), "code"), id("sz")), acc(id("ctx"), "allocFnIdx")), id("ptrIdx"))),
                    let_("c2", TInt, call("emit_store", call("emit_i32_const", call("emit_local_get", id("c1"), id("ptrIdx")), lit(ARRAY_MAGIC)), lit(0x7F), lit(0))),
                    let_("c3", TInt, call("emit_store", call("emit_i32_const", call("emit_local_get", id("c2"), id("ptrIdx")), id("alen")), lit(0x7F), lit(4))),
                    let_("c4", TInt, call("emit_local_set", call("bytes_push", call("emit_i32_const", call("emit_local_get", id("c3"), id("ptrIdx")), lit(8)), lit(0x6A)), id("ptrIdx"))),
                    let_("c5", TInt, call("emit_store", call("emit_i32_const", call("emit_local_get", id("c4"), id("ptrIdx")), id("alen")), lit(0x7F), lit(0))),
                    let_("sE", TFnState, call("compile_arr_elems", id("els"), lit(0), id("alen"), id("ptrIdx"), id("elemW"), id("stride"), id("elemEt"), id("ctx"), updateFnState("sA", { code: id("c5") }))),
                    let_("arrResE", TStr, if_(bin("!=", id("elemEt"), lit("")), [bin("+", lit("Array:"), id("elemEt"))], [lit("Array")])),
                    updateFnState("sE", { code: call("emit_local_get", acc(id("sE"), "code"), id("ptrIdx")), lastWasm: lit(0x7F), lastEdict: id("arrResE") }),
                )),

                // ── tuple_expr ────────────────────────────────────────
                arm(litPat("tuple_expr"), blk(
                    let_("els", TInt, call("json_field", id("expr"), lit("elements"))),
                    let_("tlen", TInt, call("json_len", id("els"))),
                    let_("sz", TInt, bin("*", id("tlen"), lit(8))),
                    let_("ptrIdx", TInt, acc(id("st"), "nextLocal")),
                    let_("sA", TFnState, call("alloc_local", id("st"), lit(0x7F))),
                    let_("c1", TInt, call("emit_local_set", call("emit_call_op", call("emit_i32_const", acc(id("sA"), "code"), id("sz")), acc(id("ctx"), "allocFnIdx")), id("ptrIdx"))),
                    let_("sE", TFnState, call("compile_tuple_elems", id("els"), lit(0), id("tlen"), id("ptrIdx"), id("ctx"), updateFnState("sA", { code: id("c1") }), lit("Tuple"))),
                    updateFnState("sE", { code: call("emit_local_get", acc(id("sE"), "code"), id("ptrIdx")), lastWasm: lit(0x7F), lastEdict: acc(id("sE"), "lastEdict") }),
                )),

                // ── string_interp ─────────────────────────────────────
                arm(litPat("string_interp"), blk(
                    let_("parts", TInt, call("json_field", id("expr"), lit("parts"))),
                    let_("plen", TInt, call("json_len", id("parts"))),
                    if_(
                        bin("==", id("plen"), lit(0)),
                        [updateFnState("st", {
                            code: call("emit_i32_const", acc(id("st"), "code"), call("map_get", acc(id("ctx"), "strOffsets"), lit(""), lit(0))),
                            lastWasm: lit(0x7F), lastEdict: lit("String"),
                        })],
                        [call("compile_interp_parts", id("parts"), lit(0), id("plen"), id("ctx"), id("st"))],
                    ),
                )),

                // ── lambda (closure pair allocation [tableIdx, envPtr]!) ──
                arm(litPat("lambda"), blk(
                    let_("lid", TStr, call("json_field_str", id("expr"), lit("id"))),
                    let_("lName", TStr, call("map_get", acc(id("ctx"), "lamIdMap"), id("lid"), lit(""))),
                    let_("tblIdx", TInt, call("map_get", acc(id("ctx"), "fnTableIdx"), id("lName"), lit(0))),
                    let_("capCnt", TInt, call("map_get", acc(id("ctx"), "lamCapCount"), id("lName"), lit(0))),
                    let_("clIdx", TInt, acc(id("st"), "nextLocal")),
                    let_("s1", TFnState, call("alloc_local", id("st"), lit(0x7F))),
                    if_(
                        bin(">", id("capCnt"), lit(0)),
                        [
                            let_("envIdx", TInt, acc(id("s1"), "nextLocal")),
                            let_("s2", TFnState, call("alloc_local", id("s1"), lit(0x7F))),
                            let_("c1", TInt, call("emit_local_set", call("emit_call_op", call("emit_i32_const", acc(id("s2"), "code"), bin("*", id("capCnt"), lit(8))), acc(id("ctx"), "allocFnIdx")), id("envIdx"))),
                            let_("c2", TInt, call("store_captures", id("c1"), id("lName"), lit(0), id("capCnt"), id("envIdx"), id("ctx"), id("s2"))),
                            let_("c3", TInt, call("emit_local_set", call("emit_call_op", call("emit_i32_const", id("c2"), lit(8)), acc(id("ctx"), "allocFnIdx")), id("clIdx"))),
                            let_("c4", TInt, call("emit_store", call("emit_i32_const", call("emit_local_get", id("c3"), id("clIdx")), id("tblIdx")), lit(0x7F), lit(0))),
                            let_("c5", TInt, call("emit_store", call("emit_local_get", call("emit_local_get", id("c4"), id("clIdx")), id("envIdx")), lit(0x7F), lit(4))),
                            updateFnState("s2", { code: call("emit_local_get", id("c5"), id("clIdx")), lastWasm: lit(0x7F), lastEdict: lit("__fn") }),
                        ],
                        [
                            let_("c1", TInt, call("emit_local_set", call("emit_call_op", call("emit_i32_const", acc(id("s1"), "code"), lit(8)), acc(id("ctx"), "allocFnIdx")), id("clIdx"))),
                            let_("c2", TInt, call("emit_store", call("emit_i32_const", call("emit_local_get", id("c1"), id("clIdx")), id("tblIdx")), lit(0x7F), lit(0))),
                            let_("c3", TInt, call("emit_store", call("emit_i32_const", call("emit_local_get", id("c2"), id("clIdx")), lit(0)), lit(0x7F), lit(4))),
                            updateFnState("s1", { code: call("emit_local_get", id("c3"), id("clIdx")), lastWasm: lit(0x7F), lastEdict: lit("__fn") }),
                        ],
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
// 10. Function & Lambda Compilation (with __env param 0 + Self-TCO!)
// =============================================================================

const FN_BIND_PARAMS = fnDef("bind_params", [
    ["ps", TInt], ["idx", TInt], ["len", TInt], ["aliasMap", TInt], ["st", TFnState],
], TFnState, [
    if_(bin(">=", id("idx"), id("len")), [id("st")], [
        let_("p", TInt, call("json_at", id("ps"), id("idx"))),
        let_("pname", TStr, call("json_field_str", id("p"), lit("name"))),
        let_("hasT", TBool, call("json_has", id("p"), lit("type"))),
        let_("pt", TInt, if_(id("hasT"), [call("json_field", id("p"), lit("type"))], [lit(-1)])),
        let_("wt", TInt, call("type_to_wasm", id("pt"), id("aliasMap"))),
        let_("et", TStr, call("type_to_edict", id("pt"), id("aliasMap"))),
        let_("isFnT", TBool, bin("and", id("hasT"), bin("==", call("json_field_str", id("pt"), lit("kind")), lit("fn_type")))),
        let_("fnRW", TInt, if_(id("isFnT"), [call("type_to_wasm", call("json_field", id("pt"), lit("returnType")), id("aliasMap"))], [lit(0x7F)])),
        let_("fnRE", TStr, if_(id("isFnT"), [call("type_to_edict", call("json_field", id("pt"), lit("returnType")), id("aliasMap"))], [lit("Int")])),
        let_("lIdx", TInt, bin("+", id("idx"), lit(1))), // local 0 is __env!
        let_("sNext", TFnState, updateFnState("st", {
            locals: call("map_set", acc(id("st"), "locals"), id("pname"), id("lIdx")),
            localWasm: call("map_set", acc(id("st"), "localWasm"), id("pname"), id("wt")),
            localEdict: call("map_set", acc(id("st"), "localEdict"), id("pname"), id("et")),
            localFnRetW: if_(id("isFnT"), [call("map_set", acc(id("st"), "localFnRetW"), id("pname"), id("fnRW"))], [acc(id("st"), "localFnRetW")]),
            localFnRetE: if_(id("isFnT"), [call("map_set", acc(id("st"), "localFnRetE"), id("pname"), id("fnRE"))], [acc(id("st"), "localFnRetE")]),
            nextLocal: bin("+", id("lIdx"), lit(1)),
        })),
        call("bind_params", id("ps"), bin("+", id("idx"), lit(1)), id("len"), id("aliasMap"), id("sNext")),
    ]),
]);

const FN_UNPACK_CAPTURES = fnDef("unpack_captures", [
    ["lName", TStr], ["idx", TInt], ["cnt", TInt], ["ctx", TModCtx], ["st", TFnState],
], TFnState, [
    if_(bin(">=", id("idx"), id("cnt")), [id("st")], [
        let_("ikey", TStr, bin("+", bin("+", id("lName"), lit("#")), call("intToString", id("idx")))),
        let_("vname", TStr, call("map_get", acc(id("ctx"), "lamCapName"), id("ikey"), lit(""))),
        let_("wt", TInt, call("map_get", acc(id("ctx"), "lamCapWasm"), id("ikey"), lit(0x7F))),
        let_("et", TStr, call("map_get", acc(id("ctx"), "lamCapEdict"), id("ikey"), lit("Int"))),
        let_("lIdx", TInt, acc(id("st"), "nextLocal")),
        let_("sA", TFnState, call("alloc_local", id("st"), id("wt"))),
        let_("c1", TInt, call("emit_load", call("emit_local_get", acc(id("sA"), "code"), lit(0)), id("wt"), bin("*", id("idx"), lit(8)))),
        let_("c2", TInt, call("emit_local_set", id("c1"), id("lIdx"))),
        let_("sNext", TFnState, updateFnState("sA", {
            code: id("c2"),
            locals: call("map_set", acc(id("sA"), "locals"), id("vname"), id("lIdx")),
            localWasm: call("map_set", acc(id("sA"), "localWasm"), id("vname"), id("wt")),
            localEdict: call("map_set", acc(id("sA"), "localEdict"), id("vname"), id("et")),
        })),
        call("unpack_captures", id("lName"), bin("+", id("idx"), lit(1)), id("cnt"), id("ctx"), id("sNext")),
    ]),
]);

const FN_ALLOC_TCO_TEMPS = fnDef("alloc_tco_temps", [
    ["pstr", TStr], ["idx", TInt], ["len", TInt], ["st", TFnState],
], TFnState, [
    if_(bin(">=", id("idx"), id("len")), [id("st")], [
        let_("ch", TInt, call("string_charCodeAt", id("pstr"), id("idx"))),
        let_("wt", TInt, if_(bin("==", id("ch"), lit(102)), [lit(0x7C)], [if_(bin("==", id("ch"), lit(108)), [lit(0x7E)], [lit(0x7F)])])),
        call("alloc_tco_temps", id("pstr"), bin("+", id("idx"), lit(1)), id("len"), call("alloc_local", id("st"), id("wt"))),
    ]),
]);

const FN_ENCODE_LOCAL_DECLS = fnDef("encode_local_decls", [
    ["varTypes", TInt], ["idx", TInt], ["len", TInt], ["curType", TInt], ["curCnt", TInt],
    ["runCount", TInt], ["buf", TInt],
], TInt, [
    if_(bin(">=", id("idx"), id("len")), [if_(
        bin("==", id("curCnt"), lit(0)),
        [call("bytes_push", call("bytes_new"), lit(0))],
        [
            let_("b1", TInt, call("bytes_push", call("encode_u32", id("buf"), id("curCnt")), id("curType"))),
            let_("hdr", TInt, call("encode_u32", call("bytes_new"), bin("+", id("runCount"), lit(1)))),
            call("bytes_concat", id("hdr"), id("b1")),
        ],
    )], [
        let_("t", TInt, call("bytes_get", id("varTypes"), id("idx"))),
        if_(bin("==", id("curCnt"), lit(0)), [
            call("encode_local_decls", id("varTypes"), bin("+", id("idx"), lit(1)), id("len"), id("t"), lit(1), id("runCount"), id("buf")),
        ], [if_(bin("==", id("t"), id("curType")), [
            call("encode_local_decls", id("varTypes"), bin("+", id("idx"), lit(1)), id("len"), id("curType"), bin("+", id("curCnt"), lit(1)), id("runCount"), id("buf")),
        ], [
            let_("b1", TInt, call("bytes_push", call("encode_u32", id("buf"), id("curCnt")), id("curType"))),
            call("encode_local_decls", id("varTypes"), bin("+", id("idx"), lit(1)), id("len"), id("t"), lit(1), bin("+", id("runCount"), lit(1)), id("b1")),
        ])]),
    ]),
]);

const FN_COMPILE_USER_FN = fnDef("compile_user_fn", [
    ["fname", TStr], ["ps", TInt], ["body", TInt], ["ctx", TModCtx], ["isLambda", TBool], ["isPure", TBool],
], TCompileOut, [
    if_(
        bin("and", bin("==", id("fname"), lit("__edict_regex_precompile_static")), call("map_has", acc(id("ctx"), "fnIdx"), lit("__regex_precompile_static"))),
        [
            let_("rcBody", TInt, call("bytes_push", call("emit_call_op", pushBytes(call("bytes_new"), 0x00, 0x20, 0x01), call("map_get", acc(id("ctx"), "fnIdx"), lit("__regex_precompile_static"), lit(0))), lit(0x0B))),
            recExpr("CompileOut", { ok: lit(true), wasmBytes: call("wrap_func_body", id("rcBody")), err: lit("") }),
        ],
        [
    let_("plen", TInt, call("json_len", id("ps"))),
    let_("pstr", TStr, call("map_get", acc(id("ctx"), "fnParams"), id("fname"), lit(""))),
    let_("retW", TInt, call("map_get", acc(id("ctx"), "fnRetWasm"), id("fname"), lit(0x7F))),
    let_("retE", TStr, call("map_get", acc(id("ctx"), "fnRetEdict"), id("fname"), lit("Int"))),
    let_("blen", TInt, call("json_len", id("body"))),
    let_("isDebugFn", TBool, bin("and",
        acc(id("ctx"), "debugMode"),
        bin("and", un("not", id("isLambda")), call("map_has", acc(id("ctx"), "strOffsets"), id("fname"))),
    )),
    let_("useTco", TBool, bin("and", un("not", id("isLambda")), bin("and", un("not", acc(id("ctx"), "debugMode")), call("has_tco_body", id("body"), id("fname"))))),
    let_("cowPlan", TCowPlan, if_(id("useTco"), [call("cow_compute_plan", id("ps"), id("plen"), id("body"), id("fname"), acc(id("ctx"), "recFieldEdict"), acc(id("ctx"), "cowRoMap"), acc(id("ctx"), "defNames"))], [recExpr("CowPlan", { cowMap: call("map_new"), letSlot: call("map_new"), letSrc: call("map_new"), callVar: call("map_new"), ok: lit(true) })])),
    let_("cowMap", TInt, acc(id("cowPlan"), "cowMap")),
    let_("hasCow", TBool, bin(">", call("map_size", id("cowMap")), lit(0))),
    let_("canAcquire", TBool, bin("and", id("hasCow"), bin("and", id("isPure"), bin("!=", id("retW"), lit(0x40))))),
    let_("tcoNames", TInt, if_(id("hasCow"), [call("collect_param_names", id("ps"), lit(0), id("plen"), call("map_new"))], [call("map_new")])),
    let_("s0", TFnState, recExpr("FnState", {
        code: call("bytes_new"),
        locals: call("map_new"),
        localWasm: call("map_new"),
        localEdict: call("map_new"),
        localFnRetW: call("map_new"),
        localFnRetE: call("map_new"),
        varTypes: call("bytes_new"),
        nextLocal: lit(1), // local 0 is __env!
        lastWasm: id("retW"),
        lastEdict: id("retE"),
        fnRetWasm: id("retW"),
        fnRetEdict: id("retE"),
        tcoFnName: if_(id("useTco"), [id("fname")], [lit("")]),
        tcoParamCount: id("plen"),
        tcoTempBase: bin("+", id("plen"), lit(1)),
        tcoOwnedBase: bin("+", bin("*", id("plen"), lit(2)), lit(1)),
        tcoCowMap: id("cowMap"),
        tcoParamNames: id("tcoNames"),
        tcoCowLetSlot: acc(id("cowPlan"), "letSlot"),
        tcoCowLetSrc: acc(id("cowPlan"), "letSrc"),
        tcoCowCallVar: acc(id("cowPlan"), "callVar"),
        tcoDepth: lit(0),
        tcoAcquireSlot: if_(id("canAcquire"), [bin("+", bin("*", id("plen"), lit(3)), lit(1))], [lit(-1)]),
        tcoAcquireMap: call("map_new"),
        err: lit(""),
    })),
    let_("s1", TFnState, call("bind_params", id("ps"), lit(0), id("plen"), acc(id("ctx"), "recFieldEdict"), id("s0"))),
    let_("s2", TFnState, if_(
        id("isLambda"),
        [call("unpack_captures", id("fname"), lit(0), call("map_get", acc(id("ctx"), "lamCapCount"), id("fname"), lit(0)), id("ctx"), id("s1"))],
        [if_(id("useTco"), [
            let_("sT", TFnState, call("alloc_tco_temps", id("pstr"), lit(0), id("plen"), id("s1"))),
            let_("sO", TFnState, if_(id("hasCow"), [call("alloc_tco_owned", lit(0), id("plen"), id("sT"))], [id("sT")])),
            if_(id("canAcquire"), [call("alloc_local", id("sO"), lit(0x7F))], [id("sO")]),
        ], [id("s1")])],
    )),
    let_("s3", TFnState, call("compile_expr_list_exp", id("body"), lit(0), id("blen"), id("ctx"), id("s2"), id("useTco"), id("retE"))),
    if_(
        bin("!=", acc(id("s3"), "err"), lit("")),
        [recExpr("CompileOut", { ok: lit(false), wasmBytes: call("bytes_new"), err: acc(id("s3"), "err") })],
        [
            let_("hasAcq", TBool, bin("and", id("canAcquire"), bin(">", call("map_size", acc(id("s3"), "tcoAcquireMap")), lit(0)))),
            let_("needDbgRetLoc", TBool, bin("and", id("isDebugFn"), bin("!=", id("retW"), lit(0x40)))),
            let_("resLoc", TInt, acc(id("s3"), "nextLocal")),
            let_("s4", TFnState, if_(bin("or", id("hasAcq"), id("needDbgRetLoc")), [call("alloc_local", id("s3"), id("retW"))], [id("s3")])),
            let_("locDecls", TInt, call("encode_local_decls", acc(id("s4"), "varTypes"), lit(0), call("bytes_len", acc(id("s4"), "varTypes")), lit(0), lit(0), lit(0), call("bytes_new"))),
            let_("loopCode", TInt, if_(
                id("useTco"),
                [call("bytes_push", call("bytes_concat", call("bytes_push", call("bytes_push", call("bytes_new"), lit(0x03)), id("retW")), acc(id("s4"), "code")), lit(0x0B))],
                [acc(id("s4"), "code")],
            )),
            let_("fnCode", TInt, if_(
                id("hasAcq"),
                [
                    let_("w0", TInt, pushBytes(call("bytes_new"), 0x02, 0x40, 0x03, 0x40, 0x02, 0x40)), // block $__tco_done; loop $__tco_restart; block $__tco_acquire
                    let_("w1", TInt, call("bytes_concat", id("w0"), id("loopCode"))),
                    let_("w2", TInt, pushBytes(call("emit_local_set", id("w1"), id("resLoc")), 0x0C, 0x02, 0x0B)), // local.set resLoc; br 2; end $__tco_acquire
                    let_("w3", TInt, call("emit_tco_acquire_copies", id("w2"), lit(0), id("plen"), acc(id("s4"), "tcoAcquireMap"), acc(id("s4"), "tcoAcquireSlot"), acc(id("s4"), "tcoOwnedBase"), id("ctx"))),
                    call("emit_local_get", pushBytes(id("w3"), 0x0C, 0x00, 0x0B, 0x0B), id("resLoc")), // br 0; end loop; end block; local.get resLoc
                ],
                [if_(
                    id("isDebugFn"),
                    [
                        let_("namePtr", TInt, call("map_get", acc(id("ctx"), "strOffsets"), id("fname"), lit(0))),
                        let_("enterCode", TInt, call("emit_call_op", call("emit_i32_const", call("bytes_new"), id("namePtr")), acc(id("ctx"), "traceEnterFnIdx"))),
                        let_("exitCode", TInt, call("emit_call_op", call("emit_i32_const", call("bytes_new"), id("namePtr")), acc(id("ctx"), "traceExitFnIdx"))),
                        let_("withEnter", TInt, call("bytes_concat", id("enterCode"), id("loopCode"))),
                        if_(
                            id("needDbgRetLoc"),
                            [call("emit_local_get", call("bytes_concat", call("emit_local_set", id("withEnter"), id("resLoc")), id("exitCode")), id("resLoc"))],
                            [call("bytes_concat", id("withEnter"), id("exitCode"))],
                        ),
                    ],
                    [id("loopCode")],
                )],
            )),
            let_("fullBody", TInt, call("bytes_push", call("bytes_concat", id("locDecls"), id("fnCode")), lit(0x0B))),
            recExpr("CompileOut", { ok: lit(true), wasmBytes: call("wrap_func_body", id("fullBody")), err: lit("") }),
        ],
    ),
        ],
    ),
]);

const FN_COMPILE_ALL_FNS = fnDef("compile_all_fns", [
    ["defMap", TInt], ["idx", TInt], ["len", TInt], ["ctx", TModCtx], ["accBytes", TInt],
], TCompileOut, [
    if_(bin(">=", id("idx"), id("len")), [recExpr("CompileOut", { ok: lit(true), wasmBytes: id("accBytes"), err: lit("") })], [
        let_("d", TInt, call("map_get", id("defMap"), call("intToString", id("idx")), lit(-1))),
        if_(bin("==", call("json_field_str", id("d"), lit("kind")), lit("fn")), [
            let_("fname", TStr, call("json_field_str", id("d"), lit("name"))),
            if_(call("map_has", acc(id("ctx"), "fnIdx"), id("fname")), [
                let_("effs", TInt, call("json_field", id("d"), lit("effects"))),
                let_("isPure", TBool, call("is_pure_effects", id("effs"), lit(0), call("json_len", id("effs")))),
                let_("out", TCompileOut, call("compile_user_fn", id("fname"), call("json_field", id("d"), lit("params")), call("json_field", id("d"), lit("body")), id("ctx"), lit(false), id("isPure"))),
                if_(un("not", acc(id("out"), "ok")), [id("out")], [
                    call("compile_all_fns", id("defMap"), bin("+", id("idx"), lit(1)), id("len"), id("ctx"), call("bytes_concat", id("accBytes"), acc(id("out"), "wasmBytes"))),
                ]),
            ], [call("compile_all_fns", id("defMap"), bin("+", id("idx"), lit(1)), id("len"), id("ctx"), id("accBytes"))]),
        ], [call("compile_all_fns", id("defMap"), bin("+", id("idx"), lit(1)), id("len"), id("ctx"), id("accBytes"))]),
    ]),
]);

const FN_COMPILE_ALL_LAMS = fnDef("compile_all_lams", [
    ["scan", TScanRes], ["idx", TInt], ["len", TInt], ["ctx", TModCtx], ["accBytes", TInt],
], TCompileOut, [
    if_(bin(">=", id("idx"), id("len")), [recExpr("CompileOut", { ok: lit(true), wasmBytes: id("accBytes"), err: lit("") })], [
        let_("idxS", TStr, call("intToString", id("idx"))),
        let_("lName", TStr, call("map_get", acc(id("scan"), "lamNames"), id("idxS"), lit(""))),
        if_(call("map_has", acc(id("ctx"), "fnIdx"), id("lName")), [
            let_("lNode", TInt, call("map_get", acc(id("scan"), "lamNodes"), id("idxS"), lit(-1))),
            let_("out", TCompileOut, call("compile_user_fn", id("lName"), call("json_field", id("lNode"), lit("params")), call("json_field", id("lNode"), lit("body")), id("ctx"), lit(true), lit(false))),
            if_(un("not", acc(id("out"), "ok")), [id("out")], [
                call("compile_all_lams", id("scan"), bin("+", id("idx"), lit(1)), id("len"), id("ctx"), call("bytes_concat", id("accBytes"), acc(id("out"), "wasmBytes"))),
            ]),
        ], [call("compile_all_lams", id("scan"), bin("+", id("idx"), lit(1)), id("len"), id("ctx"), id("accBytes"))]),
    ]),
]);

// =============================================================================
// 11. Top-Level Module / Multi-Module Compiler & Entry Point
// =============================================================================

const FN_ADD_EXPORT = fnDef("add_export", [
    ["b", TInt], ["name", TStr], ["kind", TInt], ["idx", TInt],
], TInt, [
    call("encode_u32", call("bytes_push", call("encode_str", id("b"), id("name")), id("kind")), id("idx")),
]);

const FN_COUNT_HOFS = fnDef("count_hofs", [["hofs", TInt]], TInt, [
    call("map_size", id("hofs")),
]);

const FN_ADD_HOF_FN_TYPES = fnDef("add_hof_fn_types", [["b", TInt], ["hofs", TInt], ["sigMap", TInt]], TInt, [
    let_("b01", TInt, if_(call("map_has", id("hofs"), lit("array_length")), [call("encode_u32", id("b"), call("type_pool_get", id("sigMap"), lit("i"), lit(0x7F)))], [id("b")])),
    let_("b02", TInt, if_(call("map_has", id("hofs"), lit("array_isEmpty")), [call("encode_u32", id("b01"), call("type_pool_get", id("sigMap"), lit("i"), lit(0x7F)))], [id("b01")])),
    let_("b03", TInt, if_(call("map_has", id("hofs"), lit("array_get")), [call("encode_u32", id("b02"), call("type_pool_get", id("sigMap"), lit("ii"), lit(0x7F)))], [id("b02")])),
    let_("b04", TInt, if_(call("map_has", id("hofs"), lit("array_push")), [call("encode_u32", id("b03"), call("type_pool_get", id("sigMap"), lit("ii"), lit(0x7F)))], [id("b03")])),
    let_("b05", TInt, if_(call("map_has", id("hofs"), lit("array_set")), [call("encode_u32", id("b04"), call("type_pool_get", id("sigMap"), lit("iii"), lit(0x7F)))], [id("b04")])),
    let_("b06", TInt, if_(call("map_has", id("hofs"), lit("array_pop")), [call("encode_u32", id("b05"), call("type_pool_get", id("sigMap"), lit("i"), lit(0x7F)))], [id("b05")])),
    let_("b07", TInt, if_(call("map_has", id("hofs"), lit("array_concat")), [call("encode_u32", id("b06"), call("type_pool_get", id("sigMap"), lit("ii"), lit(0x7F)))], [id("b06")])),
    let_("b08", TInt, if_(call("map_has", id("hofs"), lit("array_slice")), [call("encode_u32", id("b07"), call("type_pool_get", id("sigMap"), lit("iii"), lit(0x7F)))], [id("b07")])),
    let_("b09", TInt, if_(call("map_has", id("hofs"), lit("array_contains")), [call("encode_u32", id("b08"), call("type_pool_get", id("sigMap"), lit("ii"), lit(0x7F)))], [id("b08")])),
    let_("b10", TInt, if_(call("map_has", id("hofs"), lit("array_reverse")), [call("encode_u32", id("b09"), call("type_pool_get", id("sigMap"), lit("i"), lit(0x7F)))], [id("b09")])),
    let_("b11", TInt, if_(call("map_has", id("hofs"), lit("string_concat")), [call("encode_u32", id("b10"), call("type_pool_get", id("sigMap"), lit("ii"), lit(0x7F)))], [id("b10")])),
    let_("b12", TInt, if_(call("map_has", id("hofs"), lit("string_length")), [call("encode_u32", id("b11"), call("type_pool_get", id("sigMap"), lit("i"), lit(0x7F)))], [id("b11")])),
    let_("b13", TInt, if_(call("map_has", id("hofs"), lit("substring")), [call("encode_u32", id("b12"), call("type_pool_get", id("sigMap"), lit("iii"), lit(0x7F)))], [id("b12")])),
    let_("b14", TInt, if_(call("map_has", id("hofs"), lit("intToString")), [call("encode_u32", id("b13"), call("type_pool_get", id("sigMap"), lit("i"), lit(0x7F)))], [id("b13")])),
    let_("b15", TInt, if_(call("map_has", id("hofs"), lit("string_charCodeAt")), [call("encode_u32", id("b14"), call("type_pool_get", id("sigMap"), lit("ii"), lit(0x7F)))], [id("b14")])),
    let_("bC1", TInt, if_(call("map_has", id("hofs"), lit("__array_push_cow")), [call("encode_u32", id("b15"), call("type_pool_get", id("sigMap"), lit("iii"), lit(0x7F)))], [id("b15")])),
    let_("bC2", TInt, if_(call("map_has", id("hofs"), lit("__array_set_cow")), [call("encode_u32", id("bC1"), call("type_pool_get", id("sigMap"), lit("iiii"), lit(0x7F)))], [id("bC1")])),
    let_("bC3", TInt, if_(call("map_has", id("hofs"), lit("__array_pop_cow")), [call("encode_u32", id("bC2"), call("type_pool_get", id("sigMap"), lit("ii"), lit(0x7F)))], [id("bC2")])),
    let_("bC4", TInt, if_(call("map_has", id("hofs"), lit("__string_concat_cow")), [call("encode_u32", id("bC3"), call("type_pool_get", id("sigMap"), lit("iii"), lit(0x7F)))], [id("bC3")])),
    let_("bC5", TInt, if_(call("map_has", id("hofs"), lit("__string_cmp")), [call("encode_u32", id("bC4"), call("type_pool_get", id("sigMap"), lit("ii"), lit(0x7F)))], [id("bC4")])),
    let_("b1", TInt, if_(call("map_has", id("hofs"), lit("array_map")), [call("encode_u32", id("bC5"), call("type_pool_get", id("sigMap"), lit("ii"), lit(0x7F)))], [id("bC5")])),
    let_("b2", TInt, if_(call("map_has", id("hofs"), lit("array_filter")), [call("encode_u32", id("b1"), call("type_pool_get", id("sigMap"), lit("ii"), lit(0x7F)))], [id("b1")])),
    let_("b3", TInt, if_(call("map_has", id("hofs"), lit("array_reduce")), [call("encode_u32", id("b2"), call("type_pool_get", id("sigMap"), lit("iii"), lit(0x7F)))], [id("b2")])),
    let_("b4", TInt, if_(call("map_has", id("hofs"), lit("array_find")), [call("encode_u32", id("b3"), call("type_pool_get", id("sigMap"), lit("ii"), lit(0x7F)))], [id("b3")])),
    let_("b5", TInt, if_(call("map_has", id("hofs"), lit("array_sort")), [call("encode_u32", id("b4"), call("type_pool_get", id("sigMap"), lit("ii"), lit(0x7F)))], [id("b4")])),
    let_("b6", TInt, if_(call("map_has", id("hofs"), lit("array_sortBy")), [call("encode_u32", id("b5"), call("type_pool_get", id("sigMap"), lit("ii"), lit(0x7F)))], [id("b5")])),
    let_("bR01", TInt, if_(call("map_has", id("hofs"), lit("string_trim")), [call("encode_u32", id("b6"), call("type_pool_get", id("sigMap"), lit("i"), lit(0x7F)))], [id("b6")])),
    let_("bR02", TInt, if_(call("map_has", id("hofs"), lit("toUpperCase")), [call("encode_u32", id("bR01"), call("type_pool_get", id("sigMap"), lit("i"), lit(0x7F)))], [id("bR01")])),
    let_("bR03", TInt, if_(call("map_has", id("hofs"), lit("toLowerCase")), [call("encode_u32", id("bR02"), call("type_pool_get", id("sigMap"), lit("i"), lit(0x7F)))], [id("bR02")])),
    let_("bR04", TInt, if_(call("map_has", id("hofs"), lit("string_startsWith")), [call("encode_u32", id("bR03"), call("type_pool_get", id("sigMap"), lit("ii"), lit(0x7F)))], [id("bR03")])),
    let_("bR05", TInt, if_(call("map_has", id("hofs"), lit("string_endsWith")), [call("encode_u32", id("bR04"), call("type_pool_get", id("sigMap"), lit("ii"), lit(0x7F)))], [id("bR04")])),
    let_("bR06", TInt, if_(call("map_has", id("hofs"), lit("string_contains")), [call("encode_u32", id("bR05"), call("type_pool_get", id("sigMap"), lit("ii"), lit(0x7F)))], [id("bR05")])),
    let_("bR07", TInt, if_(call("map_has", id("hofs"), lit("string_indexOf")), [call("encode_u32", id("bR06"), call("type_pool_get", id("sigMap"), lit("ii"), lit(0x7F)))], [id("bR06")])),
    let_("bR08", TInt, if_(call("map_has", id("hofs"), lit("string_contains_ci")), [call("encode_u32", id("bR07"), call("type_pool_get", id("sigMap"), lit("ii"), lit(0x7F)))], [id("bR07")])),
    let_("bR09", TInt, if_(call("map_has", id("hofs"), lit("string_glob_match")), [call("encode_u32", id("bR08"), call("type_pool_get", id("sigMap"), lit("ii"), lit(0x7F)))], [id("bR08")])),
    let_("bR10", TInt, if_(call("map_has", id("hofs"), lit("abs")), [call("encode_u32", id("bR09"), call("type_pool_get", id("sigMap"), lit("i"), lit(0x7F)))], [id("bR09")])),
    let_("bR11", TInt, if_(call("map_has", id("hofs"), lit("min")), [call("encode_u32", id("bR10"), call("type_pool_get", id("sigMap"), lit("ii"), lit(0x7F)))], [id("bR10")])),
    let_("bR12", TInt, if_(call("map_has", id("hofs"), lit("max")), [call("encode_u32", id("bR11"), call("type_pool_get", id("sigMap"), lit("ii"), lit(0x7F)))], [id("bR11")])),
    let_("bR13", TInt, if_(call("map_has", id("hofs"), lit("floor")), [call("encode_u32", id("bR12"), call("type_pool_get", id("sigMap"), lit("f"), lit(0x7F)))], [id("bR12")])),
    let_("bR14", TInt, if_(call("map_has", id("hofs"), lit("ceil")), [call("encode_u32", id("bR13"), call("type_pool_get", id("sigMap"), lit("f"), lit(0x7F)))], [id("bR13")])),
    let_("bR15", TInt, if_(call("map_has", id("hofs"), lit("round")), [call("encode_u32", id("bR14"), call("type_pool_get", id("sigMap"), lit("f"), lit(0x7F)))], [id("bR14")])),
    let_("bF01", TInt, if_(call("map_has", id("hofs"), lit("array_get_f64")), [call("encode_u32", id("bR15"), call("type_pool_get", id("sigMap"), lit("ii"), lit(0x7C)))], [id("bR15")])),
    let_("bF02", TInt, if_(call("map_has", id("hofs"), lit("array_push_f64")), [call("encode_u32", id("bF01"), call("type_pool_get", id("sigMap"), lit("if"), lit(0x7F)))], [id("bF01")])),
    let_("bF03", TInt, if_(call("map_has", id("hofs"), lit("__array_push_f64_cow")), [call("encode_u32", id("bF02"), call("type_pool_get", id("sigMap"), lit("ifi"), lit(0x7F)))], [id("bF02")])),
    let_("bF04", TInt, if_(call("map_has", id("hofs"), lit("array_set_f64")), [call("encode_u32", id("bF03"), call("type_pool_get", id("sigMap"), lit("iif"), lit(0x7F)))], [id("bF03")])),
    let_("bF05", TInt, if_(call("map_has", id("hofs"), lit("__array_set_f64_cow")), [call("encode_u32", id("bF04"), call("type_pool_get", id("sigMap"), lit("iifi"), lit(0x7F)))], [id("bF04")])),
    let_("bF06", TInt, if_(call("map_has", id("hofs"), lit("array_pop_f64")), [call("encode_u32", id("bF05"), call("type_pool_get", id("sigMap"), lit("i"), lit(0x7F)))], [id("bF05")])),
    let_("bF07", TInt, if_(call("map_has", id("hofs"), lit("__array_pop_f64_cow")), [call("encode_u32", id("bF06"), call("type_pool_get", id("sigMap"), lit("ii"), lit(0x7F)))], [id("bF06")])),
    let_("bF08", TInt, if_(call("map_has", id("hofs"), lit("array_concat_f64")), [call("encode_u32", id("bF07"), call("type_pool_get", id("sigMap"), lit("ii"), lit(0x7F)))], [id("bF07")])),
    let_("bF09", TInt, if_(call("map_has", id("hofs"), lit("array_slice_f64")), [call("encode_u32", id("bF08"), call("type_pool_get", id("sigMap"), lit("iii"), lit(0x7F)))], [id("bF08")])),
    let_("bF10", TInt, if_(call("map_has", id("hofs"), lit("array_reverse_f64")), [call("encode_u32", id("bF09"), call("type_pool_get", id("sigMap"), lit("i"), lit(0x7F)))], [id("bF09")])),
    let_("bF11", TInt, if_(call("map_has", id("hofs"), lit("array_contains_f64")), [call("encode_u32", id("bF10"), call("type_pool_get", id("sigMap"), lit("if"), lit(0x7F)))], [id("bF10")])),
    let_("bF12", TInt, if_(call("map_has", id("hofs"), lit("array_sortBy_f64")), [call("encode_u32", id("bF11"), call("type_pool_get", id("sigMap"), lit("ii"), lit(0x7F)))], [id("bF11")])),
    let_("bL01", TInt, if_(call("map_has", id("hofs"), lit("array_get_i64")), [call("encode_u32", id("bF12"), call("type_pool_get", id("sigMap"), lit("ii"), lit(0x7E)))], [id("bF12")])),
    let_("bL02", TInt, if_(call("map_has", id("hofs"), lit("array_push_i64")), [call("encode_u32", id("bL01"), call("type_pool_get", id("sigMap"), lit("il"), lit(0x7F)))], [id("bL01")])),
    let_("bL03", TInt, if_(call("map_has", id("hofs"), lit("__array_push_i64_cow")), [call("encode_u32", id("bL02"), call("type_pool_get", id("sigMap"), lit("ili"), lit(0x7F)))], [id("bL02")])),
    let_("bL04", TInt, if_(call("map_has", id("hofs"), lit("array_set_i64")), [call("encode_u32", id("bL03"), call("type_pool_get", id("sigMap"), lit("iil"), lit(0x7F)))], [id("bL03")])),
    let_("bL05", TInt, if_(call("map_has", id("hofs"), lit("__array_set_i64_cow")), [call("encode_u32", id("bL04"), call("type_pool_get", id("sigMap"), lit("iili"), lit(0x7F)))], [id("bL04")])),
    let_("bL06", TInt, if_(call("map_has", id("hofs"), lit("array_pop_i64")), [call("encode_u32", id("bL05"), call("type_pool_get", id("sigMap"), lit("i"), lit(0x7F)))], [id("bL05")])),
    let_("bL07", TInt, if_(call("map_has", id("hofs"), lit("__array_pop_i64_cow")), [call("encode_u32", id("bL06"), call("type_pool_get", id("sigMap"), lit("ii"), lit(0x7F)))], [id("bL06")])),
    let_("bL08", TInt, if_(call("map_has", id("hofs"), lit("array_concat_i64")), [call("encode_u32", id("bL07"), call("type_pool_get", id("sigMap"), lit("ii"), lit(0x7F)))], [id("bL07")])),
    let_("bL09", TInt, if_(call("map_has", id("hofs"), lit("array_slice_i64")), [call("encode_u32", id("bL08"), call("type_pool_get", id("sigMap"), lit("iii"), lit(0x7F)))], [id("bL08")])),
    let_("bL10", TInt, if_(call("map_has", id("hofs"), lit("array_reverse_i64")), [call("encode_u32", id("bL09"), call("type_pool_get", id("sigMap"), lit("i"), lit(0x7F)))], [id("bL09")])),
    let_("bL11", TInt, if_(call("map_has", id("hofs"), lit("array_contains_i64")), [call("encode_u32", id("bL10"), call("type_pool_get", id("sigMap"), lit("il"), lit(0x7F)))], [id("bL10")])),
    let_("bL12", TInt, if_(call("map_has", id("hofs"), lit("array_sortBy_i64")), [call("encode_u32", id("bL11"), call("type_pool_get", id("sigMap"), lit("ii"), lit(0x7F)))], [id("bL11")])),
    ...ROUND3_STAGE2_SPECS.map((spec, idx) =>
        let_(
            `bR3_${idx}`,
            TInt,
            if_(
                call("map_has", id("hofs"), lit(spec.name)),
                [call("encode_u32", id(idx === 0 ? "bL12" : `bR3_${idx - 1}`), call("type_pool_get", id("sigMap"), lit(spec.wasmParams), lit(spec.retWasm)))],
                [id(idx === 0 ? "bL12" : `bR3_${idx - 1}`)],
            ),
        ),
    ),
    id(`bR3_${ROUND3_STAGE2_SPECS.length - 1}`),
]);

const FN_EMIT_HOF_BODIES = fnDef("emit_hof_bodies", [["b", TInt], ["hofs", TInt], ["allocIdx", TInt], ["fnIdxMap", TInt], ["cb1Type", TInt], ["cb2Type", TInt], ["cb2F64Type", TInt], ["cb2I64Type", TInt], ["regexExecTier", TInt], ["extLensPtr", TInt]], TInt, [
    let_("b01", TInt, if_(call("map_has", id("hofs"), lit("array_length")), [call("bytes_concat", id("b"), call("emit_arr_len"))], [id("b")])),
    let_("b02", TInt, if_(call("map_has", id("hofs"), lit("array_isEmpty")), [call("bytes_concat", id("b01"), call("emit_arr_empty"))], [id("b01")])),
    let_("b03", TInt, if_(call("map_has", id("hofs"), lit("array_get")), [call("bytes_concat", id("b02"), call("emit_arr_get"))], [id("b02")])),
    let_("b04", TInt, if_(call("map_has", id("hofs"), lit("array_push")), [call("bytes_concat", id("b03"), call("emit_arr_push", id("allocIdx")))], [id("b03")])),
    let_("b05", TInt, if_(call("map_has", id("hofs"), lit("array_set")), [call("bytes_concat", id("b04"), call("emit_arr_set", id("allocIdx")))], [id("b04")])),
    let_("b06", TInt, if_(call("map_has", id("hofs"), lit("array_pop")), [call("bytes_concat", id("b05"), call("emit_arr_pop", id("allocIdx")))], [id("b05")])),
    let_("b07", TInt, if_(call("map_has", id("hofs"), lit("array_concat")), [call("bytes_concat", id("b06"), call("emit_arr_concat", id("allocIdx")))], [id("b06")])),
    let_("b08", TInt, if_(call("map_has", id("hofs"), lit("array_slice")), [call("bytes_concat", id("b07"), call("emit_arr_slice", id("allocIdx")))], [id("b07")])),
    let_("b09", TInt, if_(call("map_has", id("hofs"), lit("array_contains")), [call("bytes_concat", id("b08"), call("emit_arr_contains"))], [id("b08")])),
    let_("b10", TInt, if_(call("map_has", id("hofs"), lit("array_reverse")), [call("bytes_concat", id("b09"), call("emit_arr_reverse", id("allocIdx")))], [id("b09")])),
    let_("b11", TInt, if_(call("map_has", id("hofs"), lit("string_concat")), [call("bytes_concat", id("b10"), call("emit_str_concat", id("allocIdx")))], [id("b10")])),
    let_("b12", TInt, if_(call("map_has", id("hofs"), lit("string_length")), [call("bytes_concat", id("b11"), call("emit_str_len"))], [id("b11")])),
    let_("b13", TInt, if_(call("map_has", id("hofs"), lit("substring")), [call("bytes_concat", id("b12"), call("emit_substring", id("allocIdx")))], [id("b12")])),
    let_("b14", TInt, if_(call("map_has", id("hofs"), lit("intToString")), [call("bytes_concat", id("b13"), call("emit_int_to_str", id("allocIdx")))], [id("b13")])),
    let_("b15", TInt, if_(call("map_has", id("hofs"), lit("string_charCodeAt")), [call("bytes_concat", id("b14"), call("emit_str_char_code_at"))], [id("b14")])),
    let_("bC1", TInt, if_(call("map_has", id("hofs"), lit("__array_push_cow")), [call("bytes_concat", id("b15"), call("emit_arr_push_cow", id("allocIdx")))], [id("b15")])),
    let_("bC2", TInt, if_(call("map_has", id("hofs"), lit("__array_set_cow")), [call("bytes_concat", id("bC1"), call("emit_arr_set_cow", id("allocIdx")))], [id("bC1")])),
    let_("bC3", TInt, if_(call("map_has", id("hofs"), lit("__array_pop_cow")), [call("bytes_concat", id("bC2"), call("emit_arr_pop_cow", id("allocIdx")))], [id("bC2")])),
    let_("bC4", TInt, if_(call("map_has", id("hofs"), lit("__string_concat_cow")), [call("bytes_concat", id("bC3"), call("emit_str_concat_cow", id("allocIdx")))], [id("bC3")])),
    let_("bC5", TInt, if_(call("map_has", id("hofs"), lit("__string_cmp")), [call("bytes_concat", id("bC4"), call("emit_str_cmp"))], [id("bC4")])),
    let_("b1", TInt, if_(call("map_has", id("hofs"), lit("array_map")), [call("bytes_concat", id("bC5"), call("emit_hof_map", id("allocIdx"), id("cb1Type")))], [id("bC5")])),
    let_("b2", TInt, if_(call("map_has", id("hofs"), lit("array_filter")), [call("bytes_concat", id("b1"), call("emit_hof_filter", id("allocIdx"), id("cb1Type")))], [id("b1")])),
    let_("b3", TInt, if_(call("map_has", id("hofs"), lit("array_reduce")), [call("bytes_concat", id("b2"), call("emit_hof_reduce", id("cb2Type")))], [id("b2")])),
    let_("b4", TInt, if_(call("map_has", id("hofs"), lit("array_find")), [call("bytes_concat", id("b3"), call("emit_hof_find", id("allocIdx"), id("cb1Type")))], [id("b3")])),
    let_("b5", TInt, if_(call("map_has", id("hofs"), lit("array_sort")), [call("bytes_concat", id("b4"), call("emit_hof_sort", id("allocIdx"), id("cb2Type")))], [id("b4")])),
    let_("b6", TInt, if_(call("map_has", id("hofs"), lit("array_sortBy")), [call("bytes_concat", id("b5"), call("emit_hof_sort", id("allocIdx"), id("cb2Type")))], [id("b5")])),
    let_("bR01", TInt, if_(call("map_has", id("hofs"), lit("string_trim")), [call("bytes_concat", id("b6"), call("emit_str_trim", id("allocIdx")))], [id("b6")])),
    let_("bR02", TInt, if_(call("map_has", id("hofs"), lit("toUpperCase")), [call("bytes_concat", id("bR01"), call("emit_to_upper", id("allocIdx")))], [id("bR01")])),
    let_("bR03", TInt, if_(call("map_has", id("hofs"), lit("toLowerCase")), [call("bytes_concat", id("bR02"), call("emit_to_lower", id("allocIdx")))], [id("bR02")])),
    let_("bR04", TInt, if_(call("map_has", id("hofs"), lit("string_startsWith")), [call("bytes_concat", id("bR03"), call("emit_str_starts_with"))], [id("bR03")])),
    let_("bR05", TInt, if_(call("map_has", id("hofs"), lit("string_endsWith")), [call("bytes_concat", id("bR04"), call("emit_str_ends_with"))], [id("bR04")])),
    let_("bR06", TInt, if_(call("map_has", id("hofs"), lit("string_contains")), [call("bytes_concat", id("bR05"), call("emit_str_contains"))], [id("bR05")])),
    let_("bR07", TInt, if_(call("map_has", id("hofs"), lit("string_indexOf")), [call("bytes_concat", id("bR06"), call("emit_str_index_of"))], [id("bR06")])),
    let_("bR08", TInt, if_(call("map_has", id("hofs"), lit("string_contains_ci")), [call("bytes_concat", id("bR07"), call("emit_str_contains_ci"))], [id("bR07")])),
    let_("bR09", TInt, if_(call("map_has", id("hofs"), lit("string_glob_match")), [call("bytes_concat", id("bR08"), call("emit_str_glob_match"))], [id("bR08")])),
    let_("bR10", TInt, if_(call("map_has", id("hofs"), lit("abs")), [call("bytes_concat", id("bR09"), call("emit_math_abs"))], [id("bR09")])),
    let_("bR11", TInt, if_(call("map_has", id("hofs"), lit("min")), [call("bytes_concat", id("bR10"), call("emit_math_min"))], [id("bR10")])),
    let_("bR12", TInt, if_(call("map_has", id("hofs"), lit("max")), [call("bytes_concat", id("bR11"), call("emit_math_max"))], [id("bR11")])),
    let_("bR13", TInt, if_(call("map_has", id("hofs"), lit("floor")), [call("bytes_concat", id("bR12"), call("emit_math_floor"))], [id("bR12")])),
    let_("bR14", TInt, if_(call("map_has", id("hofs"), lit("ceil")), [call("bytes_concat", id("bR13"), call("emit_math_ceil"))], [id("bR13")])),
    let_("bR15", TInt, if_(call("map_has", id("hofs"), lit("round")), [call("bytes_concat", id("bR14"), call("emit_math_round"))], [id("bR14")])),
    let_("bF01", TInt, if_(call("map_has", id("hofs"), lit("array_get_f64")), [call("bytes_concat", id("bR15"), call("emit_arr_get_f64"))], [id("bR15")])),
    let_("bF02", TInt, if_(call("map_has", id("hofs"), lit("array_push_f64")), [call("bytes_concat", id("bF01"), call("emit_arr_push_f64", id("allocIdx")))], [id("bF01")])),
    let_("bF03", TInt, if_(call("map_has", id("hofs"), lit("__array_push_f64_cow")), [call("bytes_concat", id("bF02"), call("emit_arr_push_f64_cow", id("allocIdx")))], [id("bF02")])),
    let_("bF04", TInt, if_(call("map_has", id("hofs"), lit("array_set_f64")), [call("bytes_concat", id("bF03"), call("emit_arr_set_f64", id("allocIdx")))], [id("bF03")])),
    let_("bF05", TInt, if_(call("map_has", id("hofs"), lit("__array_set_f64_cow")), [call("bytes_concat", id("bF04"), call("emit_arr_set_f64_cow", id("allocIdx")))], [id("bF04")])),
    let_("bF06", TInt, if_(call("map_has", id("hofs"), lit("array_pop_f64")), [call("bytes_concat", id("bF05"), call("emit_arr_pop_f64", id("allocIdx")))], [id("bF05")])),
    let_("bF07", TInt, if_(call("map_has", id("hofs"), lit("__array_pop_f64_cow")), [call("bytes_concat", id("bF06"), call("emit_arr_pop_f64_cow", id("allocIdx")))], [id("bF06")])),
    let_("bF08", TInt, if_(call("map_has", id("hofs"), lit("array_concat_f64")), [call("bytes_concat", id("bF07"), call("emit_arr_concat_f64", id("allocIdx")))], [id("bF07")])),
    let_("bF09", TInt, if_(call("map_has", id("hofs"), lit("array_slice_f64")), [call("bytes_concat", id("bF08"), call("emit_arr_slice_f64", id("allocIdx")))], [id("bF08")])),
    let_("bF10", TInt, if_(call("map_has", id("hofs"), lit("array_reverse_f64")), [call("bytes_concat", id("bF09"), call("emit_arr_reverse_f64", id("allocIdx")))], [id("bF09")])),
    let_("bF11", TInt, if_(call("map_has", id("hofs"), lit("array_contains_f64")), [call("bytes_concat", id("bF10"), call("emit_arr_contains_f64"))], [id("bF10")])),
    let_("bF12", TInt, if_(call("map_has", id("hofs"), lit("array_sortBy_f64")), [call("bytes_concat", id("bF11"), call("emit_arr_sortby_f64", id("allocIdx"), id("cb2F64Type")))], [id("bF11")])),
    let_("bL01", TInt, if_(call("map_has", id("hofs"), lit("array_get_i64")), [call("bytes_concat", id("bF12"), call("emit_arr_get_i64"))], [id("bF12")])),
    let_("bL02", TInt, if_(call("map_has", id("hofs"), lit("array_push_i64")), [call("bytes_concat", id("bL01"), call("emit_arr_push_i64", id("allocIdx")))], [id("bL01")])),
    let_("bL03", TInt, if_(call("map_has", id("hofs"), lit("__array_push_i64_cow")), [call("bytes_concat", id("bL02"), call("emit_arr_push_i64_cow", id("allocIdx")))], [id("bL02")])),
    let_("bL04", TInt, if_(call("map_has", id("hofs"), lit("array_set_i64")), [call("bytes_concat", id("bL03"), call("emit_arr_set_i64", id("allocIdx")))], [id("bL03")])),
    let_("bL05", TInt, if_(call("map_has", id("hofs"), lit("__array_set_i64_cow")), [call("bytes_concat", id("bL04"), call("emit_arr_set_i64_cow", id("allocIdx")))], [id("bL04")])),
    let_("bL06", TInt, if_(call("map_has", id("hofs"), lit("array_pop_i64")), [call("bytes_concat", id("bL05"), call("emit_arr_pop_i64", id("allocIdx")))], [id("bL05")])),
    let_("bL07", TInt, if_(call("map_has", id("hofs"), lit("__array_pop_i64_cow")), [call("bytes_concat", id("bL06"), call("emit_arr_pop_i64_cow", id("allocIdx")))], [id("bL06")])),
    let_("bL08", TInt, if_(call("map_has", id("hofs"), lit("array_concat_i64")), [call("bytes_concat", id("bL07"), call("emit_arr_concat_i64", id("allocIdx")))], [id("bL07")])),
    let_("bL09", TInt, if_(call("map_has", id("hofs"), lit("array_slice_i64")), [call("bytes_concat", id("bL08"), call("emit_arr_slice_i64", id("allocIdx")))], [id("bL08")])),
    let_("bL10", TInt, if_(call("map_has", id("hofs"), lit("array_reverse_i64")), [call("bytes_concat", id("bL09"), call("emit_arr_reverse_i64", id("allocIdx")))], [id("bL09")])),
    let_("bL11", TInt, if_(call("map_has", id("hofs"), lit("array_contains_i64")), [call("bytes_concat", id("bL10"), call("emit_arr_contains_i64"))], [id("bL10")])),
    let_("bL12", TInt, if_(call("map_has", id("hofs"), lit("array_sortBy_i64")), [call("bytes_concat", id("bL11"), call("emit_arr_sortby_i64", id("allocIdx"), id("cb2I64Type")))], [id("bL11")])),
    ...ROUND3_STAGE2_SPECS.map((spec, idx) => {
        const prevName = idx === 0 ? "bL12" : `bR3_${idx - 1}`;
        if (
            spec.name === "__regex_exec_compiled_lean"
            || spec.name === "__regex_exec_compiled_cls"
            || spec.name === "__regex_exec_compiled_nolazy"
        ) {
            return let_(`bR3_${idx}`, TInt, id(prevName));
        }
        const buildArgs = (s: Round3Stage2Spec): Expression[] => {
            const args: Expression[] = [];
            if (s.needsAlloc) args.push(id("allocIdx"));
            for (const depName of s.usedDeps) {
                args.push(call("map_get", id("fnIdxMap"), lit(depName), lit(0)));
            }
            return args;
        };
        const emitArgs = buildArgs(spec);
        if (spec.name === "__regex_exec_compiled") {
            const leanSpec = INTERNAL_HELPER_SPECS.find(s => s.name === "__regex_exec_compiled_lean")!;
            const clsSpec = INTERNAL_HELPER_SPECS.find(s => s.name === "__regex_exec_compiled_cls")!;
            const noLazySpec = INTERNAL_HELPER_SPECS.find(s => s.name === "__regex_exec_compiled_nolazy")!;
            return let_(
                `bR3_${idx}`,
                TInt,
                if_(
                    call("map_has", id("hofs"), lit(spec.name)),
                    [if_(
                        bin("==", id("regexExecTier"), lit(0)),
                        [call("bytes_concat", id(prevName), call(leanSpec.emitFnName, ...buildArgs(leanSpec)))],
                        [if_(
                            bin("==", id("regexExecTier"), lit(1)),
                            [call("bytes_concat", id(prevName), call(clsSpec.emitFnName, ...buildArgs(clsSpec)))],
                            [if_(
                                bin("==", id("regexExecTier"), lit(2)),
                                [call("bytes_concat", id(prevName), call(noLazySpec.emitFnName, ...buildArgs(noLazySpec)))],
                                [call("bytes_concat", id(prevName), call(spec.emitFnName, ...emitArgs))],
                            )],
                        )],
                    )],
                    [id(prevName)],
                ),
            );
        }
        if (spec.name === "bytes_length") {
            return let_(
                `bR3_${idx}`,
                TInt,
                if_(
                    call("map_has", id("hofs"), lit("bytes_length")),
                    [call("bytes_concat", id(prevName), call(spec.emitFnName, id("extLensPtr")))],
                    [id(prevName)],
                ),
            );
        }
        return let_(
            `bR3_${idx}`,
            TInt,
            if_(
                call("map_has", id("hofs"), lit(spec.name)),
                [call("bytes_concat", id(prevName), call(spec.emitFnName, ...emitArgs))],
                [id(prevName)],
            ),
        );
    }),
    id(`bR3_${ROUND3_STAGE2_SPECS.length - 1}`),
]);

// Flatten array of modules recursively into defMap & impMap
const FN_FLATTEN_MODS_DEFS = fnDef("flatten_mods_defs", [["arr", TInt], ["idx", TInt], ["len", TInt], ["m", TInt], ["cnt", TInt]], TInt, [
    if_(bin(">=", id("idx"), id("len")), [id("m")], [
        let_("mod0", TInt, call("json_at", id("arr"), id("idx"))),
        let_("defs", TInt, call("json_field", id("mod0"), lit("definitions"))),
        let_("dlen", TInt, call("json_len", id("defs"))),
        let_("m1", TInt, call("copy_arr_to_map", id("m"), id("cnt"), id("defs"), lit(0), id("dlen"))),
        call("flatten_mods_defs", id("arr"), bin("+", id("idx"), lit(1)), id("len"), id("m1"), bin("+", id("cnt"), id("dlen"))),
    ]),
]);

const FN_FLATTEN_MODS_DEF_CNT = fnDef("flatten_mods_def_cnt", [["arr", TInt], ["idx", TInt], ["len", TInt], ["cnt", TInt]], TInt, [
    if_(bin(">=", id("idx"), id("len")), [id("cnt")], [
        let_("mod0", TInt, call("json_at", id("arr"), id("idx"))),
        call("flatten_mods_def_cnt", id("arr"), bin("+", id("idx"), lit(1)), id("len"), bin("+", id("cnt"), call("json_len", call("json_field", id("mod0"), lit("definitions"))))),
    ]),
]);

const FN_FLATTEN_MODS_IMPS = fnDef("flatten_mods_imps", [["arr", TInt], ["idx", TInt], ["len", TInt], ["m", TInt], ["cnt", TInt]], TInt, [
    if_(bin(">=", id("idx"), id("len")), [id("m")], [
        let_("mod0", TInt, call("json_at", id("arr"), id("idx"))),
        let_("imps", TInt, call("json_field", id("mod0"), lit("imports"))),
        let_("ilen", TInt, call("json_len", id("imps"))),
        let_("m1", TInt, call("copy_arr_to_map", id("m"), id("cnt"), id("imps"), lit(0), id("ilen"))),
        call("flatten_mods_imps", id("arr"), bin("+", id("idx"), lit(1)), id("len"), id("m1"), bin("+", id("cnt"), id("ilen"))),
    ]),
]);

const FN_FLATTEN_MODS_IMP_CNT = fnDef("flatten_mods_imp_cnt", [["arr", TInt], ["idx", TInt], ["len", TInt], ["cnt", TInt]], TInt, [
    if_(bin(">=", id("idx"), id("len")), [id("cnt")], [
        let_("mod0", TInt, call("json_at", id("arr"), id("idx"))),
        call("flatten_mods_imp_cnt", id("arr"), bin("+", id("idx"), lit(1)), id("len"), bin("+", id("cnt"), call("json_len", call("json_field", id("mod0"), lit("imports"))))),
    ]),
]);

const FN_SCAN_MOD_IDS = fnDef("scan_mod_ids", [["res", TScanRes], ["arr", TInt], ["idx", TInt], ["len", TInt]], TScanRes, [
    if_(bin(">=", id("idx"), id("len")), [id("res")], [
        call("scan_mod_ids", call("scan_id", id("res"), call("json_at", id("arr"), id("idx"))), id("arr"), bin("+", id("idx"), lit(1)), id("len")),
    ]),
]);

// Transitive Call-Graph Effect Checker (pure Edict — strict O(V + E)!)
// Threads a single persistent `visited` HAMT map across every DFS step and across
// all pure functions so each node and edge in the call graph is visited at most once.
const FN_FIND_IO_NEIGHBORS = fnDef("find_io_neighbors", [
    ["caller", TStr], ["idx", TInt], ["cnt", TInt], ["edges", TInt], ["edgeCnt", TInt], ["fnIsIo", TInt], ["visited", TInt],
], TEffRes, [
    if_(bin(">=", id("idx"), id("cnt")), [recExpr("EffRes", { visited: id("visited"), bad: lit("") })], [
        let_("callee", TStr, call("map_get", id("edges"), bin("+", bin("+", id("caller"), lit("#")), call("intToString", id("idx"))), lit(""))),
        if_(
            bin("!=", call("map_get", id("fnIsIo"), id("callee"), lit(0)), lit(0)),
            [recExpr("EffRes", { visited: id("visited"), bad: id("callee") })],
            [
                let_("sub", TEffRes, call("find_io_dfs", id("callee"), id("edges"), id("edgeCnt"), id("fnIsIo"), id("visited"))),
                if_(
                    bin("!=", acc(id("sub"), "bad"), lit("")),
                    [id("sub")],
                    [call("find_io_neighbors", id("caller"), bin("+", id("idx"), lit(1)), id("cnt"), id("edges"), id("edgeCnt"), id("fnIsIo"), acc(id("sub"), "visited"))],
                ),
            ],
        ),
    ]),
]);

const FN_FIND_IO_DFS = fnDef("find_io_dfs", [
    ["cur", TStr], ["edges", TInt], ["edgeCnt", TInt], ["fnIsIo", TInt], ["visited", TInt],
], TEffRes, [
    if_(call("map_has", id("visited"), id("cur")), [recExpr("EffRes", { visited: id("visited"), bad: lit("") })], [
        let_("v2", TInt, call("map_set", id("visited"), id("cur"), lit(1))),
        let_("cnt", TInt, call("map_get", id("edgeCnt"), id("cur"), lit(0))),
        call("find_io_neighbors", id("cur"), lit(0), id("cnt"), id("edges"), id("edgeCnt"), id("fnIsIo"), id("v2")),
    ]),
]);

const FN_CHECK_EFFECTS = fnDef("check_effects", [
    ["defMap", TInt], ["idx", TInt], ["len", TInt], ["ctx", TModCtx], ["edges", TInt], ["edgeCnt", TInt], ["pureVis", TInt],
], TStr, [
    if_(bin(">=", id("idx"), id("len")), [lit("")], [
        let_("d", TInt, call("map_get", id("defMap"), call("intToString", id("idx")), lit(-1))),
        let_("k", TStr, call("json_field_str", id("d"), lit("kind"))),
        if_(
            bin("==", id("k"), lit("fn")),
            [
                let_("fname", TStr, call("json_field_str", id("d"), lit("name"))),
                if_(
                    bin("and",
                        call("map_has", acc(id("ctx"), "fnIdx"), id("fname")),
                        bin("and",
                            bin("==", call("map_get", acc(id("ctx"), "fnIsIo"), id("fname"), lit(0)), lit(0)),
                            un("not", call("map_has", id("pureVis"), id("fname"))),
                        ),
                    ),
                    [
                        let_("res", TEffRes, call("find_io_dfs", id("fname"), id("edges"), id("edgeCnt"), acc(id("ctx"), "fnIsIo"), id("pureVis"))),
                        if_(
                            bin("!=", acc(id("res"), "bad"), lit("")),
                            [bin("+", bin("+", bin("+", bin("+", lit("{\"error\":\"effect_violation\",\"function\":\""), id("fname")), lit("\",\"callee\":\"")), acc(id("res"), "bad")), lit("\",\"required\":\"io\"}"))],
                            [call("check_effects", id("defMap"), bin("+", id("idx"), lit(1)), id("len"), id("ctx"), id("edges"), id("edgeCnt"), acc(id("res"), "visited"))],
                        ),
                    ],
                    [call("check_effects", id("defMap"), bin("+", id("idx"), lit(1)), id("len"), id("ctx"), id("edges"), id("edgeCnt"), id("pureVis"))],
                ),
            ],
            [call("check_effects", id("defMap"), bin("+", id("idx"), lit(1)), id("len"), id("ctx"), id("edges"), id("edgeCnt"), id("pureVis"))],
        ),
    ]),
]);

const FN_COMPILE_MODULE_EX = fnDef("compile_module_ex", [["jsonStr", TStr], ["runChecks", TBool]], TCompileOut, [
    let_("parsed", { kind: "result", ok: TInt, err: TStr }, call("json_parse", id("jsonStr"))),
    if_(
        un("not", call("isOk", id("parsed"))),
        [recExpr("CompileOut", {
            ok: lit(false),
            wasmBytes: call("bytes_new"),
            err: bin("+", bin("+", lit("{\"error\":\"invalid_json\",\"detail\":\""), call("unwrapErrOr", id("parsed"), lit("parse error"))), lit("\"}")),
        })],
        [
            let_("root0", TInt, call("unwrapOkOr", id("parsed"), lit(-1))),
            let_("rootExp", TInt, call("compact_expand_root", id("root0"))),
            let_("migRes", TMigrateRes, call("migrate_ast_root", id("rootExp"))),
            if_(
                bin("!=", acc(id("migRes"), "err"), lit("")),
                [recExpr("CompileOut", { ok: lit(false), wasmBytes: call("bytes_new"), err: acc(id("migRes"), "err") })],
                [
            let_("root", TInt, acc(id("migRes"), "node")),
            let_("rk", TStr, call("json_kind", id("root"))),
            let_("isMulti", TBool, bin("==", id("rk"), lit("array"))),
            let_("isSingle", TBool, bin("and", bin("==", id("rk"), lit("object")), bin("==", call("json_field_str", id("root"), lit("kind")), lit("module")))),
            if_(
                un("not", bin("or", id("isMulti"), id("isSingle"))),
                [recExpr("CompileOut", { ok: lit(false), wasmBytes: call("bytes_new"), err: lit("{\"error\":\"invalid_module\",\"expected\":\"module\"}") })],
                [
                    // Flatten single or multi-module into unified (defMap, dlen) and (impMap, ilen)
                    let_("defMap", TInt, if_(id("isMulti"),
                        [call("flatten_mods_defs", id("root"), lit(0), call("json_len", id("root")), call("map_new"), lit(0))],
                        [call("copy_arr_to_map", call("map_new"), lit(0), call("json_field", id("root"), lit("definitions")), lit(0), call("json_len", call("json_field", id("root"), lit("definitions"))))])),
                    let_("dlen", TInt, if_(id("isMulti"),
                        [call("flatten_mods_def_cnt", id("root"), lit(0), call("json_len", id("root")), lit(0))],
                        [call("json_len", call("json_field", id("root"), lit("definitions")))])),
                    let_("impMap", TInt, if_(id("isMulti"),
                        [call("flatten_mods_imps", id("root"), lit(0), call("json_len", id("root")), call("map_new"), lit(0))],
                        [if_(call("json_has", id("root"), lit("imports")),
                            [call("copy_arr_to_map", call("map_new"), lit(0), call("json_field", id("root"), lit("imports")), lit(0), call("json_len", call("json_field", id("root"), lit("imports"))))],
                            [call("map_new")])])),
                    let_("ilen", TInt, if_(id("isMulti"),
                        [call("flatten_mods_imp_cnt", id("root"), lit(0), call("json_len", id("root")), lit(0))],
                        [if_(call("json_has", id("root"), lit("imports")), [call("json_len", call("json_field", id("root"), lit("imports")))], [lit(0)])])),

                    // Pass 0: Schema version & structural validation (v3 checker — skipped in compile_checked)
                    let_("preErr", TStr, if_(id("runChecks"), [call("check_module_v3_pre", id("root"), id("isMulti"), id("defMap"), id("dlen"))], [lit("")])),
                    if_(
                        bin("!=", id("preErr"), lit("")),
                        [recExpr("CompileOut", { ok: lit(false), wasmBytes: call("bytes_new"), err: id("preErr") })],
                        [
                    let_("definedNames", TInt, call("collect_def_names", call("map_new"), id("defMap"), lit(0), id("dlen"))),
                    let_("aliasMap0a", TInt, call("collect_type_aliases", call("map_new"), id("defMap"), lit(0), id("dlen"))),
                    let_("aliasMap0", TInt, call("collect_type_aliases", id("aliasMap0a"), id("defMap"), lit(0), id("dlen"))),
                    let_("fnRetMap0", TInt, call("collect_fn_rets", id("aliasMap0"), id("defMap"), lit(0), id("dlen"))),
                    let_("cowRoMap0", TInt, call("cow_compute_ro_map", id("defMap"), id("dlen"), id("aliasMap0"), id("definedNames"))),
                    let_("stInit", TStrTable, recExpr("StrTable", {
                        offsets: call("map_new"),
                        data: call("pad_zero", call("bytes_new"), lit(8)),
                        nextOff: lit(8),
                    })),
                    let_("bmetaParsed", TInt, call("unwrapOkOr", call("json_parse", lit(BUILTIN_META_JSON)), lit(-1))),
                    let_("nfaHostMod", TInt, if_(id("isMulti"),
                        [if_(bin(">", call("json_len", id("root")), lit(0)), [call("json_at", id("root"), lit(0))], [lit(-1)])],
                        [id("root")])),
                    let_("staticNfasNode", TInt, if_(
                        bin("and", bin(">=", id("nfaHostMod"), lit(0)), call("json_has", id("nfaHostMod"), lit("__staticNfas"))),
                        [call("json_field", id("nfaHostMod"), lit("__staticNfas"))],
                        [lit(-1)],
                    )),
                    let_("provenSafeNode", TInt, if_(
                        bin("and", bin(">=", id("nfaHostMod"), lit(0)), call("json_has", id("nfaHostMod"), lit("__provenSafe"))),
                        [call("json_field", id("nfaHostMod"), lit("__provenSafe"))],
                        [lit(-1)],
                    )),
                    let_("hasMaxMem", TBool, bin("and", bin(">=", id("nfaHostMod"), lit(0)), call("json_has", id("nfaHostMod"), lit("__maxMemoryPages")))),
                    let_("maxMemNode", TInt, if_(id("hasMaxMem"), [call("json_field", id("nfaHostMod"), lit("__maxMemoryPages"))], [lit(-1)])),
                    let_("hasDebugKey", TBool, bin("and", bin(">=", id("nfaHostMod"), lit(0)), call("json_has", id("nfaHostMod"), lit("__debugMode")))),
                    let_("debugNode", TInt, if_(id("hasDebugKey"), [call("json_field", id("nfaHostMod"), lit("__debugMode"))], [lit(-1)])),
                    let_("debugKind", TStr, if_(bin(">=", id("debugNode"), lit(0)), [call("json_kind", id("debugNode"))], [lit("")])),
                    let_("debugMode", TBool, if_(
                        bin("==", id("debugKind"), lit("bool")),
                        [call("json_bool", id("debugNode"))],
                        [if_(bin("==", id("debugKind"), lit("number")), [bin("!=", call("json_int", id("debugNode")), lit(0))], [lit(false)])],
                    )),
                    let_("scanBase", TScanRes, recExpr("ScanRes", {
                        bmeta: id("bmetaParsed"),
                        fnRetMap: id("fnRetMap0"),
                        strTable: id("stInit"),
                        seenIds: call("map_new"),
                        builtins: call("map_new"),
                        builtinList: call("map_new"),
                        builtinCount: lit(0),
                        hofs: call("map_new"),
                        extImps: call("map_new"),
                        extImpMod: call("map_new"),
                        extImpParams: call("map_new"),
                        extImpRetW: call("map_new"),
                        extImpRetE: call("map_new"),
                        extImpList: call("map_new"),
                        extImpCount: lit(0),
                        lamIdMap: call("map_new"),
                        lamNodes: call("map_new"),
                        lamNames: call("map_new"),
                        lamCapCount: call("map_new"),
                        lamCapName: call("map_new"),
                        lamCapWasm: call("map_new"),
                        lamCapEdict: call("map_new"),
                        lamCount: lit(0),
                        indSigs: call("map_new"),
                        indSigList: call("map_new"),
                        indSigRet: call("map_new"),
                        indSigCount: lit(0),
                        callEdges: call("map_new"),
                        callEdgeCnt: call("map_new"),
                        firstClassFns: call("map_new"),
                        strConcatShadowed: call("map_has", id("definedNames"), lit("string_concat")),
                        hasFloatArr: lit(false),
                        hasInt64Arr: lit(false),
                        hasBytes: lit(false),
                        regexFeatMask: lit(0),
                        staticNfas: id("staticNfasNode"),
                        provenSafe: id("provenSafeNode"),
                        cowRoMap: id("cowRoMap0"),
                        defNames: id("definedNames"),
                        checkIds: id("runChecks"),
                        debugMode: id("debugMode"),
                        err: lit(""),
                    })),
                    let_("scan0", TScanRes, if_(id("isMulti"),
                        [call("scan_mod_ids", id("scanBase"), id("root"), lit(0), call("json_len", id("root")))],
                        [call("scan_id", id("scanBase"), id("root"))])),
                    let_("scan1", TScanRes, call("scan_imp_map", id("scan0"), id("impMap"), lit(0), id("ilen"), id("definedNames"))),
                    let_("scan2a", TScanRes, call("scan_def_map", id("scan1"), id("defMap"), lit(0), id("dlen"))),
                    let_("scan2", TScanRes, if_(bin("!=", acc(id("scan2a"), "err"), lit("")), [id("scan2a")], [call("scan_add_arr64_hofs", id("scan2a"))])),
                    if_(
                        bin("!=", acc(id("scan2"), "err"), lit("")),
                        [recExpr("CompileOut", { ok: lit(false), wasmBytes: call("bytes_new"), err: acc(id("scan2"), "err") })],
                        [
                            // Pass 2: Built-in QF-LIA Contract Verifier (skipped in compile_checked)
                            let_("contractErr", TStr, if_(id("runChecks"), [call("verify_contracts", id("defMap"), lit(0), id("dlen"))], [lit("")])),
                            if_(
                                bin("!=", id("contractErr"), lit("")),
                                [recExpr("CompileOut", { ok: lit(false), wasmBytes: call("bytes_new"), err: id("contractErr") })],
                                [
                                    // Pass 3: Reachability tree-shaking (DCE from main + compile_checked + export: true!)
                                    let_("hasExportRoot", TBool, call("has_export_roots", id("defMap"), lit(0), id("dlen"))),
                                    let_("reachable", TInt, if_(id("hasExportRoot"), [
                                        call("mark_reachable_exports", id("defMap"), lit(0), id("dlen"), call("map_new"), acc(id("scan2"), "callEdges"), acc(id("scan2"), "callEdgeCnt")),
                                    ], [call("map_new")])),

                                    // Pass 4: Build ModCtx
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
                                        fnParamEdict: call("map_new"),
                                        fnIsUser: call("map_new"),
                                        fnIsIo: call("map_new"),
                                        fnTableIdx: call("map_new"),
                                        constIdx: call("map_new"),
                                        constWasm: call("map_new"),
                                        constEdict: call("map_new"),
                                        recSize: call("map_new"),
                                        recFieldOff: call("map_new"),
                                        recFieldWasm: call("map_new"),
                                        recFieldEdict: id("aliasMap0"),
                                        enumTag: id("eTag0"),
                                        enumSize: id("eSz0"),
                                        enumFieldOff: id("eOff0"),
                                        enumFieldWasm: call("map_new"),
                                        enumIdxOff: id("eIOff0"),
                                        enumIdxWasm: call("map_new"),
                                        enumIdxEdict: call("map_new"),
                                        strOffsets: acc(acc(id("scan2"), "strTable"), "offsets"),
                                        staticNfas: id("staticNfasNode"),
                                        provenSafe: id("provenSafeNode"),
                                        cowRoMap: id("cowRoMap0"),
                                        defNames: id("definedNames"),
                                        leafDefs: call("map_new"),
                                        strConcatShadowed: acc(id("scan2"), "strConcatShadowed"),
                                        debugMode: id("debugMode"),
                                        traceEnterFnIdx: lit(-1),
                                        traceExitFnIdx: lit(-1),
                                        lamIdMap: acc(id("scan2"), "lamIdMap"),
                                        lamCapCount: acc(id("scan2"), "lamCapCount"),
                                        lamCapName: acc(id("scan2"), "lamCapName"),
                                        lamCapWasm: acc(id("scan2"), "lamCapWasm"),
                                        lamCapEdict: acc(id("scan2"), "lamCapEdict"),
                                        typeSigMap: call("map_new"),
                                        allNames: call("map_new"),
                                        allNameCnt: lit(0),
                                        allocFnIdx: lit(0),
                                        strEqFnIdx: lit(1),
                                        strConcatFnIdx: lit(-1),
                                        intToStrFnIdx: lit(-1),
                                        floatToStrFnIdx: lit(-1),
                                        boolToStrFnIdx: lit(-1),
                                        int64ToStrFnIdx: lit(-1),
                                        nextFnIdx: lit(0),
                                        nextGlobalIdx: lit(2),
                                        nextTableIdx: lit(0),
                                        err: lit(""),
                                    })),
                                    let_("bCount", TInt, acc(id("scan2"), "builtinCount")),
                                    let_("extCount", TInt, acc(id("scan2"), "extImpCount")),
                                    let_("dbgImpCnt", TInt, if_(id("debugMode"), [lit(2)], [lit(0)])),
                                    let_("totImports", TInt, bin("+", bin("+", id("bCount"), id("extCount")), id("dbgImpCnt"))),
                                    let_("traceEnterIdx", TInt, if_(id("debugMode"), [bin("+", id("bCount"), id("extCount"))], [lit(-1)])),
                                    let_("traceExitIdx", TInt, if_(id("debugMode"), [bin("+", bin("+", id("bCount"), id("extCount")), lit(1))], [lit(-1)])),
                                    let_("ctx1", TModCtx, call("reg_builtins", id("ctx0"), id("scan2"), lit(0), id("bCount"))),
                                    let_("ctx2", TModCtx, call("reg_ext_imps", id("ctx1"), id("scan2"), lit(0), id("extCount"))),
                                    // Reserve 6 internal helpers: totImports+0=__alloc, +1=__string_eq, +2..5=heap exports
                                    let_("ctx3", TModCtx, updateModCtx("ctx2", {
                                        allocFnIdx: id("totImports"),
                                        strEqFnIdx: bin("+", id("totImports"), lit(1)),
                                        traceEnterFnIdx: id("traceEnterIdx"),
                                        traceExitFnIdx: id("traceExitIdx"),
                                        nextFnIdx: bin("+", id("totImports"), lit(6)),
                                    })),
                                    // Register any used WASM-native array, string, and HOF builtins right after helpers!
                                    let_("cR01", TModCtx, call("reg_hof_one", id("ctx3"), id("scan2"), lit("array_length"), lit("i"), lit("Int"))),
                                    let_("cR02", TModCtx, call("reg_hof_one", id("cR01"), id("scan2"), lit("array_isEmpty"), lit("i"), lit("Bool"))),
                                    let_("cR03", TModCtx, call("reg_hof_one", id("cR02"), id("scan2"), lit("array_get"), lit("ii"), lit("Int"))),
                                    let_("cR04", TModCtx, call("reg_hof_one", id("cR03"), id("scan2"), lit("array_push"), lit("ii"), lit("Array"))),
                                    let_("cR05", TModCtx, call("reg_hof_one", id("cR04"), id("scan2"), lit("array_set"), lit("iii"), lit("Array"))),
                                    let_("cR06", TModCtx, call("reg_hof_one", id("cR05"), id("scan2"), lit("array_pop"), lit("i"), lit("Array"))),
                                    let_("cR07", TModCtx, call("reg_hof_one", id("cR06"), id("scan2"), lit("array_concat"), lit("ii"), lit("Array"))),
                                    let_("cR08", TModCtx, call("reg_hof_one", id("cR07"), id("scan2"), lit("array_slice"), lit("iii"), lit("Array"))),
                                    let_("cR09", TModCtx, call("reg_hof_one", id("cR08"), id("scan2"), lit("array_contains"), lit("ii"), lit("Bool"))),
                                    let_("cR10", TModCtx, call("reg_hof_one", id("cR09"), id("scan2"), lit("array_reverse"), lit("i"), lit("Array"))),
                                    let_("cR11", TModCtx, call("reg_hof_one", id("cR10"), id("scan2"), lit("string_concat"), lit("ii"), lit("String"))),
                                    let_("cR12", TModCtx, call("reg_hof_one", id("cR11"), id("scan2"), lit("string_length"), lit("i"), lit("Int"))),
                                    let_("cR13", TModCtx, call("reg_hof_one", id("cR12"), id("scan2"), lit("substring"), lit("iii"), lit("String"))),
                                    let_("cR14", TModCtx, call("reg_hof_one", id("cR13"), id("scan2"), lit("intToString"), lit("i"), lit("String"))),
                                    let_("cR15", TModCtx, call("reg_hof_one", id("cR14"), id("scan2"), lit("string_charCodeAt"), lit("ii"), lit("Int"))),
                                    let_("cC1", TModCtx, call("reg_hof_one", id("cR15"), id("scan2"), lit("__array_push_cow"), lit("iii"), lit("Array"))),
                                    let_("cC2", TModCtx, call("reg_hof_one", id("cC1"), id("scan2"), lit("__array_set_cow"), lit("iiii"), lit("Array"))),
                                    let_("cC3", TModCtx, call("reg_hof_one", id("cC2"), id("scan2"), lit("__array_pop_cow"), lit("ii"), lit("Array"))),
                                    let_("cC4", TModCtx, call("reg_hof_one", id("cC3"), id("scan2"), lit("__string_concat_cow"), lit("iii"), lit("String"))),
                                    let_("cC5", TModCtx, call("reg_hof_one", id("cC4"), id("scan2"), lit("__string_cmp"), lit("ii"), lit("Int"))),
                                    let_("cH1", TModCtx, call("reg_hof_one", id("cC5"), id("scan2"), lit("array_map"), lit("ii"), lit("Array"))),
                                    let_("cH2", TModCtx, call("reg_hof_one", id("cH1"), id("scan2"), lit("array_filter"), lit("ii"), lit("Array"))),
                                    let_("cH3", TModCtx, call("reg_hof_one", id("cH2"), id("scan2"), lit("array_reduce"), lit("iii"), lit("Int"))),
                                    let_("cH4", TModCtx, call("reg_hof_one", id("cH3"), id("scan2"), lit("array_find"), lit("ii"), lit("Option"))),
                                    let_("cH5", TModCtx, call("reg_hof_one", id("cH4"), id("scan2"), lit("array_sort"), lit("ii"), lit("Array"))),
                                    let_("cH6", TModCtx, call("reg_hof_one", id("cH5"), id("scan2"), lit("array_sortBy"), lit("ii"), lit("Array"))),
                                    let_("cW01", TModCtx, call("reg_hof_one", id("cH6"), id("scan2"), lit("string_trim"), lit("i"), lit("String"))),
                                    let_("cW02", TModCtx, call("reg_hof_one", id("cW01"), id("scan2"), lit("toUpperCase"), lit("i"), lit("String"))),
                                    let_("cW03", TModCtx, call("reg_hof_one", id("cW02"), id("scan2"), lit("toLowerCase"), lit("i"), lit("String"))),
                                    let_("cW04", TModCtx, call("reg_hof_one", id("cW03"), id("scan2"), lit("string_startsWith"), lit("ii"), lit("Bool"))),
                                    let_("cW05", TModCtx, call("reg_hof_one", id("cW04"), id("scan2"), lit("string_endsWith"), lit("ii"), lit("Bool"))),
                                    let_("cW06", TModCtx, call("reg_hof_one", id("cW05"), id("scan2"), lit("string_contains"), lit("ii"), lit("Bool"))),
                                    let_("cW07", TModCtx, call("reg_hof_one", id("cW06"), id("scan2"), lit("string_indexOf"), lit("ii"), lit("Int"))),
                                    let_("cW08", TModCtx, call("reg_hof_one", id("cW07"), id("scan2"), lit("string_contains_ci"), lit("ii"), lit("Bool"))),
                                    let_("cW09", TModCtx, call("reg_hof_one", id("cW08"), id("scan2"), lit("string_glob_match"), lit("ii"), lit("Bool"))),
                                    let_("cW10", TModCtx, call("reg_hof_one", id("cW09"), id("scan2"), lit("abs"), lit("i"), lit("Int"))),
                                    let_("cW11", TModCtx, call("reg_hof_one", id("cW10"), id("scan2"), lit("min"), lit("ii"), lit("Int"))),
                                    let_("cW12", TModCtx, call("reg_hof_one", id("cW11"), id("scan2"), lit("max"), lit("ii"), lit("Int"))),
                                    let_("cW13", TModCtx, call("reg_hof_one", id("cW12"), id("scan2"), lit("floor"), lit("f"), lit("Int"))),
                                    let_("cW14", TModCtx, call("reg_hof_one", id("cW13"), id("scan2"), lit("ceil"), lit("f"), lit("Int"))),
                                    let_("cW15", TModCtx, call("reg_hof_one", id("cW14"), id("scan2"), lit("round"), lit("f"), lit("Int"))),
                                    let_("cF01", TModCtx, call("reg_hof_one", id("cW15"), id("scan2"), lit("array_get_f64"), lit("ii"), lit("Float"))),
                                    let_("cF02", TModCtx, call("reg_hof_one", id("cF01"), id("scan2"), lit("array_push_f64"), lit("if"), lit("Array:Float"))),
                                    let_("cF03", TModCtx, call("reg_hof_one", id("cF02"), id("scan2"), lit("__array_push_f64_cow"), lit("ifi"), lit("Array:Float"))),
                                    let_("cF04", TModCtx, call("reg_hof_one", id("cF03"), id("scan2"), lit("array_set_f64"), lit("iif"), lit("Array:Float"))),
                                    let_("cF05", TModCtx, call("reg_hof_one", id("cF04"), id("scan2"), lit("__array_set_f64_cow"), lit("iifi"), lit("Array:Float"))),
                                    let_("cF06", TModCtx, call("reg_hof_one", id("cF05"), id("scan2"), lit("array_pop_f64"), lit("i"), lit("Array:Float"))),
                                    let_("cF07", TModCtx, call("reg_hof_one", id("cF06"), id("scan2"), lit("__array_pop_f64_cow"), lit("ii"), lit("Array:Float"))),
                                    let_("cF08", TModCtx, call("reg_hof_one", id("cF07"), id("scan2"), lit("array_concat_f64"), lit("ii"), lit("Array:Float"))),
                                    let_("cF09", TModCtx, call("reg_hof_one", id("cF08"), id("scan2"), lit("array_slice_f64"), lit("iii"), lit("Array:Float"))),
                                    let_("cF10", TModCtx, call("reg_hof_one", id("cF09"), id("scan2"), lit("array_reverse_f64"), lit("i"), lit("Array:Float"))),
                                    let_("cF11", TModCtx, call("reg_hof_one", id("cF10"), id("scan2"), lit("array_contains_f64"), lit("if"), lit("Bool"))),
                                    let_("cF12", TModCtx, call("reg_hof_one", id("cF11"), id("scan2"), lit("array_sortBy_f64"), lit("ii"), lit("Array:Float"))),
                                    let_("cL01", TModCtx, call("reg_hof_one", id("cF12"), id("scan2"), lit("array_get_i64"), lit("ii"), lit("Int64"))),
                                    let_("cL02", TModCtx, call("reg_hof_one", id("cL01"), id("scan2"), lit("array_push_i64"), lit("il"), lit("Array:Int64"))),
                                    let_("cL03", TModCtx, call("reg_hof_one", id("cL02"), id("scan2"), lit("__array_push_i64_cow"), lit("ili"), lit("Array:Int64"))),
                                    let_("cL04", TModCtx, call("reg_hof_one", id("cL03"), id("scan2"), lit("array_set_i64"), lit("iil"), lit("Array:Int64"))),
                                    let_("cL05", TModCtx, call("reg_hof_one", id("cL04"), id("scan2"), lit("__array_set_i64_cow"), lit("iili"), lit("Array:Int64"))),
                                    let_("cL06", TModCtx, call("reg_hof_one", id("cL05"), id("scan2"), lit("array_pop_i64"), lit("i"), lit("Array:Int64"))),
                                    let_("cL07", TModCtx, call("reg_hof_one", id("cL06"), id("scan2"), lit("__array_pop_i64_cow"), lit("ii"), lit("Array:Int64"))),
                                    let_("cL08", TModCtx, call("reg_hof_one", id("cL07"), id("scan2"), lit("array_concat_i64"), lit("ii"), lit("Array:Int64"))),
                                    let_("cL09", TModCtx, call("reg_hof_one", id("cL08"), id("scan2"), lit("array_slice_i64"), lit("iii"), lit("Array:Int64"))),
                                    let_("cL10", TModCtx, call("reg_hof_one", id("cL09"), id("scan2"), lit("array_reverse_i64"), lit("i"), lit("Array:Int64"))),
                                    let_("cL11", TModCtx, call("reg_hof_one", id("cL10"), id("scan2"), lit("array_contains_i64"), lit("il"), lit("Bool"))),
                                    let_("cL12", TModCtx, call("reg_hof_one", id("cL11"), id("scan2"), lit("array_sortBy_i64"), lit("ii"), lit("Array:Int64"))),
                                    ...ROUND3_STAGE2_SPECS.map((spec, idx) =>
                                        let_(
                                            `cR3_${idx}`,
                                            TModCtx,
                                            call("reg_hof_one", id(idx === 0 ? "cL12" : `cR3_${idx - 1}`), id("scan2"), lit(spec.name), lit(spec.wasmParams), lit(spec.retEdict)),
                                        ),
                                    ),
                                    let_("ctx4", TModCtx, call("reg_defs", id(`cR3_${ROUND3_STAGE2_SPECS.length - 1}`), id("defMap"), lit(0), id("dlen"), id("hasExportRoot"), id("reachable"))),
                                    let_("ctx5", TModCtx, call("reg_lambdas", id("ctx4"), id("scan2"), lit(0), acc(id("scan2"), "lamCount"), id("hasExportRoot"), id("reachable"))),

                                    // Pass 4b: Full v3 static checking (skipped in compile_checked)
                                    let_("v3Err", TStr, if_(id("runChecks"), [call("check_module_v3_post", id("root"), id("isMulti"), id("defMap"), id("dlen"), id("impMap"), id("ilen"), acc(id("ctx5"), "allNames"), acc(id("ctx5"), "allNameCnt"), acc(id("scan2"), "callEdges"), acc(id("scan2"), "callEdgeCnt"))], [lit("")])),
                                    if_(
                                        bin("!=", id("v3Err"), lit("")),
                                        [recExpr("CompileOut", { ok: lit(false), wasmBytes: call("bytes_new"), err: id("v3Err") })],
                                        [
                                    // Pass 4c: Transitive call-graph effect checking (skipped in compile_checked)
                                    let_("effErr", TStr, if_(id("runChecks"), [call("check_effects", id("defMap"), lit(0), id("dlen"), id("ctx5"), acc(id("scan2"), "callEdges"), acc(id("scan2"), "callEdgeCnt"), call("map_new"))], [lit("")])),
                                    if_(
                                        bin("!=", id("effErr"), lit("")),
                                        [recExpr("CompileOut", { ok: lit(false), wasmBytes: call("bytes_new"), err: id("effErr") })],
                                        [

                                    // Pass 5: Build Type Pool (imports + helpers + HOFs + user fns + lambdas + indirect sigs)
                                    let_("pool0", TTypePool, recExpr("TypePool", { sigMap: call("map_new"), entries: call("bytes_new"), count: lit(0) })),
                                    let_("pool1", TTypePool, call("pool_add_imps", id("pool0"), acc(id("scan2"), "builtinList"), id("ctx5"), lit(0), id("bCount"))),
                                    let_("pool2", TTypePool, call("pool_add_imps", id("pool1"), acc(id("scan2"), "extImpList"), id("ctx5"), lit(0), id("extCount"))),
                                    // Helpers sigs: (i)->i, (ii)->i, ()->i, (i)->void, ()->void (+ (iii)->i, (iiii)->i when WASM runtime/HOF helpers used)
                                    let_("hofCntPre", TInt, call("count_hofs", acc(id("scan2"), "hofs"))),
                                    let_("pool3a", TTypePool, call("type_pool_add", call("type_pool_add", call("type_pool_add", call("type_pool_add", call("type_pool_add",
                                        id("pool2"), lit("i"), lit(0x7F)), lit("ii"), lit(0x7F)), lit(""), lit(0x7F)), lit("i"), lit(0x40)), lit(""), lit(0x40))),
                                    let_("pool3b", TTypePool, if_(bin(">", id("hofCntPre"), lit(0)), [
                                        call("type_pool_add", call("type_pool_add", call("type_pool_add", id("pool3a"), lit("iii"), lit(0x7F)), lit("iiii"), lit(0x7F)), lit("f"), lit(0x7F)),
                                    ], [id("pool3a")])),
                                    let_("pool3c", TTypePool, if_(acc(id("scan2"), "hasFloatArr"), [
                                        call("type_pool_add", call("type_pool_add", call("type_pool_add", call("type_pool_add", call("type_pool_add", call("type_pool_add",
                                            id("pool3b"), lit("ii"), lit(0x7C)), lit("if"), lit(0x7F)), lit("ifi"), lit(0x7F)), lit("iif"), lit(0x7F)), lit("iifi"), lit(0x7F)), lit("iff"), lit(0x7F)),
                                    ], [id("pool3b")])),
                                    let_("pool3d", TTypePool, if_(acc(id("scan2"), "hasInt64Arr"), [
                                        call("type_pool_add", call("type_pool_add", call("type_pool_add", call("type_pool_add", call("type_pool_add", call("type_pool_add",
                                            id("pool3c"), lit("ii"), lit(0x7E)), lit("il"), lit(0x7F)), lit("ili"), lit(0x7F)), lit("iil"), lit(0x7F)), lit("iili"), lit(0x7F)), lit("ill"), lit(0x7F)),
                                    ], [id("pool3c")])),
                                    ...ROUND3_STAGE2_SPECS.map((spec, idx) =>
                                        let_(
                                            `poolR3_${idx}`,
                                            TTypePool,
                                            if_(
                                                call("map_has", acc(id("scan2"), "hofs"), lit(spec.name)),
                                                [call("type_pool_add", id(idx === 0 ? "pool3d" : `poolR3_${idx - 1}`), lit(spec.wasmParams), lit(spec.retWasm))],
                                                [id(idx === 0 ? "pool3d" : `poolR3_${idx - 1}`)],
                                            ),
                                        ),
                                    ),
                                    let_("pool3", TTypePool, id(`poolR3_${ROUND3_STAGE2_SPECS.length - 1}`)),
                                    let_("pool4", TTypePool, call("pool_add_user_fns", id("pool3"), id("defMap"), id("ctx5"), lit(0), id("dlen"))),
                                    let_("pool5", TTypePool, call("pool_add_lambdas", id("pool4"), id("scan2"), id("ctx5"), lit(0), acc(id("scan2"), "lamCount"))),
                                    let_("pool6", TTypePool, call("pool_add_ind", id("pool5"), id("scan2"), lit(0), acc(id("scan2"), "indSigCount"))),
                                    let_("pool7", TTypePool, call("pool_add_export_tramps", id("pool6"), id("defMap"), id("ctx5"), lit(0), id("dlen"))),
                                    let_("leafMap", TInt, if_(
                                        id("debugMode"),
                                        [call("map_new")],
                                        [call("collect_leaf_defs", call("map_new"), id("defMap"), lit(0), id("dlen"), id("ctx5"), id("definedNames"), acc(id("scan2"), "firstClassFns"), acc(id("scan2"), "extImps"), acc(id("scan2"), "bmeta"))],
                                    )),
                                    let_("ctx6", TModCtx, updateModCtx("ctx5", { typeSigMap: acc(id("pool7"), "sigMap"), leafDefs: id("leafMap") })),

                                    // Pass 6: Compile all reachable user functions + lifted lambdas
                                    let_("userBodies", TCompileOut, call("compile_all_fns", id("defMap"), lit(0), id("dlen"), id("ctx6"), call("bytes_new"))),
                                    if_(
                                        un("not", acc(id("userBodies"), "ok")),
                                        [id("userBodies")],
                                        [
                                            let_("lamBodies", TCompileOut, call("compile_all_lams", id("scan2"), lit(0), acc(id("scan2"), "lamCount"), id("ctx6"), acc(id("userBodies"), "wasmBytes"))),
                                            if_(
                                                un("not", acc(id("lamBodies"), "ok")),
                                                [id("lamBodies")],
                                                [
                                                    // Assemble WASM binary!
                                                    let_("w0", TInt, pushBytes(call("bytes_new"), 0x00, 0x61, 0x73, 0x6D, 0x01, 0x00, 0x00, 0x00)),

                                                    // Section 1: Type
                                                    let_("secType", TInt, call("bytes_concat", call("encode_u32", call("bytes_new"), acc(id("pool7"), "count")), acc(id("pool7"), "entries"))),
                                                    let_("w1", TInt, call("encode_section", id("w0"), lit(1), id("secType"))),

                                                    // Section 2: Import (host builtins + external module imports + optional debug trace imports)
                                                    let_("w2", TInt, if_(
                                                        bin(">", id("totImports"), lit(0)),
                                                        [
                                                            let_("im0", TInt, call("encode_u32", call("bytes_new"), id("totImports"))),
                                                            let_("im1", TInt, call("build_host_imports", id("im0"), acc(id("scan2"), "builtinList"), call("map_new"), lit("host"), id("ctx6"), lit(0), id("bCount"))),
                                                            let_("im2", TInt, call("build_host_imports", id("im1"), acc(id("scan2"), "extImpList"), acc(id("scan2"), "extImpMod"), lit(""), id("ctx6"), lit(0), id("extCount"))),
                                                            let_("im3", TInt, if_(
                                                                id("debugMode"),
                                                                [
                                                                    let_("dbgTIdx", TInt, call("type_pool_get", acc(id("ctx6"), "typeSigMap"), lit("i"), lit(0x40))),
                                                                    let_("d1", TInt, call("encode_u32", call("bytes_push", call("encode_str", call("encode_str", id("im2"), lit("debug")), lit("__trace_enter")), lit(0)), id("dbgTIdx"))),
                                                                    call("encode_u32", call("bytes_push", call("encode_str", call("encode_str", id("d1"), lit("debug")), lit("__trace_exit")), lit(0)), id("dbgTIdx")),
                                                                ],
                                                                [id("im2")],
                                                            )),
                                                            call("encode_section", id("w1"), lit(2), id("im3")),
                                                        ],
                                                        [id("w1")],
                                                    )),

                                                    // Section 3: Function (6 helpers + hofs + reachable user fns + reachable lambdas + clean export trampolines + __abi_hash [+ __get_ext_lens_ptr if hasBytes])
                                                    let_("hasBytes", TBool, acc(id("scan2"), "hasBytes")),
                                                    let_("extLensFnCnt", TInt, if_(id("hasBytes"), [lit(1)], [lit(0)])),
                                                    let_("hofCnt", TInt, call("count_hofs", acc(id("scan2"), "hofs"))),
                                                    let_("tblCnt", TInt, acc(id("ctx6"), "nextTableIdx")),
                                                    let_("expFnCnt", TInt, call("count_export_tramps", id("defMap"), id("ctx6"), lit(0), id("dlen"), lit(0))),
                                                    let_("totLocalFns", TInt, bin("+", bin("+", bin("+", bin("+", bin("+", lit(6), id("hofCnt")), id("tblCnt")), id("expFnCnt")), lit(1)), id("extLensFnCnt"))),
                                                    let_("sigM", TInt, acc(id("ctx6"), "typeSigMap")),
                                                    let_("fs0", TInt, call("encode_u32", call("bytes_new"), id("totLocalFns"))),
                                                    let_("fs1", TInt, call("encode_u32", id("fs0"), call("type_pool_get", id("sigM"), lit("i"), lit(0x7F)))),
                                                    let_("fs2", TInt, call("encode_u32", id("fs1"), call("type_pool_get", id("sigM"), lit("ii"), lit(0x7F)))),
                                                    let_("fs3", TInt, call("encode_u32", id("fs2"), call("type_pool_get", id("sigM"), lit(""), lit(0x7F)))),
                                                    let_("fs4", TInt, call("encode_u32", id("fs3"), call("type_pool_get", id("sigM"), lit("i"), lit(0x40)))),
                                                    let_("fs5", TInt, call("encode_u32", id("fs4"), call("type_pool_get", id("sigM"), lit(""), lit(0x40)))),
                                                    let_("fs6", TInt, call("encode_u32", id("fs5"), call("type_pool_get", id("sigM"), lit(""), lit(0x7F)))),
                                                    let_("fs7", TInt, call("add_hof_fn_types", id("fs6"), acc(id("scan2"), "hofs"), id("sigM"))),
                                                    let_("fs8", TInt, call("build_fn_sec_user", id("fs7"), id("defMap"), id("ctx6"), lit(0), id("dlen"))),
                                                    let_("fs9", TInt, call("build_fn_sec_lams", id("fs8"), id("scan2"), id("ctx6"), lit(0), acc(id("scan2"), "lamCount"))),
                                                    let_("fs10", TInt, call("build_fn_sec_tramps", id("fs9"), id("defMap"), id("ctx6"), lit(0), id("dlen"))),
                                                    let_("fs11", TInt, call("encode_u32", id("fs10"), call("type_pool_get", id("sigM"), lit(""), lit(0x7F)))),
                                                    let_("fs12", TInt, if_(id("hasBytes"), [
                                                        call("encode_u32", id("fs11"), call("type_pool_get", id("sigM"), lit(""), lit(0x7F))),
                                                    ], [id("fs11")])),
                                                    let_("w3", TInt, call("encode_section", id("w2"), lit(3), id("fs12"))),

                                                    // Section 4: Table (when any functions/lambdas exist)
                                                    let_("w4", TInt, if_(
                                                        bin(">", id("tblCnt"), lit(0)),
                                                        [
                                                            let_("tb", TInt, call("encode_u32", call("encode_u32", pushBytes(call("bytes_new"), 0x01, 0x70, 0x01), id("tblCnt")), id("tblCnt"))),
                                                            call("encode_section", id("w3"), lit(4), id("tb")),
                                                        ],
                                                        [id("w3")],
                                                    )),

                                                    // Section 5: Memory (reserve 256-byte extLens sidecar before __heap_start when hasBytes)
                                                    let_("dataBytes", TInt, acc(acc(id("scan2"), "strTable"), "data")),
                                                    let_("dataLen", TInt, call("bytes_len", id("dataBytes"))),
                                                    let_("baseHeapStart", TInt, call("bit_and", bin("+", id("dataLen"), lit(7)), lit(-8))),
                                                    let_("extLensPtr", TInt, if_(id("hasBytes"), [id("baseHeapStart")], [lit(-1)])),
                                                    let_("heapStart", TInt, if_(id("hasBytes"), [bin("+", id("baseHeapStart"), lit(256))], [id("baseHeapStart")])),
                                                    let_("memEnd", TInt, if_(id("hasBytes"), [id("heapStart")], [id("dataLen")])),
                                                    let_("initPages", TInt, bin("/", bin("+", id("memEnd"), lit(65535)), lit(65536))),
                                                    let_("memPages", TInt, if_(bin("<", id("initPages"), lit(1)), [lit(1)], [id("initPages")])),
                                                    let_("defaultMaxPages", TInt, lit(4096)),
                                                    let_("rawMaxPages", TInt, if_(
                                                        id("hasMaxMem"),
                                                        [if_(
                                                            bin("and", bin(">=", id("maxMemNode"), lit(0)), bin("and", bin("==", call("json_kind", id("maxMemNode")), lit("number")), call("json_is_int", id("maxMemNode")))),
                                                            [let_("mv", TInt, call("json_int", id("maxMemNode"))), if_(bin("<", id("mv"), lit(1)), [id("defaultMaxPages")], [id("mv")])],
                                                            [id("defaultMaxPages")],
                                                        )],
                                                        [id("defaultMaxPages")],
                                                    )),
                                                    let_("clampedHiPages", TInt, if_(bin(">", id("rawMaxPages"), lit(65536)), [lit(65536)], [id("rawMaxPages")])),
                                                    let_("maxMemPages", TInt, if_(bin("<", id("clampedHiPages"), id("memPages")), [id("memPages")], [id("clampedHiPages")])),
                                                    let_("memSec", TInt, call("encode_u32", call("encode_u32", pushBytes(call("bytes_new"), 0x01, 0x01), id("memPages")), id("maxMemPages"))),
                                                    let_("w5", TInt, call("encode_section", id("w4"), lit(5), id("memSec"))),

                                                    // Section 6: Global (__heap_start, __heap_ptr, + user consts)
                                                    let_("constCnt", TInt, bin("-", acc(id("ctx6"), "nextGlobalIdx"), lit(2))),
                                                    let_("gs0", TInt, call("encode_u32", call("bytes_new"), bin("+", lit(2), id("constCnt")))),
                                                    let_("gs1", TInt, call("bytes_push", call("encode_i32", pushBytes(id("gs0"), 0x7F, 0x00, 0x41), id("heapStart")), lit(0x0B))),
                                                    let_("gs2", TInt, call("bytes_push", call("encode_i32", pushBytes(id("gs1"), 0x7F, 0x01, 0x41), id("heapStart")), lit(0x0B))),
                                                    let_("gs3", TInt, call("build_const_globals", id("gs2"), id("defMap"), id("ctx6"), lit(0), id("dlen"))),
                                                    let_("w6", TInt, call("encode_section", id("w5"), lit(6), id("gs3"))),

                                                    // Section 7: Export (memory + __alloc + 4 heap helpers + __abi_hash [+ __get_ext_lens_ptr] + clean __env-free user trampolines)
                                                    let_("trampBase", TInt, acc(id("ctx6"), "nextFnIdx")),
                                                    let_("abiHashIdx", TInt, bin("+", id("trampBase"), id("expFnCnt"))),
                                                    let_("expCnt", TInt, bin("+", bin("+", lit(7), id("expFnCnt")), id("extLensFnCnt"))),
                                                    let_("es0", TInt, call("encode_u32", call("bytes_new"), id("expCnt"))),
                                                    let_("es1", TInt, call("add_export", id("es0"), lit("memory"), lit(2), lit(0))),
                                                    let_("es1a", TInt, call("add_export", id("es1"), lit("__alloc"), lit(0), id("totImports"))),
                                                    let_("es2", TInt, call("add_export", id("es1a"), lit("__get_heap_ptr"), lit(0), bin("+", id("totImports"), lit(2)))),
                                                    let_("es3", TInt, call("add_export", id("es2"), lit("__set_heap_ptr"), lit(0), bin("+", id("totImports"), lit(3)))),
                                                    let_("es4", TInt, call("add_export", id("es3"), lit("__heap_reset"), lit(0), bin("+", id("totImports"), lit(4)))),
                                                    let_("es5", TInt, call("add_export", id("es4"), lit("__get_heap_start"), lit(0), bin("+", id("totImports"), lit(5)))),
                                                    let_("es5a", TInt, call("add_export", id("es5"), lit("__abi_hash"), lit(0), id("abiHashIdx"))),
                                                    let_("es5b", TInt, if_(id("hasBytes"), [
                                                        call("add_export", id("es5a"), lit("__get_ext_lens_ptr"), lit(0), bin("+", id("abiHashIdx"), lit(1))),
                                                    ], [id("es5a")])),
                                                    let_("es6", TInt, call("build_export_tramps", id("es5b"), id("defMap"), id("ctx6"), lit(0), id("dlen"), id("trampBase"))),
                                                    let_("w7", TInt, call("encode_section", id("w6"), lit(7), id("es6"))),

                                                    // Section 9: Element (populates table 0 with user fns + lifted lambdas)
                                                    let_("w9", TInt, if_(
                                                        bin(">", id("tblCnt"), lit(0)),
                                                        [
                                                            let_("el0", TInt, call("encode_u32", pushBytes(call("bytes_new"), 0x01, 0x00, 0x41, 0x00, 0x0B), id("tblCnt"))),
                                                            let_("el1", TInt, call("build_elem_user", id("el0"), id("defMap"), id("ctx6"), lit(0), id("dlen"))),
                                                            let_("el2", TInt, call("build_elem_lams", id("el1"), id("scan2"), id("ctx6"), lit(0), acc(id("scan2"), "lamCount"))),
                                                            call("encode_section", id("w7"), lit(9), id("el2")),
                                                        ],
                                                        [id("w7")],
                                                    )),

                                                    // Section 10: Code
                                                    let_("cb1Type", TInt, call("type_pool_get", id("sigM"), lit("ii"), lit(0x7F))),
                                                    let_("cb2Type", TInt, call("type_pool_get", id("sigM"), lit("iii"), lit(0x7F))),
                                                    let_("cb2F64Type", TInt, call("type_pool_get", id("sigM"), lit("iff"), lit(0x7F))),
                                                    let_("cb2I64Type", TInt, call("type_pool_get", id("sigM"), lit("ill"), lit(0x7F))),
                                                    let_("cs0", TInt, call("encode_u32", call("bytes_new"), id("totLocalFns"))),
                                                    let_("cs1", TInt, call("bytes_concat", id("cs0"), call("emit_alloc_body"))),
                                                    let_("cs2", TInt, call("bytes_concat", id("cs1"), call("emit_string_eq_body"))),
                                                    let_("cs3", TInt, call("bytes_concat", id("cs2"), call("emit_heap_helpers"))),
                                                    let_("rfm", TInt, acc(id("scan2"), "regexFeatMask")),
                                                    let_("regexExecTier", TInt, if_(
                                                        bin("or", call("map_has", acc(id("scan2"), "hofs"), lit("__regex_compile")), bin("!=", call("bit_and", id("rfm"), lit(4)), lit(0))),
                                                        [lit(3)],
                                                        [if_(
                                                            bin("!=", call("bit_and", id("rfm"), lit(2)), lit(0)),
                                                            [lit(2)],
                                                            [if_(
                                                                bin("!=", call("bit_and", id("rfm"), lit(1)), lit(0)),
                                                                [lit(1)],
                                                                [lit(0)],
                                                            )],
                                                        )],
                                                    )),
                                                    let_("cs4", TInt, call("emit_hof_bodies", id("cs3"), acc(id("scan2"), "hofs"), acc(id("ctx6"), "allocFnIdx"), acc(id("ctx6"), "fnIdx"), id("cb1Type"), id("cb2Type"), id("cb2F64Type"), id("cb2I64Type"), id("regexExecTier"), id("extLensPtr"))),
                                                    let_("cs5", TInt, call("bytes_concat", id("cs4"), acc(id("lamBodies"), "wasmBytes"))),
                                                    let_("cs6", TInt, call("build_tramp_bodies", id("cs5"), id("defMap"), id("ctx6"), lit(0), id("dlen"))),
                                                    let_("abiCanon", TStr, call("abi_build_canon", id("defMap"), id("ctx6"), id("dlen"), call("map_new"), lit("v2|"))),
                                                    let_("abiBytes", TInt, call("bytes_from_string", id("abiCanon"))),
                                                    let_("abiHash", TInt, call("abi_fnv1a", id("abiBytes"), lit(0), call("bytes_len", id("abiBytes")), lit(-2128831035))),
                                                    let_("cs7", TInt, call("bytes_concat", id("cs6"), call("emit_abi_hash_body", id("abiHash")))),
                                                    let_("cs8", TInt, if_(id("hasBytes"), [
                                                        call("bytes_concat", id("cs7"), call("emit_abi_hash_body", id("extLensPtr"))),
                                                    ], [id("cs7")])),
                                                    let_("w10", TInt, call("encode_section", id("w9"), lit(10), id("cs8"))),

                                                    // Section 11: Data (omit when no strings were interned; WASM memory is zero-initialized)
                                                    let_("w11", TInt, if_(bin(">", id("dataLen"), lit(8)), [
                                                        let_("ds0", TInt, pushBytes(call("bytes_new"), 0x01, 0x00, 0x41, 0x00, 0x0B)),
                                                        let_("ds1", TInt, call("bytes_concat", call("encode_u32", id("ds0"), id("dataLen")), id("dataBytes"))),
                                                        call("encode_section", id("w10"), lit(11), id("ds1")),
                                                    ], [id("w10")])),

                                                    recExpr("CompileOut", { ok: lit(true), wasmBytes: id("w11"), err: lit("") }),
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
                    ),
                ],
            ),
                ],
            ),
        ],
    ),
]);

const FN_RUN_ENTRY = fnDef("run_entry", [["runChecks", TBool]], TInt, [
    let_("srcRes", { kind: "result", ok: TStr, err: TStr }, call("readFile", lit("input.edict.json"))),
    if_(
        un("not", call("isOk", id("srcRes"))),
        [
            call("print", bin("+", bin("+", lit("{\"error\":\"io_error\",\"detail\":\""), call("unwrapErrOr", id("srcRes"), lit("read failed"))), lit("\"}"))),
            lit(1),
        ],
        [
            let_("src", TStr, call("unwrapOkOr", id("srcRes"), lit(""))),
            let_("out", TCompileOut, call("compile_module_ex", id("src"), id("runChecks"))),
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

const FN_MAIN = fnDef("main", [], TInt, [
    call("run_entry", lit(true)),
], ["io"]);

const FN_COMPILE_CHECKED = fnDef("compile_checked", [], TInt, [
    call("run_entry", lit(false)),
], ["io"]);

// =============================================================================
// Assemble & Write bootstrap/compiler.edict.json
// =============================================================================

const ALL_DEFINITIONS: Definition[] = [
    ...RECORDS,
    ...CHECKER_DEFINITIONS,
    FN_FS_CODE,
    FN_FS_CL,
    FN_FS_ERR,
    FN_ENCODE_U32,
    FN_ENCODE_I32,
    FN_ENCODE_I32_LE4,
    FN_ENCODE_STR,
    FN_ENCODE_SECTION,
    FN_PAD_ZERO,
    FN_STR_INTERN,
    FN_STR_INTERN_RAW,
    FN_REGEX_NFA_NAME,
    FN_REGEX_PRECOMPILE_STATIC,
    FN_COPY_WASM_BYTES_TO_ROPE,
    FN_COMPACT_MAP_KEY,
    FN_COMPACT_MAP_KIND,
    FN_COMPACT_MAP_SYNONYM,
    FN_COMPACT_NEEDS_ID_KIND,
    FN_COMPACT_INFER_BARE_KIND,
    FN_COMPACT_IS_META_KEY,
    FN_AST_NEEDS_EXPAND_ARR,
    FN_AST_NEEDS_EXPAND_KEYS,
    FN_AST_NEEDS_EXPAND,
    FN_COMPACT_COLLECT_IDS_ARR,
    FN_COMPACT_COLLECT_IDS_KEYS,
    FN_COMPACT_COLLECT_IDS,
    FN_COMPACT_PAD3,
    FN_COMPACT_NEXT_BARE_CNT,
    FN_COMPACT_NEXT_AUTO_CNT,
    FN_COMPACT_COPY_KEYS,
    FN_COMPACT_EXPAND_CHILDREN,
    FN_COMPACT_EXPAND_ARR,
    FN_COMPACT_EXPAND_NODE,
    FN_COMPACT_EXPAND_ROOT,
    FN_MIGRATE_MODULE_NODE,
    FN_MIGRATE_MODULE_ARR,
    FN_MIGRATE_AST_ROOT,
    FN_IS_PROVEN_SAFE_OP,
    FN_TYPE_TO_WASM,
    FN_COLON_PART,
    FN_PARSE_UINT,
    FN_EDICT_TO_WASM,
    FN_TUPLE_TYPE_EDICT,
    FN_TYPE_TO_EDICT,
    FN_ARR_ELEM_EDICT,
    FN_WASM_TO_CHAR,
    FN_BUILTIN_SIG,
    FN_LEV_INIT_ROW,
    FN_LEV_COL,
    FN_LEV_ROWS,
    FN_LEVENSHTEIN,
    FN_FIND_CANDIDATES,
    FN_MAKE_UNDEF_ERR,
    FN_SCAN_ID,
    FN_SCAN_ADD_IND_SIG,
    FN_SCAN_ADD_BUILTIN,
    FN_SCAN_ADD_EDGE,
    FN_SCAN_INTERN,
    FN_REPEAT_I,
    FN_COLLECT_CAP_LIST,
    FN_ADD_LAMBDA_CAP,
    FN_COLLECT_CAP_FIELD_INITS,
    FN_COLLECT_CAP_ARMS,
    FN_ADD_PARAMS_INNER,
    FN_COLLECT_CAP_EXPR,
    FN_SCOPE_ADD_PARAMS,
    FN_SCAN_EXPR_LIST,
    FN_SCAN_EXPR_LIST_SKIP,
    FN_SCAN_FIELD_INITS,
    FN_SCAN_BIND_PAT,
    FN_SCAN_MATCH_ARMS,
    FN_SCAN_IDS_LIST,
    FN_SCAN_EXPR_EDICT,
    FN_MIGHT_BE_STRING,
    FN_SCAN_TYPE_ARR64,
    FN_SCAN_TYPE_LIST_ARR64,
    FN_SCAN_NAMED_TYPES_ARR64,
    FN_SCAN_EXPR_WASM_HINT,
    FN_SCAN_ARR_ELS_HINT,
    FN_SCAN_ADD_ARR64_HOFS,
    FN_IS_STR_LIT,
    FN_CONCAT_PUSH_STR,
    FN_CONCAT_PUSH_NODE,
    FN_FLATTEN_CONCAT,
    FN_SCAN_CONCAT_IDS,
    FN_SCAN_CONCAT_PARTS,
    FN_SCAN_CONCAT_CHAIN,
    FN_SCAN_COW_SLOT_SEQ,
    FN_SCAN_COW_SLOT_ARMS,
    FN_SCAN_COW_SLOT_EXPR,
    FN_SCAN_TCO_CALL_ARGS,
    FN_SCAN_EXPR,
    FN_SCAN_VARIANTS,
    FN_SCAN_DEF_MAP,
    FN_BUILD_PARAM_STR,
    FN_BUILD_FNTYPE_PARAMS,
    FN_HAS_IO_EFFECT,
    FN_IS_PURE_EFFECTS,
    FN_SCAN_IMP_NAMES,
    FN_SCAN_IMP_MAP,
    FN_COPY_ARR_TO_MAP,
    FN_COLLECT_TYPE_ALIASES,
    FN_COLLECT_REC_FIELD_EDICTS,
    FN_COLLECT_FN_RETS,
    FN_COLLECT_DEF_NAMES,
    FN_IS_EXPORTED_FN,
    FN_HAS_EXPORT_ROOTS,
    FN_MARK_REACHABLE_EXPORTS,
    FN_MARK_REACHABLE,
    FN_MARK_REACH_EDGES,
    FN_GET_VAR_LO,
    FN_MERGE_PRE_CONTRACTS,
    FN_EVAL_LINEAR,
    FN_CHECK_POST_AT,
    FN_VERIFY_FN_POSTS,
    FN_VERIFY_CONTRACTS,
    FN_ADD_NAME,
    FN_REG_BUILTINS,
    FN_REG_EXT_IMPS,
    FN_REG_HOF_ONE,
    FN_REG_FN_PARAM_EDICTS,
    FN_REG_REC_FIELDS,
    FN_REG_VAR_FIELDS,
    FN_REG_ENUM_VARIANTS,
    FN_REG_DEFS,
    FN_REG_LAMBDAS,
    FN_ENCODE_PARAM_STR,
    FN_TYPE_POOL_ADD,
    FN_TYPE_POOL_GET,
    FN_POOL_ADD_IMPS,
    FN_POOL_ADD_IND,
    FN_POOL_ADD_USER_FNS,
    FN_POOL_ADD_LAMBDAS,
    FN_COUNT_EXPORT_TRAMPS,
    FN_POOL_ADD_EXPORT_TRAMPS,
    FN_BUILD_FN_SEC_TRAMPS,
    FN_ABI_STR_LT,
    FN_ABI_PSTR_FMT,
    FN_ABI_RET_FMT,
    FN_ABI_IS_MANIFEST_EXPORT,
    FN_ABI_FIND_MIN_IDX,
    FN_ABI_BUILD_CANON,
    FN_ABI_FNV1A,
    FN_EMIT_ABI_HASH_BODY,
    FN_BUILD_EXPORT_TRAMPS,
    FN_EMIT_TRAMP_GETS,
    FN_BUILD_TRAMP_BODIES,
    FN_BUILD_HOST_IMPORTS,
    FN_BUILD_FN_SEC_USER,
    FN_BUILD_FN_SEC_LAMS,
    FN_BUILD_ELEM_USER,
    FN_BUILD_ELEM_LAMS,
    FN_BUILD_CONST_GLOBALS,
    FN_WRAP_FUNC_BODY,
    FN_EMIT_ALLOC_BODY,
    FN_EMIT_STRING_EQ_BODY,
    FN_EMIT_HEAP_HELPERS,
    FN_EMIT_ARR_LEN,
    FN_EMIT_ARR_EMPTY,
    FN_EMIT_ARR_GET,
    FN_EMIT_ARR_PUSH,
    FN_EMIT_ARR_SET,
    FN_EMIT_ARR_POP,
    FN_EMIT_ARR_CONCAT,
    FN_EMIT_ARR_SLICE,
    FN_EMIT_ARR_CONTAINS,
    FN_EMIT_ARR_REVERSE,
    FN_EMIT_STR_CONCAT,
    FN_EMIT_ARR_PUSH_COW,
    FN_EMIT_ARR_SET_COW,
    FN_EMIT_ARR_POP_COW,
    FN_EMIT_STR_CONCAT_COW,
    FN_EMIT_STR_CMP,
    FN_EMIT_SUBSTRING,
    FN_EMIT_INT_TO_STR,
    FN_EMIT_STR_CHAR_CODE_AT,
    FN_EMIT_STR_TRIM,
    FN_EMIT_TO_UPPER,
    FN_EMIT_TO_LOWER,
    FN_EMIT_STR_STARTS_WITH,
    FN_EMIT_STR_ENDS_WITH,
    FN_EMIT_STR_CONTAINS,
    FN_EMIT_STR_INDEX_OF,
    FN_EMIT_STR_CONTAINS_CI,
    FN_EMIT_STR_GLOB_MATCH,
    FN_EMIT_MATH_ABS,
    FN_EMIT_MATH_MIN,
    FN_EMIT_MATH_MAX,
    FN_EMIT_MATH_FLOOR,
    FN_EMIT_MATH_CEIL,
    FN_EMIT_MATH_ROUND,
    ...ROUND3_STAGE2_SPECS.map(s => s.fnDef),
    FN_EMIT_ARR_GET_F64,
    FN_EMIT_ARR_PUSH_F64,
    FN_EMIT_ARR_PUSH_F64_COW,
    FN_EMIT_ARR_SET_F64,
    FN_EMIT_ARR_SET_F64_COW,
    FN_EMIT_ARR_POP_F64,
    FN_EMIT_ARR_POP_F64_COW,
    FN_EMIT_ARR_CONCAT_F64,
    FN_EMIT_ARR_SLICE_F64,
    FN_EMIT_ARR_REVERSE_F64,
    FN_EMIT_ARR_CONTAINS_F64,
    FN_EMIT_ARR_SORTBY_F64,
    FN_EMIT_ARR_GET_I64,
    FN_EMIT_ARR_PUSH_I64,
    FN_EMIT_ARR_PUSH_I64_COW,
    FN_EMIT_ARR_SET_I64,
    FN_EMIT_ARR_SET_I64_COW,
    FN_EMIT_ARR_POP_I64,
    FN_EMIT_ARR_POP_I64_COW,
    FN_EMIT_ARR_CONCAT_I64,
    FN_EMIT_ARR_SLICE_I64,
    FN_EMIT_ARR_REVERSE_I64,
    FN_EMIT_ARR_CONTAINS_I64,
    FN_EMIT_ARR_SORTBY_I64,
    FN_EMIT_STR_LEN,
    FN_EMIT_HOF_MAP,
    FN_EMIT_HOF_FILTER,
    FN_EMIT_HOF_REDUCE,
    FN_EMIT_HOF_FIND,
    FN_EMIT_HOF_SORT,
    FN_HAS_TCO_ARMS,
    FN_HAS_TCO_BODY,
    FN_ALLOC_LOCAL,
    FN_EMIT_CALL_OP,
    FN_EMIT_LOCAL_GET,
    FN_EMIT_LOCAL_SET,
    FN_EMIT_I32_CONST,
    FN_EMIT_LOAD,
    FN_EMIT_STORE,
    FN_IS_INT_LIT,
    FN_IS_BOOL_LIT,
    FN_IS_UNANN_INT_LIT,
    FN_INFER_ARR_ELEM_LIST,
    FN_INFER_MATCH_ARMS_EDICT,
    FN_INFER_EXPR_EDICT,
    FN_RESOLVE_ARR_DISPATCH,
    FN_COMPILE_EXPR_LIST_EXP,
    FN_COMPILE_EXPR_LIST,
    FN_COMPILE_CALL_ARGS,
    FN_COMPILE_STATIC_REGEX_ARGS,
    FN_IS_EXP_FACTOR,
    FN_COMPILE_EXP_SUM,
    FN_IS_SELECT_OPERAND,
    FN_COMPILE_INLINE_FLOAT_TO_INT,
    FN_COMPILE_INLINE_ARRAY_GET,
    FN_COMPILE_PROVEN_SAFE_READ,
    FN_COW_REFS_LIST,
    FN_COW_REFS_FIELDS,
    FN_COW_REFS_ARMS,
    FN_COW_EXPR_REFS,
    FN_COW_REFS_MAP_LIST,
    FN_COW_REFS_MAP_FIELDS,
    FN_COW_REFS_MAP_ARMS,
    FN_COW_EXPR_REFS_MAP,
    FN_COW_PAT_BINDS_LIST,
    FN_COW_PAT_BINDS,
    FN_COW_PAT_BINDS_MAP_LIST,
    FN_COW_PAT_BINDS_MAP,
    FN_IS_PURE_RO_BUILTIN,
    FN_IS_PURE_SCALAR_EDICT,
    FN_IS_COW_REUSABLE_EDICT,
    FN_COW_RO_LIST,
    FN_COW_RO_FIELDS,
    FN_COW_RO_ARMS,
    FN_COW_RO_ARGS_ALLOW,
    FN_COW_RO_USER_ARGS,
    FN_COW_EXPR_RO,
    FN_COW_RO_INIT_PARAMS,
    FN_COW_RO_INIT,
    FN_COW_RO_PASS_PARAMS,
    FN_COW_RO_PASS,
    FN_COW_RO_FIXPOINT,
    FN_COW_COMPUTE_RO_MAP,
    FN_COW_IS_CONSUMING,
    FN_COW_SLOT_ARMS,
    FN_COW_IS_SLOT_EXPR,
    FN_COW_CONTAINS_CONSUMING_ARMS,
    FN_COW_CONTAINS_CONSUMING,
    FN_COW_COLLECT_PARAM_SET,
    FN_COW_LIST_LINEAR,
    FN_COW_ARMS_LINEAR,
    FN_COW_ARGS_AFTER_CLEAN,
    FN_COW_EXPR_LINEAR,
    FN_COW_COMPUTE_PLAN_LOOP,
    FN_COW_COMPUTE_PLAN,
    FN_ALLOC_TCO_OWNED,
    FN_COLLECT_PARAM_NAMES,
    FN_IS_TCO_UNCHANGED,
    FN_IS_TCO_INLINE_SET,
    FN_EMIT_TCO_ACQUIRES,
    FN_EMIT_TCO_ACQUIRE_COPIES,
    FN_COMPILE_COW_SLOT_SEQ,
    FN_COMPILE_COW_SLOT_MATCH_ARMS,
    FN_COMPILE_COW_SLOT_EXPR,
    FN_COMPILE_TCO_ARGS,
    FN_COPY_TCO_TEMPS,
    FN_STORE_CAPTURES,
    FN_COMPILE_REC_FIELDS,
    FN_COMPILE_ENUM_FIELDS,
    FN_COMPILE_ARR_ELEMS,
    FN_COMPILE_TUPLE_ELEMS,
    FN_COMPILE_INTERP_PARTS,
    FN_BIND_PAT_FIELDS,
    FN_COMPILE_MATCH_ARMS,
    FN_EVAL_CONCAT_PARTS,
    FN_EMIT_CONCAT_LEN_SUM,
    FN_EMIT_CONCAT_COPIES,
    FN_COMPILE_CONCAT_PART,
    FN_COMPILE_CONCAT_CHAIN,
    FN_LEAF_COLLECT_PARAMS,
    FN_LEAF_PARAMS_ALL_SCALAR,
    FN_IS_NON_ALLOC_SCALAR_BUILTIN,
    FN_LEAF_COUNT_LIST,
    FN_LEAF_COUNT_BODY,
    FN_LEAF_COUNT_FIELDS,
    FN_LEAF_COUNT_EXPR,
    FN_COLLECT_LEAF_DEFS,
    FN_BIND_INLINE_ARGS,
    FN_COMPILE_INLINE_LEAF,
    FN_COMPILE_EXPR,
    FN_COMPILE_EXPR_EXP,
    FN_BIND_PARAMS,
    FN_UNPACK_CAPTURES,
    FN_ALLOC_TCO_TEMPS,
    FN_ENCODE_LOCAL_DECLS,
    FN_COMPILE_USER_FN,
    FN_COMPILE_ALL_FNS,
    FN_COMPILE_ALL_LAMS,
    FN_ADD_EXPORT,
    FN_COUNT_HOFS,
    FN_ADD_HOF_FN_TYPES,
    FN_EMIT_HOF_BODIES,
    FN_FLATTEN_MODS_DEFS,
    FN_FLATTEN_MODS_DEF_CNT,
    FN_FLATTEN_MODS_IMPS,
    FN_FLATTEN_MODS_IMP_CNT,
    FN_SCAN_MOD_IDS,
    FN_FIND_IO_NEIGHBORS,
    FN_FIND_IO_DFS,
    FN_CHECK_EFFECTS,
    FN_COMPILE_MODULE_EX,
    FN_RUN_ENTRY,
    FN_MAIN,
    FN_COMPILE_CHECKED,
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

// =============================================================================
// JSON domain - 100% WASM-native RFC 8259 JSON parser, stringifier & DOM
// =============================================================================

import type { BuiltinDef } from "../builtin-types.js";
import {
    INT_TYPE,
    FLOAT_TYPE,
    BOOL_TYPE,
    STRING_TYPE,
    ARRAY_STRING_TYPE,
    RESULT_STRING_TYPE,
    RESULT_INT_STRING_TYPE,
} from "../../ast/type-constants.js";
import {
    generateJsonParse,
    generateJsonStringify,
    generateJsonDomParse,
    generateJsonKind,
    generateJsonBool,
    generateJsonInt,
    generateJsonFloat,
    generateJsonIsInt,
    generateJsonStr,
    generateJsonLen,
    generateJsonAt,
    generateJsonHas,
    generateJsonField,
    generateJsonFieldStr,
    generateJsonKeys,
} from "../../codegen/wasm-json-builtins.js";

/** Sentinel passed to json_parse() when RuntimeState.preloadedAst is already in memory. */
export const PRELOADED_AST_SENTINEL = "\0__EDICT_PRELOADED_AST__";

export const JSON_BUILTINS: BuiltinDef[] = [
    {
        name: "jsonParse",
        type: { kind: "fn_type", params: [STRING_TYPE], effects: ["pure"], returnType: RESULT_STRING_TYPE },
        impl: { kind: "wasm", generator: generateJsonParse },
    },
    {
        name: "jsonStringify",
        type: { kind: "fn_type", params: [STRING_TYPE], effects: ["pure"], returnType: STRING_TYPE },
        impl: { kind: "wasm", generator: generateJsonStringify },
    },
    // Structured JSON handle traversal
    {
        name: "json_parse",
        type: { kind: "fn_type", params: [STRING_TYPE], effects: ["pure"], returnType: RESULT_INT_STRING_TYPE },
        impl: { kind: "wasm", generator: generateJsonDomParse },
    },
    {
        name: "json_kind",
        type: { kind: "fn_type", params: [INT_TYPE], effects: ["pure"], returnType: STRING_TYPE },
        impl: { kind: "wasm", generator: generateJsonKind },
    },
    {
        name: "json_bool",
        type: { kind: "fn_type", params: [INT_TYPE], effects: ["pure"], returnType: BOOL_TYPE },
        impl: { kind: "wasm", generator: generateJsonBool },
    },
    {
        name: "json_int",
        type: { kind: "fn_type", params: [INT_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "wasm", generator: generateJsonInt },
    },
    {
        name: "json_float",
        type: { kind: "fn_type", params: [INT_TYPE], effects: ["pure"], returnType: FLOAT_TYPE },
        impl: { kind: "wasm", generator: generateJsonFloat },
    },
    {
        name: "json_is_int",
        type: { kind: "fn_type", params: [INT_TYPE], effects: ["pure"], returnType: BOOL_TYPE },
        impl: { kind: "wasm", generator: generateJsonIsInt },
    },
    {
        name: "json_str",
        type: { kind: "fn_type", params: [INT_TYPE], effects: ["pure"], returnType: STRING_TYPE },
        impl: { kind: "wasm", generator: generateJsonStr },
    },
    {
        name: "json_len",
        type: { kind: "fn_type", params: [INT_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "wasm", generator: generateJsonLen },
    },
    {
        name: "json_at",
        type: { kind: "fn_type", params: [INT_TYPE, INT_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "wasm", generator: generateJsonAt },
    },
    {
        name: "json_has",
        type: { kind: "fn_type", params: [INT_TYPE, STRING_TYPE], effects: ["pure"], returnType: BOOL_TYPE },
        impl: { kind: "wasm", generator: generateJsonHas },
    },
    {
        name: "json_field",
        type: { kind: "fn_type", params: [INT_TYPE, STRING_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "wasm", generator: generateJsonField },
    },
    {
        name: "json_field_str",
        type: { kind: "fn_type", params: [INT_TYPE, STRING_TYPE], effects: ["pure"], returnType: STRING_TYPE },
        impl: { kind: "wasm", generator: generateJsonFieldStr },
    },
    {
        name: "json_keys",
        type: { kind: "fn_type", params: [INT_TYPE], effects: ["pure"], returnType: ARRAY_STRING_TYPE },
        impl: { kind: "wasm", generator: generateJsonKeys },
    },
];

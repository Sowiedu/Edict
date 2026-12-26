// =============================================================================
// JSON domain - 100% WASM-native RFC 8259 JSON parser, stringifier & DOM
// =============================================================================

import type { BuiltinDef } from "../builtin-types.js";
import {
    INT_TYPE,
    INT64_TYPE,
    FLOAT_TYPE,
    BOOL_TYPE,
    STRING_TYPE,
    ARRAY_STRING_TYPE,
    RESULT_STRING_TYPE,
    RESULT_INT_STRING_TYPE,
} from "../../ast/type-constants.js";

/** Sentinel passed to json_parse() when RuntimeState.preloadedAst is already in memory. */
export const PRELOADED_AST_SENTINEL = "\0__EDICT_PRELOADED_AST__";

export const JSON_BUILTINS: BuiltinDef[] = [
    {
        name: "jsonParse",
        type: { kind: "fn_type", params: [STRING_TYPE], effects: ["pure"], returnType: RESULT_STRING_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "jsonStringify",
        type: { kind: "fn_type", params: [STRING_TYPE], effects: ["pure"], returnType: STRING_TYPE },
        impl: { kind: "wasm" },
    },
    // Structured JSON handle traversal
    {
        name: "json_parse",
        type: { kind: "fn_type", params: [STRING_TYPE], effects: ["pure"], returnType: RESULT_INT_STRING_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "json_kind",
        type: { kind: "fn_type", params: [INT_TYPE], effects: ["pure"], returnType: STRING_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "json_bool",
        type: { kind: "fn_type", params: [INT_TYPE], effects: ["pure"], returnType: BOOL_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "json_int",
        type: { kind: "fn_type", params: [INT_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "json_float",
        type: { kind: "fn_type", params: [INT_TYPE], effects: ["pure"], returnType: FLOAT_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "json_is_int",
        type: { kind: "fn_type", params: [INT_TYPE], effects: ["pure"], returnType: BOOL_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "json_str",
        type: { kind: "fn_type", params: [INT_TYPE], effects: ["pure"], returnType: STRING_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "json_len",
        type: { kind: "fn_type", params: [INT_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "json_at",
        type: { kind: "fn_type", params: [INT_TYPE, INT_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "json_has",
        type: { kind: "fn_type", params: [INT_TYPE, STRING_TYPE], effects: ["pure"], returnType: BOOL_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "json_field",
        type: { kind: "fn_type", params: [INT_TYPE, STRING_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "json_field_str",
        type: { kind: "fn_type", params: [INT_TYPE, STRING_TYPE], effects: ["pure"], returnType: STRING_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "json_keys",
        type: { kind: "fn_type", params: [INT_TYPE], effects: ["pure"], returnType: ARRAY_STRING_TYPE },
        impl: { kind: "wasm" },
    },
    // Structured JSON DOM builders & serializer
    {
        name: "json_null",
        type: { kind: "fn_type", params: [], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "json_from_bool",
        type: { kind: "fn_type", params: [BOOL_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "json_from_int",
        type: { kind: "fn_type", params: [INT_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "json_from_int64",
        type: { kind: "fn_type", params: [INT64_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "json_from_float",
        type: { kind: "fn_type", params: [FLOAT_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "json_from_str",
        type: { kind: "fn_type", params: [STRING_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "json_arr_new",
        type: { kind: "fn_type", params: [], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "json_arr_push",
        type: { kind: "fn_type", params: [INT_TYPE, INT_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "json_obj_new",
        type: { kind: "fn_type", params: [], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "json_obj_set",
        type: { kind: "fn_type", params: [INT_TYPE, STRING_TYPE, INT_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "json_to_string",
        type: { kind: "fn_type", params: [INT_TYPE], effects: ["pure"], returnType: STRING_TYPE },
        impl: { kind: "wasm" },
    },
];

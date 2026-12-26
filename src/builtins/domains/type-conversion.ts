// =============================================================================
// Type conversion domain — intToString, floatToString, boolToString,
// floatToInt, floatToInt64, intToFloat, stringToInt, stringToInt64,
// stringToFloat, format_currency
// =============================================================================

import type { BuiltinDef } from "../builtin-types.js";
import { INT_TYPE, INT64_TYPE, FLOAT_TYPE, STRING_TYPE, BOOL_TYPE } from "../../ast/type-constants.js";

export const TYPE_CONVERSION_BUILTINS: BuiltinDef[] = [
    {
        name: "intToString",
        type: { kind: "fn_type", params: [INT_TYPE], effects: ["pure"], returnType: STRING_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "floatToString",
        type: { kind: "fn_type", params: [FLOAT_TYPE], effects: ["pure"], returnType: STRING_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "boolToString",
        type: { kind: "fn_type", params: [BOOL_TYPE], effects: ["pure"], returnType: STRING_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "floatToInt",
        type: { kind: "fn_type", params: [FLOAT_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "floatToInt64",
        type: { kind: "fn_type", params: [FLOAT_TYPE], effects: ["pure"], returnType: INT64_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "intToFloat",
        type: { kind: "fn_type", params: [INT_TYPE], effects: ["pure"], returnType: FLOAT_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "stringToInt",
        type: {
            kind: "fn_type",
            params: [STRING_TYPE],
            effects: ["pure"],
            returnType: { kind: "option", inner: INT_TYPE },
        },
        impl: { kind: "wasm" },
    },
    {
        name: "stringToInt64",
        type: {
            kind: "fn_type",
            params: [STRING_TYPE],
            effects: ["pure"],
            returnType: { kind: "option", inner: INT64_TYPE },
        },
        impl: { kind: "wasm" },
    },
    {
        name: "stringToFloat",
        type: {
            kind: "fn_type",
            params: [STRING_TYPE],
            effects: ["pure"],
            returnType: { kind: "option", inner: FLOAT_TYPE },
        },
        impl: { kind: "wasm" },
    },
    {
        name: "format_currency",
        type: { kind: "fn_type", params: [INT64_TYPE, STRING_TYPE], effects: ["pure"], returnType: STRING_TYPE },
        impl: { kind: "wasm" },
    },
];

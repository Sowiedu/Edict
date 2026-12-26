// =============================================================================
// Regex domain - 100% WASM-native PikeVM/Thompson NFA regex builtins
// =============================================================================

import type { BuiltinDef } from "../builtin-types.js";
import { INT_TYPE, STRING_TYPE, BOOL_TYPE, ARRAY_STRING_TYPE } from "../../ast/type-constants.js";

const ARRAY_ARRAY_STRING_TYPE = { kind: "array" as const, element: ARRAY_STRING_TYPE };

export const REGEX_BUILTINS: BuiltinDef[] = [
    {
        name: "regexTest",
        type: { kind: "fn_type", params: [STRING_TYPE, STRING_TYPE], effects: ["pure"], returnType: BOOL_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "regexMatch",
        type: { kind: "fn_type", params: [STRING_TYPE, STRING_TYPE], effects: ["pure"], returnType: STRING_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "regexCaptures",
        type: { kind: "fn_type", params: [STRING_TYPE, STRING_TYPE], effects: ["pure"], returnType: ARRAY_STRING_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "regexCapturesAt",
        type: {
            kind: "fn_type",
            params: [STRING_TYPE, STRING_TYPE, INT_TYPE],
            effects: ["pure"],
            returnType: ARRAY_STRING_TYPE,
        },
        impl: { kind: "wasm" },
    },
    {
        name: "regexMatchAll",
        type: { kind: "fn_type", params: [STRING_TYPE, STRING_TYPE], effects: ["pure"], returnType: ARRAY_STRING_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "regexFindAllCaptures",
        type: {
            kind: "fn_type",
            params: [STRING_TYPE, STRING_TYPE],
            effects: ["pure"],
            returnType: ARRAY_ARRAY_STRING_TYPE,
        },
        impl: { kind: "wasm" },
    },
    {
        name: "regexReplace",
        type: {
            kind: "fn_type",
            params: [STRING_TYPE, STRING_TYPE, STRING_TYPE],
            effects: ["pure"],
            returnType: STRING_TYPE,
        },
        impl: { kind: "wasm" },
    },
];

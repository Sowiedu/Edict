// =============================================================================
// String domain — string_length, substring, string_concat, etc.
// =============================================================================

import type { BuiltinDef } from "../builtin-types.js";
import { INT_TYPE, STRING_TYPE, BOOL_TYPE, ARRAY_STRING_TYPE } from "../../ast/type-constants.js";
import { readString, writeStringResult, type HostContext } from "../host-helpers.js";
import {
    generateStringConcat,
    generateStringLength,
    generateStringByteLength,
    generateStringByteAt,
    generateSubstring,
    generateStringCharCodeAt,
    generateStringFromCharCode,
    generateStringTrim,
    generateToUpperCase,
    generateToLowerCase,
    generateStringStartsWith,
    generateStringEndsWith,
    generateStringContains,
    generateStringIndexOf,
    generateStringContainsCi,
    generateStringGlobMatch,
    generateStringCompareLocale,
    generateStringSplit,
    generateUriEncode,
} from "../../codegen/wasm-runtime-builtins.js";

export const STRING_BUILTINS: BuiltinDef[] = [
    {
        name: "string_length",
        type: { kind: "fn_type", params: [STRING_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "wasm", generator: generateStringLength },
    },
    {
        name: "string_byte_length",
        type: { kind: "fn_type", params: [STRING_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "wasm", generator: generateStringByteLength },
    },
    {
        name: "string_byte_at",
        type: { kind: "fn_type", params: [STRING_TYPE, INT_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "wasm", generator: generateStringByteAt },
    },
    {
        name: "substring",
        type: { kind: "fn_type", params: [STRING_TYPE, INT_TYPE, INT_TYPE], effects: ["pure"], returnType: STRING_TYPE },
        impl: { kind: "wasm", generator: generateSubstring },
    },
    {
        name: "string_concat",
        type: { kind: "fn_type", params: [STRING_TYPE, STRING_TYPE], effects: ["pure"], returnType: STRING_TYPE },
        impl: { kind: "wasm", generator: generateStringConcat },
    },
    {
        name: "string_indexOf",
        type: { kind: "fn_type", params: [STRING_TYPE, STRING_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "wasm", generator: generateStringIndexOf },
    },
    {
        name: "toUpperCase",
        type: { kind: "fn_type", params: [STRING_TYPE], effects: ["pure"], returnType: STRING_TYPE },
        impl: { kind: "wasm", generator: generateToUpperCase },
    },
    {
        name: "toLowerCase",
        type: { kind: "fn_type", params: [STRING_TYPE], effects: ["pure"], returnType: STRING_TYPE },
        impl: { kind: "wasm", generator: generateToLowerCase },
    },
    {
        name: "string_trim",
        type: { kind: "fn_type", params: [STRING_TYPE], effects: ["pure"], returnType: STRING_TYPE },
        impl: { kind: "wasm", generator: generateStringTrim },
    },
    {
        name: "string_startsWith",
        type: { kind: "fn_type", params: [STRING_TYPE, STRING_TYPE], effects: ["pure"], returnType: BOOL_TYPE },
        impl: { kind: "wasm", generator: generateStringStartsWith },
    },
    {
        name: "string_endsWith",
        type: { kind: "fn_type", params: [STRING_TYPE, STRING_TYPE], effects: ["pure"], returnType: BOOL_TYPE },
        impl: { kind: "wasm", generator: generateStringEndsWith },
    },
    {
        name: "string_contains",
        type: { kind: "fn_type", params: [STRING_TYPE, STRING_TYPE], effects: ["pure"], returnType: BOOL_TYPE },
        impl: { kind: "wasm", generator: generateStringContains },
    },
    {
        name: "string_contains_ci",
        type: { kind: "fn_type", params: [STRING_TYPE, STRING_TYPE], effects: ["pure"], returnType: BOOL_TYPE },
        impl: { kind: "wasm", generator: generateStringContainsCi },
    },
    {
        name: "string_glob_match",
        type: { kind: "fn_type", params: [STRING_TYPE, STRING_TYPE], effects: ["pure"], returnType: BOOL_TYPE },
        impl: { kind: "wasm", generator: generateStringGlobMatch },
    },
    {
        name: "string_repeat",
        type: { kind: "fn_type", params: [STRING_TYPE, INT_TYPE], effects: ["pure"], returnType: STRING_TYPE },
        impl: {
            kind: "host",
            factory: (ctx: HostContext) => (ptr: number, count: number): number => {
                const str = readString(ctx.state, ptr, ctx.decoder);
                return writeStringResult(ctx.state, str.repeat(count), ctx.encoder);
            },
        },
    },
    {
        name: "string_charCodeAt",
        type: { kind: "fn_type", params: [STRING_TYPE, INT_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "wasm", generator: generateStringCharCodeAt },
    },
    {
        name: "string_fromCharCode",
        type: { kind: "fn_type", params: [INT_TYPE], effects: ["pure"], returnType: STRING_TYPE },
        impl: { kind: "wasm", generator: generateStringFromCharCode },
    },
    {
        name: "string_compare_locale",
        type: { kind: "fn_type", params: [STRING_TYPE, STRING_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "wasm", generator: generateStringCompareLocale },
    },
    {
        name: "string_split",
        type: { kind: "fn_type", params: [STRING_TYPE, STRING_TYPE], effects: ["pure"], returnType: ARRAY_STRING_TYPE },
        impl: { kind: "wasm", generator: generateStringSplit },
    },
    {
        name: "uri_encode",
        type: { kind: "fn_type", params: [STRING_TYPE], effects: ["pure"], returnType: STRING_TYPE },
        impl: { kind: "wasm", generator: generateUriEncode },
    },
];

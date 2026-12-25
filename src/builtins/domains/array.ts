// =============================================================================
// Array domain — 100% WASM-native array ops + WASM-native HOF builtins
// =============================================================================

import type { BuiltinDef } from "../builtin-types.js";
import { INT_TYPE, BOOL_TYPE, T_TYPE, U_TYPE, ARRAY_T_TYPE, OPTION_T_TYPE } from "../../ast/type-constants.js";
import {
    generateArrayLength,
    generateArrayGet,
    generateArraySet,
    generateArrayPush,
    generateArrayPop,
    generateArrayConcat,
    generateArraySlice,
    generateArrayIsEmpty,
    generateArrayContains,
    generateArrayReverse,
} from "../../codegen/wasm-runtime-builtins.js";
import { generateArrayMap, generateArrayFilter, generateArrayReduce, generateArrayFind, generateArraySort, generateArraySortBy } from "../../codegen/hof-generators.js";

// ── WASM-native core array builtins (zero JS boundary crossings) ────────────

const CORE_WASM_ARRAY_BUILTINS: BuiltinDef[] = [
    {
        name: "array_length",
        type: { kind: "fn_type", params: [ARRAY_T_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "wasm", generator: generateArrayLength },
    },
    {
        name: "array_get",
        type: { kind: "fn_type", params: [ARRAY_T_TYPE, INT_TYPE], effects: ["pure"], returnType: T_TYPE },
        impl: { kind: "wasm", generator: generateArrayGet },
    },
    {
        name: "array_set",
        type: { kind: "fn_type", params: [ARRAY_T_TYPE, INT_TYPE, T_TYPE], effects: ["pure"], returnType: ARRAY_T_TYPE },
        impl: { kind: "wasm", generator: generateArraySet },
    },
    {
        name: "array_push",
        type: { kind: "fn_type", params: [ARRAY_T_TYPE, T_TYPE], effects: ["pure"], returnType: ARRAY_T_TYPE },
        impl: { kind: "wasm", generator: generateArrayPush },
    },
    {
        name: "array_pop",
        type: { kind: "fn_type", params: [ARRAY_T_TYPE], effects: ["pure"], returnType: ARRAY_T_TYPE },
        impl: { kind: "wasm", generator: generateArrayPop },
    },
    {
        name: "array_concat",
        type: { kind: "fn_type", params: [ARRAY_T_TYPE, ARRAY_T_TYPE], effects: ["pure"], returnType: ARRAY_T_TYPE },
        impl: { kind: "wasm", generator: generateArrayConcat },
    },
    {
        name: "array_slice",
        type: { kind: "fn_type", params: [ARRAY_T_TYPE, INT_TYPE, INT_TYPE], effects: ["pure"], returnType: ARRAY_T_TYPE },
        impl: { kind: "wasm", generator: generateArraySlice },
    },
    {
        name: "array_isEmpty",
        type: { kind: "fn_type", params: [ARRAY_T_TYPE], effects: ["pure"], returnType: BOOL_TYPE },
        impl: { kind: "wasm", generator: generateArrayIsEmpty },
    },
    {
        name: "array_contains",
        type: { kind: "fn_type", params: [ARRAY_T_TYPE, T_TYPE], effects: ["pure"], returnType: BOOL_TYPE },
        impl: { kind: "wasm", generator: generateArrayContains },
    },
    {
        name: "array_reverse",
        type: { kind: "fn_type", params: [ARRAY_T_TYPE], effects: ["pure"], returnType: ARRAY_T_TYPE },
        impl: { kind: "wasm", generator: generateArrayReverse },
    },
];

// ── WASM-native HOF builtins ────────────────────────────────────────────────

const HOF_WASM_ARRAY_BUILTINS: BuiltinDef[] = [
    {
        name: "array_map",
        type: {
            kind: "fn_type",
            params: [
                ARRAY_T_TYPE,
                { kind: "fn_type", params: [T_TYPE], effects: [], returnType: U_TYPE },
            ],
            effects: ["pure"],
            returnType: { kind: "array", element: U_TYPE },
        },
        impl: { kind: "wasm", generator: generateArrayMap },
    },
    {
        name: "array_filter",
        type: {
            kind: "fn_type",
            params: [
                ARRAY_T_TYPE,
                { kind: "fn_type", params: [T_TYPE], effects: [], returnType: BOOL_TYPE },
            ],
            effects: ["pure"],
            returnType: ARRAY_T_TYPE,
        },
        impl: { kind: "wasm", generator: generateArrayFilter },
    },
    {
        name: "array_reduce",
        type: {
            kind: "fn_type",
            params: [
                ARRAY_T_TYPE,
                U_TYPE,
                { kind: "fn_type", params: [U_TYPE, T_TYPE], effects: [], returnType: U_TYPE },
            ],
            effects: ["pure"],
            returnType: U_TYPE,
        },
        impl: { kind: "wasm", generator: generateArrayReduce },
    },
    {
        name: "array_find",
        type: {
            kind: "fn_type",
            params: [
                ARRAY_T_TYPE,
                { kind: "fn_type", params: [T_TYPE], effects: [], returnType: BOOL_TYPE },
            ],
            effects: ["pure"],
            returnType: OPTION_T_TYPE,
        },
        impl: { kind: "wasm", generator: generateArrayFind },
    },
    {
        name: "array_sort",
        type: {
            kind: "fn_type",
            params: [
                ARRAY_T_TYPE,
                { kind: "fn_type", params: [T_TYPE, T_TYPE], effects: [], returnType: INT_TYPE },
            ],
            effects: ["pure"],
            returnType: ARRAY_T_TYPE,
        },
        impl: { kind: "wasm", generator: generateArraySort },
    },
    {
        name: "array_sortBy",
        type: {
            kind: "fn_type",
            params: [
                ARRAY_T_TYPE,
                { kind: "fn_type", params: [T_TYPE, T_TYPE], effects: [], returnType: INT_TYPE },
            ],
            effects: ["pure"],
            returnType: ARRAY_T_TYPE,
        },
        impl: { kind: "wasm", generator: generateArraySortBy },
    },
];

// ── Combined export ─────────────────────────────────────────────────────────

export const ARRAY_BUILTINS: BuiltinDef[] = [...CORE_WASM_ARRAY_BUILTINS, ...HOF_WASM_ARRAY_BUILTINS];

// =============================================================================
// Array domain — 100% WASM-native array ops + WASM-native HOF builtins
// =============================================================================

import type { BuiltinDef } from "../builtin-types.js";
import type { TypeExpr } from "../../ast/types.js";
import { INT_TYPE, FLOAT_TYPE, BOOL_TYPE, T_TYPE, U_TYPE, ARRAY_T_TYPE, OPTION_T_TYPE } from "../../ast/type-constants.js";

const ARRAY_FLOAT_TYPE: TypeExpr = { kind: "array", element: FLOAT_TYPE };
const ARRAY_INT_TYPE: TypeExpr = { kind: "array", element: INT_TYPE };

// ── WASM-native core array builtins (zero JS boundary crossings) ────────────

const CORE_WASM_ARRAY_BUILTINS: BuiltinDef[] = [
    {
        name: "array_length",
        type: { kind: "fn_type", params: [ARRAY_T_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "array_get",
        type: { kind: "fn_type", params: [ARRAY_T_TYPE, INT_TYPE], effects: ["pure"], returnType: T_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "array_set",
        type: { kind: "fn_type", params: [ARRAY_T_TYPE, INT_TYPE, T_TYPE], effects: ["pure"], returnType: ARRAY_T_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "array_push",
        type: { kind: "fn_type", params: [ARRAY_T_TYPE, T_TYPE], effects: ["pure"], returnType: ARRAY_T_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "array_pop",
        type: { kind: "fn_type", params: [ARRAY_T_TYPE], effects: ["pure"], returnType: ARRAY_T_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "array_concat",
        type: { kind: "fn_type", params: [ARRAY_T_TYPE, ARRAY_T_TYPE], effects: ["pure"], returnType: ARRAY_T_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "array_slice",
        type: { kind: "fn_type", params: [ARRAY_T_TYPE, INT_TYPE, INT_TYPE], effects: ["pure"], returnType: ARRAY_T_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "array_isEmpty",
        type: { kind: "fn_type", params: [ARRAY_T_TYPE], effects: ["pure"], returnType: BOOL_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "array_contains",
        type: { kind: "fn_type", params: [ARRAY_T_TYPE, T_TYPE], effects: ["pure"], returnType: BOOL_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "array_reverse",
        type: { kind: "fn_type", params: [ARRAY_T_TYPE], effects: ["pure"], returnType: ARRAY_T_TYPE },
        impl: { kind: "wasm" },
    },
];

// ── WASM-native v128 SIMD numeric array builtins ────────────────────────────

const SIMD_WASM_ARRAY_BUILTINS: BuiltinDef[] = [
    {
        name: "array_dot_float",
        type: { kind: "fn_type", params: [ARRAY_FLOAT_TYPE, ARRAY_FLOAT_TYPE], effects: ["pure"], returnType: FLOAT_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "array_sum_float",
        type: { kind: "fn_type", params: [ARRAY_FLOAT_TYPE], effects: ["pure"], returnType: FLOAT_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "array_sum_int",
        type: { kind: "fn_type", params: [ARRAY_INT_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "array_min_float",
        type: { kind: "fn_type", params: [ARRAY_FLOAT_TYPE], effects: ["pure"], returnType: FLOAT_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "array_max_float",
        type: { kind: "fn_type", params: [ARRAY_FLOAT_TYPE], effects: ["pure"], returnType: FLOAT_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "array_scale_float",
        type: { kind: "fn_type", params: [ARRAY_FLOAT_TYPE, FLOAT_TYPE], effects: ["pure"], returnType: ARRAY_FLOAT_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "array_add_float",
        type: { kind: "fn_type", params: [ARRAY_FLOAT_TYPE, ARRAY_FLOAT_TYPE], effects: ["pure"], returnType: ARRAY_FLOAT_TYPE },
        impl: { kind: "wasm" },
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
        impl: { kind: "wasm" },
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
        impl: { kind: "wasm" },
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
        impl: { kind: "wasm" },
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
        impl: { kind: "wasm" },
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
        impl: { kind: "wasm" },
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
        impl: { kind: "wasm" },
    },
];

// ── Combined export ─────────────────────────────────────────────────────────

export const ARRAY_BUILTINS: BuiltinDef[] = [
    ...CORE_WASM_ARRAY_BUILTINS,
    ...SIMD_WASM_ARRAY_BUILTINS,
    ...HOF_WASM_ARRAY_BUILTINS,
];

// =============================================================================
// Math domain — abs, min, max, pow, sqrt, floor, ceil, round, floorFloat, ceilFloat, roundFloat, float_exp, float_log, float_pow
// =============================================================================

import type { BuiltinDef } from "../builtin-types.js";
import { INT_TYPE, FLOAT_TYPE } from "../../ast/type-constants.js";

export const MATH_BUILTINS: BuiltinDef[] = [
    {
        name: "abs",
        type: { kind: "fn_type", params: [INT_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "min",
        type: { kind: "fn_type", params: [INT_TYPE, INT_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "max",
        type: { kind: "fn_type", params: [INT_TYPE, INT_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "pow",
        type: { kind: "fn_type", params: [INT_TYPE, INT_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "sqrt",
        type: { kind: "fn_type", params: [FLOAT_TYPE], effects: ["pure"], returnType: FLOAT_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "floor",
        type: { kind: "fn_type", params: [FLOAT_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "ceil",
        type: { kind: "fn_type", params: [FLOAT_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "round",
        type: { kind: "fn_type", params: [FLOAT_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "floorFloat",
        type: { kind: "fn_type", params: [FLOAT_TYPE], effects: ["pure"], returnType: FLOAT_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "ceilFloat",
        type: { kind: "fn_type", params: [FLOAT_TYPE], effects: ["pure"], returnType: FLOAT_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "roundFloat",
        type: { kind: "fn_type", params: [FLOAT_TYPE], effects: ["pure"], returnType: FLOAT_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "float_exp",
        type: { kind: "fn_type", params: [FLOAT_TYPE], effects: ["pure"], returnType: FLOAT_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "float_log",
        type: { kind: "fn_type", params: [FLOAT_TYPE], effects: ["pure"], returnType: FLOAT_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "float_pow",
        type: { kind: "fn_type", params: [FLOAT_TYPE, FLOAT_TYPE], effects: ["pure"], returnType: FLOAT_TYPE },
        impl: { kind: "wasm" },
    },
];

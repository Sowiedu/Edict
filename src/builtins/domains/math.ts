// =============================================================================
// Math domain — abs, min, max, pow, sqrt, floor, ceil, round, floorFloat, ceilFloat, roundFloat, float_exp, float_log, float_pow
// =============================================================================

import type { BuiltinDef } from "../builtin-types.js";
import { INT_TYPE, FLOAT_TYPE } from "../../ast/type-constants.js";
import {
    generateMathAbs,
    generateMathMin,
    generateMathMax,
    generateMathPow,
    generateMathSqrt,
    generateMathFloor,
    generateMathCeil,
    generateMathRound,
    generateFloorFloat,
    generateCeilFloat,
    generateRoundFloat,
    generateFloatExp,
    generateFloatLog,
    generateFloatPow,
} from "../../codegen/wasm-runtime-builtins.js";

export const MATH_BUILTINS: BuiltinDef[] = [
    {
        name: "abs",
        type: { kind: "fn_type", params: [INT_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "wasm", generator: generateMathAbs },
    },
    {
        name: "min",
        type: { kind: "fn_type", params: [INT_TYPE, INT_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "wasm", generator: generateMathMin },
    },
    {
        name: "max",
        type: { kind: "fn_type", params: [INT_TYPE, INT_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "wasm", generator: generateMathMax },
    },
    {
        name: "pow",
        type: { kind: "fn_type", params: [INT_TYPE, INT_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "wasm", generator: generateMathPow },
    },
    {
        name: "sqrt",
        type: { kind: "fn_type", params: [FLOAT_TYPE], effects: ["pure"], returnType: FLOAT_TYPE },
        impl: { kind: "wasm", generator: generateMathSqrt },
    },
    {
        name: "floor",
        type: { kind: "fn_type", params: [FLOAT_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "wasm", generator: generateMathFloor },
    },
    {
        name: "ceil",
        type: { kind: "fn_type", params: [FLOAT_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "wasm", generator: generateMathCeil },
    },
    {
        name: "round",
        type: { kind: "fn_type", params: [FLOAT_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "wasm", generator: generateMathRound },
    },
    {
        name: "floorFloat",
        type: { kind: "fn_type", params: [FLOAT_TYPE], effects: ["pure"], returnType: FLOAT_TYPE },
        impl: { kind: "wasm", generator: generateFloorFloat },
    },
    {
        name: "ceilFloat",
        type: { kind: "fn_type", params: [FLOAT_TYPE], effects: ["pure"], returnType: FLOAT_TYPE },
        impl: { kind: "wasm", generator: generateCeilFloat },
    },
    {
        name: "roundFloat",
        type: { kind: "fn_type", params: [FLOAT_TYPE], effects: ["pure"], returnType: FLOAT_TYPE },
        impl: { kind: "wasm", generator: generateRoundFloat },
    },
    {
        name: "float_exp",
        type: { kind: "fn_type", params: [FLOAT_TYPE], effects: ["pure"], returnType: FLOAT_TYPE },
        impl: { kind: "wasm", generator: generateFloatExp },
    },
    {
        name: "float_log",
        type: { kind: "fn_type", params: [FLOAT_TYPE], effects: ["pure"], returnType: FLOAT_TYPE },
        impl: { kind: "wasm", generator: generateFloatLog },
    },
    {
        name: "float_pow",
        type: { kind: "fn_type", params: [FLOAT_TYPE, FLOAT_TYPE], effects: ["pure"], returnType: FLOAT_TYPE },
        impl: { kind: "wasm", generator: generateFloatPow },
    },
];

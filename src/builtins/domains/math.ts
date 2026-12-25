// =============================================================================
// Math domain — abs, min, max, pow, sqrt, floor, ceil, round
// =============================================================================

import type { BuiltinDef } from "../builtin-types.js";
import { INT_TYPE, FLOAT_TYPE } from "../../ast/type-constants.js";
import {
    generateMathAbs,
    generateMathMin,
    generateMathMax,
    generateMathFloor,
    generateMathCeil,
    generateMathRound,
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
        impl: { kind: "host", factory: () => (base: number, exp: number): number => (Math.pow(base, exp) | 0) },
    },
    {
        name: "sqrt",
        type: { kind: "fn_type", params: [FLOAT_TYPE], effects: ["pure"], returnType: FLOAT_TYPE },
        impl: { kind: "host", factory: () => (x: number): number => Math.sqrt(x) },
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
];

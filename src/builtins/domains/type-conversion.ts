// =============================================================================
// Type conversion domain — intToString, floatToString, boolToString, format_currency
// =============================================================================

import type { BuiltinDef } from "../builtin-types.js";
import { INT_TYPE, INT64_TYPE, FLOAT_TYPE, STRING_TYPE, BOOL_TYPE } from "../../ast/type-constants.js";
import {
    generateIntToString,
    generateFloatToString,
    generateBoolToString,
    generateFloatToInt,
    generateIntToFloat,
    generateFormatCurrency,
} from "../../codegen/wasm-runtime-builtins.js";

export const TYPE_CONVERSION_BUILTINS: BuiltinDef[] = [
    {
        name: "intToString",
        type: { kind: "fn_type", params: [INT_TYPE], effects: ["pure"], returnType: STRING_TYPE },
        impl: { kind: "wasm", generator: generateIntToString },
    },
    {
        name: "floatToString",
        type: { kind: "fn_type", params: [FLOAT_TYPE], effects: ["pure"], returnType: STRING_TYPE },
        impl: { kind: "wasm", generator: generateFloatToString },
    },
    {
        name: "boolToString",
        type: { kind: "fn_type", params: [BOOL_TYPE], effects: ["pure"], returnType: STRING_TYPE },
        impl: { kind: "wasm", generator: generateBoolToString },
    },
    {
        name: "floatToInt",
        type: { kind: "fn_type", params: [FLOAT_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "wasm", generator: generateFloatToInt },
    },
    {
        name: "intToFloat",
        type: { kind: "fn_type", params: [INT_TYPE], effects: ["pure"], returnType: FLOAT_TYPE },
        impl: { kind: "wasm", generator: generateIntToFloat },
    },
    {
        name: "format_currency",
        type: { kind: "fn_type", params: [INT64_TYPE, STRING_TYPE], effects: ["pure"], returnType: STRING_TYPE },
        impl: { kind: "wasm", generator: generateFormatCurrency },
    },
];

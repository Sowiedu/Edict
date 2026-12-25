// =============================================================================
// Int64 domain — intToInt64, int64ToInt, int64ToFloat, int64ToString
// =============================================================================

import type { BuiltinDef } from "../builtin-types.js";
import { INT_TYPE, INT64_TYPE, FLOAT_TYPE, STRING_TYPE } from "../../ast/type-constants.js";
import {
    generateIntToInt64,
    generateInt64ToInt,
    generateInt64ToFloat,
    generateInt64ToString,
} from "../../codegen/wasm-runtime-builtins.js";

export const INT64_BUILTINS: BuiltinDef[] = [
    {
        name: "intToInt64",
        type: { kind: "fn_type", params: [INT_TYPE], effects: ["pure"], returnType: INT64_TYPE },
        impl: { kind: "wasm", generator: generateIntToInt64 },
    },
    {
        name: "int64ToInt",
        type: { kind: "fn_type", params: [INT64_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "wasm", generator: generateInt64ToInt },
    },
    {
        name: "int64ToFloat",
        type: { kind: "fn_type", params: [INT64_TYPE], effects: ["pure"], returnType: FLOAT_TYPE },
        impl: { kind: "wasm", generator: generateInt64ToFloat },
    },
    {
        name: "int64ToString",
        type: { kind: "fn_type", params: [INT64_TYPE], effects: ["pure"], returnType: STRING_TYPE },
        impl: { kind: "wasm", generator: generateInt64ToString },
    },
];

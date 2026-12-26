// =============================================================================
// Bitwise domain — pure 32-bit integer bitwise operations (WASM-native)
// =============================================================================

import type { BuiltinDef } from "../builtin-types.js";
import { INT_TYPE } from "../../ast/type-constants.js";

export const BITWISE_BUILTINS: BuiltinDef[] = [
    {
        name: "bit_and",
        type: { kind: "fn_type", params: [INT_TYPE, INT_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "bit_or",
        type: { kind: "fn_type", params: [INT_TYPE, INT_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "bit_xor",
        type: { kind: "fn_type", params: [INT_TYPE, INT_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "bit_not",
        type: { kind: "fn_type", params: [INT_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "bit_shl",
        type: { kind: "fn_type", params: [INT_TYPE, INT_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "bit_shr",
        type: { kind: "fn_type", params: [INT_TYPE, INT_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "bit_ushr",
        type: { kind: "fn_type", params: [INT_TYPE, INT_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "wasm" },
    },
];

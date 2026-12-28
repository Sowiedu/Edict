// =============================================================================
// Map domain — pure WASM-native persistent immutable string-keyed maps
// =============================================================================
// A persistent 16-way radix trie stores 32-bit values and pointers to immutable
// Float and Int64 cells. Insertion sequence numbers preserve enumeration order.
// Handles remain Int. Use the same value type for writes, defaults, and reads.

import type { BuiltinDef } from "../builtin-types.js";
import {
    INT_TYPE,
    BOOL_TYPE,
    STRING_TYPE,
    ARRAY_STRING_TYPE,
    ARRAY_T_TYPE,
    T_TYPE,
} from "../../ast/type-constants.js";

export const MAP_BUILTINS: BuiltinDef[] = [
    {
        name: "map_new",
        type: { kind: "fn_type", params: [], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "map_set",
        type: { kind: "fn_type", params: [INT_TYPE, STRING_TYPE, T_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "map_get",
        type: { kind: "fn_type", params: [INT_TYPE, STRING_TYPE, T_TYPE], effects: ["pure"], returnType: T_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "map_has",
        type: { kind: "fn_type", params: [INT_TYPE, STRING_TYPE], effects: ["pure"], returnType: BOOL_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "map_size",
        type: { kind: "fn_type", params: [INT_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "map_keys",
        type: { kind: "fn_type", params: [INT_TYPE], effects: ["pure"], returnType: ARRAY_STRING_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "map_delete",
        type: { kind: "fn_type", params: [INT_TYPE, STRING_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "wasm" },
    },
    {
        name: "map_values",
        type: { kind: "fn_type", params: [INT_TYPE], effects: ["pure"], returnType: ARRAY_T_TYPE },
        impl: { kind: "wasm" },
    },
];

// =============================================================================
// Map domain — pure WASM-native persistent immutable string-keyed maps
// =============================================================================
// Implemented in pure WASM linear memory as a 64-bucket FNV-1a persistent hash
// table with per-entry insertion sequence numbers so map_keys / map_values
// preserve deterministic insertion order while leaving prior handles untouched.

import type { BuiltinDef } from "../builtin-types.js";
import {
    INT_TYPE,
    BOOL_TYPE,
    STRING_TYPE,
    ARRAY_STRING_TYPE,
    ARRAY_T_TYPE,
    T_TYPE,
} from "../../ast/type-constants.js";
import {
    generateMapNew,
    generateMapSet,
    generateMapGet,
    generateMapHas,
    generateMapSize,
    generateMapKeys,
    generateMapDelete,
    generateMapValues,
} from "../../codegen/wasm-runtime-builtins.js";

export const MAP_BUILTINS: BuiltinDef[] = [
    {
        name: "map_new",
        type: { kind: "fn_type", params: [], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "wasm", generator: generateMapNew },
    },
    {
        name: "map_set",
        type: { kind: "fn_type", params: [INT_TYPE, STRING_TYPE, T_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "wasm", generator: generateMapSet },
    },
    {
        name: "map_get",
        type: { kind: "fn_type", params: [INT_TYPE, STRING_TYPE, T_TYPE], effects: ["pure"], returnType: T_TYPE },
        impl: { kind: "wasm", generator: generateMapGet },
    },
    {
        name: "map_has",
        type: { kind: "fn_type", params: [INT_TYPE, STRING_TYPE], effects: ["pure"], returnType: BOOL_TYPE },
        impl: { kind: "wasm", generator: generateMapHas },
    },
    {
        name: "map_size",
        type: { kind: "fn_type", params: [INT_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "wasm", generator: generateMapSize },
    },
    {
        name: "map_keys",
        type: { kind: "fn_type", params: [INT_TYPE], effects: ["pure"], returnType: ARRAY_STRING_TYPE },
        impl: { kind: "wasm", generator: generateMapKeys },
    },
    {
        name: "map_delete",
        type: { kind: "fn_type", params: [INT_TYPE, STRING_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "wasm", generator: generateMapDelete },
    },
    {
        name: "map_values",
        type: { kind: "fn_type", params: [INT_TYPE], effects: ["pure"], returnType: ARRAY_T_TYPE },
        impl: { kind: "wasm", generator: generateMapValues },
    },
];

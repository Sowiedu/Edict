// =============================================================================
// Bitwise domain — pure 32-bit integer bitwise operations
// =============================================================================

import type { BuiltinDef } from "../builtin-types.js";
import { INT_TYPE } from "../../ast/type-constants.js";

export const BITWISE_BUILTINS: BuiltinDef[] = [
    {
        name: "bit_and",
        type: { kind: "fn_type", params: [INT_TYPE, INT_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "host", factory: () => (a: number, b: number): number => (a & b) | 0 },
    },
    {
        name: "bit_or",
        type: { kind: "fn_type", params: [INT_TYPE, INT_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "host", factory: () => (a: number, b: number): number => (a | b) | 0 },
    },
    {
        name: "bit_xor",
        type: { kind: "fn_type", params: [INT_TYPE, INT_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "host", factory: () => (a: number, b: number): number => (a ^ b) | 0 },
    },
    {
        name: "bit_not",
        type: { kind: "fn_type", params: [INT_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "host", factory: () => (a: number): number => (~a) | 0 },
    },
    {
        name: "bit_shl",
        type: { kind: "fn_type", params: [INT_TYPE, INT_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "host", factory: () => (a: number, n: number): number => (a << n) | 0 },
    },
    {
        name: "bit_shr",
        type: { kind: "fn_type", params: [INT_TYPE, INT_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "host", factory: () => (a: number, n: number): number => (a >> n) | 0 },
    },
    {
        name: "bit_ushr",
        type: { kind: "fn_type", params: [INT_TYPE, INT_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "host", factory: () => (a: number, n: number): number => (a >>> n) | 0 },
    },
];

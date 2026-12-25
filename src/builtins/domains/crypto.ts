// =============================================================================
// Crypto domain — sha256, md5, hmac (pure WASM-native, zero host imports)
// =============================================================================

import type { BuiltinDef } from "../builtin-types.js";
import { STRING_TYPE } from "../../ast/type-constants.js";
import {
    generateSha256,
    generateMd5,
    generateHmac,
} from "../../codegen/wasm-runtime-builtins.js";

export const CRYPTO_BUILTINS: BuiltinDef[] = [
    {
        name: "sha256",
        type: { kind: "fn_type", params: [STRING_TYPE], effects: ["pure"], returnType: STRING_TYPE },
        impl: { kind: "wasm", generator: generateSha256 },
    },
    {
        name: "md5",
        type: { kind: "fn_type", params: [STRING_TYPE], effects: ["pure"], returnType: STRING_TYPE },
        impl: { kind: "wasm", generator: generateMd5 },
    },
    {
        name: "hmac",
        type: {
            kind: "fn_type",
            params: [STRING_TYPE, STRING_TYPE, STRING_TYPE],
            effects: ["pure"],
            returnType: STRING_TYPE,
        },
        impl: { kind: "wasm", generator: generateHmac },
    },
];

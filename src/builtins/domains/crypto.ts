// =============================================================================
// Crypto domain — sha256, md5, hmac, hmac_hex_key (pure WASM-native, zero host imports)
// =============================================================================
// Generators delegate to deduplicated internal WASM helpers (__sha256_raw,
// __md5_raw, __hmac_core) emitted idempotently per module.

import type { BuiltinDef } from "../builtin-types.js";
import { STRING_TYPE } from "../../ast/type-constants.js";
import {
    generateSha256,
    generateMd5,
    generateHmac,
    generateHmacHexKey,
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
    {
        name: "hmac_hex_key",
        type: {
            kind: "fn_type",
            params: [STRING_TYPE, STRING_TYPE, STRING_TYPE],
            effects: ["pure"],
            returnType: STRING_TYPE,
        },
        impl: { kind: "wasm", generator: generateHmacHexKey },
    },
];

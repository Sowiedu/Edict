// =============================================================================
// Crypto domain — sha256, md5, hmac, hmac_hex_key, sha256_bytes, hmac_bytes,
// hmac_bytes_raw, hmac_sha256_prepare, hmac_sha256_sign, hmac_sha256_sign_str
// (pure WASM-native, zero host imports)
// =============================================================================
// Generators delegate to deduplicated internal WASM helpers (__sha256_raw,
// __sha256_compress, __md5_raw, __hmac_core) emitted idempotently per module.

import type { BuiltinDef } from "../builtin-types.js";
import { STRING_TYPE, BYTES_TYPE } from "../../ast/type-constants.js";
import {
    generateSha256,
    generateMd5,
    generateHmac,
    generateHmacHexKey,
    generateSha256Bytes,
    generateHmacBytes,
    generateHmacBytesRaw,
    generateHmacSha256Prepare,
    generateHmacSha256Sign,
    generateHmacSha256SignStr,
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
    {
        name: "sha256_bytes",
        type: { kind: "fn_type", params: [BYTES_TYPE], effects: ["pure"], returnType: STRING_TYPE },
        impl: { kind: "wasm", generator: generateSha256Bytes },
    },
    {
        name: "hmac_bytes",
        type: {
            kind: "fn_type",
            params: [STRING_TYPE, BYTES_TYPE, BYTES_TYPE],
            effects: ["pure"],
            returnType: STRING_TYPE,
        },
        impl: { kind: "wasm", generator: generateHmacBytes },
    },
    {
        name: "hmac_bytes_raw",
        type: {
            kind: "fn_type",
            params: [STRING_TYPE, BYTES_TYPE, BYTES_TYPE],
            effects: ["pure"],
            returnType: BYTES_TYPE,
        },
        impl: { kind: "wasm", generator: generateHmacBytesRaw },
    },
    {
        name: "hmac_sha256_prepare",
        type: {
            kind: "fn_type",
            params: [BYTES_TYPE],
            effects: ["pure"],
            returnType: BYTES_TYPE,
        },
        impl: { kind: "wasm", generator: generateHmacSha256Prepare },
    },
    {
        name: "hmac_sha256_sign",
        type: {
            kind: "fn_type",
            params: [BYTES_TYPE, BYTES_TYPE],
            effects: ["pure"],
            returnType: BYTES_TYPE,
        },
        impl: { kind: "wasm", generator: generateHmacSha256Sign },
    },
    {
        name: "hmac_sha256_sign_str",
        type: {
            kind: "fn_type",
            params: [BYTES_TYPE, STRING_TYPE],
            effects: ["pure"],
            returnType: BYTES_TYPE,
        },
        impl: { kind: "wasm", generator: generateHmacSha256SignStr },
    },
];

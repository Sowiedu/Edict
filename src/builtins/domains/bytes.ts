// =============================================================================
// Bytes domain — persistent immutable O(1) rope byte buffers
// =============================================================================
// Supports O(1) push, concat, and len for binary encoding (e.g. WASM emission)
// with zero mutation. Pure JS (Node-free) so it runs in Node, browser, and QuickJS.

import type { BuiltinDef } from "../builtin-types.js";
import { INT_TYPE, INT64_TYPE, FLOAT_TYPE, STRING_TYPE, BOOL_TYPE, VOID_TYPE, BYTES_TYPE } from "../../ast/type-constants.js";
import {
    generateBytesLength,
    generateStringToBytes,
    generateBytesToString,
    generateBytesAppend,
    generateBytesSlice,
    generateBytesEmpty,
    generateBytesByteAt,
    generateBytesFromArray,
    generateBytesToArray,
    generateBytesToHex,
    generateBytesFromHex,
    generateBytesEncodeBase64,
    generateBytesDecodeBase64,
    generateBytesIsValidBase64,
    generateBytesIsValidBase64Strict,
    generateBytesReadU16Le,
    generateBytesReadU32Le,
    generateBytesReadU32LeI64,
    generateBytesReadU16Be,
    generateBytesReadU32BeI64,
    generateBytesReadU64Le,
    generateBytesReadU64Be,
    generateBytesU16LeAt,
    generateBytesU32LeAt,
    generateBytesU16BeAt,
    generateBytesU32BeAt,
    generateBytesZero,
    generateBytesCtEq,
} from "../../codegen/wasm-runtime-builtins.js";
import type { TypeExpr } from "../../ast/types.js";

const ARRAY_INT_TYPE: TypeExpr = { kind: "array", element: INT_TYPE };
const OPTION_BYTES_TYPE: TypeExpr = { kind: "option", inner: BYTES_TYPE };
const OPTION_INT_TYPE: TypeExpr = { kind: "option", inner: INT_TYPE };
const OPTION_INT64_TYPE: TypeExpr = { kind: "option", inner: INT64_TYPE };
import {
    readString,
    writeStringResult,
    type HostContext,
    type RuntimeState,
} from "../host-helpers.js";

type BytesNode =
    | { kind: "empty"; len: 0 }
    | { kind: "leaf"; data: Uint8Array; len: number }
    | { kind: "push"; prev: BytesNode; byte: number; len: number; flat?: Uint8Array }
    | { kind: "concat"; left: BytesNode; right: BytesNode; len: number; flat?: Uint8Array };

const EMPTY_NODE: BytesNode = { kind: "empty", len: 0 };
const EMPTY_BYTES = new Uint8Array(0);

function getBytesStore(state: RuntimeState): BytesNode[] {
    if (!state.bytesNodes) state.bytesNodes = [];
    return state.bytesNodes as BytesNode[];
}

function pushBytesNode(state: RuntimeState, node: BytesNode): number {
    const store = getBytesStore(state);
    store.push(node);
    return store.length - 1;
}

function getBytesNode(state: RuntimeState, handle: number): BytesNode {
    const store = state.bytesNodes as BytesNode[] | undefined;
    if (!store || handle < 0 || handle >= store.length) return EMPTY_NODE;
    return store[handle]!;
}

/** Flatten a persistent rope into a single Uint8Array (iterative, stack-safe, cached on node). */
function flattenBytes(root: BytesNode): Uint8Array {
    if (root.kind === "empty" || root.len === 0) return EMPTY_BYTES;
    if (root.kind === "leaf") return root.data;
    if (root.flat) return root.flat;

    const out = new Uint8Array(root.len);
    // Iterative traversal writing from right-to-left for push chains, or explicit stack with offsets
    const stack: { node: BytesNode; offset: number }[] = [{ node: root, offset: 0 }];
    while (stack.length > 0) {
        const item = stack.pop()!;
        let cur = item.node;
        const off = item.offset;
        // Unroll linear push chains iteratively so 100k pushes never blow JS stack
        while (cur.kind === "push") {
            if (cur.flat) {
                out.set(cur.flat, off);
                cur = EMPTY_NODE;
                break;
            }
            out[off + cur.len - 1] = cur.byte;
            cur = cur.prev;
        }
        if (cur.kind === "leaf") {
            out.set(cur.data, off);
        } else if (cur.kind === "concat") {
            if (cur.flat) {
                out.set(cur.flat, off);
            } else {
                stack.push({ node: cur.right, offset: off + cur.left.len });
                stack.push({ node: cur.left, offset: off });
            }
        }
    }
    root.flat = out;
    return out;
}

const B64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64_CODES = new Uint8Array(64);
for (let i = 0; i < 64; i++) B64_CODES[i] = B64_CHARS.charCodeAt(i);

function uint8ToBase64(bytes: Uint8Array): string {
    const len = bytes.length;
    if (len === 0) return "";
    // Fast native path in Node.js; pure-JS fallback below for browser & QuickJS
    if (typeof Buffer !== "undefined") {
        return Buffer.from(bytes.buffer, bytes.byteOffset, len).toString("base64");
    }
    const outLen = ((len + 2) / 3 | 0) * 4;
    const out = new Uint8Array(outLen);
    let o = 0;
    let i = 0;
    const fullEnd = len - (len % 3);
    while (i < fullEnd) {
        const triple = (bytes[i++]! << 16) | (bytes[i++]! << 8) | bytes[i++]!;
        out[o++] = B64_CODES[(triple >>> 18) & 0x3F]!;
        out[o++] = B64_CODES[(triple >>> 12) & 0x3F]!;
        out[o++] = B64_CODES[(triple >>> 6) & 0x3F]!;
        out[o++] = B64_CODES[triple & 0x3F]!;
    }
    const rem = len - fullEnd;
    if (rem === 1) {
        const b0 = bytes[i]!;
        out[o++] = B64_CODES[b0 >>> 2]!;
        out[o++] = B64_CODES[(b0 & 0x03) << 4]!;
        out[o++] = 61; // '='
        out[o++] = 61; // '='
    } else if (rem === 2) {
        const b0 = bytes[i++]!;
        const b1 = bytes[i]!;
        out[o++] = B64_CODES[b0 >>> 2]!;
        out[o++] = B64_CODES[((b0 & 0x03) << 4) | (b1 >>> 4)]!;
        out[o++] = B64_CODES[(b1 & 0x0F) << 2]!;
        out[o++] = 61; // '='
    }
    // Decode pure-ASCII Uint8Array via fast chunked String.fromCharCode
    const CHUNK = 32768;
    if (outLen <= CHUNK) {
        return String.fromCharCode(...out);
    }
    let res = "";
    for (let p = 0; p < outLen; p += CHUNK) {
        res += String.fromCharCode(...out.subarray(p, Math.min(p + CHUNK, outLen)));
    }
    return res;
}

function base64ToUint8(b64: string): Uint8Array {
    const clean = b64.replace(/[^A-Za-z0-9+/=]/g, "");
    const out: number[] = [];
    for (let i = 0; i < clean.length; i += 4) {
        const c0 = B64_CHARS.indexOf(clean[i] ?? "");
        const c1 = B64_CHARS.indexOf(clean[i + 1] ?? "");
        const c2 = clean[i + 2] === "=" ? -1 : B64_CHARS.indexOf(clean[i + 2] ?? "");
        const c3 = clean[i + 3] === "=" ? -1 : B64_CHARS.indexOf(clean[i + 3] ?? "");
        if (c0 < 0 || c1 < 0) break;
        out.push(((c0 << 2) | (c1 >>> 4)) & 0xFF);
        if (c2 >= 0) {
            out.push((((c1 & 0xF) << 4) | (c2 >>> 2)) & 0xFF);
            if (c3 >= 0) {
                out.push((((c2 & 0x3) << 6) | c3) & 0xFF);
            }
        }
    }
    return new Uint8Array(out);
}

export const BYTES_BUILTINS: BuiltinDef[] = [
    {
        name: "bytes_new",
        type: { kind: "fn_type", params: [], effects: ["pure"], returnType: INT_TYPE },
        impl: {
            kind: "host",
            factory: (ctx: HostContext) => (): number => {
                return pushBytesNode(ctx.state, EMPTY_NODE);
            },
        },
    },
    {
        name: "bytes_push",
        type: { kind: "fn_type", params: [INT_TYPE, INT_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: {
            kind: "host",
            factory: (ctx: HostContext) => (handle: number, byte: number): number => {
                const prev = getBytesNode(ctx.state, handle);
                return pushBytesNode(ctx.state, {
                    kind: "push",
                    prev,
                    byte: byte & 0xFF,
                    len: prev.len + 1,
                });
            },
        },
    },
    {
        name: "bytes_concat",
        type: { kind: "fn_type", params: [INT_TYPE, INT_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: {
            kind: "host",
            factory: (ctx: HostContext) => (aHandle: number, bHandle: number): number => {
                const left = getBytesNode(ctx.state, aHandle);
                const right = getBytesNode(ctx.state, bHandle);
                if (left.len === 0) return pushBytesNode(ctx.state, right);
                if (right.len === 0) return pushBytesNode(ctx.state, left);
                return pushBytesNode(ctx.state, {
                    kind: "concat",
                    left,
                    right,
                    len: left.len + right.len,
                });
            },
        },
    },
    {
        name: "bytes_len",
        type: { kind: "fn_type", params: [INT_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: {
            kind: "host",
            factory: (ctx: HostContext) => (handle: number): number => {
                return getBytesNode(ctx.state, handle).len;
            },
        },
    },
    {
        name: "bytes_get",
        type: { kind: "fn_type", params: [INT_TYPE, INT_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: {
            kind: "host",
            factory: (ctx: HostContext) => (handle: number, idx: number): number => {
                const node = getBytesNode(ctx.state, handle);
                if (idx < 0 || idx >= node.len) return -1;
                const flat = flattenBytes(node);
                return flat[idx]!;
            },
        },
    },
    {
        name: "bytes_from_string",
        type: { kind: "fn_type", params: [STRING_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: {
            kind: "host",
            factory: (ctx: HostContext) => (ptr: number): number => {
                const str = readString(ctx.state, ptr, ctx.decoder);
                const data = ctx.encoder.encode(str);
                return pushBytesNode(ctx.state, { kind: "leaf", data, len: data.length });
            },
        },
    },
    {
        name: "bytes_from_f64_le",
        type: { kind: "fn_type", params: [FLOAT_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: {
            kind: "host",
            factory: (ctx: HostContext) => (val: number): number => {
                const buf = new ArrayBuffer(8);
                new DataView(buf).setFloat64(0, val, true);
                const data = new Uint8Array(buf);
                return pushBytesNode(ctx.state, { kind: "leaf", data, len: 8 });
            },
        },
    },
    {
        name: "bytes_from_i64_leb",
        type: { kind: "fn_type", params: [STRING_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: {
            kind: "host",
            factory: (ctx: HostContext) => (ptr: number): number => {
                const s = readString(ctx.state, ptr, ctx.decoder).trim();
                let v = 0n;
                try {
                    // Handle integer or float-like numeric strings (e.g. "1000000000000")
                    const dot = s.indexOf(".");
                    v = BigInt(dot >= 0 ? s.slice(0, dot) : s);
                } catch {
                    v = 0n;
                }
                const out: number[] = [];
                while (true) {
                    const byte = Number(v & 0x7Fn);
                    v >>= 7n;
                    const signBit = (byte & 0x40) !== 0;
                    if ((v === 0n && !signBit) || (v === -1n && signBit)) {
                        out.push(byte);
                        break;
                    }
                    out.push(byte | 0x80);
                }
                const data = new Uint8Array(out);
                return pushBytesNode(ctx.state, { kind: "leaf", data, len: data.length });
            },
        },
    },
    {
        name: "bytes_to_base64",
        type: { kind: "fn_type", params: [INT_TYPE], effects: ["pure"], returnType: STRING_TYPE },
        impl: {
            kind: "host",
            factory: (ctx: HostContext) => (handle: number): number => {
                const flat = flattenBytes(getBytesNode(ctx.state, handle));
                if (ctx.state.rawBytesOut) {
                    ctx.state.outputBytes = flat;
                    return writeStringResult(ctx.state, "", ctx.encoder);
                }
                return writeStringResult(ctx.state, uint8ToBase64(flat), ctx.encoder);
            },
        },
    },
    {
        name: "bytes_from_base64",
        type: { kind: "fn_type", params: [STRING_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: {
            kind: "host",
            factory: (ctx: HostContext) => (ptr: number): number => {
                const str = readString(ctx.state, ptr, ctx.decoder);
                const data = base64ToUint8(str);
                return pushBytesNode(ctx.state, { kind: "leaf", data, len: data.length });
            },
        },
    },
    // ── First-class `Bytes` (`Uint8Array`) zero-import WASM primitives ──────
    {
        name: "bytes_length",
        type: { kind: "fn_type", params: [BYTES_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "wasm", generator: generateBytesLength },
    },
    {
        name: "string_to_bytes",
        type: { kind: "fn_type", params: [STRING_TYPE], effects: ["pure"], returnType: BYTES_TYPE },
        impl: { kind: "wasm", generator: generateStringToBytes },
    },
    {
        name: "bytes_to_string",
        type: { kind: "fn_type", params: [BYTES_TYPE], effects: ["pure"], returnType: STRING_TYPE },
        impl: { kind: "wasm", generator: generateBytesToString },
    },
    {
        name: "bytes_append",
        type: { kind: "fn_type", params: [BYTES_TYPE, BYTES_TYPE], effects: ["pure"], returnType: BYTES_TYPE },
        impl: { kind: "wasm", generator: generateBytesAppend },
    },
    {
        name: "bytes_slice",
        type: { kind: "fn_type", params: [BYTES_TYPE, INT_TYPE, INT_TYPE], effects: ["pure"], returnType: BYTES_TYPE },
        impl: { kind: "wasm", generator: generateBytesSlice },
    },
    {
        name: "bytes_empty",
        type: { kind: "fn_type", params: [], effects: ["pure"], returnType: BYTES_TYPE },
        impl: { kind: "wasm", generator: generateBytesEmpty },
    },
    {
        name: "bytes_byte_at",
        type: { kind: "fn_type", params: [BYTES_TYPE, INT_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "wasm", generator: generateBytesByteAt },
    },
    {
        name: "bytes_from_array",
        type: { kind: "fn_type", params: [ARRAY_INT_TYPE], effects: ["pure"], returnType: BYTES_TYPE },
        impl: { kind: "wasm", generator: generateBytesFromArray },
    },
    {
        name: "bytes_to_array",
        type: { kind: "fn_type", params: [BYTES_TYPE], effects: ["pure"], returnType: ARRAY_INT_TYPE },
        impl: { kind: "wasm", generator: generateBytesToArray },
    },
    {
        name: "bytes_to_hex",
        type: { kind: "fn_type", params: [BYTES_TYPE], effects: ["pure"], returnType: STRING_TYPE },
        impl: { kind: "wasm", generator: generateBytesToHex },
    },
    {
        name: "bytes_from_hex",
        type: { kind: "fn_type", params: [STRING_TYPE], effects: ["pure"], returnType: OPTION_BYTES_TYPE },
        impl: { kind: "wasm", generator: generateBytesFromHex },
    },
    {
        name: "bytes_encode_base64",
        type: { kind: "fn_type", params: [BYTES_TYPE], effects: ["pure"], returnType: STRING_TYPE },
        impl: { kind: "wasm", generator: generateBytesEncodeBase64 },
    },
    {
        name: "bytes_decode_base64",
        type: { kind: "fn_type", params: [STRING_TYPE], effects: ["pure"], returnType: OPTION_BYTES_TYPE },
        impl: { kind: "wasm", generator: generateBytesDecodeBase64 },
    },
    {
        name: "bytes_is_valid_base64",
        type: { kind: "fn_type", params: [STRING_TYPE], effects: ["pure"], returnType: BOOL_TYPE },
        impl: { kind: "wasm", generator: generateBytesIsValidBase64 },
    },
    {
        name: "bytes_is_valid_base64_strict",
        type: { kind: "fn_type", params: [STRING_TYPE], effects: ["pure"], returnType: BOOL_TYPE },
        impl: { kind: "wasm", generator: generateBytesIsValidBase64Strict },
    },
    {
        name: "bytes_read_u16_le",
        type: { kind: "fn_type", params: [BYTES_TYPE, INT_TYPE], effects: ["pure"], returnType: OPTION_INT_TYPE },
        impl: { kind: "wasm", generator: generateBytesReadU16Le },
    },
    {
        name: "bytes_read_u32_le",
        type: { kind: "fn_type", params: [BYTES_TYPE, INT_TYPE], effects: ["pure"], returnType: OPTION_INT_TYPE },
        impl: { kind: "wasm", generator: generateBytesReadU32Le },
    },
    {
        name: "bytes_read_u32_le_i64",
        type: { kind: "fn_type", params: [BYTES_TYPE, INT_TYPE], effects: ["pure"], returnType: OPTION_INT64_TYPE },
        impl: { kind: "wasm", generator: generateBytesReadU32LeI64 },
    },
    {
        name: "bytes_read_u16_be",
        type: { kind: "fn_type", params: [BYTES_TYPE, INT_TYPE], effects: ["pure"], returnType: OPTION_INT_TYPE },
        impl: { kind: "wasm", generator: generateBytesReadU16Be },
    },
    {
        name: "bytes_read_u32_be_i64",
        type: { kind: "fn_type", params: [BYTES_TYPE, INT_TYPE], effects: ["pure"], returnType: OPTION_INT64_TYPE },
        impl: { kind: "wasm", generator: generateBytesReadU32BeI64 },
    },
    {
        name: "bytes_read_u64_le",
        type: { kind: "fn_type", params: [BYTES_TYPE, INT_TYPE], effects: ["pure"], returnType: OPTION_INT64_TYPE },
        impl: { kind: "wasm", generator: generateBytesReadU64Le },
    },
    {
        name: "bytes_read_u64_be",
        type: { kind: "fn_type", params: [BYTES_TYPE, INT_TYPE], effects: ["pure"], returnType: OPTION_INT64_TYPE },
        impl: { kind: "wasm", generator: generateBytesReadU64Be },
    },
    {
        name: "bytes_u16_le_at",
        type: { kind: "fn_type", params: [BYTES_TYPE, INT_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "wasm", generator: generateBytesU16LeAt },
    },
    {
        name: "bytes_u32_le_at",
        type: { kind: "fn_type", params: [BYTES_TYPE, INT_TYPE], effects: ["pure"], returnType: INT64_TYPE },
        impl: { kind: "wasm", generator: generateBytesU32LeAt },
    },
    {
        name: "bytes_u16_be_at",
        type: { kind: "fn_type", params: [BYTES_TYPE, INT_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: { kind: "wasm", generator: generateBytesU16BeAt },
    },
    {
        name: "bytes_u32_be_at",
        type: { kind: "fn_type", params: [BYTES_TYPE, INT_TYPE], effects: ["pure"], returnType: INT64_TYPE },
        impl: { kind: "wasm", generator: generateBytesU32BeAt },
    },
    {
        name: "bytes_zero",
        type: { kind: "fn_type", params: [BYTES_TYPE], effects: ["pure"], returnType: VOID_TYPE },
        impl: { kind: "wasm", generator: generateBytesZero },
    },
    {
        name: "bytes_ct_eq",
        type: { kind: "fn_type", params: [BYTES_TYPE, BYTES_TYPE], effects: ["pure"], returnType: BOOL_TYPE },
        impl: { kind: "wasm", generator: generateBytesCtEq },
    },
];

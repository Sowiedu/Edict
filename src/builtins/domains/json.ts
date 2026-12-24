// =============================================================================
// JSON domain — jsonParse, jsonStringify, and structured JSON handle traversal
// =============================================================================

import type { BuiltinDef } from "../builtin-types.js";
import {
    INT_TYPE,
    FLOAT_TYPE,
    BOOL_TYPE,
    STRING_TYPE,
    ARRAY_STRING_TYPE,
    RESULT_STRING_TYPE,
    RESULT_INT_STRING_TYPE,
} from "../../ast/type-constants.js";
import {
    readString,
    writeStringResult,
    writeArrayResult,
    writeResultValue,
    type HostContext,
    type RuntimeState,
} from "../host-helpers.js";

function getJsonStore(state: RuntimeState): unknown[] {
    if (!state.jsonNodes) state.jsonNodes = [];
    return state.jsonNodes;
}

function pushJsonNode(state: RuntimeState, value: unknown): number {
    const store = getJsonStore(state);
    store.push(value);
    return store.length - 1;
}

function getJsonNode(state: RuntimeState, handle: number): { found: boolean; value: unknown } {
    const store = state.jsonNodes;
    if (!store || handle < 0 || handle >= store.length) {
        return { found: false, value: undefined };
    }
    return { found: true, value: store[handle] };
}

export const JSON_BUILTINS: BuiltinDef[] = [
    {
        name: "jsonParse",
        type: { kind: "fn_type", params: [STRING_TYPE], effects: ["pure"], returnType: RESULT_STRING_TYPE },
        impl: {
            kind: "host",
            factory: (ctx: HostContext) => (ptr: number): number => {
                const str = readString(ctx.state, ptr, ctx.decoder);
                try {
                    JSON.parse(str);
                    // Valid JSON — return Ok(strPtr) with original string
                    const strPtr = writeStringResult(ctx.state, str, ctx.encoder);
                    return writeResultValue(ctx.state, 0, strPtr); // Ok
                } catch (e) {
                    const msg = e instanceof Error ? e.message : "Invalid JSON";
                    const errPtr = writeStringResult(ctx.state, msg, ctx.encoder);
                    return writeResultValue(ctx.state, 1, errPtr); // Err
                }
            },
        },
    },
    {
        name: "jsonStringify",
        type: { kind: "fn_type", params: [STRING_TYPE], effects: ["pure"], returnType: STRING_TYPE },
        impl: {
            kind: "host",
            factory: (ctx: HostContext) => (ptr: number): number => {
                const str = readString(ctx.state, ptr, ctx.decoder);
                try {
                    const parsed = JSON.parse(str);
                    return writeStringResult(ctx.state, JSON.stringify(parsed), ctx.encoder);
                } catch {
                    // If input is not valid JSON, return it unchanged
                    return writeStringResult(ctx.state, str, ctx.encoder);
                }
            },
        },
    },
    // ── Structured JSON handle traversal ────────────────────────────────
    {
        name: "json_parse",
        type: { kind: "fn_type", params: [STRING_TYPE], effects: ["pure"], returnType: RESULT_INT_STRING_TYPE },
        impl: {
            kind: "host",
            factory: (ctx: HostContext) => (ptr: number): number => {
                const str = readString(ctx.state, ptr, ctx.decoder);
                try {
                    const parsed = JSON.parse(str);
                    const handle = pushJsonNode(ctx.state, parsed);
                    return writeResultValue(ctx.state, 0, handle);
                } catch (e) {
                    const msg = e instanceof Error ? e.message : "Invalid JSON";
                    const errPtr = writeStringResult(ctx.state, msg, ctx.encoder);
                    return writeResultValue(ctx.state, 1, errPtr);
                }
            },
        },
    },
    {
        name: "json_kind",
        type: { kind: "fn_type", params: [INT_TYPE], effects: ["pure"], returnType: STRING_TYPE },
        impl: {
            kind: "host",
            factory: (ctx: HostContext) => (handle: number): number => {
                const node = getJsonNode(ctx.state, handle);
                let kind = "invalid";
                if (node.found) {
                    const v = node.value;
                    if (v === null) kind = "null";
                    else if (typeof v === "boolean") kind = "bool";
                    else if (typeof v === "number") kind = "number";
                    else if (typeof v === "string") kind = "string";
                    else if (Array.isArray(v)) kind = "array";
                    else if (typeof v === "object") kind = "object";
                }
                return writeStringResult(ctx.state, kind, ctx.encoder);
            },
        },
    },
    {
        name: "json_bool",
        type: { kind: "fn_type", params: [INT_TYPE], effects: ["pure"], returnType: BOOL_TYPE },
        impl: {
            kind: "host",
            factory: (ctx: HostContext) => (handle: number): number => {
                const node = getJsonNode(ctx.state, handle);
                return node.found && node.value === true ? 1 : 0;
            },
        },
    },
    {
        name: "json_int",
        type: { kind: "fn_type", params: [INT_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: {
            kind: "host",
            factory: (ctx: HostContext) => (handle: number): number => {
                const node = getJsonNode(ctx.state, handle);
                return node.found && typeof node.value === "number" ? (node.value | 0) : 0;
            },
        },
    },
    {
        name: "json_float",
        type: { kind: "fn_type", params: [INT_TYPE], effects: ["pure"], returnType: FLOAT_TYPE },
        impl: {
            kind: "host",
            factory: (ctx: HostContext) => (handle: number): number => {
                const node = getJsonNode(ctx.state, handle);
                return node.found && typeof node.value === "number" ? node.value : 0.0;
            },
        },
    },
    {
        name: "json_is_int",
        type: { kind: "fn_type", params: [INT_TYPE], effects: ["pure"], returnType: BOOL_TYPE },
        impl: {
            kind: "host",
            factory: (ctx: HostContext) => (handle: number): number => {
                const node = getJsonNode(ctx.state, handle);
                return node.found && typeof node.value === "number" && Number.isInteger(node.value) ? 1 : 0;
            },
        },
    },
    {
        name: "json_str",
        type: { kind: "fn_type", params: [INT_TYPE], effects: ["pure"], returnType: STRING_TYPE },
        impl: {
            kind: "host",
            factory: (ctx: HostContext) => (handle: number): number => {
                const node = getJsonNode(ctx.state, handle);
                const str = node.found && typeof node.value === "string" ? node.value : "";
                return writeStringResult(ctx.state, str, ctx.encoder);
            },
        },
    },
    {
        name: "json_len",
        type: { kind: "fn_type", params: [INT_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: {
            kind: "host",
            factory: (ctx: HostContext) => (handle: number): number => {
                const node = getJsonNode(ctx.state, handle);
                if (!node.found || node.value === null) return 0;
                if (Array.isArray(node.value)) return node.value.length;
                if (typeof node.value === "object") return Object.keys(node.value as Record<string, unknown>).length;
                return 0;
            },
        },
    },
    {
        name: "json_at",
        type: { kind: "fn_type", params: [INT_TYPE, INT_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: {
            kind: "host",
            factory: (ctx: HostContext) => (handle: number, idx: number): number => {
                const node = getJsonNode(ctx.state, handle);
                if (!node.found || !Array.isArray(node.value) || idx < 0 || idx >= node.value.length) {
                    return -1;
                }
                return pushJsonNode(ctx.state, node.value[idx]);
            },
        },
    },
    {
        name: "json_has",
        type: { kind: "fn_type", params: [INT_TYPE, STRING_TYPE], effects: ["pure"], returnType: BOOL_TYPE },
        impl: {
            kind: "host",
            factory: (ctx: HostContext) => (handle: number, keyPtr: number): number => {
                const node = getJsonNode(ctx.state, handle);
                if (!node.found || node.value === null || typeof node.value !== "object" || Array.isArray(node.value)) {
                    return 0;
                }
                const key = readString(ctx.state, keyPtr, ctx.decoder);
                return Object.hasOwn(node.value as Record<string, unknown>, key) ? 1 : 0;
            },
        },
    },
    {
        name: "json_field",
        type: { kind: "fn_type", params: [INT_TYPE, STRING_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: {
            kind: "host",
            factory: (ctx: HostContext) => (handle: number, keyPtr: number): number => {
                const node = getJsonNode(ctx.state, handle);
                if (!node.found || node.value === null || typeof node.value !== "object" || Array.isArray(node.value)) {
                    return -1;
                }
                const key = readString(ctx.state, keyPtr, ctx.decoder);
                const obj = node.value as Record<string, unknown>;
                if (!Object.hasOwn(obj, key)) return -1;
                return pushJsonNode(ctx.state, obj[key]);
            },
        },
    },
    {
        name: "json_keys",
        type: { kind: "fn_type", params: [INT_TYPE], effects: ["pure"], returnType: ARRAY_STRING_TYPE },
        impl: {
            kind: "host",
            factory: (ctx: HostContext) => (handle: number): number => {
                const node = getJsonNode(ctx.state, handle);
                if (!node.found || node.value === null || typeof node.value !== "object" || Array.isArray(node.value)) {
                    return writeArrayResult(ctx.state, []);
                }
                const keys = Object.keys(node.value as Record<string, unknown>);
                const ptrs = keys.map(k => writeStringResult(ctx.state, k, ctx.encoder));
                return writeArrayResult(ctx.state, ptrs);
            },
        },
    },
];

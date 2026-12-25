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

/** Sentinel passed to json_parse() when RuntimeState.preloadedAst is already in memory. */
export const PRELOADED_AST_SENTINEL = "\0__EDICT_PRELOADED_AST__";

const NOT_FOUND = Symbol("not_found");

function getJsonValue(state: RuntimeState, handle: number): unknown {
    const store = state.jsonNodes;
    if (!store || handle < 0 || handle >= store.length) {
        return NOT_FOUND;
    }
    return store[handle];
}

export const JSON_BUILTINS: BuiltinDef[] = [
    {
        name: "jsonParse",
        type: { kind: "fn_type", params: [STRING_TYPE], effects: ["pure"], returnType: RESULT_STRING_TYPE },
        impl: {
            kind: "host",
            factory: (ctx: HostContext) => (ptr: number): number => {
                const str = readString(ctx.state, ptr, ctx.decoder);
                if (str === PRELOADED_AST_SENTINEL && ctx.state.preloadedAst !== undefined) {
                    const handle = pushJsonNode(ctx.state, ctx.state.preloadedAst);
                    return writeResultValue(ctx.state, 0, handle);
                }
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
                if (str === PRELOADED_AST_SENTINEL && ctx.state.preloadedAst !== undefined) {
                    const handle = pushJsonNode(ctx.state, ctx.state.preloadedAst);
                    return writeResultValue(ctx.state, 0, handle);
                }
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
                if (str === PRELOADED_AST_SENTINEL && ctx.state.preloadedAst !== undefined) {
                    const handle = pushJsonNode(ctx.state, ctx.state.preloadedAst);
                    return writeResultValue(ctx.state, 0, handle);
                }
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
                const v = getJsonValue(ctx.state, handle);
                let kind = "invalid";
                if (v !== NOT_FOUND) {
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
                return getJsonValue(ctx.state, handle) === true ? 1 : 0;
            },
        },
    },
    {
        name: "json_int",
        type: { kind: "fn_type", params: [INT_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: {
            kind: "host",
            factory: (ctx: HostContext) => (handle: number): number => {
                const v = getJsonValue(ctx.state, handle);
                return typeof v === "number" ? (v | 0) : 0;
            },
        },
    },
    {
        name: "json_float",
        type: { kind: "fn_type", params: [INT_TYPE], effects: ["pure"], returnType: FLOAT_TYPE },
        impl: {
            kind: "host",
            factory: (ctx: HostContext) => (handle: number): number => {
                const v = getJsonValue(ctx.state, handle);
                return typeof v === "number" ? v : 0.0;
            },
        },
    },
    {
        name: "json_is_int",
        type: { kind: "fn_type", params: [INT_TYPE], effects: ["pure"], returnType: BOOL_TYPE },
        impl: {
            kind: "host",
            factory: (ctx: HostContext) => (handle: number): number => {
                const v = getJsonValue(ctx.state, handle);
                return typeof v === "number" && Number.isInteger(v) ? 1 : 0;
            },
        },
    },
    {
        name: "json_str",
        type: { kind: "fn_type", params: [INT_TYPE], effects: ["pure"], returnType: STRING_TYPE },
        impl: {
            kind: "host",
            factory: (ctx: HostContext) => (handle: number): number => {
                const v = getJsonValue(ctx.state, handle);
                const str = typeof v === "string" ? v : "";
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
                const v = getJsonValue(ctx.state, handle);
                if (v === NOT_FOUND || v === null) return 0;
                if (Array.isArray(v)) return v.length;
                if (typeof v === "object") return Object.keys(v as Record<string, unknown>).length;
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
                const v = getJsonValue(ctx.state, handle);
                if (!Array.isArray(v) || idx < 0 || idx >= v.length) {
                    return -1;
                }
                return pushJsonNode(ctx.state, v[idx]);
            },
        },
    },
    {
        name: "json_has",
        type: { kind: "fn_type", params: [INT_TYPE, STRING_TYPE], effects: ["pure"], returnType: BOOL_TYPE },
        impl: {
            kind: "host",
            factory: (ctx: HostContext) => (handle: number, keyPtr: number): number => {
                const v = getJsonValue(ctx.state, handle);
                if (v === NOT_FOUND || v === null || typeof v !== "object" || Array.isArray(v)) {
                    return 0;
                }
                const key = readString(ctx.state, keyPtr, ctx.decoder);
                return Object.hasOwn(v as Record<string, unknown>, key) ? 1 : 0;
            },
        },
    },
    {
        name: "json_field",
        type: { kind: "fn_type", params: [INT_TYPE, STRING_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: {
            kind: "host",
            factory: (ctx: HostContext) => (handle: number, keyPtr: number): number => {
                const v = getJsonValue(ctx.state, handle);
                if (v === NOT_FOUND || v === null || typeof v !== "object" || Array.isArray(v)) {
                    return -1;
                }
                const key = readString(ctx.state, keyPtr, ctx.decoder);
                const obj = v as Record<string, unknown>;
                if (!Object.hasOwn(obj, key)) return -1;
                return pushJsonNode(ctx.state, obj[key]);
            },
        },
    },
    {
        name: "json_field_str",
        type: { kind: "fn_type", params: [INT_TYPE, STRING_TYPE], effects: ["pure"], returnType: STRING_TYPE },
        impl: {
            kind: "host",
            factory: (ctx: HostContext) => (handle: number, keyPtr: number): number => {
                const v = getJsonValue(ctx.state, handle);
                if (v === NOT_FOUND || v === null || typeof v !== "object" || Array.isArray(v)) {
                    return writeStringResult(ctx.state, "", ctx.encoder);
                }
                const key = readString(ctx.state, keyPtr, ctx.decoder);
                const obj = v as Record<string, unknown>;
                const fv = Object.hasOwn(obj, key) ? obj[key] : undefined;
                return writeStringResult(ctx.state, typeof fv === "string" ? fv : "", ctx.encoder);
            },
        },
    },
    {
        name: "json_keys",
        type: { kind: "fn_type", params: [INT_TYPE], effects: ["pure"], returnType: ARRAY_STRING_TYPE },
        impl: {
            kind: "host",
            factory: (ctx: HostContext) => (handle: number): number => {
                const v = getJsonValue(ctx.state, handle);
                if (v === NOT_FOUND || v === null || typeof v !== "object" || Array.isArray(v)) {
                    return writeArrayResult(ctx.state, []);
                }
                const keys = Object.keys(v as Record<string, unknown>);
                const ptrs = keys.map(k => writeStringResult(ctx.state, k, ctx.encoder));
                return writeArrayResult(ctx.state, ptrs);
            },
        },
    },
];

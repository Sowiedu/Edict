// =============================================================================
// Map domain — persistent immutable string-keyed maps (O(1) amortized)
// =============================================================================
// Maps are stored per-execution on RuntimeState.mapNodes as persistent nodes
// (structural sharing with periodic snapshotting so both map_set and map_get
// stay fast without mutating any existing handle).

import type { BuiltinDef } from "../builtin-types.js";
import {
    INT_TYPE,
    BOOL_TYPE,
    STRING_TYPE,
    ARRAY_STRING_TYPE,
    T_TYPE,
} from "../../ast/type-constants.js";
import {
    readString,
    writeStringResult,
    writeArrayResult,
    type HostContext,
    type RuntimeState,
} from "../host-helpers.js";

type MapNode =
    | { kind: "base"; map: Map<string, number> }
    | { kind: "delta"; parent: MapNode; key: string; val: number; depth: number };

const SNAPSHOT_DEPTH = 16;

function getMapStore(state: RuntimeState): MapNode[] {
    if (!state.mapNodes) state.mapNodes = [];
    return state.mapNodes as MapNode[];
}

function pushMapNode(state: RuntimeState, node: MapNode): number {
    const store = getMapStore(state);
    store.push(node);
    return store.length - 1;
}

function getMapNode(state: RuntimeState, handle: number): MapNode | undefined {
    const store = state.mapNodes as MapNode[] | undefined;
    if (!store || handle < 0 || handle >= store.length) return undefined;
    return store[handle];
}

function materialize(node: MapNode): Map<string, number> {
    const deltas: { key: string; val: number }[] = [];
    let cur: MapNode = node;
    while (cur.kind === "delta") {
        deltas.push({ key: cur.key, val: cur.val });
        cur = cur.parent;
    }
    const result = new Map(cur.map);
    for (let i = deltas.length - 1; i >= 0; i--) {
        result.set(deltas[i]!.key, deltas[i]!.val);
    }
    return result;
}

function lookupMap(node: MapNode, key: string): { found: boolean; val: number } {
    let cur: MapNode = node;
    while (cur.kind === "delta") {
        if (cur.key === key) return { found: true, val: cur.val };
        cur = cur.parent;
    }
    const v = cur.map.get(key);
    return v !== undefined ? { found: true, val: v } : { found: false, val: 0 };
}

export const MAP_BUILTINS: BuiltinDef[] = [
    {
        name: "map_new",
        type: { kind: "fn_type", params: [], effects: ["pure"], returnType: INT_TYPE },
        impl: {
            kind: "host",
            factory: (ctx: HostContext) => (): number => {
                return pushMapNode(ctx.state, { kind: "base", map: new Map() });
            },
        },
    },
    {
        name: "map_set",
        type: { kind: "fn_type", params: [INT_TYPE, STRING_TYPE, T_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: {
            kind: "host",
            factory: (ctx: HostContext) => (handle: number, keyPtr: number, val: number): number => {
                const parent = getMapNode(ctx.state, handle) ?? { kind: "base" as const, map: new Map<string, number>() };
                const key = readString(ctx.state, keyPtr, ctx.decoder);
                const nextDepth = parent.kind === "delta" ? parent.depth + 1 : 1;
                if (nextDepth >= SNAPSHOT_DEPTH) {
                    const snap = materialize(parent);
                    snap.set(key, val);
                    return pushMapNode(ctx.state, { kind: "base", map: snap });
                }
                return pushMapNode(ctx.state, { kind: "delta", parent, key, val, depth: nextDepth });
            },
        },
    },
    {
        name: "map_get",
        type: { kind: "fn_type", params: [INT_TYPE, STRING_TYPE, T_TYPE], effects: ["pure"], returnType: T_TYPE },
        impl: {
            kind: "host",
            factory: (ctx: HostContext) => (handle: number, keyPtr: number, defaultVal: number): number => {
                const node = getMapNode(ctx.state, handle);
                if (!node) return defaultVal;
                const key = readString(ctx.state, keyPtr, ctx.decoder);
                const res = lookupMap(node, key);
                return res.found ? res.val : defaultVal;
            },
        },
    },
    {
        name: "map_has",
        type: { kind: "fn_type", params: [INT_TYPE, STRING_TYPE], effects: ["pure"], returnType: BOOL_TYPE },
        impl: {
            kind: "host",
            factory: (ctx: HostContext) => (handle: number, keyPtr: number): number => {
                const node = getMapNode(ctx.state, handle);
                if (!node) return 0;
                const key = readString(ctx.state, keyPtr, ctx.decoder);
                return lookupMap(node, key).found ? 1 : 0;
            },
        },
    },
    {
        name: "map_size",
        type: { kind: "fn_type", params: [INT_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: {
            kind: "host",
            factory: (ctx: HostContext) => (handle: number): number => {
                const node = getMapNode(ctx.state, handle);
                if (!node) return 0;
                return node.kind === "base" ? node.map.size : materialize(node).size;
            },
        },
    },
    {
        name: "map_keys",
        type: { kind: "fn_type", params: [INT_TYPE], effects: ["pure"], returnType: ARRAY_STRING_TYPE },
        impl: {
            kind: "host",
            factory: (ctx: HostContext) => (handle: number): number => {
                const node = getMapNode(ctx.state, handle);
                if (!node) return writeArrayResult(ctx.state, []);
                const map = node.kind === "base" ? node.map : materialize(node);
                const ptrs: number[] = [];
                for (const k of map.keys()) {
                    ptrs.push(writeStringResult(ctx.state, k, ctx.encoder));
                }
                return writeArrayResult(ctx.state, ptrs);
            },
        },
    },
];

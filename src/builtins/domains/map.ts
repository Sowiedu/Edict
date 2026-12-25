// =============================================================================
// Map domain — persistent immutable string-keyed maps via Baker's rerooting
// =============================================================================
// Backed directly by V8's native Map<string, number> using Baker's persistent
// rerooting:
//   - Linear updates and reads (99%+ of compiler passes) run in O(1) directly
//     on the live V8 Map with zero JS hashing and zero node allocations.
//   - Accessing an older branched handle reroots the undo-diff chain in O(depth),
//     preserving 100% pure immutable semantics under arbitrary branching.
//   - Chains deeper than REROOT_FORK_LIMIT fork a fresh Map snapshot so even
//     adversarial ping-pong between distant branches stays strictly bounded.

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
    readString,
    writeStringResult,
    writeArrayResult,
    type HostContext,
    type RuntimeState,
} from "../host-helpers.js";

// =============================================================================
// Persistent Map with Baker's Rerooting
// =============================================================================

type PersistentMapNode =
    | { kind: "live"; map: Map<string, number> }
    | {
        kind: "diff";
        key: string;
        hadKey: boolean;
        prevVal: number;
        size: number;
        next: PersistentMapNode;
    };

const REROOT_FORK_LIMIT = 64;

/**
 * Reroot `target` so it becomes a `live` node owning a V8 Map with its exact
 * logical contents. If the diff chain exceeds REROOT_FORK_LIMIT, forks a fresh
 * Map snapshot at `target` to prevent ping-pong thrashing across distant branches.
 */
function reroot(target: PersistentMapNode): Map<string, number> {
    if (target.kind === "live") return target.map;

    // Collect path from target -> ... -> current live root
    const path: Extract<PersistentMapNode, { kind: "diff" }>[] = [];
    let cur: PersistentMapNode = target;
    while (cur.kind === "diff") {
        path.push(cur);
        cur = cur.next;
    }
    const liveRoot = cur; // kind === "live"
    const liveMap = liveRoot.map;

    if (path.length > REROOT_FORK_LIMIT) {
        // Fork a fresh Map snapshot at target instead of thrashing a long chain
        const cloned = new Map(liveMap);
        for (let i = path.length - 1; i >= 0; i--) {
            const step = path[i]!;
            if (step.hadKey) {
                cloned.set(step.key, step.prevVal);
            } else {
                cloned.delete(step.key);
            }
        }
        const t = target as unknown as { kind: "live"; map: Map<string, number> };
        t.kind = "live";
        t.map = cloned;
        return cloned;
    }

    // Reverse edges from liveRoot back to target, updating liveMap in place
    let currLive: PersistentMapNode = liveRoot;
    for (let i = path.length - 1; i >= 0; i--) {
        const step = path[i]!;
        const key = step.key;
        const currHad = liveMap.has(key);
        const currVal = currHad ? liveMap.get(key)! : 0;
        const currSize = liveMap.size;

        // Apply step's undo to liveMap so liveMap now represents `step`
        if (step.hadKey) {
            liveMap.set(key, step.prevVal);
        } else {
            liveMap.delete(key);
        }

        // Convert currLive into a diff pointing to `step`
        const asDiff = currLive as unknown as Extract<PersistentMapNode, { kind: "diff" }>;
        asDiff.kind = "diff";
        asDiff.key = key;
        asDiff.hadKey = currHad;
        asDiff.prevVal = currVal;
        asDiff.size = currSize;
        asDiff.next = step;

        currLive = step;
    }

    // Finally mark target as the new live owner of liveMap
    const t = target as unknown as { kind: "live"; map: Map<string, number> };
    t.kind = "live";
    t.map = liveMap;
    return liveMap;
}

function getMapSize(node: PersistentMapNode): number {
    return node.kind === "live" ? node.map.size : node.size;
}

// =============================================================================
// Per-Execution Arena Helpers
// =============================================================================

function getMapStore(state: RuntimeState): PersistentMapNode[] {
    if (!state.mapNodes) state.mapNodes = [];
    return state.mapNodes as PersistentMapNode[];
}

function pushMapNode(state: RuntimeState, node: PersistentMapNode): number {
    const store = getMapStore(state);
    store.push(node);
    return store.length - 1;
}

function getMapNode(state: RuntimeState, handle: number): PersistentMapNode | undefined {
    const store = state.mapNodes as PersistentMapNode[] | undefined;
    if (!store || handle < 0 || handle >= store.length) return undefined;
    return store[handle];
}

// =============================================================================
// Builtin Definitions
// =============================================================================

export const MAP_BUILTINS: BuiltinDef[] = [
    {
        name: "map_new",
        type: { kind: "fn_type", params: [], effects: ["pure"], returnType: INT_TYPE },
        impl: {
            kind: "host",
            factory: (ctx: HostContext) => (): number => {
                return pushMapNode(ctx.state, { kind: "live", map: new Map() });
            },
        },
    },
    {
        name: "map_set",
        type: { kind: "fn_type", params: [INT_TYPE, STRING_TYPE, T_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: {
            kind: "host",
            factory: (ctx: HostContext) => (handle: number, keyPtr: number, val: number): number => {
                const key = readString(ctx.state, keyPtr, ctx.decoder);
                const parent = getMapNode(ctx.state, handle);
                if (!parent) {
                    const m = new Map<string, number>();
                    m.set(key, val);
                    return pushMapNode(ctx.state, { kind: "live", map: m });
                }
                const liveMap = reroot(parent);
                const hadKey = liveMap.has(key);
                const prevVal = hadKey ? liveMap.get(key)! : 0;
                if (hadKey && prevVal === val) {
                    return handle;
                }
                const prevSize = liveMap.size;
                liveMap.set(key, val);

                // Create new live node inheriting liveMap; turn parent into a diff
                const nextNode: PersistentMapNode = { kind: "live", map: liveMap };
                const asDiff = parent as unknown as Extract<PersistentMapNode, { kind: "diff" }>;
                asDiff.kind = "diff";
                asDiff.key = key;
                asDiff.hadKey = hadKey;
                asDiff.prevVal = prevVal;
                asDiff.size = prevSize;
                asDiff.next = nextNode;

                return pushMapNode(ctx.state, nextNode);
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
                if (!node || getMapSize(node) === 0) return defaultVal;
                const liveMap = node.kind === "live" ? node.map : reroot(node);
                const key = readString(ctx.state, keyPtr, ctx.decoder);
                const val = liveMap.get(key);
                return val !== undefined ? val : defaultVal;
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
                if (!node || getMapSize(node) === 0) return 0;
                const liveMap = node.kind === "live" ? node.map : reroot(node);
                const key = readString(ctx.state, keyPtr, ctx.decoder);
                return liveMap.has(key) ? 1 : 0;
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
                return node ? getMapSize(node) : 0;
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
                if (!node || getMapSize(node) === 0) return writeArrayResult(ctx.state, []);
                const liveMap = node.kind === "live" ? node.map : reroot(node);
                const ptrs: number[] = [];
                for (const k of liveMap.keys()) {
                    ptrs.push(writeStringResult(ctx.state, k, ctx.encoder));
                }
                return writeArrayResult(ctx.state, ptrs);
            },
        },
    },
    {
        name: "map_delete",
        type: { kind: "fn_type", params: [INT_TYPE, STRING_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: {
            kind: "host",
            factory: (ctx: HostContext) => (handle: number, keyPtr: number): number => {
                const parent = getMapNode(ctx.state, handle);
                if (!parent) {
                    return pushMapNode(ctx.state, { kind: "live", map: new Map() });
                }
                if (getMapSize(parent) === 0) {
                    return handle;
                }
                const liveMap = reroot(parent);
                const key = readString(ctx.state, keyPtr, ctx.decoder);
                if (!liveMap.has(key)) {
                    return handle;
                }
                const prevVal = liveMap.get(key)!;
                const prevSize = liveMap.size;
                liveMap.delete(key);

                // Create new live node inheriting liveMap; turn parent into an undo-diff
                const nextNode: PersistentMapNode = { kind: "live", map: liveMap };
                const asDiff = parent as unknown as Extract<PersistentMapNode, { kind: "diff" }>;
                asDiff.kind = "diff";
                asDiff.key = key;
                asDiff.hadKey = true;
                asDiff.prevVal = prevVal;
                asDiff.size = prevSize;
                asDiff.next = nextNode;

                return pushMapNode(ctx.state, nextNode);
            },
        },
    },
    {
        name: "map_values",
        type: { kind: "fn_type", params: [INT_TYPE], effects: ["pure"], returnType: ARRAY_T_TYPE },
        impl: {
            kind: "host",
            factory: (ctx: HostContext) => (handle: number): number => {
                const node = getMapNode(ctx.state, handle);
                if (!node || getMapSize(node) === 0) return writeArrayResult(ctx.state, []);
                const liveMap = node.kind === "live" ? node.map : reroot(node);
                const vals: number[] = [];
                for (const v of liveMap.values()) {
                    vals.push(v);
                }
                return writeArrayResult(ctx.state, vals);
            },
        },
    },
];

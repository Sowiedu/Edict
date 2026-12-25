// =============================================================================
// Map domain — persistent immutable 32-way HAMT string-keyed maps
// =============================================================================
// O(log_32 N) (~2-3 hops for 10k+ keys) persistent Hash Array Mapped Trie with
// full collision-bucket support and O(1) map_size. Zero full-map copies ever,
// completely immutable and safe under arbitrary branching (e.g. compiler scopes).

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

// =============================================================================
// 32-way Persistent HAMT implementation
// =============================================================================

type HamtNode =
    | { kind: "empty" }
    | { kind: "leaf"; hash: number; key: string; val: number }
    | { kind: "collision"; hash: number; entries: readonly { key: string; val: number }[] }
    | { kind: "branch"; bitmap: number; children: readonly HamtNode[] };

interface HamtRoot {
    readonly root: HamtNode;
    readonly size: number;
}

const EMPTY_NODE: HamtNode = { kind: "empty" };
const EMPTY_ROOT: HamtRoot = { root: EMPTY_NODE, size: 0 };

/** Fast 32-bit FNV-1a hash for string keys. */
function hashString(str: string): number {
    let h = 0x811C9DC5;
    for (let i = 0; i < str.length; i++) {
        h ^= str.charCodeAt(i);
        h = Math.imul(h, 0x01000193);
    }
    return h >>> 0;
}

/** Count set bits below bit `bit` (popcount of `bitmap & (bit - 1)`). */
function bitIndex(bitmap: number, bit: number): number {
    let x = bitmap & (bit - 1);
    x = x - ((x >>> 1) & 0x55555555);
    x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
    return (((x + (x >>> 4)) & 0x0F0F0F0F) * 0x01010101) >>> 24;
}

function hamtGet(node: HamtNode, hash: number, key: string, shift: number): number | undefined {
    let cur = node;
    let s = shift;
    while (true) {
        switch (cur.kind) {
            case "empty":
                return undefined;
            case "leaf":
                return cur.hash === hash && cur.key === key ? cur.val : undefined;
            case "collision":
                if (cur.hash !== hash) return undefined;
                for (let i = 0; i < cur.entries.length; i++) {
                    const e = cur.entries[i]!;
                    if (e.key === key) return e.val;
                }
                return undefined;
            case "branch": {
                const bit = 1 << ((hash >>> s) & 0x1F);
                if ((cur.bitmap & bit) === 0) return undefined;
                cur = cur.children[bitIndex(cur.bitmap, bit)]!;
                s += 5;
                break;
            }
        }
    }
}

let hamtAdded = false;

function hamtSet(
    node: HamtNode,
    hash: number,
    key: string,
    val: number,
    shift: number,
): HamtNode {
    switch (node.kind) {
        case "empty":
            hamtAdded = true;
            return { kind: "leaf", hash, key, val };

        case "leaf": {
            if (node.hash === hash && node.key === key) {
                return node.val === val ? node : { kind: "leaf", hash, key, val };
            }
            hamtAdded = true;
            if (node.hash === hash) {
                return {
                    kind: "collision",
                    hash,
                    entries: [{ key: node.key, val: node.val }, { key, val }],
                };
            }
            return mergeLeaves(node, { kind: "leaf", hash, key, val }, shift);
        }

        case "collision": {
            if (node.hash === hash) {
                const entries = node.entries;
                for (let i = 0; i < entries.length; i++) {
                    if (entries[i]!.key === key) {
                        if (entries[i]!.val === val) return node;
                        const next = entries.slice();
                        next[i] = { key, val };
                        return { kind: "collision", hash, entries: next };
                    }
                }
                hamtAdded = true;
                return { kind: "collision", hash, entries: [...entries, { key, val }] };
            }
            hamtAdded = true;
            const b1 = 1 << ((node.hash >>> shift) & 0x1F);
            const branch: HamtNode = { kind: "branch", bitmap: b1, children: [node] };
            const prevAdded = hamtAdded;
            const res = hamtSet(branch, hash, key, val, shift);
            hamtAdded = prevAdded;
            return res;
        }

        case "branch": {
            const bit = 1 << ((hash >>> shift) & 0x1F);
            const idx = bitIndex(node.bitmap, bit);
            if ((node.bitmap & bit) === 0) {
                hamtAdded = true;
                const nextChildren = new Array<HamtNode>(node.children.length + 1);
                for (let i = 0; i < idx; i++) nextChildren[i] = node.children[i]!;
                nextChildren[idx] = { kind: "leaf", hash, key, val };
                for (let i = idx; i < node.children.length; i++) nextChildren[i + 1] = node.children[i]!;
                return { kind: "branch", bitmap: node.bitmap | bit, children: nextChildren };
            }
            const oldChild = node.children[idx]!;
            const newChild = hamtSet(oldChild, hash, key, val, shift + 5);
            if (newChild === oldChild) return node;
            const nextChildren = node.children.slice();
            nextChildren[idx] = newChild;
            return { kind: "branch", bitmap: node.bitmap, children: nextChildren };
        }
    }
}

function mergeLeaves(
    a: Extract<HamtNode, { kind: "leaf" }>,
    b: Extract<HamtNode, { kind: "leaf" }>,
    shift: number,
): HamtNode {
    const idxA = (a.hash >>> shift) & 0x1F;
    const idxB = (b.hash >>> shift) & 0x1F;
    if (idxA === idxB) {
        return {
            kind: "branch",
            bitmap: 1 << idxA,
            children: [mergeLeaves(a, b, shift + 5)],
        };
    }
    const bitA = 1 << idxA;
    const bitB = 1 << idxB;
    return {
        kind: "branch",
        bitmap: bitA | bitB,
        children: idxA < idxB ? [a, b] : [b, a],
    };
}

function collectKeys(node: HamtNode, out: string[]): void {
    switch (node.kind) {
        case "empty":
            return;
        case "leaf":
            out.push(node.key);
            return;
        case "collision":
            for (const e of node.entries) out.push(e.key);
            return;
        case "branch":
            for (const c of node.children) collectKeys(c, out);
            return;
    }
}

// =============================================================================
// Per-Execution Arena Helpers
// =============================================================================

function getMapStore(state: RuntimeState): HamtRoot[] {
    if (!state.mapNodes) state.mapNodes = [];
    return state.mapNodes as HamtRoot[];
}

function pushMapRoot(state: RuntimeState, entry: HamtRoot): number {
    const store = getMapStore(state);
    store.push(entry);
    return store.length - 1;
}

function getMapRoot(state: RuntimeState, handle: number): HamtRoot | undefined {
    const store = state.mapNodes as HamtRoot[] | undefined;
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
                return pushMapRoot(ctx.state, EMPTY_ROOT);
            },
        },
    },
    {
        name: "map_set",
        type: { kind: "fn_type", params: [INT_TYPE, STRING_TYPE, T_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: {
            kind: "host",
            factory: (ctx: HostContext) => (handle: number, keyPtr: number, val: number): number => {
                const parent = getMapRoot(ctx.state, handle) ?? EMPTY_ROOT;
                const key = readString(ctx.state, keyPtr, ctx.decoder);
                const hash = hashString(key);
                hamtAdded = false;
                const nextRoot = hamtSet(parent.root, hash, key, val, 0);
                return pushMapRoot(ctx.state, {
                    root: nextRoot,
                    size: hamtAdded ? parent.size + 1 : parent.size,
                });
            },
        },
    },
    {
        name: "map_get",
        type: { kind: "fn_type", params: [INT_TYPE, STRING_TYPE, T_TYPE], effects: ["pure"], returnType: T_TYPE },
        impl: {
            kind: "host",
            factory: (ctx: HostContext) => (handle: number, keyPtr: number, defaultVal: number): number => {
                const entry = getMapRoot(ctx.state, handle);
                if (!entry || entry.size === 0) return defaultVal;
                const key = readString(ctx.state, keyPtr, ctx.decoder);
                const val = hamtGet(entry.root, hashString(key), key, 0);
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
                const entry = getMapRoot(ctx.state, handle);
                if (!entry || entry.size === 0) return 0;
                const key = readString(ctx.state, keyPtr, ctx.decoder);
                return hamtGet(entry.root, hashString(key), key, 0) !== undefined ? 1 : 0;
            },
        },
    },
    {
        name: "map_size",
        type: { kind: "fn_type", params: [INT_TYPE], effects: ["pure"], returnType: INT_TYPE },
        impl: {
            kind: "host",
            factory: (ctx: HostContext) => (handle: number): number => {
                return getMapRoot(ctx.state, handle)?.size ?? 0;
            },
        },
    },
    {
        name: "map_keys",
        type: { kind: "fn_type", params: [INT_TYPE], effects: ["pure"], returnType: ARRAY_STRING_TYPE },
        impl: {
            kind: "host",
            factory: (ctx: HostContext) => (handle: number): number => {
                const entry = getMapRoot(ctx.state, handle);
                if (!entry || entry.size === 0) return writeArrayResult(ctx.state, []);
                const keys: string[] = [];
                collectKeys(entry.root, keys);
                const ptrs = keys.map(k => writeStringResult(ctx.state, k, ctx.encoder));
                return writeArrayResult(ctx.state, ptrs);
            },
        },
    },
];

// =============================================================================
// Incremental Module Analysis Cache
// =============================================================================
// WeakMap-backed cache storing validated/checked module state so subsequent
// incrementalCheck(before, after) calls only re-validate, re-resolve,
// re-typecheck, and re-effectcheck the definition(s) that actually changed.

import type { EdictModule, Definition } from "../ast/nodes.js";
import type { TypedModuleInfo } from "../checker/check.js";
import type { AnalysisDiagnostic } from "../errors/structured-errors.js";
import { buildDepGraph, type DepGraph } from "./dep-graph.js";

/**
 * Layered persistent ID index — avoids cloning 20k+ entry Maps on incremental edits.
 * Flattens only if overlay depth exceeds 8.
 */
export interface IdIndex {
    getPath(id: string): string | undefined;
    getDefIds(defName: string): ReadonlySet<string> | undefined;
    readonly depth: number;
    readonly baseMap: Map<string, string>;
    readonly defNodeIds: Map<string, Set<string>>;
    readonly added?: Map<string, string>;
    readonly removed?: Set<string>;
    readonly parent?: IdIndex;
}

export interface CachedModuleState {
    /** Validated module snapshot */
    readonly module: EdictModule;
    /** Inferred type side-table from typeCheck */
    readonly typeInfo: TypedModuleInfo;
    /** Effect diagnostics from effectCheck */
    readonly effectDiagnostics: AnalysisDiagnostic[];
    /** Lazily-built dependency graph (populated on first incremental edit) */
    depGraph?: DepGraph;
    /** Lazily-built layered ID index (populated on first incremental edit) */
    idIndex?: IdIndex;
}

const moduleCache = new WeakMap<object, CachedModuleState>();

/** Record a successfully checked module in the WeakMap cache (keyed by object identity). */
export function cacheCheckedModule(
    key: unknown,
    state: CachedModuleState,
): void {
    if (key && typeof key === "object") {
        moduleCache.set(key as object, state);
    }
}

/** Retrieve cached analysis state for a previously checked module, if available. */
export function getCachedModule(key: unknown): CachedModuleState | undefined {
    if (key && typeof key === "object") {
        return moduleCache.get(key as object);
    }
    return undefined;
}

/** Ensure `depGraph` is populated on a cached module state. */
export function ensureDepGraph(state: CachedModuleState): DepGraph {
    if (!state.depGraph) {
        state.depGraph = buildDepGraph(state.module);
    }
    return state.depGraph;
}

/** Collect all `id` strings inside an AST subtree (definition or module header). */
function collectNodeIds(value: unknown, path: string, out: Map<string, string>): void {
    if (value === null || value === undefined || typeof value !== "object") return;
    if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++) {
            collectNodeIds(value[i], `${path}[${i}]`, out);
        }
        return;
    }
    const obj = value as Record<string, unknown>;
    if (typeof obj["id"] === "string") {
        out.set(obj["id"], path);
    }
    for (const k in obj) {
        if (k === "id" || !Object.prototype.hasOwnProperty.call(obj, k)) continue;
        const v = obj[k];
        if (v !== null && typeof v === "object") {
            collectNodeIds(v, `${path}.${k}`, out);
        }
    }
}

function makeBaseIdIndex(baseMap: Map<string, string>, defNodeIds: Map<string, Set<string>>): IdIndex {
    return {
        depth: 0,
        baseMap,
        defNodeIds,
        getPath(id: string) { return baseMap.get(id); },
        getDefIds(defName: string) { return defNodeIds.get(defName); },
    };
}

/** Ensure `idIndex` is populated on a cached module state. */
export function ensureIdIndex(state: CachedModuleState): IdIndex {
    if (state.idIndex) return state.idIndex;
    const idToPath = new Map<string, string>();
    const defNodeIds = new Map<string, Set<string>>();

    const mod = state.module;
    if (typeof mod.id === "string") idToPath.set(mod.id, "$");
    if (Array.isArray(mod.imports)) {
        for (let i = 0; i < mod.imports.length; i++) {
            collectNodeIds(mod.imports[i], `$.imports[${i}]`, idToPath);
        }
    }
    for (let i = 0; i < mod.definitions.length; i++) {
        const def = mod.definitions[i]!;
        const localIds = new Map<string, string>();
        collectNodeIds(def, `$.definitions[${i}]`, localIds);
        const set = new Set<string>();
        for (const [id, p] of localIds) {
            idToPath.set(id, p);
            set.add(id);
        }
        defNodeIds.set(def.name, set);
    }

    state.idIndex = makeBaseIdIndex(idToPath, defNodeIds);
    return state.idIndex;
}

/**
 * Incrementally update cached ID index in O(changed nodes) using a zero-copy
 * overlay layer (flattens only when chain depth > 8).
 */
export function updateIdIndex(
    base: CachedModuleState,
    afterModule: EdictModule,
    changedNames: ReadonlySet<string>,
    newIdsPerDef: Map<string, ReadonlyMap<string, string>>,
): IdIndex {
    const parent = ensureIdIndex(base);

    // Build delta maps in O(changed nodes)
    const added = new Map<string, string>();
    const removed = new Set<string>();
    const defOverrides = new Map<string, Set<string>>();

    for (const name of changedNames) {
        const oldIds = parent.getDefIds(name);
        if (oldIds) {
            for (const id of oldIds) removed.add(id);
        }
        const newIds = newIdsPerDef.get(name);
        const newSet = new Set<string>();
        if (newIds) {
            for (const [id, p] of newIds) {
                added.set(id, p);
                removed.delete(id);
                newSet.add(id);
            }
        }
        defOverrides.set(name, newSet);
    }

    if (typeof afterModule.id === "string") {
        added.set(afterModule.id, "$");
    }

    if (parent.depth < 8) {
        return {
            depth: parent.depth + 1,
            baseMap: parent.baseMap,
            defNodeIds: parent.defNodeIds,
            added,
            removed,
            parent,
            getPath(id: string): string | undefined {
                const a = added.get(id);
                if (a !== undefined) return a;
                if (removed.has(id)) return undefined;
                return parent.getPath(id);
            },
            getDefIds(defName: string): ReadonlySet<string> | undefined {
                const ov = defOverrides.get(defName);
                if (ov !== undefined) return ov;
                return parent.getDefIds(defName);
            },
        };
    }

    // Flatten periodically to keep lookup O(1)
    const flatMap = new Map(parent.baseMap);
    const flatDefs = new Map(parent.defNodeIds);
    const chain: IdIndex[] = [];
    let cur: IdIndex | undefined = parent;
    while (cur && cur.depth > 0) {
        chain.push(cur);
        cur = cur.parent;
    }
    for (let i = chain.length - 1; i >= 0; i--) {
        const layer = chain[i]!;
        if (layer.removed) for (const id of layer.removed) flatMap.delete(id);
        if (layer.added) for (const [id, p] of layer.added) flatMap.set(id, p);
    }
    for (const id of removed) flatMap.delete(id);
    for (const [id, p] of added) flatMap.set(id, p);
    for (const [name, set] of defOverrides) flatDefs.set(name, set);
    return makeBaseIdIndex(flatMap, flatDefs);
}

/** Check if a Definition change is strictly a body/contract edit on a fn with explicit returnType. */
export function isBodyOnlyFnEdit(
    beforeDef: Definition | undefined,
    afterDef: Definition | undefined,
    equalIgnoreId: (a: unknown, b: unknown) => boolean,
): boolean {
    if (!beforeDef || !afterDef) return false;
    if (beforeDef.kind !== "fn" || afterDef.kind !== "fn") return false;
    if (beforeDef.name !== afterDef.name) return false;
    // Require explicit returnType so body edits cannot alter inferred return type for callers
    if (beforeDef.returnType === undefined || afterDef.returnType === undefined) return false;
    if (!equalIgnoreId(beforeDef.returnType, afterDef.returnType)) return false;
    if (!equalIgnoreId(beforeDef.params, afterDef.params)) return false;
    if (!equalIgnoreId(beforeDef.effects, afterDef.effects)) return false;
    if (!equalIgnoreId(beforeDef.approval, afterDef.approval)) return false;
    return true;
}

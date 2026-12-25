// =============================================================================
// AST Patch Engine — applyPatches(ast, patches) → PatchApplyResult
// =============================================================================
// Applies surgical patches to an Edict AST by nodeId.
// Deep-clones the AST before mutation to avoid side effects.

import type { StructuredError } from "../errors/structured-errors.js";
import {
    patchNodeNotFound,
    patchInvalidField,
    patchIndexOutOfRange,
    patchDeleteNotInArray,
} from "../errors/structured-errors.js";
import { expandCompact } from "../compact/expand.js";

// =============================================================================
// Types
// =============================================================================

export interface AstPatch {
    /** Target AST node ID (required for replace/delete/insert; optional for upsert_def/delete_def). */
    nodeId?: string;
    op: "replace" | "delete" | "insert" | "upsert_def" | "delete_def";
    /** Definition name (for module-level upsert_def/delete_def operations). */
    name?: string;
    field?: string;
    value?: unknown;
    index?: number;
}

export interface PatchApplyResult {
    ok: boolean;
    ast?: unknown;
    errors: StructuredError[];
}

interface NodeEntry {
    node: Record<string, unknown>;
    parent: Record<string, unknown> | null;
    parentKey: string | null;
    arrayIndex: number | null;  // index within parent array, if in an array
}

// =============================================================================
// Public API
// =============================================================================

/**
 * Apply surgical patches to an Edict AST by nodeId.
 *
 * Deep-clones the AST before mutation to avoid side effects.
 * Supports `replace`, `delete`, and `insert` operations on any node
 * identified by its unique `id` field.
 *
 * @param ast - The original Edict AST (will not be mutated)
 * @param patches - Array of patch operations to apply sequentially
 * @returns `{ ok: true, ast }` with the patched clone, or `{ ok: false, errors }` if any patch fails
 */
export function applyPatches(ast: unknown, patches: AstPatch[]): PatchApplyResult {
    // Structural-sharing clone: for a module AST with definitions, only clone
    // the definition(s) that actually contain a patched nodeId so untouched
    // definitions preserve reference identity (`===`) for O(1) incremental diffing.
    const cloned = cloneForPatches(ast, patches);

    // Build node index (only over cloned module envelope + touched definitions when scoped)
    const index = buildNodeIndex(cloned);

    const errors: StructuredError[] = [];

    for (let i = 0; i < patches.length; i++) {
        const patch = patches[i]!;
        const err = applySinglePatch(cloned, index, patch, i);
        if (err) {
            errors.push(err);
        }
    }

    if (errors.length > 0) {
        return { ok: false, errors };
    }

    return { ok: true, ast: cloned, errors: [] };
}

/** Check if an AST subtree contains any id in `targetIds`. */
function subtreeContainsAnyId(value: unknown, targetIds: ReadonlySet<string>): boolean {
    if (value === null || value === undefined || typeof value !== "object") return false;
    if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++) {
            if (subtreeContainsAnyId(value[i], targetIds)) return true;
        }
        return false;
    }
    const obj = value as Record<string, unknown>;
    if (typeof obj["id"] === "string" && targetIds.has(obj["id"])) return true;
    for (const k in obj) {
        if (k === "id") continue;
        const v = obj[k];
        if (v !== null && typeof v === "object" && subtreeContainsAnyId(v, targetIds)) {
            return true;
        }
    }
    return false;
}

/**
 * Clone an AST safely without mutating the original. For module ASTs, only
 * deep-clones definitions touched by `patches` (preserving reference identity
 * on all untouched definitions).
 */
function cloneForPatches(ast: unknown, patches: AstPatch[]): unknown {
    if (
        ast !== null
        && typeof ast === "object"
        && !Array.isArray(ast)
        && (ast as Record<string, unknown>)["kind"] === "module"
        && Array.isArray((ast as Record<string, unknown>)["definitions"])
    ) {
        const mod = ast as Record<string, unknown>;
        const targetIds = new Set(
            patches
                .map(p => p.nodeId)
                .filter((id): id is string => typeof id === "string"),
        );
        // If any patch targets the module root itself (e.g. insert/delete in definitions),
        // shallow-clone the definitions array and clone any directly touched definitions.
        const origDefs = mod["definitions"] as unknown[];
        const newDefs = origDefs.map(def =>
            subtreeContainsAnyId(def, targetIds) ? structuredClone(def) : def,
        );
        const clone: Record<string, unknown> = { ...mod, definitions: newDefs };
        if (Array.isArray(mod["imports"]) && subtreeContainsAnyId(mod["imports"], targetIds)) {
            clone["imports"] = structuredClone(mod["imports"]);
        }
        return clone;
    }
    return JSON.parse(JSON.stringify(ast)) as unknown;
}

// =============================================================================
// Single patch application
// =============================================================================

function applySinglePatch(
    root: unknown,
    index: Map<string, NodeEntry>,
    patch: AstPatch,
    patchIndex: number,
): StructuredError | null {
    if (patch.op === "upsert_def") {
        return applyUpsertDef(root, index, patch, patchIndex);
    }
    if (patch.op === "delete_def") {
        return applyDeleteDef(root, index, patch, patchIndex);
    }

    const nodeId = patch.nodeId ?? "";
    const entry = index.get(nodeId);
    if (!entry) {
        return patchNodeNotFound(nodeId, patchIndex);
    }

    switch (patch.op) {
        case "replace":
            return applyReplace(entry, patch, patchIndex);
        case "delete":
            return applyDelete(entry, patch, patchIndex, index);
        case "insert":
            return applyInsert(entry, patch, patchIndex, index);
        default:
            return null;
    }
}

/** Collect all string `id` fields within a subtree into `out`. */
function collectSubtreeIds(value: unknown, out: Set<string>): void {
    if (value === null || value === undefined || typeof value !== "object") return;
    if (Array.isArray(value)) {
        for (const item of value) collectSubtreeIds(item, out);
        return;
    }
    const obj = value as Record<string, unknown>;
    if (typeof obj.id === "string") {
        out.add(obj.id);
    }
    for (const val of Object.values(obj)) {
        collectSubtreeIds(val, out);
    }
}

/** Remove every indexed node in `subtree` from `index`. */
function unindexSubtree(subtree: unknown, index: Map<string, NodeEntry>): void {
    const ids = new Set<string>();
    collectSubtreeIds(subtree, ids);
    for (const id of ids) {
        index.delete(id);
    }
}

/**
 * Ensure no string `id` in `subtree` collides with `reservedIds` or duplicates
 * another node inside `subtree`, reassigning colliding IDs deterministically to
 * fresh `auto_<N>` identifiers.
 */
function ensureCollisionFreeSubtreeIds(
    subtree: unknown,
    reservedIds: ReadonlySet<string>,
): void {
    const usedIds = new Set<string>(reservedIds);
    let counter = 0;

    function nextFreeId(): string {
        while (usedIds.has(`auto_${counter}`)) {
            counter++;
        }
        const id = `auto_${counter}`;
        usedIds.add(id);
        counter++;
        return id;
    }

    function visit(value: unknown): void {
        if (value === null || value === undefined || typeof value !== "object") return;
        if (Array.isArray(value)) {
            for (const item of value) visit(item);
            return;
        }
        const obj = value as Record<string, unknown>;
        if (typeof obj.id === "string") {
            if (usedIds.has(obj.id)) {
                obj.id = nextFreeId();
            } else {
                usedIds.add(obj.id);
            }
        }
        for (const val of Object.values(obj)) {
            visit(val);
        }
    }

    visit(subtree);
}

function applyUpsertDef(
    root: unknown,
    index: Map<string, NodeEntry>,
    patch: AstPatch,
    patchIndex: number,
): StructuredError | null {
    if (
        root === null
        || typeof root !== "object"
        || Array.isArray(root)
        || !Array.isArray((root as Record<string, unknown>).definitions)
    ) {
        return patchNodeNotFound(patch.name ?? "", patchIndex);
    }

    if (
        patch.value === null
        || patch.value === undefined
        || typeof patch.value !== "object"
        || Array.isArray(patch.value)
    ) {
        return patchInvalidField(patch.name ?? "", "value", ["object"], patchIndex);
    }

    const modObj = root as Record<string, unknown>;
    const defs = modObj.definitions as unknown[];

    const rawVal = patch.value as Record<string, unknown>;
    const targetName = typeof patch.name === "string" && patch.name.length > 0
        ? patch.name
        : typeof rawVal.name === "string" && rawVal.name.length > 0
            ? rawVal.name
            : typeof rawVal.n === "string" && rawVal.n.length > 0
                ? rawVal.n
                : "";

    if (!targetName) {
        return patchInvalidField("", "name", ["name"], patchIndex);
    }

    const existingIdx = defs.findIndex(
        (d) => d !== null && typeof d === "object" && !Array.isArray(d)
            && (d as Record<string, unknown>).name === targetName,
    );

    // Build reserved IDs from everything currently in the module except the
    // definition being replaced (if any).
    const oldDefIds = new Set<string>();
    if (existingIdx !== -1) {
        collectSubtreeIds(defs[existingIdx], oldDefIds);
    }
    const reservedIds = new Set<string>();
    for (const id of index.keys()) {
        if (!oldDefIds.has(id)) {
            reservedIds.add(id);
        }
    }

    // Clone and expand compact value against reservedIds for collision-free auto-IDs
    const clonedVal = structuredClone(patch.value);
    const expanded = expandCompact(clonedVal, reservedIds);
    if (expanded === null || typeof expanded !== "object" || Array.isArray(expanded)) {
        return patchInvalidField(targetName, "value", ["object"], patchIndex);
    }

    const defObj = expanded as Record<string, unknown>;
    if (!("name" in defObj) || defObj.name === undefined) {
        defObj.name = targetName;
    }

    ensureCollisionFreeSubtreeIds(defObj, reservedIds);

    if (existingIdx !== -1) {
        unindexSubtree(defs[existingIdx], index);
        defs[existingIdx] = defObj;
        indexNode(defObj, modObj, "definitions", existingIdx, index);
    } else {
        const newIdx = defs.length;
        defs.push(defObj);
        indexNode(defObj, modObj, "definitions", newIdx, index);
    }

    return null;
}

function applyDeleteDef(
    root: unknown,
    index: Map<string, NodeEntry>,
    patch: AstPatch,
    patchIndex: number,
): StructuredError | null {
    const targetName = patch.name ?? "";
    if (
        !targetName
        || root === null
        || typeof root !== "object"
        || Array.isArray(root)
        || !Array.isArray((root as Record<string, unknown>).definitions)
    ) {
        return patchNodeNotFound(targetName, patchIndex);
    }

    const modObj = root as Record<string, unknown>;
    const defs = modObj.definitions as unknown[];
    const existingIdx = defs.findIndex(
        (d) => d !== null && typeof d === "object" && !Array.isArray(d)
            && (d as Record<string, unknown>).name === targetName,
    );

    if (existingIdx === -1) {
        return patchNodeNotFound(targetName, patchIndex);
    }

    unindexSubtree(defs[existingIdx], index);
    defs.splice(existingIdx, 1);

    // Update arrayIndex of subsequent definitions so subsequent nodeId deletes work
    for (let i = existingIdx; i < defs.length; i++) {
        const sibling = defs[i] as Record<string, unknown> | undefined;
        if (sibling && typeof sibling === "object" && typeof sibling.id === "string") {
            const siblingEntry = index.get(sibling.id);
            if (siblingEntry) {
                siblingEntry.arrayIndex = i;
            }
        }
    }

    return null;
}

function applyReplace(
    entry: NodeEntry,
    patch: AstPatch,
    patchIndex: number,
): StructuredError | null {
    const nodeId = patch.nodeId ?? "";
    if (!patch.field) {
        return patchInvalidField(nodeId, "", Object.keys(entry.node), patchIndex);
    }

    if (!(patch.field in entry.node)) {
        return patchInvalidField(
            nodeId,
            patch.field,
            Object.keys(entry.node),
            patchIndex,
        );
    }

    entry.node[patch.field] = patch.value;
    return null;
}

function applyDelete(
    entry: NodeEntry,
    patch: AstPatch,
    patchIndex: number,
    index: Map<string, NodeEntry>,
): StructuredError | null {
    const nodeId = patch.nodeId ?? "";
    // The node must be inside a parent array
    if (!entry.parent || entry.parentKey === null || entry.arrayIndex === null) {
        return patchDeleteNotInArray(nodeId, patchIndex);
    }

    const parentArray = entry.parent[entry.parentKey];
    if (!Array.isArray(parentArray)) {
        return patchDeleteNotInArray(nodeId, patchIndex);
    }

    // Remove the node from the parent array
    parentArray.splice(entry.arrayIndex, 1);

    // Remove deleted node from index
    index.delete(nodeId);

    // Update arrayIndex of subsequent siblings so future patches find them correctly
    for (let i = entry.arrayIndex; i < parentArray.length; i++) {
        const sibling = parentArray[i] as Record<string, unknown> | undefined;
        if (sibling && typeof sibling === "object" && "id" in sibling && typeof sibling.id === "string") {
            const siblingEntry = index.get(sibling.id);
            if (siblingEntry) {
                siblingEntry.arrayIndex = i;
            }
        }
    }

    return null;
}

function applyInsert(
    entry: NodeEntry,
    patch: AstPatch,
    patchIndex: number,
    index: Map<string, NodeEntry>,
): StructuredError | null {
    const nodeId = patch.nodeId ?? "";
    if (!patch.field) {
        return patchInvalidField(nodeId, "", Object.keys(entry.node), patchIndex);
    }

    if (!(patch.field in entry.node)) {
        return patchInvalidField(
            nodeId,
            patch.field,
            Object.keys(entry.node),
            patchIndex,
        );
    }

    const targetArray = entry.node[patch.field];
    if (!Array.isArray(targetArray)) {
        return patchInvalidField(
            nodeId,
            patch.field,
            Object.keys(entry.node).filter(k => Array.isArray(entry.node[k])),
            patchIndex,
        );
    }

    const insertIndex = patch.index ?? targetArray.length;
    if (insertIndex < 0 || insertIndex > targetArray.length) {
        return patchIndexOutOfRange(
            nodeId,
            patch.field,
            insertIndex,
            targetArray.length,
            patchIndex,
        );
    }

    targetArray.splice(insertIndex, 0, patch.value);

    // Index the newly inserted node if it has an id
    const inserted = patch.value as Record<string, unknown> | null;
    if (inserted && typeof inserted === "object" && "id" in inserted && typeof inserted.id === "string") {
        index.set(inserted.id, {
            node: inserted,
            parent: entry.node,
            parentKey: patch.field,
            arrayIndex: insertIndex,
        });
    }

    return null;
}

// =============================================================================
// Node index builder — DFS over the AST
// =============================================================================

function buildNodeIndex(ast: unknown): Map<string, NodeEntry> {
    const index = new Map<string, NodeEntry>();
    indexNode(ast, null, null, null, index);
    return index;
}

function indexNode(
    node: unknown,
    parent: Record<string, unknown> | null,
    parentKey: string | null,
    arrayIndex: number | null,
    index: Map<string, NodeEntry>,
): void {
    if (node === null || node === undefined || typeof node !== "object") {
        return;
    }

    if (Array.isArray(node)) {
        return; // Arrays are iterated by their parent
    }

    const obj = node as Record<string, unknown>;

    // Register this node if it has an "id" field
    if ("id" in obj && typeof obj.id === "string") {
        index.set(obj.id, { node: obj, parent, parentKey, arrayIndex });
    }

    // Recurse into all fields
    for (const key of Object.keys(obj)) {
        const val = obj[key];
        if (Array.isArray(val)) {
            for (let i = 0; i < val.length; i++) {
                indexNode(val[i], obj, key, i, index);
            }
        } else if (val !== null && typeof val === "object") {
            indexNode(val, obj, key, null, index);
        }
    }
}

// =============================================================================
// Definition Differ — diffDefinitions(before, after) → Set<string>
// =============================================================================
// Compares two EdictModules to identify which top-level definitions changed.
// Uses direct zero-allocation structural equality (ignoring `id` fields) with
// reference-identity short-circuiting — ~70x faster than canonical JSON hashing.

import type { EdictModule, Definition } from "../ast/nodes.js";

// =============================================================================
// Zero-Allocation Structural Equality (ignoring `id`)
// =============================================================================

/**
 * Recursively compare two AST values for structural equality, ignoring `id`
 * fields on objects. Short-circuits immediately on reference identity (`===`).
 */
export function structurallyEqualIgnoreId(a: unknown, b: unknown): boolean {
    if (a === b) return true;
    if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;

    if (Array.isArray(a)) {
        if (!Array.isArray(b)) return false;
        const len = a.length;
        if (len !== b.length) return false;
        for (let i = 0; i < len; i++) {
            if (!structurallyEqualIgnoreId(a[i], b[i])) return false;
        }
        return true;
    }
    if (Array.isArray(b)) return false;

    const oa = a as Record<string, unknown>;
    const ob = b as Record<string, unknown>;
    // Fast fail on AST node kind mismatch
    if (oa["kind"] !== ob["kind"]) return false;

    let countA = 0;
    for (const k in oa) {
        if (k === "id") continue;
        const va = oa[k];
        if (va === undefined) continue;
        countA++;
        const vb = ob[k];
        if (vb === undefined && !(k in ob)) return false;
        if (va !== vb && !structurallyEqualIgnoreId(va, vb)) return false;
    }

    let countB = 0;
    for (const k in ob) {
        if (k === "id") continue;
        if (ob[k] !== undefined) countB++;
    }

    return countA === countB;
}

// =============================================================================
// Public API
// =============================================================================

/**
 * Compare two modules and return the set of definition names that changed.
 *
 * A definition is "changed" if:
 * - Its structure differs (body, params, contracts, etc. changed; `id` ignored)
 * - It was added (exists in `after` but not `before`)
 * - It was deleted (exists in `before` but not `after`)
 *
 * Import changes: if the `imports` arrays differ structurally, all definitions
 * that could reference an import are marked dirty (conservatively, all fns and consts).
 */
export function diffDefinitions(before: EdictModule, after: EdictModule): Set<string> {
    const changed = new Set<string>();

    const beforeDefs = new Map<string, Definition>();
    for (const def of before.definitions) {
        beforeDefs.set(def.name, def);
    }

    const afterDefs = new Map<string, Definition>();
    for (const def of after.definitions) {
        afterDefs.set(def.name, def);
    }

    // Detect modified and added definitions
    for (const [name, afterDef] of afterDefs) {
        const beforeDef = beforeDefs.get(name);
        if (beforeDef === undefined || !structurallyEqualIgnoreId(beforeDef, afterDef)) {
            changed.add(name);
        }
    }

    // Detect deleted definitions
    for (const name of beforeDefs.keys()) {
        if (!afterDefs.has(name)) {
            changed.add(name);
        }
    }

    // Import changes: if imports differ, mark all fns and consts as dirty
    if (!structurallyEqualIgnoreId(before.imports, after.imports)) {
        for (const def of after.definitions) {
            if (def.kind === "fn" || def.kind === "const") {
                changed.add(def.name);
            }
        }
    }

    return changed;
}

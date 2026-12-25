// =============================================================================
// Patch Handler
// =============================================================================

import { validate } from "../../validator/validate.js";
import { check } from "../../check.js";
import type { StructuredError } from "../../errors/structured-errors.js";
import { applyPatches, type AstPatch } from "../../patch/apply.js";
import { expandCompact, compactAst } from "../../compact/expand.js";
import { migrateToLatest } from "../../migration/migrate.js";
import { incrementalCheck } from "../../incremental/check.js";
import type { EdictModule } from "../../ast/nodes.js";

// =============================================================================
// Result type
// =============================================================================

export interface PatchResult {
    ok: boolean;
    errors?: StructuredError[];
    patchedAst?: unknown;
    /** Definitions that were re-verified by Z3 (incremental mode only) */
    rechecked?: string[];
    /** Definitions for which Z3 verification was skipped (incremental mode only) */
    skipped?: string[];
}

function collectExistingNodeIds(value: unknown, out: Set<string>): void {
    if (value === null || value === undefined || typeof value !== "object") return;
    if (Array.isArray(value)) {
        for (const item of value) collectExistingNodeIds(item, out);
        return;
    }
    const obj = value as Record<string, unknown>;
    if (typeof obj.id === "string") out.add(obj.id);
    for (const val of Object.values(obj)) {
        collectExistingNodeIds(val, out);
    }
}

// =============================================================================
// Handler
// =============================================================================

export async function handlePatch(
    baseAst: unknown,
    patches: AstPatch[],
    returnAst: boolean = false,
    format: "compact" | "full" = "full",
): Promise<PatchResult> {
    // Step 0: Expand compact format on base AST and non-upsert patch values
    // (`upsert_def` expands its value inside applyPatches with live reserved IDs).
    const expandedBase = expandCompact(baseAst);
    const migratedBase = migrateToLatest(expandedBase);
    if (!migratedBase.ok) return { ok: false, errors: migratedBase.errors };

    const reservedIds = new Set<string>();
    collectExistingNodeIds(migratedBase.ast, reservedIds);

    const expandedPatches = patches.map((p) => {
        if (p.op === "upsert_def" || p.value === undefined) {
            return p;
        }
        const expandedVal = expandCompact(p.value, reservedIds);
        collectExistingNodeIds(expandedVal, reservedIds);
        return { ...p, value: expandedVal };
    });

    // Step 1: Apply patches
    const patchResult = applyPatches(migratedBase.ast, expandedPatches);
    if (!patchResult.ok) {
        return { ok: false, errors: patchResult.errors };
    }

    const formatOutput = (ast: unknown): unknown =>
        format === "compact" ? compactAst(ast) : ast;

    // Step 2: Check — use incremental checking if base AST is a valid module
    const baseValidation = validate(migratedBase.ast);
    if (baseValidation.ok) {
        // Incremental: only re-verify contracts for changed definitions
        const incrResult = await incrementalCheck(
            migratedBase.ast as EdictModule,
            patchResult.ast as EdictModule,
        );
        if (!incrResult.ok) {
            const result: PatchResult = { ok: false, errors: incrResult.errors };
            if (returnAst) result.patchedAst = formatOutput(patchResult.ast);
            result.rechecked = incrResult.rechecked;
            result.skipped = incrResult.skipped;
            return result;
        }
        const result: PatchResult = { ok: true };
        if (returnAst) result.patchedAst = formatOutput(patchResult.ast);
        result.rechecked = incrResult.rechecked;
        result.skipped = incrResult.skipped;
        return result;
    }

    // Fallback: full check if base AST was invalid
    const checkResult = await check(patchResult.ast);
    if (!checkResult.ok) {
        const result: PatchResult = { ok: false, errors: checkResult.errors };
        if (returnAst) result.patchedAst = formatOutput(patchResult.ast);
        return result;
    }

    const result: PatchResult = { ok: true };
    if (returnAst) result.patchedAst = formatOutput(patchResult.ast);
    return result;
}

// =============================================================================
// Edict Pipeline — check(ast) → Promise<CheckResult>
// =============================================================================
// Runs the full pipeline: validate → resolve → typeCheck → effectCheck → contractVerify
// Stops early if an earlier phase fails.

import type { StructuredError, AnalysisDiagnostic, VerificationCoverage } from "./errors/structured-errors.js";
import { validateNormalized } from "./validator/validate.js";
import { resolve } from "./resolver/resolve.js";
import { typeCheck, type TypedModuleInfo } from "./checker/check.js";
import { complexityCheck } from "./checker/complexity.js";
import { effectCheck } from "./effects/effect-check.js";
import { contractVerify } from "./contracts/verify.js";
import { verifyRecordInvariants } from "./contracts/record-invariants.js";
import { verifyTermination } from "./contracts/termination.js";
import { analyzeProvenSafeChecks } from "./contracts/proven-safe.js";
import { buildVerificationVerdict, type VerificationVerdict } from "./contracts/verdict.js";
import type { EdictModule } from "./ast/nodes.js";
import { expandCompact } from "./compact/expand.js";
import { migrateToLatest } from "./migration/migrate.js";
import { cacheCheckedModule } from "./incremental/cache.js";

export interface CheckResult {
    ok: boolean;
    errors: StructuredError[];
    /** The validated module AST (only present when ok === true) */
    module?: EdictModule;
    /** Side-table of inferred types (only present when ok === true) */
    typeInfo?: TypedModuleInfo;
    /** INFO-level diagnostics about skipped analyses (present even when ok === true) */
    diagnostics?: AnalysisDiagnostic[];
    /** Summary of what was verified vs. skipped */
    coverage?: VerificationCoverage;
    /** Contract verification cache statistics */
    cacheStats?: { hits: number; misses: number };
    /** Node IDs of array_get calls statically proven in-bounds (enables bounds-check erasure) */
    provenSafeNodes?: ReadonlySet<string>;
    /** Tamper-evident verification verdict & trust certificate */
    verdict?: VerificationVerdict;
}

/**
 * Full pipeline: validate → resolve → typeCheck → effectCheck → contractVerify.
 *
 * If validation fails, returns validation errors (later phases skipped).
 * If resolution fails, returns resolution errors (later phases skipped).
 * If type checking fails, returns type errors (effect checking skipped).
 * If effect checking fails, returns effect errors (contract verification skipped).
 * If all passes succeed, returns `{ ok: true, errors: [] }` with diagnostics and coverage.
 *
 * @param ast - Any JSON value to run through the full compiler pipeline
 * @returns `{ ok, errors, module?, typeInfo?, diagnostics?, coverage? }` — the checked module or phase-specific errors
 */
export async function check(ast: unknown): Promise<CheckResult> {
    const expanded = expandCompact(ast);
    const migrated = migrateToLatest(expanded);
    if (!migrated.ok) {
        return { ok: false, errors: migrated.errors };
    }
    
    // Phase 1 — Structural validation (already expanded & migrated above)
    const validation = validateNormalized(migrated.ast);
    if (!validation.ok) {
        return { ok: false, errors: validation.errors };
    }

    const module = migrated.ast as EdictModule;

    // Phase 2a — Name resolution
    const resolveErrors = resolve(module);
    if (resolveErrors.length > 0) {
        return { ok: false, errors: resolveErrors };
    }

    // Phase 2b — Type checking
    const { errors: typeErrors, typeInfo } = typeCheck(module);
    if (typeErrors.length > 0) {
        return { ok: false, errors: typeErrors };
    }

    // Phase 2c — Complexity checking
    const complexityErrors = complexityCheck(module);
    if (complexityErrors.length > 0) {
        return { ok: false, errors: complexityErrors, typeInfo };
    }

    // Phase 3 — Effect checking
    const effectResult = effectCheck(module, typeInfo);
    if (effectResult.errors.length > 0) {
        return { ok: false, errors: effectResult.errors, diagnostics: effectResult.diagnostics };
    }

    // Phase 4 — Contract verification
    const contractResult = await contractVerify(module);
    if (contractResult.errors.length > 0) {
        return { ok: false, errors: contractResult.errors, diagnostics: [...effectResult.diagnostics, ...contractResult.diagnostics] };
    }

    // Phase 4b — Record-level type invariant verification
    const recordInvariantErrors = await verifyRecordInvariants(module);
    if (recordInvariantErrors.length > 0) {
        return { ok: false, errors: recordInvariantErrors, diagnostics: [...effectResult.diagnostics, ...contractResult.diagnostics] };
    }

    // Phase 4c — Static termination verification (total functions)
    const terminationResult = verifyTermination(module);
    if (terminationResult.errors.length > 0) {
        return { ok: false, errors: terminationResult.errors, diagnostics: [...effectResult.diagnostics, ...contractResult.diagnostics] };
    }

    // Phase 4d — Proof-guided bounds-check & div-zero safety analysis
    const provenSafe = analyzeProvenSafeChecks(module);

    // Combine all diagnostics
    const diagnostics = [...effectResult.diagnostics, ...contractResult.diagnostics];

    // Compute verification coverage
    const fnCount = module.definitions.filter(d => d.kind === "fn").length;
    const effectSkipped = new Set(
        effectResult.diagnostics.map(d => d.functionName),
    ).size;
    const fnsWithContractsSet = new Set(
        module.definitions
            .filter(d => d.kind === "fn" && d.contracts.length > 0)
            .map(d => d.name),
    );
    const fnsWithContracts = fnsWithContractsSet.size;
    const contractSkipped = new Set(
        contractResult.diagnostics
            .filter(
                d =>
                    d.diagnostic === "contract_skipped_unsupported_params" &&
                    fnsWithContractsSet.has(d.functionName),
            )
            .map(d => d.functionName),
    ).size;

    const coverage: VerificationCoverage = {
        effects: {
            checked: fnCount - effectSkipped,
            skipped: effectSkipped,
            total: fnCount,
        },
        contracts: {
            proven: fnsWithContracts - contractSkipped,
            skipped: contractSkipped,
            total: fnsWithContracts,
        },
    };

    // Build tamper-evident Verification Verdict & Trust Certificate
    const verdict = buildVerificationVerdict({
        module,
        diagnostics,
        errors: [],
        totalFunctions: terminationResult.totalFunctions,
        boundsChecksEliminated: provenSafe.provenArrayGetIds.size,
        divChecksEliminated: provenSafe.provenDivIds.size,
    });

    // Cache validated module analysis on both original AST and migrated module
    // so subsequent incrementalCheck(before, after) calls skip unchanged definitions.
    const cachedState = {
        module,
        typeInfo,
        effectDiagnostics: effectResult.diagnostics,
    };
    cacheCheckedModule(ast, cachedState);
    if (module !== ast) {
        cacheCheckedModule(module, cachedState);
    }

    return {
        ok: true,
        errors: [],
        module,
        typeInfo,
        diagnostics,
        coverage,
        cacheStats: contractResult.cacheStats,
        provenSafeNodes: provenSafe.provenArrayGetIds,
        verdict,
    };
}

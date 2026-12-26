// =============================================================================
// Edict Browser Full Pipeline — checkBrowserFull(ast) → CheckBrowserFullResult
// =============================================================================
// Runs phases 1–4: validate → resolve → typeCheck → effectCheck → contractVerify.
// Uses the built-in QF-LIA solver (no Z3, no worker threads) — fully synchronous.
// Designed for QuickJS-WASM and other environments without async/WebAssembly.

import type { StructuredError, AnalysisDiagnostic, VerificationCoverage } from "./errors/structured-errors.js";
import { checkBrowser, computeVerificationCoverage, type CheckBrowserResult } from "./check-browser.js";
import { contractVerifySync } from "./contracts/verify.js";
import { analyzeProvenSafeChecks, collectProvenSafeNodes } from "./contracts/proven-safe.js";
import { createSoundBuiltinSolver } from "./contracts/solver/sound-solver.js";
import type { EdictModule } from "./ast/nodes.js";
import type { TypedModuleInfo } from "./checker/check.js";

export type CheckBrowserFullResult =
    | CheckBrowserFullSuccess
    | CheckBrowserFullFailure;

export interface CheckBrowserFullSuccess {
    ok: true;
    errors: [];
    /** The validated module AST */
    module: EdictModule;
    /** Side-table of inferred types */
    typeInfo: TypedModuleInfo;
    /** INFO-level diagnostics */
    diagnostics: AnalysisDiagnostic[];
    /** Verification coverage summary */
    coverage: VerificationCoverage;
    /** Node IDs of array_get, bytes_byte_at, and div/mod operations statically proven safe */
    provenSafeNodes?: ReadonlySet<string>;
}

export interface CheckBrowserFullFailure {
    ok: false;
    errors: StructuredError[];
    module: null;
    typeInfo: TypedModuleInfo | null;
    diagnostics: AnalysisDiagnostic[];
}

/**
 * Browser-safe pipeline with contract verification:
 * validate → resolve → typeCheck → effectCheck → contractVerify (built-in solver).
 *
 * Fully synchronous — uses the built-in QF-LIA solver, no Z3 dependency.
 * Quantified/array contracts degrade to `undecidable_predicate`.
 *
 * @param ast - Any JSON value to run through phases 1–4
 * @returns Discriminated union with contract verification results
 */
export function checkBrowserFull(ast: unknown): CheckBrowserFullResult {
    // Phases 1–3
    const checkResult: CheckBrowserResult = checkBrowser(ast);
    if (!checkResult.ok) {
        return {
            ok: false,
            errors: checkResult.errors,
            module: null,
            typeInfo: checkResult.typeInfo,
            diagnostics: checkResult.diagnostics,
        };
    }

    // Phase 4 — Contract verification with sound built-in solver
    const solver = createSoundBuiltinSolver();
    const contractResult = contractVerifySync(checkResult.module, solver);

    if (contractResult.errors.length > 0) {
        return {
            ok: false,
            errors: contractResult.errors,
            module: null,
            typeInfo: checkResult.typeInfo,
            diagnostics: [...checkResult.diagnostics, ...contractResult.diagnostics],
        };
    }

    // Phase 4d: Proof-guided bounds-check & div-zero safety analysis
    const provenSafe = analyzeProvenSafeChecks(checkResult.module);

    // Compute verification coverage (includes skipped effect checks accurately)
    const coverage = computeVerificationCoverage(
        checkResult.module,
        checkResult.diagnostics,
        contractResult.diagnostics,
    );

    return {
        ok: true,
        errors: [],
        module: checkResult.module,
        typeInfo: checkResult.typeInfo,
        diagnostics: [...checkResult.diagnostics, ...contractResult.diagnostics],
        coverage,
        provenSafeNodes: collectProvenSafeNodes(provenSafe),
    };
}

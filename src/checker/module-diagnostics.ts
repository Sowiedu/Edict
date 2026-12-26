// =============================================================================
// Module-Level Diagnostics - Zero Exported Functions Detection
// =============================================================================
// Shared pure-AST detector for modules that define one or more functions
// (`def.kind === "fn"`) without exporting any of them (`name === "main"` or
// `export === true`). Such modules compile cleanly to WASM, but only expose
// runtime exports (`memory`, `__alloc`, `__abi_hash`).

import type { EdictModule, FunctionDef } from "../ast/nodes.js";
import {
    analysisDiagnostic,
    type AnalysisDiagnostic,
} from "../errors/structured-errors.js";

// =============================================================================
// Result Types
// =============================================================================

/** Summary of a module that defines functions but exports none of them. */
export interface UnexportedModuleFunctionsInfo {
    moduleId: string;
    moduleName: string;
    functionNames: string[];
    firstFunctionId: string;
}

// =============================================================================
// Structured Diagnostic Detail
// =============================================================================

const NO_EXPORTED_FUNCTIONS_DETAIL =
    "module_has_functions_but_no_main_or_export_true;wasm_has_only_runtime_exports";

// =============================================================================
// Export Rule (matches codegen.ts and ts-bridge.ts)
// =============================================================================

function isExportedFunction(fn: FunctionDef): boolean {
    return fn.name === "main" || (fn as FunctionDef & { export?: boolean }).export === true;
}

// =============================================================================
// Public Detectors
// =============================================================================

/**
 * Inspect an Edict module and detect when it defines one or more functions
 * (`def.kind === "fn"`) but exports none of them (`name === "main"` or
 * `export === true`).
 *
 * Returns `null` when the module defines zero functions (e.g., type-only or
 * const-only modules) or when at least one function is exported.
 *
 * @param module - Validated Edict module AST
 * @returns Info about the unexported functions, or `null` if exported or no functions
 */
export function findUnexportedModuleFunctions(
    module: EdictModule,
): UnexportedModuleFunctionsInfo | null {
    const fns: FunctionDef[] = [];
    for (const def of module.definitions) {
        if (def.kind !== "fn") continue;
        if (isExportedFunction(def)) {
            return null;
        }
        fns.push(def);
    }

    if (fns.length === 0) {
        return null;
    }

    return {
        moduleId: module.id,
        moduleName: module.name,
        functionNames: fns.map(f => f.name),
        firstFunctionId: fns[0]!.id,
    };
}

/**
 * Emit a non-blocking `checker` diagnostic when a module defines functions
 * but exports none of them.
 *
 * @param module - Validated Edict module AST
 * @returns INFO-level analysis diagnostics for `check()` / `checkBrowser()`
 */
export function collectModuleDiagnostics(module: EdictModule): AnalysisDiagnostic[] {
    const info = findUnexportedModuleFunctions(module);
    if (!info) return [];
    return [
        analysisDiagnostic(
            "no_exported_functions",
            info.moduleName,
            info.moduleId,
            "checker",
            NO_EXPORTED_FUNCTIONS_DETAIL,
        ),
    ];
}

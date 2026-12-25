// =============================================================================
// Multi-Module Pipeline — checkMultiModule(modules) → Promise<MultiModuleCheckResult>
// =============================================================================
// Validates, resolves cross-module imports, detects circular imports, merges
// into a single virtual module, and runs the full single-module pipeline.

import type { EdictModule, Import, Definition } from "./ast/nodes.js";
import type { StructuredError, AnalysisDiagnostic, VerificationCoverage } from "./errors/structured-errors.js";
import type { TypedModuleInfo } from "./checker/check.js";
import type { VerificationVerdict } from "./contracts/verdict.js";
import type { AbiManifest } from "./codegen/ts-bridge.js";
import { validateNormalized } from "./validator/validate.js";
import { check } from "./check.js";
import { compile, type CompileOptions } from "./codegen/codegen.js";
import {
    circularImport,
    unresolvedModule,
    duplicateModuleName,
} from "./errors/structured-errors.js";

import { expandCompact } from "./compact/expand.js";
import { migrateToLatest, CURRENT_SCHEMA_VERSION } from "./migration/migrate.js";

// =============================================================================
// Result types
// =============================================================================

export interface MultiModuleCheckResult {
    ok: boolean;
    errors: StructuredError[];
    /** The merged virtual module (only present when ok === true) */
    mergedModule?: EdictModule;
    /** Side-table of inferred types (only present when ok === true) */
    typeInfo?: TypedModuleInfo;
    /** INFO-level diagnostics (present even when ok === true) */
    diagnostics?: AnalysisDiagnostic[];
    /** Summary of what was verified vs. skipped */
    coverage?: VerificationCoverage;
    /** Node IDs of array_get calls statically proven in-bounds (only present when ok === true) */
    provenSafeNodes?: ReadonlySet<string>;
    /** Tamper-evident verification verdict & trust certificate (only present when ok === true) */
    verdict?: VerificationVerdict;
    /** Topological order of module names */
    moduleOrder?: string[];
}

export interface MultiModuleCompileResult {
    ok: boolean;
    /** Compiled WASM binary (only present when ok === true) */
    wasm?: Uint8Array;
    /** Versioned ABI manifest for the linked module (only present when ok === true) */
    abiManifest?: AbiManifest;
    /** The merged virtual module (present when checking succeeded) */
    mergedModule?: EdictModule;
    /** Side-table of inferred types (present when checking succeeded) */
    typeInfo?: TypedModuleInfo;
    /** Tamper-evident verification verdict & trust certificate */
    verdict?: VerificationVerdict;
    /** Summary of what was verified vs. skipped */
    coverage?: VerificationCoverage;
    /** INFO-level diagnostics */
    diagnostics?: AnalysisDiagnostic[];
    /** Node IDs of array_get calls statically proven in-bounds */
    provenSafeNodes?: ReadonlySet<string>;
    /** Topological order of module names */
    moduleOrder?: string[];
    errors: StructuredError[];
}

// =============================================================================
// Main entry point
// =============================================================================

/**
 * Multi-module pipeline: validate each → detect cycles → merge → check merged.
 *
 * @param modules Array of EdictModule ASTs to compile together (can be compact or older schema)
 * @returns The merged module and check results, or structured errors
 */
export async function checkMultiModule(
    modules: unknown[],
): Promise<MultiModuleCheckResult> {
    const errors: StructuredError[] = [];
    const expandedModules: EdictModule[] = [];

    // --- Step 0: Expand compact ASTs and run schema migrations ---
    for (const mod of modules) {
        const expanded = expandCompact(mod);
        const migrated = migrateToLatest(expanded);
        if (!migrated.ok) {
            errors.push(...migrated.errors);
        } else {
            expandedModules.push(migrated.ast as EdictModule);
        }
    }

    if (errors.length > 0) {
        return { ok: false, errors };
    }

    // --- Step 1: Validate each module independently (already expanded & migrated in Step 0) ---
    for (const mod of expandedModules) {
        const result = validateNormalized(mod);
        if (!result.ok) {
            errors.push(...result.errors);
        }
    }

    if (errors.length > 0) {
        return { ok: false, errors };
    }

    // --- Step 2: Build module registry, check for duplicate names ---
    const registry = new Map<string, EdictModule>();
    const nameToIds = new Map<string, string[]>();

    for (const mod of expandedModules) {
        const existing = nameToIds.get(mod.name);
        if (existing) {
            existing.push(mod.id);
        } else {
            nameToIds.set(mod.name, [mod.id]);
        }
        registry.set(mod.name, mod);
    }

    for (const [name, ids] of nameToIds) {
        if (ids.length > 1) {
            errors.push(duplicateModuleName(name, ids));
        }
    }

    if (errors.length > 0) {
        return { ok: false, errors };
    }

    // --- Step 3: Build import graph and detect circular imports ---
    const moduleNames = new Set(registry.keys());

    // Validate all cross-module imports resolve to known modules
    for (const mod of expandedModules) {
        for (const imp of mod.imports) {
            // Only check imports that refer to modules in this compilation set
            // External imports (e.g., "std") are preserved as-is
            if (!moduleNames.has(imp.module) && !isExternalModule(imp.module)) {
                errors.push(
                    unresolvedModule(imp.module, imp.id, [...moduleNames]),
                );
            }
        }
    }

    if (errors.length > 0) {
        return { ok: false, errors };
    }

    // Topological sort with cycle detection
    const sortResult = topologicalSort(expandedModules, moduleNames);
    if (!sortResult.ok) {
        errors.push(circularImport(sortResult.cycle!));
        return { ok: false, errors };
    }

    const moduleOrder = sortResult.order!;

    // --- Step 4: Merge modules into a single virtual module ---
    const mergedModule = mergeModules(expandedModules, moduleNames, moduleOrder);

    // --- Step 5: Run full pipeline on the merged module ---
    const checkResult = await check(mergedModule);
    if (!checkResult.ok) {
        return { ok: false, errors: checkResult.errors, moduleOrder };
    }

    return {
        ok: true,
        errors: [],
        mergedModule: checkResult.module ?? mergedModule,
        typeInfo: checkResult.typeInfo,
        diagnostics: checkResult.diagnostics,
        coverage: checkResult.coverage,
        provenSafeNodes: checkResult.provenSafeNodes,
        verdict: checkResult.verdict,
        moduleOrder,
    };
}

/**
 * Multi-module pure linking pipeline: validate → resolve & merge → verify (Z3 + verdict) → compile to ONE WASM binary.
 *
 * Links all provided modules into a single virtual module (stripping resolved internal
 * imports and deduplicating shared type/record/enum definitions), verifies contracts and
 * computes a SHA-256 verification verdict on the merged module, and compiles it to a
 * single WASM binary (zero host imports for pure modules) with `__abi_hash` and full
 * `generateTsBridge(mergedModule)` compatibility.
 *
 * @param modules Array of EdictModule ASTs to link and compile together
 * @param options Optional compiler settings (defaults to Stage 2 self-hosted backend)
 * @returns Linked WASM binary, merged module, verdict, coverage, diagnostics, and module order, or structured errors
 */
export async function compileMultiModule(
    modules: unknown[],
    options?: CompileOptions,
): Promise<MultiModuleCompileResult> {
    const checkResult = await checkMultiModule(modules);
    if (!checkResult.ok || !checkResult.mergedModule) {
        return {
            ok: false,
            errors: checkResult.errors,
            moduleOrder: checkResult.moduleOrder,
            diagnostics: checkResult.diagnostics,
        };
    }

    const compileResult = compile(checkResult.mergedModule, {
        typeInfo: checkResult.typeInfo,
        ...options,
    });

    if (!compileResult.ok) {
        return {
            ok: false,
            errors: compileResult.errors,
            mergedModule: checkResult.mergedModule,
            typeInfo: checkResult.typeInfo,
            verdict: checkResult.verdict,
            coverage: checkResult.coverage,
            diagnostics: checkResult.diagnostics,
            provenSafeNodes: checkResult.provenSafeNodes,
            moduleOrder: checkResult.moduleOrder,
        };
    }

    return {
        ok: true,
        wasm: compileResult.wasm,
        abiManifest: compileResult.abiManifest,
        mergedModule: checkResult.mergedModule,
        typeInfo: checkResult.typeInfo,
        verdict: checkResult.verdict,
        coverage: checkResult.coverage,
        diagnostics: checkResult.diagnostics,
        provenSafeNodes: checkResult.provenSafeNodes,
        moduleOrder: checkResult.moduleOrder,
        errors: [],
    };
}

// =============================================================================
// Topological sort with cycle detection
// =============================================================================

interface SortResult {
    ok: boolean;
    order?: string[];
    cycle?: string[];
}

function topologicalSort(
    modules: EdictModule[],
    internalModules: Set<string>,
): SortResult {
    const visited = new Set<string>();
    const visiting = new Set<string>();
    const order: string[] = [];
    const path: string[] = [];

    // Build adjacency: module → modules it depends on (internal only)
    const deps = new Map<string, string[]>();
    for (const mod of modules) {
        const modDeps: string[] = [];
        for (const imp of mod.imports) {
            if (internalModules.has(imp.module)) {
                modDeps.push(imp.module);
            }
        }
        deps.set(mod.name, modDeps);
    }

    function visit(name: string): string[] | null {
        if (visited.has(name)) return null;
        if (visiting.has(name)) {
            // Found a cycle — extract the cycle path
            const cycleStart = path.indexOf(name);
            return [...path.slice(cycleStart), name];
        }

        visiting.add(name);
        path.push(name);

        const moduleDeps = deps.get(name) ?? [];
        for (const dep of moduleDeps) {
            const cycle = visit(dep);
            if (cycle) return cycle;
        }

        path.pop();
        visiting.delete(name);
        visited.add(name);
        order.push(name);
        return null;
    }

    for (const mod of modules) {
        const cycle = visit(mod.name);
        if (cycle) {
            return { ok: false, cycle };
        }
    }

    return { ok: true, order };
}

// =============================================================================
// Module merging
// =============================================================================

/**
 * Strip `id` fields recursively to produce a canonical structural key for
 * comparing shared `record`, `enum`, and `type` definitions across modules.
 */
function canonicalDefKey(value: unknown): string {
    if (value === null || typeof value !== "object") {
        return JSON.stringify(value);
    }
    if (Array.isArray(value)) {
        return `[${value.map(canonicalDefKey).join(",")}]`;
    }
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).filter(k => k !== "id").sort();
    return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalDefKey(obj[k])}`).join(",")}}`;
}

/**
 * Clone a definition while disambiguating any node `id` that already appeared
 * in an earlier module (intra-module duplicate IDs were already checked in Step 1).
 */
function disambiguateCrossModuleIds<T>(
    node: T,
    modPrefix: string,
    seenIds: Set<string>,
    modAddedIds: Set<string>,
): T {
    if (node === null || typeof node !== "object") {
        return node;
    }
    if (Array.isArray(node)) {
        return node.map(item => disambiguateCrossModuleIds(item, modPrefix, seenIds, modAddedIds)) as unknown as T;
    }
    const obj = node as Record<string, unknown>;
    const copy: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
        if (k === "id" && typeof v === "string") {
            let finalId = v;
            if (seenIds.has(finalId)) {
                let candidate = `${modPrefix}__${v}`;
                let n = 1;
                while (seenIds.has(candidate) || modAddedIds.has(candidate)) {
                    candidate = `${modPrefix}__${v}_${++n}`;
                }
                finalId = candidate;
            }
            modAddedIds.add(finalId);
            copy[k] = finalId;
        } else {
            copy[k] = disambiguateCrossModuleIds(v, modPrefix, seenIds, modAddedIds);
        }
    }
    return copy as T;
}

/**
 * Merge multiple modules into a single virtual module.
 * - Concatenates definitions in topological order, preserving `export: true` flags
 * - Deduplicates structurally identical shared `record` / `enum` / `type` definitions
 * - Disambiguates colliding cross-module node IDs (e.g. from independent compact expansion)
 * - Removes cross-module imports (they become internal references)
 * - Preserves external imports (deduped by module+name) and merges capabilities
 */
function mergeModules(
    modules: EdictModule[],
    internalModules: Set<string>,
    order: string[],
): EdictModule {
    const moduleByName = new Map<string, EdictModule>();
    for (const mod of modules) {
        moduleByName.set(mod.name, mod);
    }

    const allDefinitions: Definition[] = [];
    const seenTypeDefs = new Map<string, string>(); // "kind:name" -> canonical structural key
    const seenIds = new Set<string>(["mod-merged-001"]);
    const externalImportKey = (mod: string, name: string) => `${mod}::${name}`;
    const seenExternalImports = new Set<string>();
    const mergedExternalImports = new Map<string, Import>();
    const mergedCapabilities = new Set<string>();

    // Process modules in topological order
    for (const name of order) {
        const mod = moduleByName.get(name)!;
        const modAddedIds = new Set<string>();

        if (mod.capabilities) {
            for (const cap of mod.capabilities) {
                mergedCapabilities.add(cap);
            }
        }

        // Collect definitions (deduplicating structurally identical shared type/record/enum defs)
        for (const def of mod.definitions) {
            if (def.kind === "record" || def.kind === "enum" || def.kind === "type") {
                const key = `${def.kind}:${def.name}`;
                const canon = canonicalDefKey(def);
                const prevCanon = seenTypeDefs.get(key);
                if (prevCanon !== undefined && prevCanon === canon) {
                    continue;
                }
                seenTypeDefs.set(key, canon);
            }
            allDefinitions.push(disambiguateCrossModuleIds(def, name, seenIds, modAddedIds));
        }

        // Collect external imports (not referencing modules in this set)
        for (const imp of mod.imports) {
            if (!internalModules.has(imp.module)) {
                for (const importName of imp.names) {
                    const key = externalImportKey(imp.module, importName);
                    if (!seenExternalImports.has(key)) {
                        seenExternalImports.add(key);
                        const existing = mergedExternalImports.get(imp.module);
                        if (existing) {
                            existing.names.push(importName);
                            // Merge types if present
                            if (imp.types?.[importName]) {
                                existing.types = existing.types ?? {};
                                existing.types[importName] = imp.types[importName];
                            }
                        } else {
                            let impId = imp.id;
                            if (seenIds.has(impId) || modAddedIds.has(impId)) {
                                impId = `${name}__${imp.id}`;
                            }
                            modAddedIds.add(impId);
                            const newImp: Import = {
                                kind: "import",
                                id: impId,
                                module: imp.module,
                                names: [importName],
                            };
                            if (imp.types?.[importName]) {
                                newImp.types = { [importName]: imp.types[importName] };
                            }
                            mergedExternalImports.set(imp.module, newImp);
                        }
                    }
                }
            }
        }

        for (const id of modAddedIds) {
            seenIds.add(id);
        }
    }

    const merged: EdictModule = {
        kind: "module",
        id: "mod-merged-001",
        name: "merged",
        schemaVersion: CURRENT_SCHEMA_VERSION,
        imports: [...mergedExternalImports.values()],
        definitions: allDefinitions,
    };

    if (mergedCapabilities.size > 0) {
        merged.capabilities = [...mergedCapabilities];
    }

    return merged;
}

// =============================================================================
// Helpers
// =============================================================================

/**
 * Check if a module name refers to an external module (not in the compilation set).
 * Currently we treat any non-user module name as potentially external.
 * Known external modules: "std" and any dotted names (e.g., "std.math").
 */
function isExternalModule(name: string): boolean {
    // In multi-module compilation, only modules explicitly provided in the
    // array are considered "internal". Everything else would be flagged as
    // unresolved. However, we treat well-known external module prefixes
    // as acceptable — these resolve to WASM host imports at runtime.
    return name === "std" || name.startsWith("std.");
}

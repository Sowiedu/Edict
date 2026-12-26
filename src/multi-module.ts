// =============================================================================
// Multi-Module Pipeline — checkMultiModule(modules) → Promise<MultiModuleCheckResult>
// =============================================================================
// Validates, resolves cross-module imports, detects circular imports, merges
// into a single virtual module, and runs the full single-module pipeline.

import type {
    EdictModule,
    Import,
    Definition,
    FunctionDef,
    ConstDef,
    RecordDef,
    EnumDef,
    TypeDef,
    ToolDef,
    RecordField,
    Contract,
    Expression,
    Pattern,
    IntentDeclaration,
} from "./ast/nodes.js";
import type { TypeExpr } from "./ast/types.js";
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
    duplicateDefinition,
} from "./errors/structured-errors.js";

import { expandCompact } from "./compact/expand.js";
import { migrateToLatest, CURRENT_SCHEMA_VERSION } from "./migration/migrate.js";

// =============================================================================
// Options & Result types
// =============================================================================

export interface MultiModuleOptions {
    /** Optional list of external module names whose imports are preserved even when untyped. */
    externalModules?: string[];
    /** Optional name for the merged virtual module (defaults to `"merged"`). */
    moduleName?: string;
}

export interface MultiModuleCompileOptions extends CompileOptions, MultiModuleOptions {}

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
 * @param options Optional multi-module linking settings (e.g. whitelisted untyped external modules)
 * @returns The merged module and check results, or structured errors
 */
export async function checkMultiModule(
    modules: unknown[],
    options?: MultiModuleOptions,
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
    const externalModuleSet = new Set(options?.externalModules ?? []);

    // Validate all cross-module imports resolve to known modules
    for (const mod of expandedModules) {
        for (const imp of mod.imports) {
            // Preserve well-known external modules (e.g. "std"), explicitly
            // whitelisted external modules, and fully-typed external host imports
            // where every imported name has a declared `fn_type` signature.
            if (
                !moduleNames.has(imp.module)
                && !isExternalModule(imp.module)
                && !isTypedExternalHostImport(imp)
                && !externalModuleSet.has(imp.module)
            ) {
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
    const mergeResult = mergeModules(
        expandedModules,
        moduleNames,
        moduleOrder,
        options?.moduleName ?? "merged",
    );
    if (mergeResult.errors.length > 0) {
        return { ok: false, errors: mergeResult.errors, moduleOrder };
    }
    const mergedModule = mergeResult.mergedModule;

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
 * Multi-module linking pipeline: validate → resolve & merge → verify (Z3 + verdict) → compile to ONE WASM binary.
 *
 * Links all provided modules into a single virtual module (stripping resolved internal
 * imports, preserving deduplicated external host imports, and deduplicating shared
 * type/record/enum definitions), verifies contracts and computes a SHA-256 verification
 * verdict on the merged module, and compiles it to a single WASM binary with `__abi_hash`
 * and full `generateTsBridge(mergedModule)` compatibility.
 *
 * @param modules Array of EdictModule ASTs to link and compile together
 * @param options Optional compiler & multi-module linking settings (defaults to Stage 2 self-hosted backend)
 * @returns Linked WASM binary, merged module, verdict, coverage, diagnostics, and module order, or structured errors
 */
export async function compileMultiModule(
    modules: unknown[],
    options?: MultiModuleCompileOptions,
): Promise<MultiModuleCompileResult> {
    const checkResult = await checkMultiModule(
        modules,
        options?.externalModules !== undefined || options?.moduleName !== undefined
            ? {
                ...(options.externalModules !== undefined ? { externalModules: options.externalModules } : {}),
                ...(options.moduleName !== undefined ? { moduleName: options.moduleName } : {}),
            }
            : undefined,
    );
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
        ...(checkResult.provenSafeNodes?.size ? { provenSafeNodes: checkResult.provenSafeNodes } : {}),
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
    const keys = Object.keys(obj)
        .filter(k => {
            if (k === "id") return false;
            const v = obj[k];
            if (v === undefined) return false;
            if (k === "invariants" && Array.isArray(v) && v.length === 0) return false;
            return true;
        })
        .sort();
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

// =============================================================================
// Module-private symbol classification & AST rewriting
// =============================================================================

function sanitizeModuleName(name: string): string {
    const cleaned = name.replace(/[^A-Za-z0-9_]/g, "_");
    return cleaned.length > 0 ? cleaned : "mod";
}

function collectTypeNamesInTypeExpr(type: TypeExpr, out: Set<string>): void {
    switch (type.kind) {
        case "named":
            out.add(type.name);
            break;
        case "refined":
            collectTypeNamesInTypeExpr(type.base, out);
            collectTypeNamesInExpr(type.predicate, out);
            break;
        case "array":
            collectTypeNamesInTypeExpr(type.element, out);
            break;
        case "option":
            collectTypeNamesInTypeExpr(type.inner, out);
            break;
        case "result":
            collectTypeNamesInTypeExpr(type.ok, out);
            collectTypeNamesInTypeExpr(type.err, out);
            break;
        case "fn_type":
            for (const p of type.params) collectTypeNamesInTypeExpr(p, out);
            collectTypeNamesInTypeExpr(type.returnType, out);
            break;
        case "tuple":
            for (const el of type.elements) collectTypeNamesInTypeExpr(el, out);
            break;
        case "confidence":
        case "provenance":
        case "fresh":
            collectTypeNamesInTypeExpr(type.base, out);
            break;
        case "basic":
        case "unit_type":
        case "capability":
        case "type_var":
            break;
    }
}

function collectTypeNamesInExpr(expr: Expression, out: Set<string>): void {
    switch (expr.kind) {
        case "literal":
            if (expr.type) collectTypeNamesInTypeExpr(expr.type, out);
            break;
        case "ident":
            break;
        case "binop":
            collectTypeNamesInExpr(expr.left, out);
            collectTypeNamesInExpr(expr.right, out);
            break;
        case "unop":
            collectTypeNamesInExpr(expr.operand, out);
            break;
        case "call":
            collectTypeNamesInExpr(expr.fn, out);
            for (const a of expr.args) collectTypeNamesInExpr(a, out);
            break;
        case "if":
            collectTypeNamesInExpr(expr.condition, out);
            for (const e of expr.then) collectTypeNamesInExpr(e, out);
            if (expr.else) {
                for (const e of expr.else) collectTypeNamesInExpr(e, out);
            }
            break;
        case "let":
            if (expr.type) collectTypeNamesInTypeExpr(expr.type, out);
            collectTypeNamesInExpr(expr.value, out);
            break;
        case "match":
            collectTypeNamesInExpr(expr.target, out);
            for (const arm of expr.arms) {
                for (const e of arm.body) collectTypeNamesInExpr(e, out);
            }
            break;
        case "array":
        case "tuple_expr":
            for (const el of expr.elements) collectTypeNamesInExpr(el, out);
            break;
        case "record_expr":
            out.add(expr.name);
            for (const f of expr.fields) collectTypeNamesInExpr(f.value, out);
            break;
        case "enum_constructor":
            out.add(expr.enumName);
            for (const f of expr.fields) collectTypeNamesInExpr(f.value, out);
            break;
        case "access":
            collectTypeNamesInExpr(expr.target, out);
            break;
        case "lambda":
            for (const p of expr.params) {
                if (p.type) collectTypeNamesInTypeExpr(p.type, out);
            }
            for (const e of expr.body) collectTypeNamesInExpr(e, out);
            break;
        case "block":
            for (const e of expr.body) collectTypeNamesInExpr(e, out);
            break;
        case "string_interp":
            for (const p of expr.parts) collectTypeNamesInExpr(p, out);
            break;
        case "forall":
        case "exists":
            collectTypeNamesInExpr(expr.range.from, out);
            collectTypeNamesInExpr(expr.range.to, out);
            collectTypeNamesInExpr(expr.body, out);
            break;
        case "tool_call":
            for (const a of expr.args) collectTypeNamesInExpr(a.value, out);
            if (expr.fallback) collectTypeNamesInExpr(expr.fallback, out);
            break;
    }
}

function collectTypeNamesInTypeDef(def: RecordDef | EnumDef | TypeDef, out: Set<string>): void {
    switch (def.kind) {
        case "type":
            collectTypeNamesInTypeExpr(def.definition, out);
            break;
        case "record":
            for (const f of def.fields) {
                collectTypeNamesInTypeExpr(f.type, out);
                if (f.defaultValue) collectTypeNamesInExpr(f.defaultValue, out);
            }
            if (def.invariants) {
                for (const inv of def.invariants) {
                    if (inv.condition) collectTypeNamesInExpr(inv.condition, out);
                }
            }
            break;
        case "enum":
            for (const v of def.variants) {
                for (const f of v.fields) {
                    collectTypeNamesInTypeExpr(f.type, out);
                    if (f.defaultValue) collectTypeNamesInExpr(f.defaultValue, out);
                }
            }
            break;
    }
}

function collectPatternBindings(pattern: Pattern, out: Set<string>): void {
    switch (pattern.kind) {
        case "binding":
            out.add(pattern.name);
            break;
        case "constructor":
            for (const field of pattern.fields) {
                collectPatternBindings(field, out);
            }
            break;
        case "wildcard":
        case "literal_pattern":
            break;
    }
}

function rewriteTypeExpr(
    type: TypeExpr,
    valueRenames: ReadonlyMap<string, string>,
    typeRenames: ReadonlyMap<string, string>,
    shadowed: ReadonlySet<string>,
): TypeExpr {
    switch (type.kind) {
        case "named": {
            const renamed = typeRenames.get(type.name);
            return renamed ? { ...type, name: renamed } : type;
        }
        case "refined": {
            const predShadowed = new Set(shadowed);
            predShadowed.add(type.variable);
            return {
                ...type,
                base: rewriteTypeExpr(type.base, valueRenames, typeRenames, shadowed),
                predicate: rewriteExpr(type.predicate, valueRenames, typeRenames, predShadowed),
            };
        }
        case "array":
            return { ...type, element: rewriteTypeExpr(type.element, valueRenames, typeRenames, shadowed) };
        case "option":
            return { ...type, inner: rewriteTypeExpr(type.inner, valueRenames, typeRenames, shadowed) };
        case "result":
            return {
                ...type,
                ok: rewriteTypeExpr(type.ok, valueRenames, typeRenames, shadowed),
                err: rewriteTypeExpr(type.err, valueRenames, typeRenames, shadowed),
            };
        case "fn_type":
            return {
                ...type,
                params: type.params.map(p => rewriteTypeExpr(p, valueRenames, typeRenames, shadowed)),
                returnType: rewriteTypeExpr(type.returnType, valueRenames, typeRenames, shadowed),
            };
        case "tuple":
            return {
                ...type,
                elements: type.elements.map(e => rewriteTypeExpr(e, valueRenames, typeRenames, shadowed)),
            };
        case "confidence":
        case "provenance":
        case "fresh":
            return { ...type, base: rewriteTypeExpr(type.base, valueRenames, typeRenames, shadowed) };
        case "basic":
        case "unit_type":
        case "capability":
        case "type_var":
            return type;
    }
}

function rewriteExprList(
    exprs: Expression[],
    valueRenames: ReadonlyMap<string, string>,
    typeRenames: ReadonlyMap<string, string>,
    shadowed: ReadonlySet<string>,
): Expression[] {
    let curShadowed = shadowed;
    const result: Expression[] = [];
    for (const expr of exprs) {
        result.push(rewriteExpr(expr, valueRenames, typeRenames, curShadowed));
        if (expr.kind === "let") {
            const next = new Set(curShadowed);
            next.add(expr.name);
            curShadowed = next;
        }
    }
    return result;
}

function rewriteExpr(
    expr: Expression,
    valueRenames: ReadonlyMap<string, string>,
    typeRenames: ReadonlyMap<string, string>,
    shadowed: ReadonlySet<string>,
): Expression {
    switch (expr.kind) {
        case "literal":
            return expr.type
                ? { ...expr, type: rewriteTypeExpr(expr.type, valueRenames, typeRenames, shadowed) }
                : expr;

        case "ident": {
            if (!shadowed.has(expr.name)) {
                const renamed = valueRenames.get(expr.name);
                if (renamed) {
                    return { ...expr, name: renamed };
                }
            }
            return expr;
        }

        case "binop":
            return {
                ...expr,
                left: rewriteExpr(expr.left, valueRenames, typeRenames, shadowed),
                right: rewriteExpr(expr.right, valueRenames, typeRenames, shadowed),
            };

        case "unop":
            return {
                ...expr,
                operand: rewriteExpr(expr.operand, valueRenames, typeRenames, shadowed),
            };

        case "call":
            return {
                ...expr,
                fn: rewriteExpr(expr.fn, valueRenames, typeRenames, shadowed),
                args: expr.args.map(a => rewriteExpr(a, valueRenames, typeRenames, shadowed)),
            };

        case "if":
            return {
                ...expr,
                condition: rewriteExpr(expr.condition, valueRenames, typeRenames, shadowed),
                then: rewriteExprList(expr.then, valueRenames, typeRenames, shadowed),
                ...(expr.else
                    ? { else: rewriteExprList(expr.else, valueRenames, typeRenames, shadowed) }
                    : {}),
            };

        case "let":
            return {
                ...expr,
                ...(expr.type
                    ? { type: rewriteTypeExpr(expr.type, valueRenames, typeRenames, shadowed) }
                    : {}),
                value: rewriteExpr(expr.value, valueRenames, typeRenames, shadowed),
            };

        case "match":
            return {
                ...expr,
                target: rewriteExpr(expr.target, valueRenames, typeRenames, shadowed),
                arms: expr.arms.map(arm => {
                    const armShadowed = new Set(shadowed);
                    collectPatternBindings(arm.pattern, armShadowed);
                    return {
                        ...arm,
                        body: rewriteExprList(arm.body, valueRenames, typeRenames, armShadowed),
                    };
                }),
            };

        case "array":
            return {
                ...expr,
                elements: expr.elements.map(e => rewriteExpr(e, valueRenames, typeRenames, shadowed)),
            };

        case "tuple_expr":
            return {
                ...expr,
                elements: expr.elements.map(e => rewriteExpr(e, valueRenames, typeRenames, shadowed)),
            };

        case "record_expr":
            return {
                ...expr,
                name: typeRenames.get(expr.name) ?? expr.name,
                fields: expr.fields.map(f => ({
                    ...f,
                    value: rewriteExpr(f.value, valueRenames, typeRenames, shadowed),
                })),
            };

        case "enum_constructor":
            return {
                ...expr,
                enumName: typeRenames.get(expr.enumName) ?? expr.enumName,
                fields: expr.fields.map(f => ({
                    ...f,
                    value: rewriteExpr(f.value, valueRenames, typeRenames, shadowed),
                })),
            };

        case "access":
            return {
                ...expr,
                target: rewriteExpr(expr.target, valueRenames, typeRenames, shadowed),
            };

        case "lambda": {
            const lamShadowed = new Set(shadowed);
            const params = expr.params.map(p => {
                lamShadowed.add(p.name);
                return p.type
                    ? { ...p, type: rewriteTypeExpr(p.type, valueRenames, typeRenames, shadowed) }
                    : p;
            });
            return {
                ...expr,
                params,
                body: rewriteExprList(expr.body, valueRenames, typeRenames, lamShadowed),
            };
        }

        case "block":
            return {
                ...expr,
                body: rewriteExprList(expr.body, valueRenames, typeRenames, shadowed),
            };

        case "string_interp":
            return {
                ...expr,
                parts: expr.parts.map(p => rewriteExpr(p, valueRenames, typeRenames, shadowed)),
            };

        case "forall":
        case "exists": {
            const qShadowed = new Set(shadowed);
            qShadowed.add(expr.variable);
            return {
                ...expr,
                range: {
                    from: rewriteExpr(expr.range.from, valueRenames, typeRenames, shadowed),
                    to: rewriteExpr(expr.range.to, valueRenames, typeRenames, shadowed),
                },
                body: rewriteExpr(expr.body, valueRenames, typeRenames, qShadowed),
            };
        }

        case "tool_call":
            return {
                ...expr,
                tool: valueRenames.get(expr.tool) ?? expr.tool,
                args: expr.args.map(a => ({
                    ...a,
                    value: rewriteExpr(a.value, valueRenames, typeRenames, shadowed),
                })),
                ...(expr.fallback
                    ? { fallback: rewriteExpr(expr.fallback, valueRenames, typeRenames, shadowed) }
                    : {}),
            };
    }
}

function rewriteContract(
    contract: Contract,
    valueRenames: ReadonlyMap<string, string>,
    typeRenames: ReadonlyMap<string, string>,
    shadowed: ReadonlySet<string>,
): Contract {
    if (!contract.condition) return contract;
    const condShadowed = contract.kind === "post"
        ? new Set([...shadowed, "result"])
        : shadowed;
    return {
        ...contract,
        condition: rewriteExpr(contract.condition, valueRenames, typeRenames, condShadowed),
    };
}

function rewriteIntent(
    intent: IntentDeclaration,
    valueRenames: ReadonlyMap<string, string>,
    typeRenames: ReadonlyMap<string, string>,
    shadowed: ReadonlySet<string>,
): IntentDeclaration {
    const invShadowed = new Set([...shadowed, "result"]);
    return {
        ...intent,
        invariants: intent.invariants.map(inv =>
            inv.kind === "expression"
                ? {
                    ...inv,
                    expression: rewriteExpr(inv.expression, valueRenames, typeRenames, invShadowed),
                }
                : inv,
        ),
    };
}

function rewriteRecordField(
    field: RecordField,
    valueRenames: ReadonlyMap<string, string>,
    typeRenames: ReadonlyMap<string, string>,
    emptyShadowed: ReadonlySet<string>,
): RecordField {
    return {
        ...field,
        type: rewriteTypeExpr(field.type, valueRenames, typeRenames, emptyShadowed),
        ...(field.defaultValue
            ? { defaultValue: rewriteExpr(field.defaultValue, valueRenames, typeRenames, emptyShadowed) }
            : {}),
    };
}

function rewriteDefinitions(
    defs: Definition[],
    valueRenames: ReadonlyMap<string, string>,
    typeRenames: ReadonlyMap<string, string>,
): Definition[] {
    if (valueRenames.size === 0 && typeRenames.size === 0) return defs;
    const emptyShadowed: ReadonlySet<string> = new Set();

    return defs.map((def): Definition => {
        switch (def.kind) {
            case "fn": {
                const fnShadowed = new Set(def.params.map(p => p.name));
                const fn: FunctionDef = {
                    ...def,
                    name: valueRenames.get(def.name) ?? def.name,
                    params: def.params.map(p =>
                        p.type
                            ? { ...p, type: rewriteTypeExpr(p.type, valueRenames, typeRenames, emptyShadowed) }
                            : p,
                    ),
                    ...(def.returnType
                        ? { returnType: rewriteTypeExpr(def.returnType, valueRenames, typeRenames, emptyShadowed) }
                        : {}),
                    contracts: def.contracts.map(c => rewriteContract(c, valueRenames, typeRenames, fnShadowed)),
                    ...(def.intent
                        ? { intent: rewriteIntent(def.intent, valueRenames, typeRenames, fnShadowed) }
                        : {}),
                    body: rewriteExprList(def.body, valueRenames, typeRenames, fnShadowed),
                };
                return fn;
            }
            case "const": {
                const c: ConstDef = {
                    ...def,
                    name: valueRenames.get(def.name) ?? def.name,
                    type: rewriteTypeExpr(def.type, valueRenames, typeRenames, emptyShadowed),
                    value: rewriteExpr(def.value, valueRenames, typeRenames, emptyShadowed),
                };
                return c;
            }
            case "record": {
                const invShadowed = new Set(def.fields.map(f => f.name));
                const r: RecordDef = {
                    ...def,
                    name: typeRenames.get(def.name) ?? def.name,
                    fields: def.fields.map(f => rewriteRecordField(f, valueRenames, typeRenames, emptyShadowed)),
                    ...(def.invariants
                        ? {
                            invariants: def.invariants.map(inv =>
                                inv.condition
                                    ? {
                                        ...inv,
                                        condition: rewriteExpr(inv.condition, valueRenames, typeRenames, invShadowed),
                                    }
                                    : inv,
                            ),
                        }
                        : {}),
                };
                return r;
            }
            case "enum": {
                const e: EnumDef = {
                    ...def,
                    name: typeRenames.get(def.name) ?? def.name,
                    variants: def.variants.map(v => ({
                        ...v,
                        fields: v.fields.map(f => rewriteRecordField(f, valueRenames, typeRenames, emptyShadowed)),
                    })),
                };
                return e;
            }
            case "type": {
                const t: TypeDef = {
                    ...def,
                    name: typeRenames.get(def.name) ?? def.name,
                    definition: rewriteTypeExpr(def.definition, valueRenames, typeRenames, emptyShadowed),
                };
                return t;
            }
            case "tool": {
                const tool: ToolDef = {
                    ...def,
                    name: valueRenames.get(def.name) ?? def.name,
                    params: def.params.map(p =>
                        p.type
                            ? { ...p, type: rewriteTypeExpr(p.type, valueRenames, typeRenames, emptyShadowed) }
                            : p,
                    ),
                    returnType: rewriteTypeExpr(def.returnType, valueRenames, typeRenames, emptyShadowed),
                };
                return tool;
            }
        }
    });
}

/**
 * Determine which symbol names in each module are PUBLIC/SHARED (must stay
 * unmangled) versus MODULE-PRIVATE (eligible for deterministic mangling when
 * colliding with a symbol of the same name in another module).
 */
function classifyPublicSymbols(
    modules: EdictModule[],
    internalModules: Set<string>,
): Map<string, Set<string>> {
    // 1. Collect explicit cross-module imports per source module
    const importedFrom = new Map<string, Set<string>>();
    for (const mod of modules) {
        for (const imp of mod.imports) {
            if (internalModules.has(imp.module)) {
                let set = importedFrom.get(imp.module);
                if (!set) {
                    set = new Set();
                    importedFrom.set(imp.module, set);
                }
                for (const name of imp.names) {
                    set.add(name);
                }
            }
        }
    }

    // 2. Detect structurally identical shared record/enum/type definitions across modules
    const typeDefCanonModules = new Map<string, Set<string>>(); // "kind:name::canon" -> Set<modName>
    for (const mod of modules) {
        for (const def of mod.definitions) {
            if (def.kind === "record" || def.kind === "enum" || def.kind === "type") {
                const fullKey = `${def.kind}:${def.name}::${canonicalDefKey(def)}`;
                let set = typeDefCanonModules.get(fullKey);
                if (!set) {
                    set = new Set();
                    typeDefCanonModules.set(fullKey, set);
                }
                set.add(mod.name);
            }
        }
    }

    // 3. Classify each module's public symbols
    const publicByMod = new Map<string, Set<string>>();

    for (const mod of modules) {
        const pub = new Set<string>();
        const imported = importedFrom.get(mod.name);
        const typeDefByName = new Map<string, RecordDef | EnumDef | TypeDef>();

        // Collect names this module itself imports from internal modules so any
        // local type/record/enum re-declaration with the same name stays public
        // (identical re-declarations deduplicate cleanly; incompatible ones error
        // as duplicate_definition instead of being silently mangled).
        const localImportedNames = new Set<string>();
        for (const imp of mod.imports) {
            if (internalModules.has(imp.module)) {
                for (const impName of imp.names) {
                    localImportedNames.add(impName);
                }
            }
        }

        for (const def of mod.definitions) {
            if (def.kind === "record" || def.kind === "enum" || def.kind === "type") {
                typeDefByName.set(def.name, def);
                const fullKey = `${def.kind}:${def.name}::${canonicalDefKey(def)}`;
                const isSharedIdentical = (typeDefCanonModules.get(fullKey)?.size ?? 0) > 1;
                if (imported?.has(def.name) || localImportedNames.has(def.name) || isSharedIdentical) {
                    pub.add(def.name);
                }
            } else if (def.kind === "fn") {
                if (def.export === true || def.name === "main" || imported?.has(def.name)) {
                    pub.add(def.name);
                }
            } else {
                // const, tool
                if (imported?.has(def.name)) {
                    pub.add(def.name);
                }
            }
        }

        // Types referenced in signatures of public value defs and external host imports
        // (transitively) are also public so external ABI types stay unmangled.
        const publicTypeQueue: string[] = [];
        const enqueueTypes = (names: Set<string>) => {
            for (const n of names) publicTypeQueue.push(n);
        };

        for (const imp of mod.imports) {
            if (!internalModules.has(imp.module) && imp.types) {
                const refs = new Set<string>();
                for (const t of Object.values(imp.types)) {
                    collectTypeNamesInTypeExpr(t, refs);
                }
                enqueueTypes(refs);
            }
        }

        for (const def of mod.definitions) {
            if (!pub.has(def.name)) continue;
            const refs = new Set<string>();
            if (def.kind === "fn" || def.kind === "tool") {
                for (const p of def.params) {
                    if (p.type) collectTypeNamesInTypeExpr(p.type, refs);
                }
                if (def.returnType) collectTypeNamesInTypeExpr(def.returnType, refs);
            } else if (def.kind === "const") {
                collectTypeNamesInTypeExpr(def.type, refs);
            } else if (def.kind === "record" || def.kind === "enum" || def.kind === "type") {
                collectTypeNamesInTypeDef(def, refs);
            }
            enqueueTypes(refs);
        }

        while (publicTypeQueue.length > 0) {
            const tName = publicTypeQueue.pop()!;
            if (pub.has(tName)) continue;
            const td = typeDefByName.get(tName);
            if (!td) continue;
            pub.add(tName);
            const nested = new Set<string>();
            collectTypeNamesInTypeDef(td, nested);
            enqueueTypes(nested);
        }

        // Standalone type definitions not referenced by any fn/const/tool in the module
        // (e.g. a types-only module) are public type exports, so incompatible duplicates still error.
        const usedInValueDefs = new Set<string>();
        for (const def of mod.definitions) {
            if (def.kind === "fn") {
                for (const p of def.params) {
                    if (p.type) collectTypeNamesInTypeExpr(p.type, usedInValueDefs);
                }
                if (def.returnType) collectTypeNamesInTypeExpr(def.returnType, usedInValueDefs);
                for (const c of def.contracts) {
                    if (c.condition) collectTypeNamesInExpr(c.condition, usedInValueDefs);
                }
                for (const e of def.body) collectTypeNamesInExpr(e, usedInValueDefs);
            } else if (def.kind === "const") {
                collectTypeNamesInTypeExpr(def.type, usedInValueDefs);
                collectTypeNamesInExpr(def.value, usedInValueDefs);
            } else if (def.kind === "tool") {
                for (const p of def.params) {
                    if (p.type) collectTypeNamesInTypeExpr(p.type, usedInValueDefs);
                }
                collectTypeNamesInTypeExpr(def.returnType, usedInValueDefs);
            }
        }
        // Propagate internal usage transitively across type defs
        const internalQueue = [...usedInValueDefs];
        while (internalQueue.length > 0) {
            const tName = internalQueue.pop()!;
            const td = typeDefByName.get(tName);
            if (!td) continue;
            const nested = new Set<string>();
            collectTypeNamesInTypeDef(td, nested);
            for (const n of nested) {
                if (!usedInValueDefs.has(n)) {
                    usedInValueDefs.add(n);
                    internalQueue.push(n);
                }
            }
        }
        for (const tName of typeDefByName.keys()) {
            if (!usedInValueDefs.has(tName)) {
                pub.add(tName);
            }
        }

        publicByMod.set(mod.name, pub);
    }

    return publicByMod;
}

/**
 * Merge multiple modules into a single virtual module.
 * - Concatenates definitions in topological order, preserving `export: true` flags
 * - Scopes colliding module-private definitions with deterministic mangled names
 *   (`__m_<mod>__<name>`) and rewrites all internal references (respecting shadowing)
 * - Deduplicates structurally identical shared `record` / `enum` / `type` definitions
 * - Disambiguates colliding cross-module node IDs (e.g. from independent compact expansion)
 * - Removes cross-module imports (they become internal references)
 * - Preserves external imports (deduped by module+name) and merges capabilities
 */
function mergeModules(
    modules: EdictModule[],
    internalModules: Set<string>,
    order: string[],
    moduleName: string = "merged",
): { mergedModule: EdictModule; errors: StructuredError[] } {
    const moduleByName = new Map<string, EdictModule>();
    for (const mod of modules) {
        moduleByName.set(mod.name, mod);
    }

    // Classify public/shared vs module-private symbols and find cross-module name collisions
    const publicByMod = classifyPublicSymbols(modules, internalModules);
    const symbolModuleOccurrences = new Map<string, Set<string>>();
    const allExistingNames = new Set<string>();

    for (const mod of modules) {
        for (const def of mod.definitions) {
            allExistingNames.add(def.name);
            let occ = symbolModuleOccurrences.get(def.name);
            if (!occ) {
                occ = new Set();
                symbolModuleOccurrences.set(def.name, occ);
            }
            occ.add(mod.name);
        }
        for (const imp of mod.imports) {
            if (!internalModules.has(imp.module)) {
                for (const impName of imp.names) {
                    allExistingNames.add(impName);
                    let occ = symbolModuleOccurrences.get(impName);
                    if (!occ) {
                        occ = new Set();
                        symbolModuleOccurrences.set(impName, occ);
                    }
                    occ.add(mod.name);
                }
            }
        }
    }

    const mergeErrors: StructuredError[] = [];
    const allDefinitions: Definition[] = [];
    const seenTypeDefs = new Map<string, string>(); // "kind:name" -> canonical structural key
    const seenIds = new Set<string>(["mod-merged-001"]);
    const externalImportKey = (mod: string, name: string) => `${mod}::${name}`;
    const seenExternalImports = new Map<string, { typeKey: string | null; nodeId: string }>();
    const mergedExternalImports = new Map<string, Import>();
    const mergedCapabilities = new Set<string>();
    const emptyShadowed: ReadonlySet<string> = new Set();

    // Process modules in topological order
    for (const name of order) {
        const mod = moduleByName.get(name)!;
        const modAddedIds = new Set<string>();

        if (mod.capabilities) {
            for (const cap of mod.capabilities) {
                mergedCapabilities.add(cap);
            }
        }

        // Compute deterministic mangled names for colliding module-private symbols in this module
        const modPublic = publicByMod.get(name) ?? new Set<string>();
        const valueRenames = new Map<string, string>();
        const typeRenames = new Map<string, string>();
        const safeMod = sanitizeModuleName(name);

        for (const def of mod.definitions) {
            if (modPublic.has(def.name)) continue;
            if ((symbolModuleOccurrences.get(def.name)?.size ?? 0) <= 1) continue;

            let mangled = `__m_${safeMod}__${def.name}`;
            let suffix = 2;
            while (allExistingNames.has(mangled)) {
                mangled = `__m_${safeMod}__${def.name}_${suffix++}`;
            }
            allExistingNames.add(mangled);
            if (def.kind === "record" || def.kind === "enum" || def.kind === "type") {
                typeRenames.set(def.name, mangled);
            } else {
                valueRenames.set(def.name, mangled);
            }
        }

        const scopedDefs = rewriteDefinitions(mod.definitions, valueRenames, typeRenames);

        // Collect definitions (deduplicating structurally identical shared type/record/enum defs)
        for (const def of scopedDefs) {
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

        // Collect external imports (not referencing modules in this set),
        // deduplicating identical signatures and flagging signature conflicts.
        for (const imp of mod.imports) {
            if (!internalModules.has(imp.module)) {
                for (const importName of imp.names) {
                    const key = externalImportKey(imp.module, importName);
                    const rawType = imp.types?.[importName];
                    const rewrittenType = rawType
                        ? rewriteTypeExpr(rawType, valueRenames, typeRenames, emptyShadowed)
                        : undefined;
                    const typeKey = rewrittenType ? canonicalDefKey(rewrittenType) : null;

                    const prev = seenExternalImports.get(key);
                    if (prev) {
                        if (prev.typeKey !== typeKey) {
                            mergeErrors.push(duplicateDefinition(imp.id, importName, prev.nodeId));
                        }
                        continue;
                    }

                    seenExternalImports.set(key, { typeKey, nodeId: imp.id });
                    const disambiguatedType = rewrittenType
                        ? disambiguateCrossModuleIds(rewrittenType, name, seenIds, modAddedIds)
                        : undefined;

                    const existing = mergedExternalImports.get(imp.module);
                    if (existing) {
                        existing.names.push(importName);
                        if (disambiguatedType) {
                            existing.types = existing.types ?? {};
                            existing.types[importName] = disambiguatedType;
                        }
                    } else {
                        let impId = imp.id;
                        let suffix = 1;
                        while (seenIds.has(impId) || modAddedIds.has(impId)) {
                            impId = suffix === 1 ? `${name}__${imp.id}` : `${name}__${imp.id}_${suffix}`;
                            suffix++;
                        }
                        modAddedIds.add(impId);
                        const newImp: Import = {
                            kind: "import",
                            id: impId,
                            module: imp.module,
                            names: [importName],
                        };
                        if (disambiguatedType) {
                            newImp.types = { [importName]: disambiguatedType };
                        }
                        mergedExternalImports.set(imp.module, newImp);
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
        name: moduleName,
        schemaVersion: CURRENT_SCHEMA_VERSION,
        imports: [...mergedExternalImports.values()],
        definitions: allDefinitions,
    };

    if (mergedCapabilities.size > 0) {
        merged.capabilities = [...mergedCapabilities];
    }

    return { mergedModule: merged, errors: mergeErrors };
}

// =============================================================================
// Helpers
// =============================================================================

/**
 * True iff `imp` declares a `types` map with at least one imported name and
 * every name in `imp.names` has a `fn_type` signature, marking it as an
 * explicit external host import rather than an unresolved sibling module.
 */
function isTypedExternalHostImport(imp: Import): boolean {
    if (!imp.types || imp.names.length === 0) return false;
    return imp.names.every((name) => imp.types?.[name]?.kind === "fn_type");
}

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

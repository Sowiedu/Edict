// =============================================================================
// WASM Code Generator - compile(module) -> CompileResult
// =============================================================================
// Delegates 100% of Edict AST -> WASM compilation to the self-hosted Stage 2
// WebAssembly compiler (`dist/compiler.wasm`), attaching the versioned ABI
// manifest and optional WAT / debug metadata.

import type { EdictModule } from "../ast/nodes.js";
import type { TypeExpr } from "../ast/types.js";
import { wasmValidationError } from "../errors/structured-errors.js";
import {
    type CompileResult,
    type CompileSuccess,
    type CompileFailure,
    type CompileOptions,
} from "./types.js";
import { compileWithSelfHosted, type SelfHostedCompileOptions } from "./self-hosted-compiler.js";
import { buildAbiManifest } from "./ts-bridge.js";

// Re-export types for backwards compatibility
export type { CompileResult, CompileSuccess, CompileFailure, CompileOptions };

function applyInferredLiteralTypes(
    node: unknown,
    inferred: ReadonlyMap<string, TypeExpr>,
): unknown {
    if (Array.isArray(node)) {
        let changed = false;
        const next = node.map((item) => {
            const updated = applyInferredLiteralTypes(item, inferred);
            if (updated !== item) changed = true;
            return updated;
        });
        return changed ? next : node;
    }
    if (!node || typeof node !== "object") return node;
    const rec = node as Record<string, unknown>;
    if (rec.kind === "literal" && rec.type === undefined && typeof rec.id === "string") {
        const coerced = inferred.get(rec.id);
        if (coerced) return { ...rec, type: coerced };
    }
    let changed = false;
    let clone: Record<string, unknown> | null = null;
    for (const key of Object.keys(rec)) {
        const val = rec[key];
        const updated = applyInferredLiteralTypes(val, inferred);
        if (updated !== val) {
            if (!clone) clone = { ...rec };
            clone[key] = updated;
            changed = true;
        }
    }
    return changed ? clone : node;
}

// =============================================================================
// Compiler
// =============================================================================

/**
 * Compile a validated Edict module AST into WASM bytecode using the self-hosted
 * Stage 2 WebAssembly compiler (`dist/compiler.wasm`).
 *
 * Handles: Int/Float/Int64/Bool/String/Bytes literals, binary/unary ops,
 * function calls, if/else, let bindings, blocks, match expressions, records,
 * enums, tuples, lambdas, closures, debug instrumentation, and all builtins.
 *
 * @param module - A fully checked Edict module AST
 * @param options - Optional compilation settings (provenSafeNodes, maxMemoryPages, emitWat, debugMode)
 * @returns `{ ok: true, wasm, abiManifest }` on success, or `{ ok: false, errors }` on failure
 */
export function compile(module: EdictModule, options?: CompileOptions): CompileResult {
    const inferred = options?.typeInfo?.inferredLiteralTypes;
    const preparedModule =
        inferred && inferred.size > 0
            ? (applyInferredLiteralTypes(module, inferred) as EdictModule)
            : module;

    const shOpts: SelfHostedCompileOptions | undefined =
        options?.provenSafeNodes?.size
        || options?.maxMemoryPages !== undefined
        || options?.emitWat
        || options?.debugMode
            ? {
                ...(options.provenSafeNodes?.size ? { provenSafeNodes: options.provenSafeNodes } : {}),
                ...(options.maxMemoryPages !== undefined ? { maxMemoryPages: options.maxMemoryPages } : {}),
                ...(options.emitWat ? { emitWat: true } : {}),
                ...(options.debugMode ? { debugMode: true } : {}),
            }
            : undefined;

    const sh = compileWithSelfHosted(preparedModule, shOpts);
    if (!sh) {
        return {
            ok: false,
            errors: [
                wasmValidationError(
                    "Self-hosted Stage 2 compiler binary (dist/compiler.wasm) is not loaded; run `npm run build:compiler` or call `setCompilerWasmBytes(bytes)` before `compile()`.",
                ),
            ],
        };
    }

    if (!sh.ok) {
        return sh;
    }

    return {
        ...sh,
        abiManifest: buildAbiManifest(module),
    };
}

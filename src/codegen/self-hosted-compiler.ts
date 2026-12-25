// =============================================================================
// Self-Hosted Compiler Driver — runs Stage 2 WASM (dist/compiler.wasm) in-process
// =============================================================================
// Synchronous, zero-disk, zero-JSON.parse bridge into the fixed-point Stage 2
// Edict compiler binary (`dist/compiler.wasm`).
//
// Browser / QuickJS safe: if `node:fs` or `WebAssembly` is unavailable or
// `dist/compiler.wasm` has not been built yet, returns `null` so `compile()`
// transparently falls back to the TypeScript encoder.

import { readFileSync } from "node:fs";
import type { EdictModule } from "../ast/nodes.js";
import type { CompileResult } from "./types.js";
import type { StructuredError } from "../errors/structured-errors.js";
import type { EdictHostAdapter } from "./host-adapter.js";
import type { RuntimeState } from "../builtins/host-helpers.js";
import { createHostImports } from "../builtins/registry.js";
import { PRELOADED_AST_SENTINEL } from "../builtins/domains/json.js";
import { expandCompact } from "../compact/expand.js";

/* eslint-disable @typescript-eslint/no-namespace */
declare namespace WebAssembly {
    interface Memory {
        readonly buffer: ArrayBuffer;
        grow(delta: number): number;
    }
    interface Exports {
        [key: string]: unknown;
        memory?: Memory;
    }
    interface Module {}
    interface Instance {
        readonly exports: Exports;
    }
}
declare const WebAssembly: {
    Module: new (bytes: Uint8Array) => WebAssembly.Module;
    Instance: new (mod: WebAssembly.Module, imports?: Record<string, Record<string, unknown>>) => WebAssembly.Instance;
};

let cachedModule: WebAssembly.Module | null | undefined = undefined;

const MEMORY_COMPILER_ADAPTER = {
    readFile: () => ({ ok: true as const, data: PRELOADED_AST_SENTINEL }),
} as unknown as EdictHostAdapter;

function loadCompilerModule(): WebAssembly.Module | null {
    if (cachedModule !== undefined) return cachedModule;
    if (typeof WebAssembly === "undefined" || typeof readFileSync !== "function") {
        cachedModule = null;
        return null;
    }
    try {
        // Resolve dist/compiler.wasm via standard URL relative to this module
        // (works in both src/ via tsx and dist/, with zero node:url / node:path imports).
        const base = typeof import.meta !== "undefined" && import.meta.url ? import.meta.url : null;
        if (!base || !base.startsWith("file:")) {
            cachedModule = null;
            return null;
        }
        const candidates = [
            new URL("../compiler.wasm", base),
            new URL("../../dist/compiler.wasm", base),
        ];
        for (const u of candidates) {
            try {
                const bytes = readFileSync(u);
                if (bytes instanceof Uint8Array && bytes.byteLength >= 8) {
                    cachedModule = new WebAssembly.Module(bytes);
                    return cachedModule;
                }
            } catch {
                // try next candidate
            }
        }
        cachedModule = null;
        return null;
    } catch {
        cachedModule = null;
        return null;
    }
}

/**
 * Returns true if the prebuilt Stage 2 self-hosted compiler WASM binary is
 * available in this runtime environment.
 */
export function isSelfHostedCompilerAvailable(): boolean {
    return loadCompilerModule() !== null;
}

function runSelfHostedExport(
    ast: EdictModule | EdictModule[],
    exportName: "compile_checked" | "main",
): CompileResult | null {
    const mod = loadCompilerModule();
    if (!mod) return null;

    // Expand compact ASTs and assign missing node IDs so Stage 2 natively supports
    // compact and auto-ID ASTs identically to check().
    const normalizedAst = Array.isArray(ast)
        ? ast.map(m => expandCompact(m))
        : expandCompact(ast);

    const state: RuntimeState = {
        outputParts: [],
        instance: null,
        preloadedAst: normalizedAst,
        rawBytesOut: true,
    };

    const imports = createHostImports(state, MEMORY_COMPILER_ADAPTER);
    const instance = new WebAssembly.Instance(mod, imports);
    state.instance = instance;

    const fn = (instance.exports[exportName] ?? instance.exports.main) as () => number;
    const rc = fn();
    if (rc === 0 && state.outputBytes) {
        return {
            ok: true,
            wasm: state.outputBytes,
        };
    }

    const rawOut = state.outputParts.join("");
    try {
        const parsed = JSON.parse(rawOut);
        const errors: StructuredError[] = Array.isArray(parsed) ? parsed : [parsed];
        return { ok: false, errors };
    } catch {
        return {
            ok: false,
            errors: [{
                error: "wasm_validation_error",
                message: rawOut || `Self-hosted compiler failed with exit code ${rc}`,
            }],
        };
    }
}

/**
 * Compile a checked Edict module (or multi-module array) using the self-hosted
 * Stage 2 WASM compiler synchronously in-process with zero disk I/O (Phase 5 codegen).
 *
 * Returns `null` if the self-hosted compiler binary is not available in the
 * current environment (e.g., browser or QuickJS sandbox).
 */
export function compileWithSelfHosted(
    ast: EdictModule | EdictModule[],
): CompileResult | null {
    return runSelfHostedExport(ast, "compile_checked");
}

/**
 * Run the full self-hosted compiler pipeline (Phases 1–5: full validation,
 * name resolution, type checking, effect checking, contract checking, and WASM
 * codegen) synchronously in-process using `dist/compiler.wasm`.
 */
export function checkAndCompileWithSelfHosted(
    ast: EdictModule | EdictModule[],
): CompileResult | null {
    return runSelfHostedExport(ast, "main");
}

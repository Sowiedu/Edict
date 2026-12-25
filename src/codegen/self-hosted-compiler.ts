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
import type {
    ContractVerificationUnsupportedError,
    StructuredError,
} from "../errors/structured-errors.js";
import type { EdictHostAdapter } from "./host-adapter.js";
import type { RuntimeState } from "../builtins/host-helpers.js";
import { createHostImports } from "../builtins/registry.js";
import { isBuiltin } from "../builtins/builtin-meta.js";
import { PRELOADED_AST_SENTINEL } from "../builtins/domains/json.js";
import { expandCompact } from "../compact/expand.js";
import { contractVerifySync } from "../contracts/verify.js";
import { createSoundBuiltinSolver } from "../contracts/solver/sound-solver.js";
import { verifyTermination } from "../contracts/termination.js";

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

function normalizeAst(ast: EdictModule | EdictModule[]): unknown {
    // Expand compact ASTs and assign missing node IDs so Stage 2 natively supports
    // compact and auto-ID ASTs identically to check().
    return Array.isArray(ast)
        ? ast.map(m => expandCompact(m))
        : expandCompact(ast);
}

function runSelfHostedExportNormalized(
    mod: WebAssembly.Module,
    normalizedAst: unknown,
    exportName: "compile_checked" | "main",
): CompileResult {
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
 * current environment (e.g., browser or QuickJS sandbox), or if the prebuilt
 * Stage 2 binary predates a newly registered builtin so `compile()` can fall
 * back cleanly to the TypeScript encoder.
 */
export function compileWithSelfHosted(
    ast: EdictModule | EdictModule[],
): CompileResult | null {
    const mod = loadCompilerModule();
    if (!mod) return null;

    const normalizedAst = normalizeAst(ast);
    const res = runSelfHostedExportNormalized(mod, normalizedAst, "compile_checked");
    if (
        !res.ok &&
        res.errors.some(e => e.error === "undefined_reference" && isBuiltin(e.name))
    ) {
        return null;
    }
    return res;
}

/**
 * Run the full self-hosted compiler pipeline (Phases 1-5: full validation,
 * name resolution, type checking, effect checking, contract checking, and WASM
 * codegen) synchronously in-process using `dist/compiler.wasm`.
 *
 * When Stage 2 Passes 0-3 + concrete sampling pass on a single contracted module
 * and fail closed with `contract_verification_unsupported`, runs the 100% sound
 * synchronous Tier 1 SMT verifier (`contractVerifySync` + `verifyTermination`):
 * - 0 errors -> compiles via Stage 2 `compile_checked` and returns `{ ok: true, wasm }`.
 * - Definite violations (`contract_failure` / `precondition_not_met` / `termination_not_proven`) -> returns `{ ok: false, errors }`.
 * - Unknown / timeout / undecidable in Tier 1 (needs full Z3) -> fails closed with `contract_verification_unsupported`.
 */
export function checkAndCompileWithSelfHosted(
    ast: EdictModule | EdictModule[],
): CompileResult | null {
    const mod = loadCompilerModule();
    if (!mod) return null;

    const normalizedAst = normalizeAst(ast);
    const stage2Res = runSelfHostedExportNormalized(mod, normalizedAst, "main");

    if (stage2Res.ok) {
        if (!Array.isArray(normalizedAst)) {
            const singleMod = normalizedAst as EdictModule;
            const hasTotalFn = singleMod.definitions.some(d => d.kind === "fn" && d.total === true);
            if (hasTotalFn) {
                const termRes = verifyTermination(singleMod);
                if (termRes.errors.length > 0) {
                    return { ok: false, errors: termRes.errors };
                }
            }
        }
        return stage2Res;
    }

    if (
        !Array.isArray(normalizedAst) &&
        stage2Res.errors[0]?.error === "contract_verification_unsupported"
    ) {
        const singleMod = normalizedAst as EdictModule;
        const contractRes = contractVerifySync(singleMod, createSoundBuiltinSolver());
        const termRes = verifyTermination(singleMod);
        const allErrors: StructuredError[] = [...contractRes.errors, ...termRes.errors];

        if (allErrors.length === 0) {
            return runSelfHostedExportNormalized(mod, singleMod, "compile_checked");
        }

        const definiteErrors = allErrors.filter(
            e =>
                e.error !== "verification_timeout" &&
                e.error !== "undecidable_predicate" &&
                e.error !== "contract_verification_unsupported",
        );
        if (definiteErrors.length > 0) {
            return { ok: false, errors: definiteErrors };
        }

        const first = allErrors[0]!;
        const fallback = stage2Res.errors[0] as unknown as Record<string, unknown>;
        const nodeId =
            "nodeId" in first && typeof first.nodeId === "string"
                ? first.nodeId
                : typeof fallback.nodeId === "string"
                    ? fallback.nodeId
                    : singleMod.id;
        const contractId =
            "contractId" in first && typeof first.contractId === "string"
                ? first.contractId
                : "";
        const functionName =
            "functionName" in first && typeof first.functionName === "string"
                ? first.functionName
                : typeof fallback.functionName === "string"
                    ? fallback.functionName
                    : "";
        const reason =
            first.error === "undecidable_predicate"
                ? first.unsupportedNodeKind
                : first.error === "contract_verification_unsupported"
                    ? first.reason
                    : "tier1_smt_unknown";

        const unsupportedErr: ContractVerificationUnsupportedError & { message: string } = {
            error: "contract_verification_unsupported",
            nodeId,
            contractId,
            functionName,
            reason,
            message:
                "Tier 1 SMT could not prove symbolic contracts; run check() + compile() or check() + compileWithSelfHosted() for full Z3 verification",
        };
        return { ok: false, errors: [unsupportedErr] };
    }

    return stage2Res;
}

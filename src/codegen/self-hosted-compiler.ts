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
import type { CompileResult, DebugMetadata } from "./types.js";
import type {
    ContractVerificationUnsupportedError,
    StructuredError,
} from "../errors/structured-errors.js";
import type { EdictHostAdapter } from "./host-adapter.js";
import type { RuntimeState } from "../builtins/host-helpers.js";
import { createHostImports } from "../builtins/registry.js";
import { isBuiltin } from "../builtins/builtin-meta.js";
import { expandCompact } from "../compact/expand.js";
import { migrateToLatest } from "../migration/migrate.js";
import { validateNormalized } from "../validator/validate.js";
import { contractVerifySync } from "../contracts/verify.js";
import { createSoundBuiltinSolver } from "../contracts/solver/sound-solver.js";
import { verifyTermination } from "../contracts/termination.js";
import { analyzeProvenSafeChecks, collectProvenSafeNodes } from "../contracts/proven-safe.js";
import { disassembleWasmToWat } from "./wasm-disassembler.js";

/** Options for compiling with the self-hosted Stage 2 WASM compiler. */
export interface SelfHostedCompileOptions {
    /**
     * AST node IDs statically proven safe by `analyzeProvenSafeChecks`
     * (e.g., in-bounds `array_get` and `bytes_*_at` calls).
     */
    provenSafeNodes?: ReadonlySet<string>;
    /** Maximum WASM memory pages (64KB each, valid range 1..65536). Default: 4096 (= 256 MiB). */
    maxMemoryPages?: number;
    /** Emit disassembled WAT text alongside the unmodified WASM binary. Default: false. */
    emitWat?: boolean;
    /** Instrument user functions with debug trace imports (`debug.__trace_enter` / `debug.__trace_exit`) and attach `debugMetadata`. Default: false. */
    debugMode?: boolean;
}

/** Default maximum WASM memory pages (4096 pages = 256 MiB, grown lazily from 1 page). */
export const DEFAULT_MAX_MEMORY_PAGES = 4096;

/**
 * Normalize and clamp `maxMemoryPages` to the valid WASM32 range `[1, 65536]`,
 * defaulting to `4096` (256 MiB) when omitted or invalid (`NaN`, non-finite, or `< 1`).
 *
 * @param maxMemoryPages - Requested maximum WASM memory pages
 * @returns Validated maximum page count in `1..65536`
 */
export function normalizeMaxMemoryPages(maxMemoryPages?: number): number {
    if (maxMemoryPages === undefined || !Number.isFinite(maxMemoryPages)) {
        return DEFAULT_MAX_MEMORY_PAGES;
    }
    const pages = Math.trunc(maxMemoryPages);
    if (pages < 1) return DEFAULT_MAX_MEMORY_PAGES;
    if (pages > 65536) return 65536;
    return pages;
}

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
 * Preload the Stage 2 self-hosted compiler from raw WASM bytes (e.g., an
 * embedded browser bundle) without touching `node:fs`.
 *
 * @param bytes - Valid WebAssembly binary bytes for `compiler.wasm`
 */
export function setCompilerWasmBytes(bytes: Uint8Array): void {
    cachedModule = new WebAssembly.Module(bytes);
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

function attachCompilerMetadata(
    ast: unknown,
    provenSafeNodes?: ReadonlySet<string>,
    maxMemoryPages?: number,
    debugMode?: boolean,
): unknown {
    const extras: Record<string, unknown> = {
        __maxMemoryPages: normalizeMaxMemoryPages(maxMemoryPages),
    };
    if (provenSafeNodes && provenSafeNodes.size > 0) {
        const provenSafeMap: Record<string, 1> = {};
        for (const nodeId of provenSafeNodes) {
            provenSafeMap[nodeId] = 1;
        }
        extras.__provenSafe = provenSafeMap;
    }
    if (debugMode) {
        extras.__debugMode = 1;
    }

    if (Array.isArray(ast)) {
        return ast.map((m, idx) =>
            idx === 0 && m && typeof m === "object"
                ? { ...(m as Record<string, unknown>), ...extras }
                : m,
        );
    }
    if (ast && typeof ast === "object") {
        return { ...(ast as Record<string, unknown>), ...extras };
    }
    return ast;
}

function computeProvenSafeNodes(normalizedAst: unknown): Set<string> {
    const proven = new Set<string>();
    const collectFromModule = (item: unknown): void => {
        if (!item || typeof item !== "object") return;
        const mod = item as EdictModule;
        if (!Array.isArray(mod.definitions)) return;
        for (const id of collectProvenSafeNodes(analyzeProvenSafeChecks(mod))) {
            proven.add(id);
        }
    };
    if (Array.isArray(normalizedAst)) {
        for (const item of normalizedAst) collectFromModule(item);
    } else {
        collectFromModule(normalizedAst);
    }
    return proven;
}

function buildDebugMetadata(ast: unknown): DebugMetadata {
    const fnMap: Record<string, string> = {};
    const collectFromModule = (item: unknown): void => {
        if (!item || typeof item !== "object") return;
        const mod = item as { definitions?: unknown[]; d?: unknown[] };
        const defs = Array.isArray(mod.definitions)
            ? mod.definitions
            : Array.isArray(mod.d)
                ? mod.d
                : [];
        for (const def of defs) {
            if (!def || typeof def !== "object") continue;
            const d = def as {
                kind?: unknown;
                k?: unknown;
                name?: unknown;
                n?: unknown;
                id?: unknown;
                i?: unknown;
            };
            const kind = d.kind ?? d.k;
            if (kind === "fn") {
                const name = typeof d.name === "string"
                    ? d.name
                    : typeof d.n === "string"
                        ? d.n
                        : undefined;
                const id = typeof d.id === "string"
                    ? d.id
                    : typeof d.i === "string"
                        ? d.i
                        : "";
                if (name) {
                    fnMap[name] = id;
                }
            }
        }
    };
    if (Array.isArray(ast)) {
        for (const item of ast) collectFromModule(item);
    } else {
        collectFromModule(ast);
    }
    return { fnMap };
}

function runSelfHostedExportNormalized(
    mod: WebAssembly.Module,
    normalizedAst: unknown,
    exportName: "compile_checked" | "main",
    provenSafeNodes?: ReadonlySet<string>,
    maxMemoryPages?: number,
    debugMode?: boolean,
): CompileResult {
    const serializedAst = JSON.stringify(
        attachCompilerMetadata(normalizedAst, provenSafeNodes, maxMemoryPages, debugMode),
    );
    const state: RuntimeState = {
        outputParts: [],
        instance: null,
        rawBytesOut: true,
    };

    const adapter = {
        readFile: () => ({ ok: true as const, data: serializedAst }),
    } as unknown as EdictHostAdapter;
    const imports = createHostImports(state, adapter);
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

function attachPostCompileOutputs(
    res: CompileResult,
    ast: unknown,
    options?: SelfHostedCompileOptions,
): CompileResult {
    if (!res.ok) return res;
    const withWat = options?.emitWat ? { ...res, wat: disassembleWasmToWat(res.wasm) } : res;
    if (!options?.debugMode) return withWat;
    return {
        ...withWat,
        debugMetadata: buildDebugMetadata(ast),
    };
}

/**
 * Compile a checked Edict module (or multi-module array) using the self-hosted
 * Stage 2 WASM compiler synchronously in-process with zero disk I/O (Phase 5 codegen).
 *
 * Returns `null` if the self-hosted compiler binary is not available in the
 * current environment (e.g., browser or QuickJS sandbox), or if the prebuilt
 * Stage 2 binary predates a newly registered builtin so `compile()` can fall
 * back cleanly to the TypeScript encoder.
 *
 * @param ast - Validated Edict module AST or multi-module array
 * @param options - Optional compilation settings (e.g., `provenSafeNodes`, `maxMemoryPages`, `emitWat`, `debugMode`)
 * @returns Compilation result or `null` if Stage 2 is unavailable
 */
export function compileWithSelfHosted(
    ast: EdictModule | EdictModule[],
    options?: SelfHostedCompileOptions,
): CompileResult | null {
    const mod = loadCompilerModule();
    if (!mod) return null;

    // Stage 2 natively handles compact AST expansion, auto-ID assignment,
    // schemaVersion migration, and static regex NFA precompilation in WASM.
    const res = runSelfHostedExportNormalized(
        mod,
        ast,
        "compile_checked",
        options?.provenSafeNodes,
        options?.maxMemoryPages,
        options?.debugMode,
    );
    if (
        !res.ok &&
        res.errors.some(e => e.error === "undefined_reference" && isBuiltin(e.name))
    ) {
        return null;
    }
    return attachPostCompileOutputs(res, ast, options);
}

/**
 * Run the full self-hosted compiler pipeline (Phases 1-5: full validation,
 * name resolution, type checking, effect checking, contract checking, and WASM
 * codegen) synchronously in-process using `dist/compiler.wasm`.
 *
 * Automatically runs `analyzeProvenSafeChecks` on validated modules (unless
 * `options.provenSafeNodes` is supplied) and attaches proven-safe node IDs for
 * Stage 2 unchecked inlining.
 *
 * When Stage 2 Passes 0-3 + concrete sampling pass on a single contracted module
 * and fail closed with `contract_verification_unsupported`, runs the 100% sound
 * synchronous Tier 1 SMT verifier (`contractVerifySync` + `verifyTermination`):
 * - 0 errors -> compiles via Stage 2 `compile_checked` and returns `{ ok: true, wasm }`.
 * - Definite violations (`contract_failure` / `precondition_not_met` / `termination_not_proven`) -> returns `{ ok: false, errors }`.
 * - Unknown / timeout / undecidable in Tier 1 (needs full Z3) -> fails closed with `contract_verification_unsupported`.
 *
 * @param ast - Edict module AST or multi-module array (full or compact)
 * @param options - Optional compilation settings (e.g., precomputed `provenSafeNodes`)
 * @returns Compilation result or `null` if Stage 2 is unavailable
 */
export function checkAndCompileWithSelfHosted(
    ast: EdictModule | EdictModule[],
    options?: SelfHostedCompileOptions,
): CompileResult | null {
    const mod = loadCompilerModule();
    if (!mod) return null;

    const expandedAst = normalizeAst(ast);

    // Validate structural integrity before Stage 2 / Tier 1 SMT / termination checking
    // so malformed compact or full ASTs return structured validation errors cleanly
    // instead of throwing uncaught TypeErrors on missing fields.
    let normalizedAst: unknown;
    if (Array.isArray(expandedAst)) {
        const migratedList: unknown[] = [];
        const valErrors: StructuredError[] = [];
        for (const item of expandedAst) {
            const mig = migrateToLatest(item);
            if (!mig.ok) {
                valErrors.push(...mig.errors);
                continue;
            }
            const val = validateNormalized(mig.ast);
            if (!val.ok) {
                valErrors.push(...val.errors);
            } else {
                migratedList.push(mig.ast);
            }
        }
        if (valErrors.length > 0) {
            return { ok: false, errors: valErrors };
        }
        normalizedAst = migratedList;
    } else {
        const mig = migrateToLatest(expandedAst);
        if (!mig.ok) {
            return { ok: false, errors: mig.errors };
        }
        const val = validateNormalized(mig.ast);
        if (!val.ok) {
            return { ok: false, errors: val.errors };
        }
        normalizedAst = mig.ast;
    }

    const provenSafeNodes = options?.provenSafeNodes ?? computeProvenSafeNodes(normalizedAst);
    const stage2Res = runSelfHostedExportNormalized(
        mod,
        normalizedAst,
        "main",
        provenSafeNodes,
        options?.maxMemoryPages,
        options?.debugMode,
    );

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
        return attachPostCompileOutputs(stage2Res, normalizedAst, options);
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
            return attachPostCompileOutputs(
                runSelfHostedExportNormalized(
                    mod,
                    singleMod,
                    "compile_checked",
                    provenSafeNodes,
                    options?.maxMemoryPages,
                    options?.debugMode,
                ),
                singleMod,
                options,
            );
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

// =============================================================================
// Edict Contract Verifier
// =============================================================================
// Verifies pre/post contracts on functions using Z3 SMT solver.
// For each postcondition, checks: preconditions ∧ ¬postcondition.
//   - unsat → proven ✓
//   - sat   → counterexample → ContractFailureError
//   - unknown → VerificationTimeoutError
//
// Worker thread offloading (Phase 2):
// Cache lookup happens on the main thread. Uncached verifications are
// dispatched to a worker thread so the MCP server stays responsive.


import type { EdictModule, FunctionDef, Contract, Expression, EnumDef, RecordDef, Param, Pattern, TypeExpr } from "../ast/nodes.js";
import type { StructuredError } from "../errors/structured-errors.js";
import {
    contractFailure,
    contractVerificationUnsupported,
    verificationTimeout,
    undecidablePredicate,
    preconditionNotMet,
    analysisDiagnostic,
    type AnalysisDiagnostic,
    type AnalysisDiagnosticKind,
} from "../errors/structured-errors.js";
import { getZ3 } from "./z3-context.js";
import { createSoundBuiltinSolver } from "./solver/sound-solver.js";
import { walkExpression } from "../ast/walk.js";
import {
    applyLetBinding,
    assertRecordInvariants,
    createParamVariables,
    decomposeAssumedCondition,
    findEnumDef,
    findRecordDef,
    findUniqueEnumForVariant,
    isBoolSort,
    resolveArrayGetRecord,
    resolveArrayGetRecordType,
    resolveKnownLengthExpr,
    resolveParamType,
    translateArrayBodyLengthConstraints,
    translateBytesBodyLengthConstraints,
    translateExpr,
    translateExprList,
    translateRecordBodyConstraints,
    type LetBindingInput,
    type TranslationContext,
} from "./translate.js";
import { isDirectSelfRecursionProvenTotal } from "./termination.js";
import { translateSemanticAssertion } from "./translate-semantic.js";
import { computeVerificationHash } from "./hash.js";
import { CONTRACT_SOLVER_TIMEOUT_MS, type SolverContext, type SmtModel } from "./solver-context.js";
import { Worker } from "node:worker_threads";

const WORKER_TIMEOUT_MS = 30_000;

/**
 * Result of contract verification: errors (violations) + diagnostics (skipped checks).
 */
export interface ContractVerifyResult {
    errors: StructuredError[];
    diagnostics: AnalysisDiagnostic[];
    /** Cache hit/miss statistics for this verification run. */
    cacheStats?: { hits: number; misses: number };
}

/** Options for contractVerify. */
export interface ContractVerifyOptions {
    /**
     * When true (default), uncached verifications run in a worker thread
     * to keep the main event loop responsive. Set to false for tests
     * that need to avoid worker overhead or test verification logic directly.
     */
    useWorker?: boolean;
    /** Optional worker request timeout override in milliseconds (default: 30_000). */
    workerTimeoutMs?: number;
}

// ---------------------------------------------------------------------------
// Verification Cache
// ---------------------------------------------------------------------------

interface CachedResult {
    errors: StructuredError[];
    diagnostics: AnalysisDiagnostic[];
}

const verificationCache = new Map<string, CachedResult>();

/** Clear the verification cache. Used by tests for isolation. */
export function clearVerificationCache(): void {
    verificationCache.clear();
}

/**
 * Verify all pre/post contracts in the module using Z3 SMT solver.
 *
 * For each postcondition, checks: `preconditions ∧ ¬postcondition`.
 * Results: unsat → proven, sat → counterexample error, unknown → timeout error.
 * Caches proven results per-function. Uncached verifications run in a worker thread
 * by default to keep the MCP server responsive.
 *
 * @param module - A validated, resolved, type-checked, and effect-checked Edict module
 * @param options - Optional: `{ useWorker?: boolean }` — set `false` for tests
 * @returns `{ errors, diagnostics, cacheStats }` — contract violations, skipped-check diagnostics, and cache statistics
 */
export async function contractVerify(
    module: EdictModule,
    options: ContractVerifyOptions = {},
): Promise<ContractVerifyResult> {
    const useWorker = options.useWorker ?? true;
    // Build function defs map (once)
    const functionDefs = new Map<string, FunctionDef>();
    const allFunctions: FunctionDef[] = [];
    for (const def of module.definitions) {
        if (def.kind === "fn") {
            functionDefs.set(def.name, def);
            allFunctions.push(def);
        }
    }

    // Check if ANY function has contracts or call sites worth checking
    const fnsWithContracts = allFunctions.filter(fn => fn.contracts.length > 0);
    const hasPreconditions = fnsWithContracts.some(fn =>
        fn.contracts.some(c => c.kind === "pre"),
    );

    // No contracts at all → nothing to verify
    if (fnsWithContracts.length === 0 && !hasPreconditions) return { errors: [], diagnostics: [] };

    // Build dependency map: for each function, which callee FunctionDefs have preconditions?
    const calleeDepsWithPre = new Map<string, Map<string, FunctionDef>>();
    for (const fn of allFunctions) {
        const deps = new Map<string, FunctionDef>();
        collectCalleeDeps(fn.body, functionDefs, deps);
        if (deps.size > 0) calleeDepsWithPre.set(fn.name, deps);
    }

    let cacheHits = 0;
    let cacheMisses = 0;

    const errors: StructuredError[] = [];
    const diagnostics: AnalysisDiagnostic[] = [];

    // Collect per-function cache status
    type UncachedWork = { fn: FunctionDef; hash: string; phase: "post" | "callsite" };
    const uncachedWork: UncachedWork[] = [];

    // Include enum variant signatures, record field schemas, and record invariants in cache keys so
    // type/schema/invariant edits invalidate cached proofs
    const enumDefs = module.definitions.filter((d): d is EnumDef => d.kind === "enum");
    const recordDefs = module.definitions.filter((d): d is RecordDef => d.kind === "record");
    const recordDefsWithInv = recordDefs.filter(
        r => r.invariants !== undefined && r.invariants.length > 0,
    );
    const enumKeySuffix =
        (enumDefs.length > 0
            ? ":enums:" + enumDefs
                .map(e => `${e.name}(${e.variants.map(v => `${v.name}:${v.fields.length}`).join(",")})`)
                .sort()
                .join("|")
            : "") +
        (recordDefs.length > 0
            ? ":recs:" + recordDefs
                .map(r => `${r.name}(${r.fields.map(f => `${f.name}:${JSON.stringify(f.type)}:${JSON.stringify(f.defaultValue ?? null)}`).join(",")})`)
                .sort()
                .join("|")
            : "") +
        (recordDefsWithInv.length > 0
            ? ":recinvs:" + recordDefsWithInv
                .map(r => `${r.name}:${JSON.stringify(r.invariants)}`)
                .sort()
                .join("|")
            : "");

    // Phase 1: Check postcondition cache for functions with contracts
    for (const fn of fnsWithContracts) {
        const deps = calleeDepsWithPre.get(fn.name) ?? new Map();
        const hash = "post:" + computeVerificationHash(fn, deps) + enumKeySuffix;
        const cached = verificationCache.get(hash);
        if (cached) {
            cacheHits++;
            errors.push(...cached.errors);
            diagnostics.push(...cached.diagnostics);
        } else {
            cacheMisses++;
            uncachedWork.push({ fn, hash, phase: "post" });
        }
    }

    // Phase 2: Check callsite precondition cache for ALL functions
    if (hasPreconditions) {
        for (const fn of allFunctions) {
            const deps = calleeDepsWithPre.get(fn.name) ?? new Map();
            const hash = "cs:" + computeVerificationHash(fn, deps) + enumKeySuffix;
            const cached = verificationCache.get(hash);
            if (cached) {
                cacheHits++;
                errors.push(...cached.errors);
                diagnostics.push(...cached.diagnostics);
            } else {
                cacheMisses++;
                uncachedWork.push({ fn, hash, phase: "callsite" });
            }
        }
    }

    // If everything was cached, return immediately (no solver needed)
    if (uncachedWork.length === 0) {
        return { errors, diagnostics, cacheStats: { hits: cacheHits, misses: cacheMisses } };
    }

    // Tier 1: Try the synchronous 100%-sound built-in solver first (< 1ms, zero Z3 load).
    // Any work item that hits "unknown" (verification_timeout), undecidable Z3-only
    // constructs (quantifiers/arrays), or semantic assertions falls back to Tier 2 (Z3).
    const soundCtx = createSoundBuiltinSolver();
    const z3FallbackWork: UncachedWork[] = [];

    for (const work of uncachedWork) {
        const needsZ3Semantic = work.phase === "post" && work.fn.contracts.some(c => c.semantic !== undefined);
        if (needsZ3Semantic || fnUsesQuantifiers(work.fn, work.phase === "callsite" ? functionDefs : undefined)) {
            z3FallbackWork.push(work);
            continue;
        }

        const fastRes = work.phase === "post"
            ? verifyFunctionSync(soundCtx, work.fn, module)
            : verifyCallSitePreconditionsSync(soundCtx, work.fn, functionDefs, module);

        const needsZ3 = fastRes.errors.some(
            e => e.error === "verification_timeout" || e.error === "undecidable_predicate",
        );

        if (needsZ3) {
            z3FallbackWork.push(work);
        } else {
            // Tier 1 decided with 100% soundness (either proven UNSAT or verified SAT counterexample)
            errors.push(...fastRes.errors);
            diagnostics.push(...fastRes.diagnostics);
            if (fastRes.errors.length === 0) {
                verificationCache.set(work.hash, { errors: [], diagnostics: [...fastRes.diagnostics] });
            }
        }
    }

    // Tier 2: Run only remaining hard/Z3-only work in persistent warm Z3 worker (or direct)
    if (z3FallbackWork.length > 0) {
        let freshResults: VerifyFunctionResult;
        if (useWorker) {
            freshResults = await verifyInWorker(module, z3FallbackWork, options.workerTimeoutMs);
        } else {
            freshResults = await verifyDirect(module, z3FallbackWork);
        }

        errors.push(...freshResults.errors);
        diagnostics.push(...freshResults.diagnostics);

        // Never cache any work item when a worker-level failure/timeout occurred
        const hasWorkerError = freshResults.errors.some(
            e =>
                ("functionName" in e && e.functionName === "<worker>") ||
                ("nodeId" in e && e.nodeId === "worker"),
        );

        if (!hasWorkerError) {
            for (const work of z3FallbackWork) {
                const fnName = work.fn.name;
                const fnErrors = freshResults.errors.filter(e => {
                    if ("functionName" in e && e.functionName === fnName) return true;
                    if ("callerName" in e && e.callerName === fnName) return true;
                    return false;
                });
                const fnDiags = freshResults.diagnostics.filter(d =>
                    d.functionName === fnName,
                );
                if (fnErrors.length === 0) {
                    verificationCache.set(work.hash, { errors: [], diagnostics: [...fnDiags] });
                }
            }
        }
    }

    return { errors, diagnostics, cacheStats: { hits: cacheHits, misses: cacheMisses } };
}

/**
 * Run verifications directly on the current thread (no worker).
 * Used when useWorker is false, or as fallback.
 */
async function verifyDirect(
    module: EdictModule,
    uncachedWork: { fn: FunctionDef; hash: string; phase: "post" | "callsite" }[],
): Promise<VerifyFunctionResult> {
    const ctx = await getZ3();
    const errors: StructuredError[] = [];
    const diagnostics: AnalysisDiagnostic[] = [];

    // Build function defs map for callsite verification
    const functionDefs = new Map<string, FunctionDef>();
    for (const def of module.definitions) {
        if (def.kind === "fn") functionDefs.set(def.name, def);
    }

    for (const work of uncachedWork) {
        if (work.phase === "post") {
            const result = await verifyFunction(ctx, work.fn, module);
            errors.push(...result.errors);
            diagnostics.push(...result.diagnostics);
        } else {
            const result = await verifyCallSitePreconditions(ctx, work.fn, functionDefs, module);
            errors.push(...result.errors);
            diagnostics.push(...result.diagnostics);
        }
    }

    return { errors, diagnostics };
}

// ---------------------------------------------------------------------------
// Persistent Warm Z3 Worker Pool (Tier 2 Fallback)
// ---------------------------------------------------------------------------
// Instead of spawning a fresh Node Worker and re-initializing Z3 WASM (~150-600ms)
// on every cache miss, keep one lazy persistent Z3 worker alive (unref'd when idle
// so Node exits cleanly). Recreated automatically if a request times out or crashes.

interface PendingWorkerReq {
    worker: Worker;
    resolve: (result: VerifyFunctionResult) => void;
    timer: ReturnType<typeof setTimeout>;
}

let persistentWorker: Worker | null = null;
let nextWorkerReqId = 1;
const pendingWorkerReqs = new Map<number, PendingWorkerReq>();

function dropPersistentWorker(): void {
    const w = persistentWorker;
    persistentWorker = null;
    if (w) {
        w.terminate().catch(() => {});
    }
}

function getPersistentWorker(): Worker {
    if (persistentWorker) return persistentWorker;

    const verifyModuleUrl = import.meta.url;
    const isDevMode = verifyModuleUrl.endsWith(".ts");

    const workerScript = `
        import { workerData, parentPort } from "node:worker_threads";

        const url = workerData.verifyModuleUrl;
        if (url.endsWith(".ts")) {
            const { register } = await import("tsx/esm/api");
            register();
        }
        const mod = await import(url);

        parentPort.on("message", async (req) => {
            try {
                const result = await mod.contractVerifyWorkerEntry(req.module, req.workItems);
                parentPort.postMessage({ id: req.id, type: "result", data: result });
            } catch (e) {
                parentPort.postMessage({
                    id: req.id,
                    type: "error",
                    message: e instanceof Error ? e.message : String(e),
                });
            }
        });
    `;

    const worker = new Worker(workerScript, {
        eval: true,
        workerData: { verifyModuleUrl },
        ...(isDevMode ? { execArgv: ["--import", "tsx"] } : {}),
    });

    worker.on("message", (msg: { id?: number; type: string; data?: VerifyFunctionResult; message?: string }) => {
        if (msg.id === undefined) return;
        const req = pendingWorkerReqs.get(msg.id);
        if (!req || req.worker !== worker) return;
        pendingWorkerReqs.delete(msg.id);
        clearTimeout(req.timer);
        if (![...pendingWorkerReqs.values()].some(r => r.worker === worker)) {
            worker.unref();
        }
        if (msg.type === "result" && msg.data) {
            req.resolve(msg.data);
        } else {
            const reason = msg.message ? `worker_error: ${msg.message}` : "worker_error";
            req.resolve({
                errors: [contractVerificationUnsupported("worker", "worker", "<worker>", reason)],
                diagnostics: [],
            });
        }
    });

    const failAllPending = (reason: string) => {
        if (persistentWorker === worker) persistentWorker = null;
        for (const [id, req] of pendingWorkerReqs) {
            if (req.worker !== worker) continue;
            pendingWorkerReqs.delete(id);
            clearTimeout(req.timer);
            req.resolve({
                errors: [contractVerificationUnsupported("worker", "worker", "<worker>", reason)],
                diagnostics: [],
            });
        }
    };

    worker.on("error", (err: Error) => {
        failAllPending(`worker_error: ${err.message}`);
    });
    worker.on("exit", (code: number) => {
        failAllPending(`worker_exit:${code}`);
    });

    persistentWorker = worker;
    return worker;
}

/**
 * Run contract verification in the persistent warm Z3 worker thread.
 * Initializes Z3 once per process and reuses it across calls.
 */
async function verifyInWorker(
    module: EdictModule,
    uncachedWork: { fn: FunctionDef; hash: string; phase: "post" | "callsite" }[],
    workerTimeoutMs: number = WORKER_TIMEOUT_MS,
): Promise<VerifyFunctionResult> {
    const workItems = uncachedWork.map(w => ({
        fnName: w.fn.name,
        phase: w.phase,
    }));

    const worker = getPersistentWorker();
    worker.ref();
    const id = nextWorkerReqId++;

    return new Promise<VerifyFunctionResult>((resolve) => {
        const timer = setTimeout(() => {
            pendingWorkerReqs.delete(id);
            dropPersistentWorker();
            resolve({
                errors: [verificationTimeout("worker", "worker", "<worker>", workerTimeoutMs)],
                diagnostics: [],
            });
        }, workerTimeoutMs);

        pendingWorkerReqs.set(id, { worker, resolve, timer });
        try {
            worker.postMessage({ id, module, workItems });
        } catch (err) {
            pendingWorkerReqs.delete(id);
            clearTimeout(timer);
            if (![...pendingWorkerReqs.values()].some(r => r.worker === worker)) {
                worker.unref();
            }
            resolve({
                errors: [contractVerificationUnsupported(
                    "worker",
                    "worker",
                    "<worker>",
                    `worker_post_error: ${err instanceof Error ? err.message : String(err)}`,
                )],
                diagnostics: [],
            });
        }
    });
}

/**
 * Worker entry point — called from the inline worker script.
 * Receives the module and a list of work items specifying which
 * functions to verify and which phase (post or callsite).
 * Exported so the worker can import and call it.
 */
export async function contractVerifyWorkerEntry(
    module: EdictModule,
    workItems: { fnName: string; phase: "post" | "callsite" }[],
): Promise<VerifyFunctionResult> {
    const ctx = await getZ3();
    const errors: StructuredError[] = [];
    const diagnostics: AnalysisDiagnostic[] = [];

    // Build function defs map
    const functionDefs = new Map<string, FunctionDef>();
    for (const def of module.definitions) {
        if (def.kind === "fn") functionDefs.set(def.name, def);
    }

    for (const item of workItems) {
        const fn = functionDefs.get(item.fnName);
        if (!fn) continue;

        if (item.phase === "post") {
            const result = await verifyFunction(ctx, fn, module);
            errors.push(...result.errors);
            diagnostics.push(...result.diagnostics);
        } else {
            const result = await verifyCallSitePreconditions(ctx, fn, functionDefs, module);
            errors.push(...result.errors);
            diagnostics.push(...result.diagnostics);
        }
    }

    return { errors, diagnostics };
}

/**
 * Collect callee FunctionDefs that have preconditions, from an expression list.
 */
function collectCalleeDeps(
    exprs: Expression[],
    functionDefs: Map<string, FunctionDef>,
    out: Map<string, FunctionDef>,
): void {
    for (const expr of exprs) walkForDeps(expr, functionDefs, out);
}

function walkForDeps(
    expr: Expression,
    functionDefs: Map<string, FunctionDef>,
    out: Map<string, FunctionDef>,
): void {
    walkExpression(expr, {
        enter(node) {
            if (node.kind === "call" && node.fn.kind === "ident") {
                const callee = functionDefs.get(node.fn.name);
                if (callee && callee.contracts.some(c => c.kind === "pre") && !out.has(node.fn.name)) {
                    out.set(node.fn.name, callee);
                }
            }
        }
    });
}

// ---------------------------------------------------------------------------
// Per-function verification (shared helpers + async/sync implementations)
// ---------------------------------------------------------------------------

interface VerifyFunctionResult {
    errors: StructuredError[];
    diagnostics: AnalysisDiagnostic[];
}

interface PreparedFunctionVerification {
    tctx: TranslationContext;
    postconds: Contract[];
    translatedPres: any[];
    resultBinding: any | null;
    recordResultConstraints: any[];
    cachedBodyExpr: any | null;
    bodyBlockedByUnsupported: boolean;
    bodyUnsupportedParams: string[];
    done: boolean;
}

/**
 * Resolve the terminal field type of a field access chain on a known RecordDef
 * or `array_get(Array<Record>, idx)` without mutating `tctx`.
 */
function resolveAccessFieldTypeReadOnly(
    node: Expression & { kind: "access" },
    tctx: TranslationContext,
): { fieldType?: TypeExpr; arrayGetIdx?: Expression } | null {
    const parts: string[] = [node.field];
    let cur: Expression = node.target;
    while (cur.kind === "access") {
        parts.unshift(cur.field);
        cur = cur.target;
    }

    let recDef: RecordDef | undefined;
    let arrayGetIdx: Expression | undefined;
    if (cur.kind === "ident") {
        recDef = tctx.recordVarTypes?.get(cur.name);
    } else if (cur.kind === "call") {
        const arrRec = resolveArrayGetRecordType(tctx, cur);
        if (arrRec) {
            recDef = arrRec.recDef;
            arrayGetIdx = cur.args[1];
        }
    }
    if (!recDef) return null;

    let fieldType: TypeExpr | undefined;
    for (let i = 0; i < parts.length; i++) {
        if (!recDef) return { fieldType: undefined, arrayGetIdx };
        const fieldDef = recDef.fields.find(f => f.name === parts[i]);
        if (!fieldDef) return { fieldType: undefined, arrayGetIdx };
        fieldType = resolveParamType(fieldDef.type, tctx.module);
        if (i < parts.length - 1) {
            recDef = fieldType?.kind === "named" ? findRecordDef(tctx.module, fieldType.name) : undefined;
        }
    }
    return { fieldType, arrayGetIdx };
}

function isModeledScalarOrUnitEnumType(
    t: TypeExpr | undefined,
    module: EdictModule | undefined,
): boolean {
    if (!t) return false;
    if (t.kind === "basic") {
        return t.name === "Int" || t.name === "Int64" || t.name === "Float" || t.name === "Bool";
    }
    if (t.kind === "named") {
        const enumDef = findEnumDef(module, t.name);
        return (
            enumDef !== undefined &&
            enumDef.variants.length > 0 &&
            enumDef.variants.every(v => v.fields.length === 0)
        );
    }
    return false;
}

/**
 * Find unsupported/string/array/bytes parameter names referenced in an expression.
 * `string_length(s)`, `string_byte_length(s)`, and `string_byte_at(s, i)` on a
 * known String param/field, `array_length(a)` on a known Array param/field,
 * `bytes_length`/`bytes_byte_at`/`bytes_u{16,32}_{le,be}_at` on modeled Bytes
 * expressions, and modeled scalar/enum field reads on
 * `array_get(Array<Record>, i)` are supported and excluded.
 */
function findReferencedUnsupportedParams(
    expr: Expression,
    tctx: TranslationContext,
): string[] {
    const unsupported = tctx.unsupportedParams;
    const strParams = tctx.stringParams;
    const arrParams = tctx.arrayParams;
    const bytesParams = tctx.bytesParams;
    if (
        (!unsupported || unsupported.size === 0) &&
        (!strParams || strParams.size === 0) &&
        (!arrParams || arrParams.size === 0) &&
        (!bytesParams || bytesParams.size === 0)
    ) {
        return [];
    }

    const found = new Set<string>();

    function walkModeledBytesArg(arg: Expression): void {
        if (arg.kind === "ident" && bytesParams?.has(arg.name)) {
            return;
        }
        if (arg.kind === "access") {
            const info = resolveAccessFieldTypeReadOnly(arg, tctx);
            if (info?.fieldType?.kind === "basic" && info.fieldType.name === "Bytes") {
                if (info.arrayGetIdx) walk(info.arrayGetIdx);
                return;
            }
        }
        if (arg.kind === "call" && arg.fn.kind === "ident") {
            const name = arg.fn.name;
            if (name === "bytes_empty" && arg.args.length === 0) return;
            if (name === "bytes_append" && arg.args.length === 2) {
                walkModeledBytesArg(arg.args[0]!);
                walkModeledBytesArg(arg.args[1]!);
                return;
            }
            if (name === "bytes_slice" && arg.args.length === 3) {
                walkModeledBytesArg(arg.args[0]!);
                walk(arg.args[1]!);
                walk(arg.args[2]!);
                return;
            }
            if (name === "bytes_from_array" && arg.args.length === 1) {
                const a = arg.args[0]!;
                if (a.kind === "ident" && arrParams?.has(a.name)) return;
                if (a.kind === "access") {
                    const info = resolveAccessFieldTypeReadOnly(a, tctx);
                    if (info?.fieldType?.kind === "array") {
                        if (info.arrayGetIdx) walk(info.arrayGetIdx);
                        return;
                    }
                }
                walk(a);
                return;
            }
            if (name === "string_to_bytes" && arg.args.length === 1) return;
            if (name === "hmac_bytes_raw" && arg.args.length === 3) return;
        }
        walk(arg);
    }

    function walkModeledStringArg(arg: Expression): void {
        if (arg.kind === "ident" && strParams?.has(arg.name)) {
            return;
        }
        if (arg.kind === "access") {
            const info = resolveAccessFieldTypeReadOnly(arg, tctx);
            if (info?.fieldType?.kind === "basic" && info.fieldType.name === "String") {
                if (info.arrayGetIdx) walk(info.arrayGetIdx);
                return;
            }
        }
        if (arg.kind === "call" && arg.fn.kind === "ident") {
            const name = arg.fn.name;
            if (name === "string_concat" && arg.args.length === 2) {
                walkModeledStringArg(arg.args[0]!);
                walkModeledStringArg(arg.args[1]!);
                return;
            }
            if ((name === "sha256" || name === "sha256_bytes" || name === "md5") && arg.args.length === 1) {
                return;
            }
        }
        if (arg.kind === "binop" && arg.op === "+") {
            walkModeledStringArg(arg.left);
            walkModeledStringArg(arg.right);
            return;
        }
        walk(arg);
    }

    function walk(node: Expression): void {
        switch (node.kind) {
            case "ident":
                if (
                    unsupported?.has(node.name) ||
                    strParams?.has(node.name) ||
                    arrParams?.has(node.name) ||
                    bytesParams?.has(node.name)
                ) {
                    found.add(node.name);
                }
                break;
            case "call":
                if (
                    node.fn.kind === "ident" &&
                    (node.fn.name === "string_length" || node.fn.name === "string_byte_length") &&
                    node.args.length === 1
                ) {
                    walkModeledStringArg(node.args[0]!);
                    return;
                }
                if (node.fn.kind === "ident" && node.fn.name === "string_byte_at" && node.args.length === 2) {
                    walkModeledStringArg(node.args[0]!);
                    walk(node.args[1]!);
                    return;
                }
                if (node.fn.kind === "ident" && node.fn.name === "array_length" && node.args.length === 1) {
                    const arg = node.args[0]!;
                    if (arg.kind === "ident" && arrParams?.has(arg.name)) {
                        return;
                    }
                    if (arg.kind === "access") {
                        const info = resolveAccessFieldTypeReadOnly(arg, tctx);
                        if (info?.fieldType?.kind === "array") {
                            if (info.arrayGetIdx) walk(info.arrayGetIdx);
                            return;
                        }
                    }
                }
                if (node.fn.kind === "ident" && node.fn.name === "bytes_length" && node.args.length === 1) {
                    walkModeledBytesArg(node.args[0]!);
                    return;
                }
                if (
                    node.fn.kind === "ident" &&
                    (node.fn.name === "bytes_byte_at" ||
                        node.fn.name === "bytes_u16_le_at" ||
                        node.fn.name === "bytes_u16_be_at" ||
                        node.fn.name === "bytes_u32_le_at" ||
                        node.fn.name === "bytes_u32_be_at") &&
                    node.args.length === 2
                ) {
                    walkModeledBytesArg(node.args[0]!);
                    walk(node.args[1]!);
                    return;
                }
                walk(node.fn);
                for (const arg of node.args) walk(arg);
                break;
            case "binop":
                walk(node.left);
                walk(node.right);
                break;
            case "unop":
                walk(node.operand);
                break;
            case "if":
                walk(node.condition);
                for (const e of node.then) walk(e);
                if (node.else) for (const e of node.else) walk(e);
                break;
            case "let":
                walk(node.value);
                break;
            case "match":
                walk(node.target);
                for (const arm of node.arms) {
                    for (const e of arm.body) walk(e);
                }
                break;
            case "block":
                for (const e of node.body) walk(e);
                break;
            case "access": {
                const info = resolveAccessFieldTypeReadOnly(node, tctx);
                if (info && isModeledScalarOrUnitEnumType(info.fieldType, tctx.module)) {
                    if (info.arrayGetIdx) walk(info.arrayGetIdx);
                    break;
                }
                walk(node.target);
                break;
            }
            case "array":
            case "tuple_expr":
                for (const e of node.elements) walk(e);
                break;
            case "record_expr":
            case "enum_constructor":
                for (const f of node.fields) walk(f.value);
                break;
            case "string_interp":
                for (const p of node.parts) walk(p);
                break;
            case "forall":
            case "exists":
                walk(node.range.from);
                walk(node.range.to);
                walk(node.body);
                break;
            case "lambda":
                for (const e of node.body) walk(e);
                break;
            case "tool_call":
                for (const a of node.args) walk(a.value);
                if (node.fallback) walk(node.fallback);
                break;
            case "literal":
                break;
        }
    }

    walk(expr);
    return [...found];
}

function exprReferencesResult(expr: Expression): boolean {
    let found = false;
    walkExpression(expr, {
        enter(node) {
            if (node.kind === "ident" && node.name === "result") {
                found = true;
            }
        },
    });
    return found;
}

function isUnsupportedReturnType(fn: FunctionDef, module: EdictModule): boolean {
    const ret = resolveParamType(fn.returnType, module);
    if (!ret) return false;
    if (ret.kind === "basic") {
        return ret.name !== "Int" && ret.name !== "Int64" && ret.name !== "Float" && ret.name !== "Bool";
    }
    if (ret.kind === "named") {
        if (findRecordDef(module, ret.name)) {
            return false;
        }
        const enumDef = findEnumDef(module, ret.name);
        return (
            !enumDef ||
            enumDef.variants.length === 0 ||
            enumDef.variants.some(v => v.fields.length > 0)
        );
    }
    return true;
}

function pushSkippedUnsupportedOnce(
    diagnostics: AnalysisDiagnostic[],
    fn: FunctionDef,
    paramNames: string[],
    tctx?: TranslationContext,
): void {
    if (diagnostics.some(d => d.diagnostic === "contract_skipped_unsupported_params" && d.functionName === fn.name)) {
        return;
    }
    let effectiveParams = paramNames;
    if (effectiveParams.length === 0 && tctx) {
        effectiveParams = fn.params
            .map(p => p.name)
            .filter(
                name =>
                    tctx.unsupportedParams?.has(name) ||
                    tctx.stringParams?.has(name) ||
                    tctx.arrayParams?.has(name) ||
                    tctx.bytesParams?.has(name),
            );
    }
    const detail = effectiveParams.length > 0
        ? effectiveParams.join(", ")
        : "result";
    diagnostics.push(analysisDiagnostic(
        "contract_skipped_unsupported_params",
        fn.name,
        fn.id,
        "contracts",
        detail,
    ));
}

// Diagnostic kind for call-site preconditions skipped because a call-site argument
// contained an unmodeled expression/builtin (rather than an unsupported parameter type).
const UNMODELED_CALLSITE_ARG_DIAGNOSTIC: AnalysisDiagnosticKind =
    "contract_skipped_unmodeled_callsite_arg";

function pushSkippedUnmodeledCallsiteArgOnce(
    diagnostics: AnalysisDiagnostic[],
    fn: FunctionDef,
    nodeId: string,
    paramReasons: Map<string, string[]>,
): void {
    const parts: string[] = [];
    for (const [paramName, reasons] of paramReasons) {
        parts.push(`${paramName}: ${[...new Set(reasons)].join(", ")}`);
    }
    const detail = parts.join("; ");
    if (
        diagnostics.some(
            d =>
                d.diagnostic === UNMODELED_CALLSITE_ARG_DIAGNOSTIC &&
                d.functionName === fn.name &&
                d.nodeId === nodeId &&
                d.detail === detail,
        )
    ) {
        return;
    }
    diagnostics.push(analysisDiagnostic(
        UNMODELED_CALLSITE_ARG_DIAGNOSTIC,
        fn.name,
        nodeId,
        "contracts",
        detail,
    ));
}

function extractCounterexample(
    model: SmtModel,
    params: Param[],
    tctx: TranslationContext,
): Record<string, unknown> {
    const counterexample: Record<string, unknown> = {};
    for (const p of params) {
        const v = tctx.variables.get(p.name);
        if (v) {
            try {
                const val = model.eval(v, true);
                counterexample[p.name] = val.toString();
            } catch {
                counterexample[p.name] = "?";
            }
        } else if (tctx.stringParams?.has(p.name)) {
            const lenVar = tctx.variables.get(`__str_len_${p.name}`);
            if (lenVar) {
                try {
                    const val = model.eval(lenVar, true);
                    counterexample[`string_length(${p.name})`] = val.toString();
                } catch {
                    counterexample[`string_length(${p.name})`] = "?";
                }
            }
            const byteLenVar = tctx.variables.get(`__str_byte_len_${p.name}`);
            if (byteLenVar) {
                try {
                    const val = model.eval(byteLenVar, true);
                    counterexample[`string_byte_length(${p.name})`] = val.toString();
                } catch {
                    counterexample[`string_byte_length(${p.name})`] = "?";
                }
            }
        } else if (tctx.arrayParams?.has(p.name)) {
            const lenVar = tctx.variables.get(`__arr_len_${p.name}`);
            if (lenVar) {
                try {
                    const val = model.eval(lenVar, true);
                    counterexample[`array_length(${p.name})`] = val.toString();
                } catch {
                    counterexample[`array_length(${p.name})`] = "?";
                }
            }
        } else if (tctx.bytesParams?.has(p.name)) {
            const lenVar = tctx.variables.get(`__bytes_len_${p.name}`);
            if (lenVar) {
                try {
                    const val = model.eval(lenVar, true);
                    counterexample[`bytes_length(${p.name})`] = val.toString();
                } catch {
                    counterexample[`bytes_length(${p.name})`] = "?";
                }
            }
        }
    }
    return counterexample;
}

function prepareFunctionVerification(
    ctx: SolverContext,
    fn: FunctionDef,
    module: EdictModule,
    errors: StructuredError[],
    diagnostics: AnalysisDiagnostic[],
): PreparedFunctionVerification {
    const tctx: TranslationContext = {
        ctx,
        variables: new Map(),
        errors: [],
        module,
    };

    // Always create Z3 variables for all supported scalar/enum params and string lengths.
    // Unsupported params (Record, Array, etc.) are left uninterpreted without aborting.
    createParamVariables(tctx, fn.params);

    // Separate contracts into preconditions and postconditions
    const preconds: Contract[] = [];
    const postconds: Contract[] = [];
    for (const c of fn.contracts) {
        if (c.kind === "pre") preconds.push(c);
        else postconds.push(c);
    }

    // If no postconditions, nothing to verify here
    if (postconds.length === 0) {
        return {
            tctx,
            postconds,
            translatedPres: [],
            resultBinding: null,
            recordResultConstraints: [],
            cachedBodyExpr: null,
            bodyBlockedByUnsupported: false,
            bodyUnsupportedParams: [],
            done: true,
        };
    }

    // Translate body to bind `result` (supports multi-expression bodies and RecordDef returns)
    const firstContract = fn.contracts[0]!;
    tctx.inContractPredicate = false;
    const resolvedRet = resolveParamType(fn.returnType, module);
    const retRecord = resolvedRet?.kind === "named" ? findRecordDef(module, resolvedRet.name) : undefined;

    let cachedBodyExpr: any | null = null;
    let recordResultConstraints: any[] = [];
    if (retRecord) {
        const recConstraints = translateRecordBodyConstraints(
            tctx,
            fn.body,
            retRecord,
            firstContract.id,
            fn.name,
        );
        if (recConstraints) {
            recordResultConstraints = recConstraints;
        }
    } else if (resolvedRet?.kind === "array") {
        const arrConstraints = translateArrayBodyLengthConstraints(
            tctx,
            fn.body,
            resolvedRet.element,
            firstContract.id,
            fn.name,
        );
        if (arrConstraints) {
            recordResultConstraints = arrConstraints;
        }
    } else if (resolvedRet?.kind === "basic" && resolvedRet.name === "Bytes") {
        const prevInductive = tctx.inductiveTargetFn;
        if (isDirectSelfRecursionProvenTotal(fn, module)) {
            tctx.inductiveTargetFn = fn.name;
        }
        try {
            const bytesConstraints = translateBytesBodyLengthConstraints(
                tctx,
                fn.body,
                firstContract.id,
                fn.name,
            );
            if (bytesConstraints) {
                recordResultConstraints = bytesConstraints;
            }
        } finally {
            tctx.inductiveTargetFn = prevInductive;
        }
    } else {
        const prevInductive = tctx.inductiveTargetFn;
        if (isDirectSelfRecursionProvenTotal(fn, module)) {
            tctx.inductiveTargetFn = fn.name;
        }
        try {
            cachedBodyExpr = translateExprList(tctx, fn.body, firstContract.id, fn.name);
        } finally {
            tctx.inductiveTargetFn = prevInductive;
        }
    }

    const bodyUnsupportedErrors = tctx.errors
        .map(e => e.unsupportedParam)
        .filter((p): p is string => p !== undefined);
    const bodyRefsUnsupported = fn.body.flatMap(e => findReferencedUnsupportedParams(e, tctx));
    const bodyUnsupportedParams = [...new Set([...bodyUnsupportedErrors, ...bodyRefsUnsupported])];
    const bodyBlockedByUnsupported =
        cachedBodyExpr === null &&
        recordResultConstraints.length === 0 &&
        (bodyUnsupportedParams.length > 0 || isUnsupportedReturnType(fn, module));

    if (cachedBodyExpr !== null) {
        const sortName = cachedBodyExpr.sort.name();
        const resultVar = sortName === "Int"
            ? ctx.Int.const("result")
            : sortName === "Real"
                ? ctx.Real.const("result")
                : sortName === "Bool"
                    ? ctx.Bool.const("result")
                    : null;

        if (resultVar !== null) {
            tctx.variables.set("result", resultVar);
            // If returnType resolves to an EnumDef, tag `result` for match in postconditions
            if (resolvedRet?.kind === "named") {
                const retEnum = findEnumDef(module, resolvedRet.name);
                if (retEnum) {
                    if (!tctx.enumVarTypes) tctx.enumVarTypes = new Map();
                    tctx.enumVarTypes.set("result", retEnum);
                }
            }
        }
    }
    // Clear translation errors from body translation (they're not contract errors)
    tctx.errors = [];
    tctx.inContractPredicate = true;

    // Translate all preconditions
    const translatedPres: any[] = [];
    for (const pre of preconds) {
        if (!pre.condition) continue; // semantic assertions are postcondition-only
        const z3Pre = translateExpr(tctx, pre.condition, pre.id, fn.name);
        if (z3Pre === null) {
            const preUnsupported = [
                ...tctx.errors
                    .filter(e => e.contractId === pre.id && e.unsupportedParam)
                    .map(e => e.unsupportedParam!),
                ...findReferencedUnsupportedParams(pre.condition, tctx),
            ];
            if (preUnsupported.length > 0) {
                // Precondition references an unsupported param — skip verification cleanly
                tctx.errors = [];
                pushSkippedUnsupportedOnce(diagnostics, fn, [...new Set(preUnsupported)], tctx);
                return {
                    tctx,
                    postconds,
                    translatedPres,
                    resultBinding: null,
                    recordResultConstraints: [],
                    cachedBodyExpr,
                    bodyBlockedByUnsupported,
                    bodyUnsupportedParams,
                    done: true,
                };
            }
            // Genuine untranslatable precondition → all postconditions become undecidable
            for (const post of postconds) {
                errors.push(undecidablePredicate(fn.id, post.id, fn.name, "untranslatable_precondition"));
            }
            flushTranslationErrors(tctx, fn.id, errors);
            return {
                tctx,
                postconds,
                translatedPres,
                resultBinding: null,
                recordResultConstraints: [],
                cachedBodyExpr,
                bodyBlockedByUnsupported,
                bodyUnsupportedParams,
                done: true,
            };
        }
        translatedPres.push(z3Pre);
    }

    // Create result binding (result == body) using cached body translation
    let resultBinding: any | null = null;
    if (cachedBodyExpr !== null && tctx.variables.has("result")) {
        resultBinding = tctx.variables.get("result")!.eq(cachedBodyExpr);
    }

    return {
        tctx,
        postconds,
        translatedPres,
        resultBinding,
        recordResultConstraints,
        cachedBodyExpr,
        bodyBlockedByUnsupported,
        bodyUnsupportedParams,
        done: false,
    };
}

function handleNullPostTranslation(
    fn: FunctionDef,
    post: Contract,
    prep: PreparedFunctionVerification,
    errors: StructuredError[],
    diagnostics: AnalysisDiagnostic[],
): void {
    const { tctx, cachedBodyExpr, bodyBlockedByUnsupported, bodyUnsupportedParams } = prep;
    const relevantErrors = tctx.errors.filter(e => e.contractId === post.id);
    tctx.errors = tctx.errors.filter(e => e.contractId !== post.id);

    const unsupportedParams = new Set<string>();
    for (const te of relevantErrors) {
        if (te.unsupportedParam) unsupportedParams.add(te.unsupportedParam);
    }
    if (post.condition) {
        for (const p of findReferencedUnsupportedParams(post.condition, tctx)) {
            unsupportedParams.add(p);
        }
    }

    const blockedOnUnsupportedResult =
        cachedBodyExpr === null &&
        bodyBlockedByUnsupported &&
        post.condition !== undefined &&
        exprReferencesResult(post.condition) &&
        relevantErrors.some(e => e.unsupportedNodeKind === "ident:result");

    if (blockedOnUnsupportedResult && unsupportedParams.size === 0) {
        for (const p of bodyUnsupportedParams) {
            unsupportedParams.add(p);
        }
    }

    if (unsupportedParams.size > 0 || blockedOnUnsupportedResult) {
        pushSkippedUnsupportedOnce(diagnostics, fn, [...unsupportedParams], tctx);
        return;
    }

    for (const te of relevantErrors) {
        errors.push(undecidablePredicate(fn.id, te.contractId, fn.name, te.unsupportedNodeKind));
    }
}

/**
 * Verify all contracts for a single function using Z3.
 *
 * For each postcondition: translates preconditions + body + negated postcondition
 * into Z3 constraints. If unsatisfiable → proven; if satisfiable → counterexample.
 *
 * @param ctx - Z3 context instance
 * @param fn - The function definition whose contracts to verify
 * @param module - The containing module (needed for callsite precondition analysis)
 * @returns `{ errors, diagnostics }` — contract violation errors and skipped-check diagnostics
 */
export async function verifyFunction(
    ctx: SolverContext,
    fn: FunctionDef,
    module: EdictModule,
): Promise<VerifyFunctionResult> {
    const errors: StructuredError[] = [];
    const diagnostics: AnalysisDiagnostic[] = [];

    const prep = prepareFunctionVerification(ctx, fn, module, errors, diagnostics);
    if (prep.done) return { errors, diagnostics };

    const { tctx, postconds, translatedPres, resultBinding, recordResultConstraints } = prep;

    // Verify each postcondition
    const baseParamConstraintLen = tctx.paramConstraints?.length ?? 0;
    for (const post of postconds) {
        if (tctx.paramConstraints) tctx.paramConstraints.length = baseParamConstraintLen;
        let z3Post: any | null = null;
        if (post.semantic) {
            z3Post = translateSemanticAssertion(tctx, post.semantic);
        } else if (post.condition) {
            z3Post = translateExpr(tctx, post.condition, post.id, fn.name);
        }
        if (z3Post === null) {
            if (tctx.paramConstraints) tctx.paramConstraints.length = baseParamConstraintLen;
            handleNullPostTranslation(fn, post, prep, errors, diagnostics);
            continue;
        }

        // Create a fresh solver for each postcondition
        const solver = new ctx.Solver();
        solver.set("timeout", CONTRACT_SOLVER_TIMEOUT_MS);

        // Assert implicit parameter constraints (enum tag bounds, string_length >= 0)
        if (tctx.paramConstraints) {
            for (const pc of tctx.paramConstraints) {
                solver.add(pc);
            }
        }

        // Assert preconditions
        for (const pre of translatedPres) {
            solver.add(pre);
        }

        // Assert result binding if available
        if (resultBinding !== null) {
            solver.add(resultBinding);
        }
        for (const rc of recordResultConstraints) {
            solver.add(rc);
        }

        // Assert negation of postcondition (must be Bool sort)
        try {
            solver.add(ctx.Not(z3Post));
        } catch {
            errors.push(undecidablePredicate(fn.id, post.id, fn.name, "non_boolean_postcondition"));
            continue;
        }

        // Check
        const result = await solver.check();

        if (result === "sat") {
            const model = solver.model();
            const counterexample = extractCounterexample(model, fn.params, tctx);
            errors.push(contractFailure(fn.id, post.id, fn.name, "post", counterexample, post.semantic?.assertion));
        } else if (result === "unknown") {
            errors.push(verificationTimeout(fn.id, post.id, fn.name, CONTRACT_SOLVER_TIMEOUT_MS));
        }
    }

    flushTranslationErrors(tctx, fn.id, errors);

    return { errors, diagnostics };
}

// ---------------------------------------------------------------------------
// Callsite Precondition Checking
// ---------------------------------------------------------------------------

interface CallSiteInfo {
    calleeName: string;
    callSiteId: string;
    args: Expression[];
    /** Path conditions from enclosing if/match branches that are known true at this call site */
    pathConditions: Expression[];
    /** In-scope let bindings active at this call site (in declaration order) */
    letBindings: LetBindingInput[];
}

/**
 * Collect all ident-based call sites from an expression list.
 * Returns callee name, call-site node id, argument expressions, path conditions,
 * and enclosing let bindings.
 */
function collectCallSites(exprs: Expression[], module?: EdictModule): CallSiteInfo[] {
    const sites: CallSiteInfo[] = [];

    function walkList(
        list: Expression[],
        conditions: Expression[],
        letBindings: LetBindingInput[],
    ): void {
        const currentLets = [...letBindings];
        for (const expr of list) {
            walk(expr, conditions, currentLets);
            if (expr.kind === "let") {
                currentLets.push({ name: expr.name, type: expr.type, value: expr.value });
            }
        }
    }

    function walk(
        expr: Expression,
        conditions: Expression[],
        letBindings: LetBindingInput[],
    ): void {
        switch (expr.kind) {
            case "call":
                for (const arg of expr.args) walk(arg, conditions, letBindings);
                if (expr.fn.kind === "ident") {
                    sites.push({
                        calleeName: expr.fn.name,
                        callSiteId: expr.id,
                        args: expr.args,
                        pathConditions: [...conditions],
                        letBindings: [...letBindings],
                    });
                } else {
                    walk(expr.fn, conditions, letBindings);
                }
                break;
            case "if": {
                // Calls in the condition itself don't gain branch info
                walk(expr.condition, conditions, letBindings);
                // then branch: condition is true
                const thenConds = [...conditions, expr.condition];
                walkList(expr.then, thenConds, letBindings);
                // else branch: condition is false (synthesize not)
                if (expr.else) {
                    const elseConds = [...conditions, {
                        kind: "unop" as const,
                        id: "synth-not",
                        op: "not" as const,
                        operand: expr.condition,
                    } satisfies Expression & { kind: "unop" }];
                    walkList(expr.else, elseConds, letBindings);
                }
                break;
            }
            case "let":
                walk(expr.value, conditions, letBindings);
                break;
            case "match": {
                walk(expr.target, conditions, letBindings);
                const negatedPrev: Expression[] = [];
                for (const arm of expr.arms) {
                    let armMatchCond: Expression | null = null;
                    if (arm.pattern.kind === "literal_pattern") {
                        armMatchCond = {
                            kind: "binop",
                            id: "synth-match-eq",
                            op: "==",
                            left: expr.target,
                            right: { kind: "literal", id: "synth-match-lit", value: arm.pattern.value },
                        };
                    } else if (arm.pattern.kind === "constructor" && arm.pattern.fields.length === 0) {
                        const enumDef = findUniqueEnumForVariant(module, arm.pattern.name);
                        if (enumDef) {
                            armMatchCond = {
                                kind: "binop",
                                id: "synth-match-eq",
                                op: "==",
                                left: expr.target,
                                right: {
                                    kind: "enum_constructor",
                                    id: "synth-match-enum",
                                    enumName: enumDef.name,
                                    variant: arm.pattern.name,
                                    fields: [],
                                },
                            };
                        }
                    }

                    const armConds = [...conditions, ...negatedPrev];
                    if (armMatchCond) armConds.push(armMatchCond);
                    const armLets = [...letBindings];
                    if (arm.pattern.kind === "binding") {
                        armLets.push({ name: arm.pattern.name, value: expr.target });
                    } else if (arm.pattern.kind === "constructor" && arm.pattern.fields.length > 0) {
                        const collectBoundNames = (pats: readonly Pattern[]): void => {
                            for (const p of pats) {
                                if (p.kind === "binding") {
                                    armLets.push({ name: p.name, value: expr.target, shadowOnly: true });
                                } else if (p.kind === "constructor") {
                                    collectBoundNames(p.fields);
                                }
                            }
                        };
                        collectBoundNames(arm.pattern.fields);
                    }
                    walkList(arm.body, armConds, armLets);

                    if (armMatchCond) {
                        negatedPrev.push({
                            kind: "unop",
                            id: "synth-match-not",
                            op: "not",
                            operand: armMatchCond,
                        });
                    }
                }
                break;
            }
            case "block":
                walkList(expr.body, conditions, letBindings);
                break;
            case "binop":
                walk(expr.left, conditions, letBindings);
                if (expr.op === "and" || expr.op === "implies") {
                    walk(expr.right, [...conditions, expr.left], letBindings);
                } else if (expr.op === "or") {
                    walk(expr.right, [...conditions, {
                        kind: "unop" as const,
                        id: "synth-not",
                        op: "not" as const,
                        operand: expr.left,
                    } satisfies Expression & { kind: "unop" }], letBindings);
                } else {
                    walk(expr.right, conditions, letBindings);
                }
                break;
            case "unop":
                walk(expr.operand, conditions, letBindings);
                break;
            case "array":
            case "tuple_expr":
                for (const e of expr.elements) walk(e, conditions, letBindings);
                break;
            case "record_expr":
            case "enum_constructor":
                for (const f of expr.fields) walk(f.value, conditions, letBindings);
                break;
            case "access":
                walk(expr.target, conditions, letBindings);
                break;
            case "forall":
            case "exists":
                walk(expr.range.from, conditions, letBindings);
                walk(expr.range.to, conditions, letBindings);
                walk(expr.body, conditions, letBindings);
                break;
            case "lambda":
            case "literal":
            case "ident":
                break;
        }
    }

    walkList(exprs, [], []);
    return sites;
}

interface PreparedCallSitePreCheck {
    site: CallSiteInfo;
    callee: FunctionDef;
    pre: Contract;
    z3Pre: any;
    z3PathConds: any[];
}

/**
 * Prepare all translatable call-site precondition checks for a caller function.
 * Leaves unsupported parameters uninterpreted so call sites whose precondition
 * expressions only use scalar/enum/string_length arguments are still verified.
 */
function prepareCallSiteChecks(
    ctx: SolverContext,
    callerFn: FunctionDef,
    functionDefs: Map<string, FunctionDef>,
    module: EdictModule,
    diagnostics: AnalysisDiagnostic[],
): { tctx: TranslationContext; callerPres: any[]; checks: PreparedCallSitePreCheck[] } {
    const tctx: TranslationContext = {
        ctx,
        variables: new Map(),
        errors: [],
        module,
        fnMap: functionDefs,
    };

    const callSites = collectCallSites(callerFn.body, module);
    if (callSites.length === 0) return { tctx, callerPres: [], checks: [] };

    const relevantSites = callSites.filter(site => {
        const callee = functionDefs.get(site.calleeName);
        return callee && callee.contracts.some(c => c.kind === "pre");
    });
    if (relevantSites.length === 0) return { tctx, callerPres: [], checks: [] };

    // Always create variables for supported scalar/enum params & string lengths
    createParamVariables(tctx, callerFn.params);

    // Translate caller's own preconditions (assumptions), decomposing top-level
    // conjunctions so modeled conjuncts survive alongside unmodeled ones.
    const callerPres: any[] = [];
    tctx.inContractPredicate = true;
    for (const c of callerFn.contracts) {
        if (c.kind === "pre" && c.condition) {
            for (const conjunct of decomposeAssumedCondition(c.condition)) {
                const z3Pre = translateExpr(tctx, conjunct, c.id, callerFn.name);
                tctx.errors = [];
                if (z3Pre !== null && isBoolSort(z3Pre)) callerPres.push(z3Pre);
            }
        }
    }
    tctx.errors = [];

    const baseVars = new Map(tctx.variables);
    const baseEnumTypes = tctx.enumVarTypes ? new Map(tctx.enumVarTypes) : new Map<string, EnumDef>();
    const baseRecordTypes = tctx.recordVarTypes ? new Map(tctx.recordVarTypes) : new Map<string, RecordDef>();
    const baseRecordPrefixes = tctx.recordVarSmtPrefix ? new Map(tctx.recordVarSmtPrefix) : new Map<string, string>();
    const baseArrayElemTypes = tctx.arrayElementTypes ? new Map(tctx.arrayElementTypes) : new Map<string, TypeExpr>();
    const baseParamConstraintCount = tctx.paramConstraints?.length ?? 0;
    const checks: PreparedCallSitePreCheck[] = [];

    for (const site of relevantSites) {
        const callee = functionDefs.get(site.calleeName)!;
        if (site.args.length !== callee.params.length) continue;

        // Apply enclosing let bindings in a scoped copy of caller variables
        tctx.variables = new Map(baseVars);
        tctx.enumVarTypes = new Map(baseEnumTypes);
        tctx.recordVarTypes = new Map(baseRecordTypes);
        tctx.recordVarSmtPrefix = new Map(baseRecordPrefixes);
        tctx.arrayElementTypes = new Map(baseArrayElemTypes);
        tctx.inContractPredicate = false;
        const z3PathConds: any[] = [];
        for (const lb of site.letBindings) {
            const beforeLen = tctx.paramConstraints?.length ?? 0;
            applyLetBinding(tctx, lb, "callsite", callerFn.name, z3PathConds);
            tctx.errors = [];
            if (tctx.paramConstraints && tctx.paramConstraints.length > beforeLen) {
                z3PathConds.push(...tctx.paramConstraints.slice(beforeLen));
                tctx.paramConstraints.length = beforeLen;
            }
        }

        // Translate call-site path conditions in caller's scoped context.
        // Soundly decompose top-level `and` conjuncts and De Morgan `not(a || b)`
        // so modeled linear guards survive when another conjunct/disjunct is unmodeled,
        // while keeping `inContractPredicate = true` so `not(a && b)` is ONLY asserted
        // when the entire conjunction translates (never falsely assuming `!a`).
        tctx.inContractPredicate = true;
        for (const pathCond of site.pathConditions) {
            for (const conjunct of decomposeAssumedCondition(pathCond)) {
                const beforeLen = tctx.paramConstraints?.length ?? 0;
                const z3PathCond = translateExpr(tctx, conjunct, "callsite", callerFn.name);
                tctx.errors = [];
                if (tctx.paramConstraints && tctx.paramConstraints.length > beforeLen) {
                    z3PathConds.push(...tctx.paramConstraints.slice(beforeLen));
                    tctx.paramConstraints.length = beforeLen;
                }
                if (z3PathCond !== null && isBoolSort(z3PathCond)) {
                    z3PathConds.push(z3PathCond);
                }
            }
        }
        tctx.inContractPredicate = false;

        // Build substituted callee parameter environment (partial args allowed!)
        const calleeVars = new Map<string, any>();
        const calleeEnumTypes = new Map<string, EnumDef>();
        const calleeRecordTypes = new Map<string, RecordDef>();
        const calleeRecordPrefixes = new Map<string, string>();
        const calleeArrayElemTypes = new Map<string, TypeExpr>();
        const calleeStringParams = new Set<string>();
        const calleeArrayParams = new Set<string>();
        const calleeBytesParams = new Set<string>();
        const calleeUnsupportedParams = new Set<string>();
        const argUnsupportedSources = new Map<string, string[]>();
        const argUnmodeledReasons = new Map<string, string[]>();
        const freshCalleeRecordParamsToAssume: { paramName: string; recDef: RecordDef }[] = [];

        for (let i = 0; i < callee.params.length; i++) {
            const calleeParam = callee.params[i]!;
            const arg = site.args[i]!;
            const resolvedType = resolveParamType(calleeParam.type, module);

            if (resolvedType?.kind === "basic" && resolvedType.name === "String") {
                calleeStringParams.add(calleeParam.name);
                const lenBefore = tctx.paramConstraints?.length ?? 0;
                const lenExpr = resolveKnownLengthExpr(tctx, arg, "string");
                const byteLenExpr = resolveKnownLengthExpr(tctx, arg, "string_byte");
                if (tctx.paramConstraints && tctx.paramConstraints.length > lenBefore) {
                    z3PathConds.push(...tctx.paramConstraints.splice(lenBefore));
                }
                if (lenExpr !== null) {
                    calleeVars.set(`__str_len_${calleeParam.name}`, lenExpr);
                }
                if (byteLenExpr !== null) {
                    calleeVars.set(`__str_byte_len_${calleeParam.name}`, byteLenExpr);
                }
                if (lenExpr === null || byteLenExpr === null) {
                    const refs = findReferencedUnsupportedParams(arg, tctx);
                    if (refs.length > 0) argUnsupportedSources.set(calleeParam.name, refs);
                }
                continue;
            }

            if (resolvedType?.kind === "basic" && resolvedType.name === "Bytes") {
                calleeBytesParams.add(calleeParam.name);
                const lenBefore = tctx.paramConstraints?.length ?? 0;
                const lenExpr = resolveKnownLengthExpr(tctx, arg, "bytes");
                if (tctx.paramConstraints && tctx.paramConstraints.length > lenBefore) {
                    z3PathConds.push(...tctx.paramConstraints.splice(lenBefore));
                }
                if (lenExpr !== null) {
                    calleeVars.set(`__bytes_len_${calleeParam.name}`, lenExpr);
                } else {
                    const refs = findReferencedUnsupportedParams(arg, tctx);
                    if (refs.length > 0) argUnsupportedSources.set(calleeParam.name, refs);
                }
                continue;
            }

            if (resolvedType?.kind === "array") {
                calleeArrayParams.add(calleeParam.name);
                calleeArrayElemTypes.set(calleeParam.name, resolvedType.element);
                const lenBefore = tctx.paramConstraints?.length ?? 0;
                const lenExpr = resolveKnownLengthExpr(tctx, arg, "array");
                if (tctx.paramConstraints && tctx.paramConstraints.length > lenBefore) {
                    z3PathConds.push(...tctx.paramConstraints.splice(lenBefore));
                }
                if (lenExpr !== null) {
                    calleeVars.set(`__arr_len_${calleeParam.name}`, lenExpr);
                } else {
                    const refs = findReferencedUnsupportedParams(arg, tctx);
                    if (refs.length > 0) argUnsupportedSources.set(calleeParam.name, refs);
                }
                continue;
            }

            const beforeLen = tctx.paramConstraints?.length ?? 0;
            const z3Arg = translateExpr(tctx, arg, "callsite", callerFn.name);
            const argErrors = [...tctx.errors];
            tctx.errors = [];
            if (tctx.paramConstraints && tctx.paramConstraints.length > beforeLen) {
                z3PathConds.push(...tctx.paramConstraints.slice(beforeLen));
                tctx.paramConstraints.length = beforeLen;
            }

            if (z3Arg !== null) {
                calleeVars.set(calleeParam.name, z3Arg);
                if (resolvedType?.kind === "named") {
                    const enumDef = findEnumDef(module, resolvedType.name);
                    if (enumDef) calleeEnumTypes.set(calleeParam.name, enumDef);
                }
            } else {
                if (resolvedType?.kind === "named") {
                    const recDef = findRecordDef(module, resolvedType.name);
                    if (recDef) {
                        calleeRecordTypes.set(calleeParam.name, recDef);
                        if (arg.kind === "ident" && tctx.recordVarTypes?.get(arg.name) === recDef) {
                            const srcPrefix = tctx.recordVarSmtPrefix?.get(arg.name) ?? arg.name;
                            calleeRecordPrefixes.set(calleeParam.name, srcPrefix);
                            for (const f of recDef.fields) {
                                const srcKey = `${arg.name}.${f.name}`;
                                const dstKey = `${calleeParam.name}.${f.name}`;
                                if (tctx.variables.has(srcKey)) {
                                    calleeVars.set(dstKey, tctx.variables.get(srcKey));
                                    if (tctx.enumVarTypes?.has(srcKey)) {
                                        calleeEnumTypes.set(dstKey, tctx.enumVarTypes.get(srcKey)!);
                                    }
                                }
                                if (tctx.variables.has(`__str_len_${srcKey}`)) {
                                    calleeVars.set(`__str_len_${dstKey}`, tctx.variables.get(`__str_len_${srcKey}`));
                                }
                                if (tctx.variables.has(`__str_byte_len_${srcKey}`)) {
                                    calleeVars.set(`__str_byte_len_${dstKey}`, tctx.variables.get(`__str_byte_len_${srcKey}`));
                                }
                                if (tctx.variables.has(`__arr_len_${srcKey}`)) {
                                    calleeVars.set(`__arr_len_${dstKey}`, tctx.variables.get(`__arr_len_${srcKey}`));
                                }
                                if (tctx.variables.has(`__bytes_len_${srcKey}`)) {
                                    calleeVars.set(`__bytes_len_${dstKey}`, tctx.variables.get(`__bytes_len_${srcKey}`));
                                }
                            }
                        } else if (arg.kind === "record_expr") {
                            for (const f of recDef.fields) {
                                const init = arg.fields.find(fi => fi.name === f.name)?.value ?? f.defaultValue;
                                if (!init) continue;
                                const ft = resolveParamType(f.type, module);
                                if (ft?.kind === "basic" && ft.name === "String") {
                                    const fBeforeLen = tctx.paramConstraints?.length ?? 0;
                                    const lenExpr = resolveKnownLengthExpr(tctx, init, "string");
                                    const byteLenExpr = resolveKnownLengthExpr(tctx, init, "string_byte");
                                    tctx.errors = [];
                                    if (tctx.paramConstraints && tctx.paramConstraints.length > fBeforeLen) {
                                        z3PathConds.push(...tctx.paramConstraints.splice(fBeforeLen));
                                    }
                                    if (lenExpr !== null) {
                                        calleeVars.set(`__str_len_${calleeParam.name}.${f.name}`, lenExpr);
                                    }
                                    if (byteLenExpr !== null) {
                                        calleeVars.set(`__str_byte_len_${calleeParam.name}.${f.name}`, byteLenExpr);
                                    }
                                    continue;
                                }
                                if (ft?.kind === "basic" && ft.name === "Bytes") {
                                    const fBeforeLen = tctx.paramConstraints?.length ?? 0;
                                    const lenExpr = resolveKnownLengthExpr(tctx, init, "bytes");
                                    tctx.errors = [];
                                    if (tctx.paramConstraints && tctx.paramConstraints.length > fBeforeLen) {
                                        z3PathConds.push(...tctx.paramConstraints.splice(fBeforeLen));
                                        tctx.paramConstraints.length = fBeforeLen;
                                    }
                                    if (lenExpr !== null) {
                                        calleeVars.set(`__bytes_len_${calleeParam.name}.${f.name}`, lenExpr);
                                    }
                                    continue;
                                }
                                const fBeforeLen = tctx.paramConstraints?.length ?? 0;
                                const z3Field = translateExpr(tctx, init, "callsite", callerFn.name);
                                tctx.errors = [];
                                if (tctx.paramConstraints && tctx.paramConstraints.length > fBeforeLen) {
                                    z3PathConds.push(...tctx.paramConstraints.slice(fBeforeLen));
                                    tctx.paramConstraints.length = fBeforeLen;
                                }
                                if (z3Field !== null) {
                                    calleeVars.set(`${calleeParam.name}.${f.name}`, z3Field);
                                }
                            }
                        } else {
                            const arrRec = arg.kind === "call"
                                ? resolveArrayGetRecord(tctx, arg, z3PathConds)
                                : null;
                            if (arrRec && arrRec.recDef.name === recDef.name) {
                                calleeRecordPrefixes.set(calleeParam.name, arrRec.smtPrefix);
                                for (const f of recDef.fields) {
                                    const srcKey = `${arrRec.rootName}.${f.name}`;
                                    const dstKey = `${calleeParam.name}.${f.name}`;
                                    if (tctx.variables.has(srcKey)) {
                                        calleeVars.set(dstKey, tctx.variables.get(srcKey));
                                        if (tctx.enumVarTypes?.has(srcKey)) {
                                            calleeEnumTypes.set(dstKey, tctx.enumVarTypes.get(srcKey)!);
                                        }
                                    }
                                    if (tctx.variables.has(`__str_len_${srcKey}`)) {
                                        calleeVars.set(`__str_len_${dstKey}`, tctx.variables.get(`__str_len_${srcKey}`));
                                    }
                                    if (tctx.variables.has(`__str_byte_len_${srcKey}`)) {
                                        calleeVars.set(`__str_byte_len_${dstKey}`, tctx.variables.get(`__str_byte_len_${srcKey}`));
                                    }
                                    if (tctx.variables.has(`__arr_len_${srcKey}`)) {
                                        calleeVars.set(`__arr_len_${dstKey}`, tctx.variables.get(`__arr_len_${srcKey}`));
                                    }
                                    if (tctx.variables.has(`__bytes_len_${srcKey}`)) {
                                        calleeVars.set(`__bytes_len_${dstKey}`, tctx.variables.get(`__bytes_len_${srcKey}`));
                                    }
                                }
                            } else {
                                const seq = tctx.letCounter ?? 0;
                                tctx.letCounter = seq + 1;
                                calleeRecordPrefixes.set(calleeParam.name, `__csarg_${calleeParam.name}_${seq}`);
                                freshCalleeRecordParamsToAssume.push({ paramName: calleeParam.name, recDef });
                            }
                        }
                    }
                }
                calleeUnsupportedParams.add(calleeParam.name);
                const errorUnsupportedParams = argErrors
                    .map(e => e.unsupportedParam)
                    .filter((p): p is string => p !== undefined);
                const allUnsupportedRefs = findReferencedUnsupportedParams(arg, tctx);
                const strictUnsupportedRefs = allUnsupportedRefs.filter(p => tctx.unsupportedParams?.has(p));
                const unmodeledNodeKinds = [...new Set(
                    argErrors
                        .filter(e => e.unsupportedParam === undefined && e.unsupportedNodeKind.length > 0)
                        .map(e => e.unsupportedNodeKind),
                )];

                const trueUnsupportedRefs = [...new Set([...errorUnsupportedParams, ...strictUnsupportedRefs])];
                if (trueUnsupportedRefs.length > 0) {
                    argUnsupportedSources.set(calleeParam.name, trueUnsupportedRefs);
                } else if (unmodeledNodeKinds.length > 0) {
                    argUnmodeledReasons.set(calleeParam.name, unmodeledNodeKinds);
                } else if (allUnsupportedRefs.length > 0) {
                    argUnsupportedSources.set(calleeParam.name, [...new Set(allUnsupportedRefs)]);
                }
            }
        }

        // Translate each callee precondition with the substituted callee context
        const calleePres = callee.contracts.filter(c => c.kind === "pre");
        const savedVars = tctx.variables;
        const savedEnumTypes = tctx.enumVarTypes;
        const savedRecordTypes = tctx.recordVarTypes;
        const savedRecordPrefixes = tctx.recordVarSmtPrefix;
        const savedArrayElemTypes = tctx.arrayElementTypes;
        const savedStringParams = tctx.stringParams;
        const savedArrayParams = tctx.arrayParams;
        const savedBytesParams = tctx.bytesParams;
        const savedUnsupportedParams = tctx.unsupportedParams;

        // Assume record invariants for freshly-abstracted record arguments (e.g. array_get passed directly)
        if (freshCalleeRecordParamsToAssume.length > 0) {
            tctx.variables = calleeVars;
            tctx.enumVarTypes = calleeEnumTypes;
            tctx.recordVarTypes = calleeRecordTypes;
            tctx.recordVarSmtPrefix = calleeRecordPrefixes;
            tctx.arrayElementTypes = calleeArrayElemTypes;
            tctx.stringParams = calleeStringParams;
            tctx.arrayParams = calleeArrayParams;
            tctx.bytesParams = calleeBytesParams;
            tctx.unsupportedParams = calleeUnsupportedParams;
            for (const { paramName, recDef } of freshCalleeRecordParamsToAssume) {
                assertRecordInvariants(tctx, paramName, recDef, "callsite", callerFn.name, z3PathConds);
            }
            tctx.variables = savedVars;
            tctx.enumVarTypes = savedEnumTypes;
            tctx.recordVarTypes = savedRecordTypes;
            tctx.recordVarSmtPrefix = savedRecordPrefixes;
            tctx.arrayElementTypes = savedArrayElemTypes;
            tctx.stringParams = savedStringParams;
            tctx.arrayParams = savedArrayParams;
            tctx.bytesParams = savedBytesParams;
            tctx.unsupportedParams = savedUnsupportedParams;
        }

        for (const pre of calleePres) {
            if (!pre.condition) continue;

            tctx.variables = new Map(calleeVars);
            tctx.enumVarTypes = new Map(calleeEnumTypes);
            tctx.recordVarTypes = new Map(calleeRecordTypes);
            tctx.recordVarSmtPrefix = new Map(calleeRecordPrefixes);
            tctx.arrayElementTypes = new Map(calleeArrayElemTypes);
            tctx.stringParams = new Set(calleeStringParams);
            tctx.arrayParams = new Set(calleeArrayParams);
            tctx.bytesParams = new Set(calleeBytesParams);
            tctx.unsupportedParams = new Set(calleeUnsupportedParams);
            tctx.inContractPredicate = true;
            tctx.errors = [];

            const preBeforeLen = tctx.paramConstraints?.length ?? 0;
            const z3Pre = translateExpr(tctx, pre.condition, pre.id, callerFn.name);
            const preErrors = [...tctx.errors];
            const preRefsUnsupported = z3Pre === null
                ? findReferencedUnsupportedParams(pre.condition, tctx)
                : [];
            const extraPreConds =
                tctx.paramConstraints && tctx.paramConstraints.length > preBeforeLen
                    ? tctx.paramConstraints.splice(preBeforeLen)
                    : [];

            tctx.variables = savedVars;
            tctx.enumVarTypes = savedEnumTypes;
            tctx.recordVarTypes = savedRecordTypes;
            tctx.recordVarSmtPrefix = savedRecordPrefixes;
            tctx.arrayElementTypes = savedArrayElemTypes;
            tctx.stringParams = savedStringParams;
            tctx.arrayParams = savedArrayParams;
            tctx.bytesParams = savedBytesParams;
            tctx.unsupportedParams = savedUnsupportedParams;
            tctx.errors = [];

            if (z3Pre === null) {
                // Emit contract_skipped_unsupported_params only when this precondition
                // actually couldn't translate due to a genuine unsupported parameter.
                // When failure came from an unmodeled call-argument expression (e.g. an
                // unmodeled builtin passed to a scalar param), emit an accurate
                // contract_skipped_unmodeled_callsite_arg diagnostic instead.
                const blamedParams = new Set<string>();
                const unmodeledFailures = new Map<string, string[]>();
                const recordFailureParam = (p: string): void => {
                    const mapped = argUnsupportedSources.get(p);
                    if (mapped) {
                        for (const m of mapped) blamedParams.add(m);
                        return;
                    }
                    const reasons = argUnmodeledReasons.get(p);
                    if (reasons) {
                        const existing = unmodeledFailures.get(p) ?? [];
                        unmodeledFailures.set(p, [...new Set([...existing, ...reasons])]);
                        return;
                    }
                    blamedParams.add(p);
                };

                for (const pe of preErrors) {
                    if (pe.unsupportedParam) {
                        recordFailureParam(pe.unsupportedParam);
                    }
                }
                for (const p of preRefsUnsupported) {
                    recordFailureParam(p);
                }

                if (blamedParams.size > 0) {
                    pushSkippedUnsupportedOnce(diagnostics, callerFn, [...blamedParams], tctx);
                } else if (unmodeledFailures.size > 0) {
                    pushSkippedUnmodeledCallsiteArgOnce(
                        diagnostics,
                        callerFn,
                        site.callSiteId,
                        unmodeledFailures,
                    );
                }
                continue;
            }

            checks.push({
                site,
                callee,
                pre,
                z3Pre,
                z3PathConds: extraPreConds.length > 0 ? [...z3PathConds, ...extraPreConds] : z3PathConds,
            });
        }
    }

    // Restore base caller variables for counterexample extraction
    tctx.variables = baseVars;
    tctx.enumVarTypes = baseEnumTypes;
    tctx.recordVarTypes = baseRecordTypes;
    tctx.recordVarSmtPrefix = baseRecordPrefixes;
    tctx.arrayElementTypes = baseArrayElemTypes;
    if (tctx.paramConstraints) tctx.paramConstraints.length = baseParamConstraintCount;

    return { tctx, callerPres, checks };
}

/**
 * Verify that a function's call sites satisfy callee preconditions.
 * For each call f(...args) where f has preconditions, check that
 * the caller's context (params + own preconditions) implies each
 * callee precondition with args substituted for params.
 */
export async function verifyCallSitePreconditions(
    ctx: SolverContext,
    callerFn: FunctionDef,
    functionDefs: Map<string, FunctionDef>,
    module: EdictModule,
): Promise<VerifyFunctionResult> {
    const errors: StructuredError[] = [];
    const diagnostics: AnalysisDiagnostic[] = [];

    const { tctx, callerPres, checks } = prepareCallSiteChecks(
        ctx, callerFn, functionDefs, module, diagnostics,
    );

    for (const { site, pre, z3Pre, z3PathConds } of checks) {
        const solver = new ctx.Solver();
        solver.set("timeout", CONTRACT_SOLVER_TIMEOUT_MS);

        // Assert implicit caller parameter constraints (enum tag bounds, string_length >= 0)
        if (tctx.paramConstraints) {
            for (const pc of tctx.paramConstraints) solver.add(pc);
        }

        for (const cp of callerPres) solver.add(cp);

        for (const z3PathCond of z3PathConds) {
            try {
                solver.add(z3PathCond);
            } catch {
                // Non-boolean path condition — skip
            }
        }

        try {
            solver.add(ctx.Not(z3Pre));
        } catch {
            errors.push(undecidablePredicate(site.callSiteId, pre.id, callerFn.name, "non_boolean_precondition"));
            continue;
        }

        const result = await solver.check();

        if (result === "sat") {
            const model = solver.model();
            const counterexample = extractCounterexample(model, callerFn.params, tctx);
            errors.push(preconditionNotMet(
                callerFn.id,
                site.callSiteId,
                callerFn.name,
                site.calleeName,
                pre.id,
                counterexample,
            ));
        } else if (result === "unknown") {
            errors.push(verificationTimeout(
                callerFn.id, pre.id, callerFn.name, CONTRACT_SOLVER_TIMEOUT_MS,
            ));
        }
    }

    return { errors, diagnostics };
}

// ---------------------------------------------------------------------------
// Synchronous Contract Verification (built-in solver only)
// ---------------------------------------------------------------------------
// Used by the QuickJS self-hosted bundle where async/await is unavailable.
// Calls solver.checkSync!() instead of await solver.check(). No caching
// or worker threads — QuickJS runs single-shot evaluations.

/**
 * Synchronous contract verification using a solver with checkSync() support.
 *
 * Same semantics as contractVerify() but fully synchronous — designed for
 * environments like QuickJS where async/await is unavailable.
 *
 * @param module - A validated, resolved, type-checked, and effect-checked Edict module
 * @param ctx - A SolverContext whose Solver implements checkSync()
 * @returns `{ errors, diagnostics }` — contract violations and skipped-check diagnostics
 */
export function contractVerifySync(
    module: EdictModule,
    ctx: SolverContext,
): ContractVerifyResult {
    const functionDefs = new Map<string, FunctionDef>();
    const allFunctions: FunctionDef[] = [];
    for (const def of module.definitions) {
        if (def.kind === "fn") {
            functionDefs.set(def.name, def);
            allFunctions.push(def);
        }
    }

    const fnsWithContracts = allFunctions.filter(fn => fn.contracts.length > 0);
    const hasPreconditions = fnsWithContracts.some(fn =>
        fn.contracts.some(c => c.kind === "pre"),
    );

    if (fnsWithContracts.length === 0 && !hasPreconditions) {
        return { errors: [], diagnostics: [] };
    }

    const errors: StructuredError[] = [];
    const diagnostics: AnalysisDiagnostic[] = [];

    // Verify postconditions
    for (const fn of fnsWithContracts) {
        const result = verifyFunctionSync(ctx, fn, module);
        errors.push(...result.errors);
        diagnostics.push(...result.diagnostics);
    }

    // Verify callsite preconditions
    if (hasPreconditions) {
        for (const fn of allFunctions) {
            const result = verifyCallSitePreconditionsSync(ctx, fn, functionDefs, module);
            errors.push(...result.errors);
            diagnostics.push(...result.diagnostics);
        }
    }

    return { errors, diagnostics };
}

/**
 * Synchronous version of verifyFunction — uses solver.checkSync!().
 */
function verifyFunctionSync(
    ctx: SolverContext,
    fn: FunctionDef,
    module: EdictModule,
): VerifyFunctionResult {
    const errors: StructuredError[] = [];
    const diagnostics: AnalysisDiagnostic[] = [];

    const prep = prepareFunctionVerification(ctx, fn, module, errors, diagnostics);
    if (prep.done) return { errors, diagnostics };

    const { tctx, postconds, translatedPres, resultBinding, recordResultConstraints } = prep;

    const baseParamConstraintLen = tctx.paramConstraints?.length ?? 0;
    for (const post of postconds) {
        if (tctx.paramConstraints) tctx.paramConstraints.length = baseParamConstraintLen;
        let z3Post: any | null = null;
        if (post.semantic) {
            z3Post = translateSemanticAssertion(tctx, post.semantic);
        } else if (post.condition) {
            z3Post = translateExpr(tctx, post.condition, post.id, fn.name);
        }
        if (z3Post === null) {
            if (tctx.paramConstraints) tctx.paramConstraints.length = baseParamConstraintLen;
            handleNullPostTranslation(fn, post, prep, errors, diagnostics);
            continue;
        }

        const solver = new ctx.Solver();
        solver.set("timeout", CONTRACT_SOLVER_TIMEOUT_MS);

        if (tctx.paramConstraints) {
            for (const pc of tctx.paramConstraints) solver.add(pc);
        }
        for (const pre of translatedPres) solver.add(pre);
        if (resultBinding !== null) solver.add(resultBinding);
        for (const rc of recordResultConstraints) solver.add(rc);

        try {
            solver.add(ctx.Not(z3Post));
        } catch {
            errors.push(undecidablePredicate(fn.id, post.id, fn.name, "non_boolean_postcondition"));
            continue;
        }

        const result = solver.checkSync!();

        if (result === "sat") {
            const model = solver.model();
            const counterexample = extractCounterexample(model, fn.params, tctx);
            errors.push(contractFailure(fn.id, post.id, fn.name, "post", counterexample, post.semantic?.assertion));
        } else if (result === "unknown") {
            errors.push(verificationTimeout(fn.id, post.id, fn.name, CONTRACT_SOLVER_TIMEOUT_MS));
        }
    }

    flushTranslationErrors(tctx, fn.id, errors);
    return { errors, diagnostics };
}

/**
 * Synchronous version of verifyCallSitePreconditions — uses solver.checkSync!().
 */
function verifyCallSitePreconditionsSync(
    ctx: SolverContext,
    callerFn: FunctionDef,
    functionDefs: Map<string, FunctionDef>,
    module: EdictModule,
): VerifyFunctionResult {
    const errors: StructuredError[] = [];
    const diagnostics: AnalysisDiagnostic[] = [];

    const { tctx, callerPres, checks } = prepareCallSiteChecks(
        ctx, callerFn, functionDefs, module, diagnostics,
    );

    for (const { site, pre, z3Pre, z3PathConds } of checks) {
        const solver = new ctx.Solver();
        solver.set("timeout", CONTRACT_SOLVER_TIMEOUT_MS);

        if (tctx.paramConstraints) {
            for (const pc of tctx.paramConstraints) solver.add(pc);
        }
        for (const cp of callerPres) solver.add(cp);

        for (const z3PathCond of z3PathConds) {
            try {
                solver.add(z3PathCond);
            } catch { /* Non-boolean path condition — skip */ }
        }

        try {
            solver.add(ctx.Not(z3Pre));
        } catch {
            errors.push(undecidablePredicate(site.callSiteId, pre.id, callerFn.name, "non_boolean_precondition"));
            continue;
        }

        const result = solver.checkSync!();

        if (result === "sat") {
            const model = solver.model();
            const counterexample = extractCounterexample(model, callerFn.params, tctx);
            errors.push(preconditionNotMet(
                callerFn.id, site.callSiteId, callerFn.name,
                site.calleeName, pre.id, counterexample,
            ));
        } else if (result === "unknown") {
            errors.push(verificationTimeout(
                callerFn.id, pre.id, callerFn.name, CONTRACT_SOLVER_TIMEOUT_MS,
            ));
        }
    }

    return { errors, diagnostics };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function flushTranslationErrors(
    tctx: TranslationContext,
    nodeId: string,
    errors: StructuredError[],
): void {
    for (const te of tctx.errors) {
        errors.push(undecidablePredicate(nodeId, te.contractId, te.functionName, te.unsupportedNodeKind));
    }
    tctx.errors = [];
}

/** Check if a function's contracts or body contain forall/exists quantifiers (which require Z3). */
function fnUsesQuantifiers(fn: FunctionDef, calleeLookup?: Map<string, FunctionDef>): boolean {
    let found = false;
    const checkExpr = (expr: Expression | undefined) => {
        if (!expr || found) return;
        walkExpression(expr, {
            enter(node) {
                if (node.kind === "forall" || node.kind === "exists") {
                    found = true;
                } else if (calleeLookup && node.kind === "call" && node.fn.kind === "ident") {
                    const callee = calleeLookup.get(node.fn.name);
                    if (callee) {
                        for (const c of callee.contracts) {
                            if (c.kind === "pre" && c.condition) checkExpr(c.condition);
                        }
                    }
                }
            },
        });
    };
    for (const c of fn.contracts) checkExpr(c.condition);
    for (const e of fn.body) checkExpr(e);
    return found;
}

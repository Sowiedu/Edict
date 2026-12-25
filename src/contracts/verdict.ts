// =============================================================================
// Verification Verdict & Trust Certificate
// =============================================================================
// Machine-readable, tamper-evident verification certificate for Edict modules.
// Uses a pure-JS FIPS 180-4 SHA-256 implementation over canonical AST JSON so
// it runs identically across Node, Browser, and QuickJS with zero Node imports.

import type {
    EdictModule,
    Expression,
    ToolDef,
} from "../ast/nodes.js";
import { walkExpression } from "../ast/walk.js";
import { ALL_BUILTINS, BUILTIN_FUNCTIONS } from "../builtins/builtin-meta.js";
import type { AnalysisDiagnostic, StructuredError } from "../errors/structured-errors.js";

// =============================================================================
// Public Types
// =============================================================================

/**
 * Overall verification outcome for a module certificate.
 *
 * - `"verified"`: zero errors, zero skipped contracts, zero diagnostics, and zero trusted axioms.
 * - `"partial"`: zero errors, but at least one contract was skipped, a diagnostic was emitted,
 *   or an external/host trusted axiom was assumed without WASM proof.
 * - `"unverified"`: one or more compiler or contract verification errors occurred.
 */
export type VerdictStatus = "verified" | "partial" | "unverified";

/**
 * An external or host-runtime assumption accepted without formal proof.
 */
export interface TrustedAxiom {
    /** Classification of the trusted assumption. */
    kind: "external_import" | "host_builtin" | "effect_opaque";
    /** Originating module or host namespace (e.g. `"host"`, external module name). */
    module: string;
    /** Symbol name assumed without proof. */
    name: string;
    /** Structured reason explaining why this assumption is part of the trusted computing base. */
    reason: string;
}

/**
 * Verification disposition of an individual function contract (`pre` or `post`).
 */
export interface ContractVerdictEntry {
    /** Name of the function owning the contract (or callsite caller when skipped). */
    functionName: string;
    /** AST node ID of the contract (or function node ID for callsite-level skips). */
    contractId: string;
    /** Whether the contract is a precondition or postcondition. */
    kind: "pre" | "post";
    /** Verification outcome for this contract entry. */
    status: "proven" | "skipped" | "failed";
    /** Optional explanation when a contract is skipped or failed. */
    reason?: string;
}

/**
 * Machine-checkable safety and runtime guarantees derived for the module.
 */
export interface VerificationGuarantees {
    /** True when the module passes verification for sandboxed, bounds-checked Edict WASM. */
    memorySafe: boolean;
    /** True iff no function/tool declares `"io"` or `"reads"` and no nondeterministic builtin is called. */
    deterministic: boolean;
    /** Names of functions proven total (terminating without runtime traps). */
    totalFunctions: string[];
    /** True iff `trustedAxioms.length === 0` (the compiled WASM requires zero host imports). */
    zeroImportWasm: boolean;
    /** Count of runtime array bounds checks eliminated by static/SMT proof. */
    boundsChecksEliminated: number;
    /** Count of runtime division-by-zero checks eliminated by static/SMT proof. */
    divChecksEliminated: number;
}

/**
 * Tamper-evident verification verdict and trust certificate for an Edict module.
 */
export interface VerificationVerdict {
    /** Certificate schema version. */
    schemaVersion: "1.0";
    /** Name of the certified Edict module. */
    moduleName: string;
    /** Deterministic SHA-256 hex digest of the canonical module AST. */
    contentHash: string;
    /** Overall verification verdict status. */
    status: VerdictStatus;
    /** Contracts formally proven by SMT verification. */
    provenContracts: ContractVerdictEntry[];
    /** Contracts skipped during verification (e.g. unsupported parameters or earlier errors). */
    skippedContracts: ContractVerdictEntry[];
    /** All external imports, host builtins, and effect-opaque assumptions in the TCB. */
    trustedAxioms: TrustedAxiom[];
    /** Derived runtime and verification guarantees. */
    guarantees: VerificationGuarantees;
}

/**
 * Inputs used to construct a {@link VerificationVerdict} after compiler analysis.
 */
export interface BuildVerdictInput {
    /** The checked Edict module AST. */
    module: EdictModule;
    /** Non-fatal analysis diagnostics emitted during effect and contract checking. */
    diagnostics: AnalysisDiagnostic[];
    /** Compiler or verification errors, if any. */
    errors?: StructuredError[];
    /** Names of functions proven total by termination/totality analysis. */
    totalFunctions?: string[];
    /** Number of bounds checks statically eliminated during lowering/codegen. */
    boundsChecksEliminated?: number;
    /** Number of division-by-zero checks statically eliminated during lowering/codegen. */
    divChecksEliminated?: number;
}

// =============================================================================
// Schema-Driven Builtin Sets
// =============================================================================

/**
 * Set of builtin names tagged `nondeterministic: true` in the canonical builtin registry.
 * Derived directly from `ALL_BUILTINS` (random, clock, env, args, etc.).
 */
const NONDETERMINISTIC_BUILTINS: ReadonlySet<string> = new Set(
    ALL_BUILTINS.filter(b => b.nondeterministic === true).map(b => b.name),
);

/**
 * Phase-4 contract verification error discriminators.
 */
const CONTRACT_ERROR_KINDS: ReadonlySet<string> = new Set([
    "contract_failure",
    "verification_timeout",
    "undecidable_predicate",
    "precondition_not_met",
    "invalid_semantic_assertion",
]);

// =============================================================================
// Pure-JS SHA-256 (FIPS 180-4, zero Node dependencies)
// =============================================================================

/**
 * Derive FIPS 180-4 initial hash values (fractional parts of square roots of
 * the first 8 primes) and round constants (fractional parts of cube roots of
 * the first 64 primes) deterministically at module initialization.
 */
function buildSha256Tables(): { hInit: Uint32Array; kRound: Uint32Array } {
    const primes: number[] = [];
    let candidate = 2;
    while (primes.length < 64) {
        let isPrime = true;
        for (let d = 2; d * d <= candidate; d++) {
            if (candidate % d === 0) {
                isPrime = false;
                break;
            }
        }
        if (isPrime) primes.push(candidate);
        candidate++;
    }

    const hInit = new Uint32Array(8);
    for (let i = 0; i < 8; i++) {
        hInit[i] = Math.floor((Math.sqrt(primes[i]!) % 1) * 0x100000000) >>> 0;
    }

    const kRound = new Uint32Array(64);
    for (let i = 0; i < 64; i++) {
        kRound[i] = Math.floor((Math.cbrt(primes[i]!) % 1) * 0x100000000) >>> 0;
    }

    return { hInit, kRound };
}

const { hInit: SHA256_H_INIT, kRound: SHA256_K } = buildSha256Tables();
const sharedTextEncoder = typeof TextEncoder !== "undefined" ? new TextEncoder() : null;

function encodeUtf8(input: string): Uint8Array {
    if (sharedTextEncoder) {
        return sharedTextEncoder.encode(input);
    }
    const bytes: number[] = [];
    for (let i = 0; i < input.length; i++) {
        let cp = input.charCodeAt(i);
        if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < input.length) {
            const low = input.charCodeAt(i + 1);
            if (low >= 0xdc00 && low <= 0xdfff) {
                cp = 0x10000 + ((cp - 0xd800) << 10) + (low - 0xdc00);
                i++;
            }
        }
        if (cp < 0x80) {
            bytes.push(cp);
        } else if (cp < 0x800) {
            bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
        } else if (cp < 0x10000) {
            bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
        } else {
            bytes.push(
                0xf0 | (cp >> 18),
                0x80 | ((cp >> 12) & 0x3f),
                0x80 | ((cp >> 6) & 0x3f),
                0x80 | (cp & 0x3f),
            );
        }
    }
    return new Uint8Array(bytes);
}

function rotr32(x: number, n: number): number {
    return (x >>> n) | (x << (32 - n));
}

function sha256Hex(message: string): string {
    const data = encodeUtf8(message);
    const bitLen = data.length * 8;

    // Pad with 0x80, zero bytes, and 64-bit big-endian bit length to a multiple of 64 bytes
    const paddedLen = Math.ceil((data.length + 9) / 64) * 64;
    const padded = new Uint8Array(paddedLen);
    padded.set(data);
    padded[data.length] = 0x80;

    const view = new DataView(padded.buffer);
    view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
    view.setUint32(paddedLen - 4, bitLen >>> 0, false);

    let h0 = SHA256_H_INIT[0]!;
    let h1 = SHA256_H_INIT[1]!;
    let h2 = SHA256_H_INIT[2]!;
    let h3 = SHA256_H_INIT[3]!;
    let h4 = SHA256_H_INIT[4]!;
    let h5 = SHA256_H_INIT[5]!;
    let h6 = SHA256_H_INIT[6]!;
    let h7 = SHA256_H_INIT[7]!;

    const w = new Uint32Array(64);

    for (let offset = 0; offset < paddedLen; offset += 64) {
        for (let i = 0; i < 16; i++) {
            w[i] = view.getUint32(offset + i * 4, false);
        }
        for (let i = 16; i < 64; i++) {
            const w15 = w[i - 15]!;
            const w2 = w[i - 2]!;
            const s0 = rotr32(w15, 7) ^ rotr32(w15, 18) ^ (w15 >>> 3);
            const s1 = rotr32(w2, 17) ^ rotr32(w2, 19) ^ (w2 >>> 10);
            w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
        }

        let a = h0;
        let b = h1;
        let c = h2;
        let d = h3;
        let e = h4;
        let f = h5;
        let g = h6;
        let h = h7;

        for (let i = 0; i < 64; i++) {
            const s1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
            const ch = (e & f) ^ (~e & g);
            const temp1 = (h + s1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
            const s0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
            const maj = (a & b) ^ (a & c) ^ (b & c);
            const temp2 = (s0 + maj) >>> 0;

            h = g;
            g = f;
            f = e;
            e = (d + temp1) >>> 0;
            d = c;
            c = b;
            b = a;
            a = (temp1 + temp2) >>> 0;
        }

        h0 = (h0 + a) >>> 0;
        h1 = (h1 + b) >>> 0;
        h2 = (h2 + c) >>> 0;
        h3 = (h3 + d) >>> 0;
        h4 = (h4 + e) >>> 0;
        h5 = (h5 + f) >>> 0;
        h6 = (h6 + g) >>> 0;
        h7 = (h7 + h) >>> 0;
    }

    return [h0, h1, h2, h3, h4, h5, h6, h7]
        .map(v => v.toString(16).padStart(8, "0"))
        .join("");
}

// =============================================================================
// Canonical AST Serialization & Content Hashing
// =============================================================================

/**
 * Serialize any AST value into deterministic canonical JSON with sorted object
 * keys and `undefined` properties omitted.
 */
function canonicalizeAst(value: unknown): string {
    if (value === null || value === undefined) return "null";
    if (typeof value === "string") return JSON.stringify(value);
    if (typeof value === "number") {
        return Object.is(value, -0) ? "0" : JSON.stringify(value);
    }
    if (typeof value === "boolean") return value ? "true" : "false";
    if (Array.isArray(value)) {
        return "[" + value.map(canonicalizeAst).join(",") + "]";
    }
    if (typeof value === "object") {
        const obj = value as Record<string, unknown>;
        const keys = Object.keys(obj)
            .filter(k => obj[k] !== undefined)
            .sort();
        return (
            "{" +
            keys.map(k => JSON.stringify(k) + ":" + canonicalizeAst(obj[k])).join(",") +
            "}"
        );
    }
    return JSON.stringify(String(value));
}

/**
 * Compute the deterministic SHA-256 hex digest of an Edict module's canonical AST.
 *
 * Key ordering in JSON objects does not affect the hash, while any mutation to a
 * literal, identifier, type, effect, contract, import, or definition produces a
 * different digest. Runs identically in Node, browsers, and QuickJS.
 *
 * @param module - The Edict module AST to hash.
 * @returns 64-character lowercase hexadecimal SHA-256 digest.
 */
export function computeModuleContentHash(module: EdictModule): string {
    return sha256Hex(canonicalizeAst(module));
}

// =============================================================================
// AST Walking Helpers
// =============================================================================

function collectModuleExpressions(module: EdictModule): Expression[] {
    const exprs: Expression[] = [];
    for (const def of module.definitions) {
        switch (def.kind) {
            case "fn":
                for (const e of def.body) exprs.push(e);
                break;
            case "const":
                exprs.push(def.value);
                break;
            case "record":
                for (const field of def.fields) {
                    if (field.defaultValue) exprs.push(field.defaultValue);
                }
                break;
            case "enum":
                for (const variant of def.variants) {
                    for (const field of variant.fields) {
                        if (field.defaultValue) exprs.push(field.defaultValue);
                    }
                }
                break;
            case "type":
            case "tool":
                break;
        }
    }
    return exprs;
}

function getFailedContractId(err: StructuredError): string | null {
    switch (err.error) {
        case "contract_failure":
        case "verification_timeout":
        case "undecidable_predicate":
        case "precondition_not_met":
        case "invalid_semantic_assertion":
            return err.contractId;
        default:
            return null;
    }
}

// =============================================================================
// Verdict Builder & Integrity Verifier
// =============================================================================

/**
 * Build a machine-readable, tamper-evident {@link VerificationVerdict} certificate
 * from an Edict module and its analysis results.
 *
 * Trusted axioms and runtime guarantees are derived directly from the module AST,
 * `BUILTIN_FUNCTIONS`, and `ALL_BUILTINS`:
 * - Non-builtin `module.imports` become `"external_import"` trusted axioms.
 * - Called builtins whose `wasmImport[0] !== "__wasm"` become `"host_builtin"` trusted axioms.
 * - `tool_call` invocations become `"external_import"` trusted axioms.
 * - Effect-opaque diagnostics become `"effect_opaque"` trusted axioms.
 * - `zeroImportWasm` is `true` iff `trustedAxioms.length === 0`.
 * - `deterministic` is `true` iff no function/tool declares `"io"` or `"reads"` and no
 *   nondeterministic or `"io"`/`"reads"` builtin is called.
 *
 * @param input - Module AST, diagnostics, optional errors, and static optimization metrics.
 * @returns The completed {@link VerificationVerdict} certificate.
 */
export function buildVerificationVerdict(input: BuildVerdictInput): VerificationVerdict {
    const { module, diagnostics } = input;
    const errors = input.errors ?? [];
    const contentHash = computeModuleContentHash(module);

    const definedFnNames = new Set<string>();
    const toolDefsByName = new Map<string, ToolDef>();
    for (const def of module.definitions) {
        if (def.kind === "fn") {
            definedFnNames.add(def.name);
        } else if (def.kind === "tool") {
            toolDefsByName.set(def.name, def);
        }
    }

    // Deduplicated trusted axioms keyed by kind:module:name
    const axiomMap = new Map<string, TrustedAxiom>();
    const externalImportNames = new Set<string>();
    const addAxiom = (axiom: TrustedAxiom): void => {
        const key = `${axiom.kind}:${axiom.module}:${axiom.name}`;
        if (!axiomMap.has(key)) {
            axiomMap.set(key, axiom);
        }
    };

    // 1. Walk module.imports: every non-builtin external import becomes a TrustedAxiom
    for (const imp of module.imports) {
        for (const name of imp.names) {
            if (!BUILTIN_FUNCTIONS.has(name)) {
                externalImportNames.add(name);
                addAxiom({
                    kind: "external_import",
                    module: imp.module,
                    name,
                    reason: "External host import assumed without proof",
                });
            }
        }
    }

    // 2. Walk all call sites in module.definitions to detect host builtins and tool calls
    const calledNames = new Set<string>();
    for (const rootExpr of collectModuleExpressions(module)) {
        walkExpression(rootExpr, node => {
            if (node.kind === "call" && node.fn.kind === "ident") {
                const calleeName = node.fn.name;
                calledNames.add(calleeName);
                if (!definedFnNames.has(calleeName)) {
                    const builtin = BUILTIN_FUNCTIONS.get(calleeName);
                    if (builtin && builtin.wasmImport[0] !== "__wasm") {
                        addAxiom({
                            kind: "host_builtin",
                            module: builtin.wasmImport[0],
                            name: calleeName,
                            reason: "Host runtime builtin assumed without WASM proof",
                        });
                    }
                }
            } else if (node.kind === "tool_call") {
                const toolDef = toolDefsByName.get(node.tool);
                addAxiom({
                    kind: "external_import",
                    module: toolDef?.uri ?? "tool",
                    name: node.tool,
                    reason: "External host tool assumed without proof",
                });
            }
        });
    }

    // 3. Record effect-opaque diagnostics as trusted axioms
    for (const diag of diagnostics) {
        if (diag.diagnostic === "effect_skipped_unknown_callee") {
            addAxiom({
                kind: "effect_opaque",
                module: module.name,
                name: diag.detail ?? diag.functionName,
                reason: "Effect analysis skipped for unknown or higher-order callee",
            });
        } else if (diag.diagnostic === "effect_skipped_import") {
            const importName = diag.detail ?? diag.functionName;
            if (!externalImportNames.has(importName)) {
                addAxiom({
                    kind: "effect_opaque",
                    module: module.name,
                    name: importName,
                    reason: "Effect analysis skipped for imported callee",
                });
            }
        }
    }

    const trustedAxioms = [...axiomMap.values()].sort((a, b) => {
        if (a.kind !== b.kind) return a.kind.localeCompare(b.kind);
        if (a.module !== b.module) return a.module.localeCompare(b.module);
        return a.name.localeCompare(b.name);
    });

    // 4. Derive determinism from declared effects and called builtins
    let deterministic = true;
    for (const def of module.definitions) {
        if (def.kind === "fn" || def.kind === "tool") {
            if (def.effects.includes("io") || def.effects.includes("reads")) {
                deterministic = false;
                break;
            }
        }
    }
    if (deterministic) {
        for (const calleeName of calledNames) {
            if (definedFnNames.has(calleeName)) continue;
            if (NONDETERMINISTIC_BUILTINS.has(calleeName)) {
                deterministic = false;
                break;
            }
            const builtin = BUILTIN_FUNCTIONS.get(calleeName);
            if (builtin && builtin.type.effects.some(e => e === "io" || e === "reads")) {
                deterministic = false;
                break;
            }
        }
    }

    // 5. Partition contracts into proven vs skipped (excluding failed contracts)
    const failedContractIds = new Set<string>();
    let hasPreContractError = false;
    for (const err of errors) {
        const failedId = getFailedContractId(err);
        if (failedId !== null) {
            failedContractIds.add(failedId);
        }
        if (!CONTRACT_ERROR_KINDS.has(err.error)) {
            hasPreContractError = true;
        }
    }

    const contractSkipByFn = new Map<string, AnalysisDiagnostic>();
    for (const diag of diagnostics) {
        if (diag.diagnostic === "contract_skipped_unsupported_params" && !contractSkipByFn.has(diag.functionName)) {
            contractSkipByFn.set(diag.functionName, diag);
        }
    }

    const provenContracts: ContractVerdictEntry[] = [];
    const skippedContracts: ContractVerdictEntry[] = [];
    const matchedSkipDiagFns = new Set<string>();

    for (const def of module.definitions) {
        if (def.kind !== "fn") continue;
        const skipDiag = contractSkipByFn.get(def.name);
        for (const contract of def.contracts) {
            if (hasPreContractError) {
                skippedContracts.push({
                    functionName: def.name,
                    contractId: contract.id,
                    kind: contract.kind,
                    status: "skipped",
                    reason: "Contract verification not executed due to earlier compiler errors",
                });
            } else if (failedContractIds.has(contract.id)) {
                // Failed contract — excluded from provenContracts; overall status is "unverified"
                continue;
            } else if (skipDiag) {
                matchedSkipDiagFns.add(def.name);
                skippedContracts.push({
                    functionName: def.name,
                    contractId: contract.id,
                    kind: contract.kind,
                    status: "skipped",
                    reason: skipDiag.detail
                        ? `Unsupported parameter(s): ${skipDiag.detail}`
                        : "Unsupported parameter types for SMT contract verification",
                });
            } else {
                provenContracts.push({
                    functionName: def.name,
                    contractId: contract.id,
                    kind: contract.kind,
                    status: "proven",
                });
            }
        }
    }

    // Preserve callsite precondition skip diagnostics on functions without own contracts
    for (const [fnName, skipDiag] of contractSkipByFn) {
        if (!matchedSkipDiagFns.has(fnName)) {
            skippedContracts.push({
                functionName: fnName,
                contractId: skipDiag.nodeId,
                kind: "pre",
                status: "skipped",
                reason: skipDiag.detail
                    ? `Unsupported parameter(s) at callsite check: ${skipDiag.detail}`
                    : "Unsupported parameter types at callsite precondition check",
            });
        }
    }

    // 6. Derive overall VerdictStatus
    let status: VerdictStatus;
    if (errors.length > 0) {
        status = "unverified";
    } else if (
        skippedContracts.length > 0 ||
        trustedAxioms.length > 0 ||
        diagnostics.length > 0
    ) {
        status = "partial";
    } else {
        status = "verified";
    }

    const guarantees: VerificationGuarantees = {
        memorySafe: errors.length === 0,
        deterministic,
        totalFunctions: input.totalFunctions ? [...input.totalFunctions] : [],
        zeroImportWasm: trustedAxioms.length === 0,
        boundsChecksEliminated: input.boundsChecksEliminated ?? 0,
        divChecksEliminated: input.divChecksEliminated ?? 0,
    };

    return {
        schemaVersion: "1.0",
        moduleName: module.name,
        contentHash,
        status,
        provenContracts,
        skippedContracts,
        trustedAxioms,
        guarantees,
    };
}

/**
 * Verify that a {@link VerificationVerdict} certificate matches the given Edict
 * module AST by recomputing the canonical SHA-256 content hash.
 *
 * Returns `false` if any literal, contract, import, effect, or definition in the
 * module was modified after the certificate was issued, preventing stale-cache
 * soundness holes.
 *
 * @param module - The Edict module AST to authenticate against the certificate.
 * @param verdict - The previously issued {@link VerificationVerdict} certificate.
 * @returns `true` iff the recomputed canonical SHA-256 digest matches `verdict.contentHash`.
 */
export function verifyVerdictIntegrity(
    module: EdictModule,
    verdict: VerificationVerdict,
): boolean {
    if (!verdict || typeof verdict.contentHash !== "string") {
        return false;
    }
    return computeModuleContentHash(module) === verdict.contentHash;
}

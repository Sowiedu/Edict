// =============================================================================
// Bridge Handler — Generate zero-dependency TypeScript bridge + ABI manifest
// =============================================================================

import { check } from "../../check.js";
import type { StructuredError } from "../../errors/structured-errors.js";
import {
    generateTsBridge,
    buildAbiManifest,
    type AbiManifest,
    type TsBridgeOptions,
} from "../../codegen/ts-bridge.js";

/** Structured result returned by {@link handleEmitBridge}. */
export interface EmitBridgeResult {
    ok: boolean;
    /** Generated standalone TypeScript bridge source code (present when `ok` is true). */
    bridgeTs?: string;
    /** Versioned ABI manifest with deterministic signed 32-bit FNV-1a hash (present when `ok` is true). */
    abiManifest?: AbiManifest;
    /** Structured compiler errors if checking the AST failed. */
    errors?: StructuredError[];
}

/**
 * Check an Edict AST (full or compact format) and emit its standalone
 * TypeScript bridge together with the versioned {@link AbiManifest}.
 *
 * @param ast - The Edict JSON AST to check and generate a bridge for
 * @param options - Optional TypeScript bridge generation settings
 * @returns `{ ok: true, bridgeTs, abiManifest }` or `{ ok: false, errors }`
 */
export async function handleEmitBridge(
    ast: unknown,
    options?: TsBridgeOptions,
): Promise<EmitBridgeResult> {
    const checkResult = await check(ast);
    if (!checkResult.ok || !checkResult.module) {
        return { ok: false, errors: checkResult.errors };
    }

    const abiManifest = buildAbiManifest(checkResult.module);
    const bridgeTs = generateTsBridge(checkResult.module, options);

    return {
        ok: true,
        bridgeTs,
        abiManifest,
    };
}

// =============================================================================
// Codegen Types - Shared types for WASM code generation
// =============================================================================

import * as binaryen from "./wasm-encoder.js";
import type { StructuredError } from "../errors/structured-errors.js";
import type { TypeExpr } from "../ast/types.js";
import type { TypedModuleInfo } from "../checker/check.js";
import type { AbiManifest } from "./ts-bridge.js";

// =============================================================================
// Edict → WASM type mapping
// =============================================================================

/** Map an Edict type expression to its runtime WebAssembly scalar type. */
export function edictTypeToWasm(type: TypeExpr): binaryen.Type {
    if (type.kind === "basic") {
        switch (type.name) {
            case "Int":
                return binaryen.i32;
            case "Int64":
                return binaryen.i64;
            case "Float":
                return binaryen.f64;
            case "Bool":
                return binaryen.i32;
            case "String":
                return binaryen.i32;
            case "Void":
                return binaryen.none;
            case "Bytes":
                return binaryen.i32;
        }
    }
    if (type.kind === "option") {
        return binaryen.i32; // heap pointer to tagged union
    }
    if (type.kind === "unit_type") {
        // Unit types erase to their underlying base type at runtime - zero cost
        return type.base === "Float" ? binaryen.f64 : binaryen.i32;
    }
    if (type.kind === "confidence") {
        return edictTypeToWasm(type.base);
    }
    if (type.kind === "provenance") {
        return edictTypeToWasm(type.base);
    }
    if (type.kind === "fresh") {
        return edictTypeToWasm(type.base);
    }
    if (type.kind === "capability") {
        // Capability tokens erase completely at runtime - phantom i32 param (zero cost)
        return binaryen.i32;
    }
    return binaryen.i32;
}

// =============================================================================
// Result types
// =============================================================================

export interface CompileSuccess {
    ok: true;
    wasm: Uint8Array;
    /** Versioned ABI manifest describing all exported WASM functions and their ABI hash. */
    abiManifest?: AbiManifest;
    /** WAT text for debugging - only emitted if CompileOptions.emitWat is true. */
    wat?: string;
    /** Debug metadata - maps WASM function names to AST nodeIds. Only present when debugMode is true. */
    debugMetadata?: DebugMetadata;
}

/** Maps WASM function names to their AST node IDs for crash location mapping. */
export interface DebugMetadata {
    fnMap: Record<string, string>;
}

export interface CompileFailure {
    ok: false;
    errors: StructuredError[];
}

export type CompileResult = CompileSuccess | CompileFailure;

/** Options for WASM code generation. */
export interface CompileOptions {
    /** Maximum WASM memory pages (64KB each). Default: 4096 (= 256 MiB). */
    maxMemoryPages?: number;
    /** Emit WAT text alongside binary. Default: false. */
    emitWat?: boolean;
    /** Optional side-table of inferred types from type checker (retained for caller compatibility). */
    typeInfo?: TypedModuleInfo;
    /** Enable debug instrumentation - injects __trace_enter/__trace_exit calls for call stack tracking. */
    debugMode?: boolean;
    /**
     * AST node IDs statically proven safe by `analyzeProvenSafeChecks` (e.g.,
     * `array_get` and `bytes_*_at` calls proven in-bounds). Stage 2 codegen
     * eliminates redundant runtime bounds checks for these nodes.
     */
    provenSafeNodes?: ReadonlySet<string>;
}

// =============================================================================
// Codegen Types — Shared types for the WASM code generator
// =============================================================================
// Extracted from codegen.ts for modularity.

import * as binaryen from "./wasm-encoder.js";
import type { StructuredError } from "../errors/structured-errors.js";
import type { StringTable } from "./string-table.js";
import type { TypeExpr } from "../ast/types.js";
import type { IRExpr } from "../ir/types.js";
import type { TypedModuleInfo } from "../checker/check.js";
import type { AbiManifest } from "./ts-bridge.js";

// =============================================================================
// Edict → WASM type mapping
// =============================================================================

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
                // Strings are (ptr, len) → we use i32 for the pointer.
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
        // Unit types erase to their underlying base type at runtime — zero cost
        return type.base === "Float" ? binaryen.f64 : binaryen.i32;
    }
    if (type.kind === "confidence") {
        // Confidence types erase to their underlying base type at runtime — zero cost
        return edictTypeToWasm(type.base);
    }
    if (type.kind === "provenance") {
        // Provenance types erase to their underlying base type at runtime — zero cost
        return edictTypeToWasm(type.base);
    }
    if (type.kind === "fresh") {
        // Freshness types erase to their underlying base type at runtime — zero cost
        return edictTypeToWasm(type.base);
    }
    if (type.kind === "capability") {
        // Capability tokens erase completely at runtime — phantom i32 param (zero cost)
        return binaryen.i32;
    }
    // Fallback for anything else
    return binaryen.i32;
}

/**
 * Return true if an IR expression leaves no value on the WASM operand stack
 * (e.g., `let` bindings, `Void`-typed expressions, or calls to `binaryen.none`
 * functions/imports) and therefore must NOT be wrapped in `mod.drop(...)`.
 */
export function isVoidWasmExpr(expr: IRExpr, cc: CompilationContext): boolean {
    if (expr.kind === "ir_let") return true;
    if (edictTypeToWasm(expr.resolvedType) === binaryen.none) return true;
    if (expr.kind === "ir_call" && expr.callKind !== "indirect" && expr.fn.kind === "ir_ident") {
        return cc.fnSigs.get(expr.fn.name)?.returnType === binaryen.none;
    }
    return false;
}

// =============================================================================
// Compilation context (per-compile() invocation state)
// =============================================================================

/**
 * Bundles the compile-wide state shared across all expression compilers.
 * Created once per `compile()` call. `FunctionContext` is separate because
 * it changes per function/lambda scope.
 */
export interface CompilationContext {
    readonly mod: binaryen.Module;
    readonly strings: StringTable;
    readonly fnSigs: Map<string, FunctionSig>;
    readonly errors: StructuredError[];
    readonly constGlobals: Map<string, binaryen.Type>;
    readonly recordLayouts: Map<string, RecordLayout>;
    readonly enumLayouts: Map<string, EnumLayout>;
    readonly fnTableIndices: Map<string, number>;
    readonly tableFunctions: string[];
    /** AST node IDs statically proven safe (e.g., bounds-check-free `array_get` calls) */
    readonly provenSafeNodes?: ReadonlySet<string>;
}

// =============================================================================
// Result types
// =============================================================================

export interface CompileSuccess {
    ok: true;
    wasm: Uint8Array;
    /** Versioned ABI manifest describing all exported WASM functions and their ABI hash. */
    abiManifest?: AbiManifest;
    wat?: string; // WAT text for debugging — only emitted if CompileOptions.emitWat is true
    /** Debug metadata — maps WASM function names to AST nodeIds. Only present when debugMode is true. */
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

/** Options for WASM code generation */
export interface CompileOptions {
    /** Maximum WASM memory pages (64KB each). Default: 256 (= 16MB) */
    maxMemoryPages?: number;
    /** Emit WAT text alongside binary. Default: false */
    emitWat?: boolean;
    /** Side-table of inferred types from type checker */
    typeInfo?: TypedModuleInfo;
    /** Enable debug instrumentation — injects __trace_enter/__trace_exit calls for call stack tracking */
    debugMode?: boolean;
    /** Compiler backend selection. Defaults to "self-hosted" (Stage 2 WASM) when available. */
    backend?: "self-hosted" | "typescript";
    /**
     * AST node IDs statically proven safe by `analyzeProvenSafeChecks` (e.g.,
     * `array_get` calls proven in-bounds). Codegen eliminates redundant runtime
     * bounds checks for these nodes by emitting direct unchecked memory loads.
     */
    provenSafeNodes?: ReadonlySet<string>;
}

/** Context for automatic self-tail-call optimization (TCO). */
export interface TcoContext {
    readonly fnName: string;
    readonly loopLabel: string;
    readonly paramLocalIndices: number[];
    readonly tempLocalIndices: number[];
    readonly paramWasmTypes: binaryen.Type[];
    readonly returnType: binaryen.Type;
    /** Map from param slot index (0-based) to { paramName, ownedLocalIdx } for COW reuse. */
    readonly ownedParams?: ReadonlyMap<number, { paramName: string; ownedLocalIdx: number }>;
    /**
     * Present on pure functions: lets an iteration that is about to write an array it
     * does not own leave the loop, copy that array once, and run again from the start.
     */
    readonly acquire?: TcoAcquire;
}

/** Out-of-loop ownership acquisition for in-place array writes. */
export interface TcoAcquire {
    /** Label that leaves the loop to acquire `slotLocal`. */
    readonly label: string;
    /** Local holding the parameter slot (1-based) to copy. */
    readonly slotLocal: number;
    /** Copy-on-write helper per parameter slot (0-based), filled while the body compiles. */
    readonly helpers: Map<number, { cowName: string; elemKind: "i32" | "f64" }>;
}

// =============================================================================
// Function signature registry (for cross-function call return types)
// =============================================================================

export interface FunctionSig {
    returnType: binaryen.Type;
    paramTypes?: binaryen.Type[];
}

// =============================================================================
// Layout types (for heap-allocated records, enums, tuples)
// =============================================================================

export interface LocalEntry {
    index: number;
    type: binaryen.Type;
    edictTypeName?: string;
    /** Full Edict type — used for tuple element access type resolution */
    edictType?: TypeExpr;
}

export interface FieldLayout {
    name: string;
    offset: number;
    wasmType: binaryen.Type;
}

export interface EnumVariantLayout {
    name: string;
    tag: number;
    fields: FieldLayout[];
    totalSize: number;
}

export interface EnumLayout {
    variants: EnumVariantLayout[];
}

export interface RecordLayout {
    fields: FieldLayout[];
    totalSize: number;
}

// =============================================================================
// Function context (per-function local variable scope)
// =============================================================================

/**
 * Manages per-function local variables and their WASM indices.
 * Compile-wide state (layouts, globals, table indices) lives in
 * `CompilationContext` — not here.
 */
export class FunctionContext {
    private nextIndex: number;
    private locals = new Map<string, LocalEntry>();
    readonly varTypes: binaryen.Type[] = [];
    /** True when the function body is a self-tail-call loop, so runtime helpers inline into it. */
    readonly isLoop: boolean;

    constructor(
        params: { name: string; wasmType: binaryen.Type; edictTypeName?: string; edictType?: TypeExpr }[],
        isLoop = false,
    ) {
        this.isLoop = isLoop;
        this.nextIndex = 0;
        for (const p of params) {
            this.locals.set(p.name, { index: this.nextIndex, type: p.wasmType, edictTypeName: p.edictTypeName, edictType: p.edictType });
            this.nextIndex++;
        }
    }

    getLocal(name: string): LocalEntry | undefined {
        return this.locals.get(name);
    }

    addLocal(name: string, type: binaryen.Type, edictTypeName?: string, edictType?: TypeExpr): number {
        const index = this.nextIndex++;
        this.locals.set(name, { index, type, edictTypeName, edictType });
        this.varTypes.push(type);
        return index;
    }
}

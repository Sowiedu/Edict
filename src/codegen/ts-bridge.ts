// =============================================================================
// Zero-Dependency TypeScript Bridge Generator
// =============================================================================
// Generates a standalone TypeScript wrapper for a compiled Edict WASM module.
// Zero external imports (no edict-lang, no z3-solver, no MCP SDK).
//
// Matches Edict's exact WASM linear-memory ABI:
// - Strings:  [len: i32 (LE)][utf8 bytes...] allocated via __alloc(4 + byteLen)
//             (with fallback to __get_heap_ptr/__set_heap_ptr + 8-byte alignment
//             + memory.grow if __alloc is not exported).
// - Records:  fields at fieldIndex * 8 bytes (i32 / i64 / f64 little-endian).
// - Enums:    tag (i32) at offset 0, variant fields at 8 + fieldIndex * 8 bytes.
// - Option:   None = tag 0 (8B), Some(v) = tag 1 with value at offset 8 (16B).
// - Result:   Ok(v) = tag 0 with value at offset 8 (16B),
//             Err(e) = tag 1 with error at offset 8 (16B).
// - Arrays:   growable layout [ARRAY_MAGIC: i32][cap: i32][len: i32][elem0]...
//             where the array pointer points to [len: i32]. Elements are 4-byte
//             i32 slots for i32-represented types, or 8-byte f64/i64 slots for
//             Array<Float> and Array<Int64> (totalSize = 12 + cap * 8).
// - Tuples:   elements at elementIndex * 8 bytes (i32 / i64 / f64 little-endian).
// - Exports:  'main' (if present) plus any FunctionDef with `export: true`,
//             invoked with clean __env-free WASM export signatures.

import type {
    EdictModule,
    FunctionDef,
    RecordDef,
    EnumDef,
    TypeDef,
} from "../ast/nodes.js";
import type { TypeExpr } from "../ast/types.js";
import { ARRAY_MAGIC } from "./wasm-runtime-builtins.js";

// =============================================================================
// Public Options & Types
// =============================================================================

/** Options controlling generated TypeScript bridge code. */
export interface TsBridgeOptions {
    /**
     * Default value for `autoResetHeap` when callers do not pass it to
     * `createBridge` / `loadBridge`. Defaults to `true` (ideal for pure
     * request-scoped calls).
     */
    defaultAutoResetHeap?: boolean;
    /**
     * Name of the generated TypeScript interface describing the bridge object.
     * Defaults to `"EdictBridge"`.
     */
    bridgeInterfaceName?: string;
    /**
     * Alias for `bridgeInterfaceName`. Used when `bridgeInterfaceName` is not
     * specified. Defaults to `"EdictBridge"`.
     */
    interfaceName?: string;
    /**
     * Optional compiled WASM binary to embed directly as base64 inside the
     * generated TypeScript bridge. When provided, the generated file exports
     * `getEmbeddedWasmBytes()` and makes the WASM binary argument optional in
     * `loadBridge()` and `loadBridgeSync()`, enabling zero-config single-file
     * imports in browsers, Vite, Vitest, Node.js, Deno, Bun, and edge workers.
     */
    embedWasm?: Uint8Array;
}

/** WASM signature entry for a single exported function in an ABI manifest. */
export interface AbiExportEntry {
    /** Exported WASM function name. */
    name: string;
    /** Parameter WASM value types in declaration order (excluding internal `__env`). */
    params: ("i32" | "i64" | "f64")[];
    /** Return WASM value type (`"void"` for empty-body functions without returnType). */
    returnType: "i32" | "i64" | "f64" | "void";
}

/** Versioned ABI manifest describing all exported WASM functions of an Edict module. */
export interface AbiManifest {
    /** Edict WASM ABI format version (`2` = clean `__env`-free trampolines + `__alloc`). */
    abiVersion: 2;
    /** Deterministic signed 32-bit FNV-1a hash over export names, param types, and return types. */
    abiHash: number;
    /** Exported functions sorted deterministically by name. */
    exports: AbiExportEntry[];
}

const ABI_TEXT_ENCODER = new TextEncoder();

/**
 * Compute a deterministic signed 32-bit FNV-1a hash over an ABI manifest's
 * version and exported function signatures (export names, parameter WASM types,
 * and return WASM types).
 *
 * The returned signed 32-bit integer matches the exact JS number returned by
 * WebAssembly's exported `i32` `__abi_hash()` function.
 *
 * @param manifest - ABI manifest fields excluding `abiHash`
 * @returns Signed 32-bit FNV-1a hash (`-2147483648` to `2147483647`)
 */
export function computeAbiHash(manifest: Omit<AbiManifest, "abiHash">): number {
    const sorted = [...manifest.exports].sort((a, b) =>
        a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    let canonical = `v${manifest.abiVersion}|`;
    for (const entry of sorted) {
        canonical += `${JSON.stringify(entry.name)}(${entry.params.join(",")})->${entry.returnType};`;
    }
    const bytes = ABI_TEXT_ENCODER.encode(canonical);
    let hash = 0x811c9dc5;
    for (let i = 0; i < bytes.length; i++) {
        hash ^= bytes[i]!;
        hash = Math.imul(hash, 0x01000193);
    }
    return hash | 0;
}

/**
 * Build a versioned {@link AbiManifest} from an Edict module AST.
 *
 * Includes `'main'` (if present) and every `FunctionDef` marked with
 * `export: true`, resolving module type aliases and zero-cost wrapper types to
 * their exact WASM scalar kinds (`"i32"`, `"i64"`, `"f64"`, or `"void"`).
 *
 * @param module - The Edict module AST to inspect
 * @returns Versioned ABI manifest with computed signed 32-bit `abiHash`
 */
export function buildAbiManifest(module: EdictModule): AbiManifest {
    const index: ModuleTypeIndex = {
        records: new Map(),
        enums: new Map(),
        aliases: new Map(),
    };
    const exportedFns: FunctionDef[] = [];
    const seenExports = new Set<string>();

    for (const def of module.definitions) {
        switch (def.kind) {
            case "record":
                index.records.set(def.name, def);
                break;
            case "enum":
                index.enums.set(def.name, def);
                break;
            case "type":
                index.aliases.set(def.name, def);
                break;
            case "fn":
                if (isExportedFunction(def) && !seenExports.has(def.name)) {
                    seenExports.add(def.name);
                    exportedFns.push(def);
                }
                break;
        }
    }

    const exports: AbiExportEntry[] = exportedFns
        .map((fn) => {
            const params = fn.params.map((p) =>
                slotWasmKind(p.type ?? DEFAULT_INT_TYPE, index),
            );
            const isVoid = fn.body.length === 0 && !fn.returnType;
            const returnType: AbiExportEntry["returnType"] = isVoid
                ? "void"
                : slotWasmKind(fn.returnType ?? DEFAULT_INT_TYPE, index);
            return { name: fn.name, params, returnType };
        })
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    const abiHash = computeAbiHash({ abiVersion: 2, exports });
    return { abiVersion: 2, abiHash, exports };
}

// =============================================================================
// Internal Helpers & Type Analysis
// =============================================================================

const JS_RESERVED_WORDS = new Set([
    "break", "case", "catch", "class", "const", "continue", "debugger", "default",
    "delete", "do", "else", "enum", "export", "extends", "false", "finally", "for",
    "function", "if", "import", "in", "instanceof", "new", "null", "return", "super",
    "switch", "this", "throw", "true", "try", "typeof", "var", "void", "while",
    "with", "yield", "let", "static", "implements", "interface", "package", "private",
    "protected", "public", "await",
]);

const VALID_JS_IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

const DEFAULT_INT_TYPE: TypeExpr = { kind: "basic", name: "Int" };

type SlotWasmKind = "i32" | "i64" | "f64";

interface ModuleTypeIndex {
    records: Map<string, RecordDef>;
    enums: Map<string, EnumDef>;
    aliases: Map<string, TypeDef>;
}

interface HelperUsage {
    needsAlloc: boolean;
    needsGetViews: boolean;
    needsReadString: boolean;
    needsWriteString: boolean;
    needsResultType: boolean;
    readRecords: Set<string>;
    writeRecords: Set<string>;
    readEnums: Set<string>;
    writeEnums: Set<string>;
}

function isExportedFunction(fn: FunctionDef): boolean {
    if (fn.name === "main") return true;
    return (fn as FunctionDef & { export?: boolean }).export === true;
}

function hoistedFnIdent(name: string, index: number): string {
    return VALID_JS_IDENT.test(name) ? `__fn_${name}` : `__fn_${index}`;
}

/**
 * Determine whether an exported function only accepts and returns pure scalar
 * WASM values (Int, Int64, Float, Bool, or void) with no heap marshalling.
 */
function isScalarOnlyFunction(fn: FunctionDef, index: ModuleTypeIndex): boolean {
    for (const p of fn.params) {
        if (isHeapType(p.type ?? DEFAULT_INT_TYPE, index)) {
            return false;
        }
    }
    const isVoid = fn.body.length === 0 && !fn.returnType;
    if (!isVoid && isHeapType(fn.returnType ?? DEFAULT_INT_TYPE, index)) {
        return false;
    }
    return true;
}

function safeParamIdent(name: string, index: number): string {
    if (!VALID_JS_IDENT.test(name) || JS_RESERVED_WORDS.has(name)) {
        return `_${name.replace(/[^A-Za-z0-9_$]/g, "_") || `arg${index}`}`;
    }
    return name;
}

function formatPropKey(name: string): string {
    return VALID_JS_IDENT.test(name) ? name : JSON.stringify(name);
}

function formatPropAccess(objExpr: string, name: string): string {
    return VALID_JS_IDENT.test(name) ? `${objExpr}.${name}` : `${objExpr}[${JSON.stringify(name)}]`;
}

/**
 * Unwrap zero-cost erased wrapper types and module type aliases to get the
 * runtime-significant TypeExpr.
 */
function resolveRuntimeType(
    type: TypeExpr,
    index: ModuleTypeIndex,
    seen: Set<string> = new Set(),
): TypeExpr {
    switch (type.kind) {
        case "refined":
        case "confidence":
        case "provenance":
        case "fresh":
            return resolveRuntimeType(type.base, index, seen);
        case "unit_type":
            return { kind: "basic", name: type.base };
        case "named": {
            const alias = index.aliases.get(type.name);
            if (alias && !seen.has(type.name)) {
                const nextSeen = new Set(seen);
                nextSeen.add(type.name);
                return resolveRuntimeType(alias.definition, index, nextSeen);
            }
            return type;
        }
        default:
            return type;
    }
}

/**
 * Return the WASM scalar slot kind for a runtime TypeExpr.
 */
function slotWasmKind(type: TypeExpr, index: ModuleTypeIndex): SlotWasmKind {
    const rt = resolveRuntimeType(type, index);
    if (rt.kind === "basic") {
        if (rt.name === "Float") return "f64";
        if (rt.name === "Int64") return "i64";
    }
    return "i32";
}

/**
 * Return the WASM parameter/return TS type ("number" | "bigint").
 */
function wasmTsType(type: TypeExpr, index: ModuleTypeIndex): "number" | "bigint" {
    return slotWasmKind(type, index) === "i64" ? "bigint" : "number";
}

/**
 * Convert an Edict TypeExpr into its generated TypeScript type expression.
 */
function typeToTs(type: TypeExpr, index: ModuleTypeIndex): string {
    switch (type.kind) {
        case "basic":
            switch (type.name) {
                case "Int":
                case "Float":
                    return "number";
                case "Int64":
                    return "bigint";
                case "Bool":
                    return "boolean";
                case "String":
                    return "string";
            }
        case "named":
            return type.name;
        case "array":
            return `Array<${typeToTs(type.element, index)}>`;
        case "option":
            return `(${typeToTs(type.inner, index)}) | null`;
        case "result":
            return `EdictResult<${typeToTs(type.ok, index)}, ${typeToTs(type.err, index)}>`;
        case "tuple":
            return `[${type.elements.map((e) => typeToTs(e, index)).join(", ")}]`;
        case "unit_type":
            return "number";
        case "refined":
        case "confidence":
        case "provenance":
        case "fresh":
            return typeToTs(type.base, index);
        case "capability":
        case "fn_type":
        case "type_var":
            return "number";
    }
}

/**
 * Determine whether a TypeExpr requires heap marshalling when passed to or
 * returned from WASM.
 */
function isHeapType(type: TypeExpr, index: ModuleTypeIndex): boolean {
    const rt = resolveRuntimeType(type, index);
    switch (rt.kind) {
        case "basic":
            return rt.name === "String";
        case "named":
            return index.records.has(rt.name) || index.enums.has(rt.name);
        case "array":
        case "option":
        case "result":
        case "tuple":
            return true;
        default:
            return false;
    }
}

/**
 * Record all runtime helpers needed for reading (`dir === "read"`) or writing
 * (`dir === "write"`) a value of `type`, traversing nested types transitively.
 */
function markTypeUsage(
    type: TypeExpr,
    dir: "read" | "write",
    index: ModuleTypeIndex,
    usage: HelperUsage,
): void {
    const rt = resolveRuntimeType(type, index);
    switch (rt.kind) {
        case "basic":
            if (rt.name === "String") {
                usage.needsGetViews = true;
                if (dir === "read") {
                    usage.needsReadString = true;
                } else {
                    usage.needsWriteString = true;
                    usage.needsAlloc = true;
                }
            }
            break;
        case "named": {
            const rec = index.records.get(rt.name);
            if (rec) {
                const set = dir === "read" ? usage.readRecords : usage.writeRecords;
                if (set.has(rec.name)) return;
                set.add(rec.name);
                usage.needsGetViews = true;
                if (dir === "write") usage.needsAlloc = true;
                for (const f of rec.fields) {
                    markTypeUsage(f.type, dir, index, usage);
                }
                return;
            }
            const en = index.enums.get(rt.name);
            if (en) {
                const set = dir === "read" ? usage.readEnums : usage.writeEnums;
                if (set.has(en.name)) return;
                set.add(en.name);
                usage.needsGetViews = true;
                if (dir === "write") usage.needsAlloc = true;
                for (const v of en.variants) {
                    for (const f of v.fields) {
                        markTypeUsage(f.type, dir, index, usage);
                    }
                }
            }
            break;
        }
        case "array":
            usage.needsGetViews = true;
            if (dir === "write") usage.needsAlloc = true;
            markTypeUsage(rt.element, dir, index, usage);
            break;
        case "option":
            usage.needsGetViews = true;
            if (dir === "write") usage.needsAlloc = true;
            markTypeUsage(rt.inner, dir, index, usage);
            break;
        case "result":
            usage.needsResultType = true;
            usage.needsGetViews = true;
            if (dir === "write") usage.needsAlloc = true;
            markTypeUsage(rt.ok, dir, index, usage);
            markTypeUsage(rt.err, dir, index, usage);
            break;
        case "tuple":
            usage.needsGetViews = true;
            if (dir === "write") usage.needsAlloc = true;
            for (const el of rt.elements) {
                markTypeUsage(el, dir, index, usage);
            }
            break;
    }
}

/**
 * Scan any TypeExpr (including inside record/enum/alias definitions) to check if
 * `EdictResult<T, E>` should be emitted.
 */
function markResultTypesInTypeExpr(type: TypeExpr, usage: HelperUsage): void {
    switch (type.kind) {
        case "result":
            usage.needsResultType = true;
            markResultTypesInTypeExpr(type.ok, usage);
            markResultTypesInTypeExpr(type.err, usage);
            break;
        case "array":
            markResultTypesInTypeExpr(type.element, usage);
            break;
        case "option":
            markResultTypesInTypeExpr(type.inner, usage);
            break;
        case "tuple":
            for (const el of type.elements) markResultTypesInTypeExpr(el, usage);
            break;
        case "refined":
        case "confidence":
        case "provenance":
        case "fresh":
            markResultTypesInTypeExpr(type.base, usage);
            break;
        case "fn_type":
            for (const p of type.params) markResultTypesInTypeExpr(p, usage);
            markResultTypesInTypeExpr(type.returnType, usage);
            break;
    }
}

// =============================================================================
// Value Marshalling Code Emitters
// =============================================================================

/**
 * Emit a TS expression converting a raw WASM value (`rawExpr`: i32/i64/f64)
 * into its idiomatic TypeScript value of `type`.
 */
function emitDecodeWasmValue(
    rawExpr: string,
    type: TypeExpr,
    index: ModuleTypeIndex,
): string {
    const rt = resolveRuntimeType(type, index);
    switch (rt.kind) {
        case "basic":
            switch (rt.name) {
                case "Int":
                case "Float":
                case "Int64":
                    return rawExpr;
                case "Bool":
                    return `(${rawExpr} !== 0)`;
                case "String":
                    return `__readString(${rawExpr})`;
            }
        case "named":
            if (index.records.has(rt.name)) {
                return `__readRecord_${rt.name}(${rawExpr})`;
            }
            if (index.enums.has(rt.name)) {
                return `__readEnum_${rt.name}(${rawExpr})`;
            }
            return rawExpr;
        case "array": {
            const elemKind = slotWasmKind(rt.element, index);
            if (elemKind === "f64") {
                return `((__arrPtr: number): ${typeToTs(rt, index)} => { `
                    + `const { dv: __dv } = __getViews(); `
                    + `const __len = __dv.getInt32(__arrPtr, true); `
                    + `const __out: ${typeToTs(rt, index)} = []; `
                    + `for (let __i = 0; __i < __len; __i++) { `
                    + `__out.push(__dv.getFloat64(__arrPtr + 4 + __i * 8, true)); `
                    + `} return __out; })(${rawExpr})`;
            }
            if (elemKind === "i64") {
                return `((__arrPtr: number): ${typeToTs(rt, index)} => { `
                    + `const { dv: __dv } = __getViews(); `
                    + `const __len = __dv.getInt32(__arrPtr, true); `
                    + `const __out: ${typeToTs(rt, index)} = []; `
                    + `for (let __i = 0; __i < __len; __i++) { `
                    + `__out.push(__dv.getBigInt64(__arrPtr + 4 + __i * 8, true)); `
                    + `} return __out; })(${rawExpr})`;
            }
            const elemDecode = emitDecodeWasmValue("__elem", rt.element, index);
            return `((__arrPtr: number): ${typeToTs(rt, index)} => { `
                + `const { dv: __dv } = __getViews(); `
                + `const __len = __dv.getInt32(__arrPtr, true); `
                + `const __out: ${typeToTs(rt, index)} = []; `
                + `for (let __i = 0; __i < __len; __i++) { `
                + `const __elem = __dv.getInt32(__arrPtr + 4 + __i * 4, true); `
                + `__out.push(${elemDecode}); `
                + `} return __out; })(${rawExpr})`;
        }
        case "option": {
            const innerLoad = emitLoadSlot("__dv", "__optPtr", 8, rt.inner, index);
            return `((__optPtr: number): ${typeToTs(rt, index)} => { `
                + `const { dv: __dv } = __getViews(); `
                + `if (__dv.getInt32(__optPtr, true) === 0) return null; `
                + `return ${innerLoad}; })(${rawExpr})`;
        }
        case "result": {
            const okLoad = emitLoadSlot("__dv", "__resPtr", 8, rt.ok, index);
            const errLoad = emitLoadSlot("__dv", "__resPtr", 8, rt.err, index);
            return `((__resPtr: number): ${typeToTs(rt, index)} => { `
                + `const { dv: __dv } = __getViews(); `
                + `if (__dv.getInt32(__resPtr, true) === 0) { return { ok: true, value: ${okLoad} }; } `
                + `return { ok: false, error: ${errLoad} }; })(${rawExpr})`;
        }
        case "tuple": {
            const loads = rt.elements.map((el, i) => emitLoadSlot("__dv", "__tupPtr", i * 8, el, index));
            return `((__tupPtr: number): ${typeToTs(rt, index)} => { `
                + `const { dv: __dv } = __getViews(); `
                + `return [${loads.join(", ")}]; })(${rawExpr})`;
        }
        default:
            return rawExpr;
    }
}

/**
 * Emit a TS expression reading a value of `type` from an 8-byte slot at
 * `ptrExpr + offset` via `dvExpr`.
 */
function emitLoadSlot(
    dvExpr: string,
    ptrExpr: string,
    offset: number,
    type: TypeExpr,
    index: ModuleTypeIndex,
): string {
    const addr = offset === 0 ? ptrExpr : `${ptrExpr} + ${offset}`;
    const kind = slotWasmKind(type, index);
    if (kind === "f64") {
        return `${dvExpr}.getFloat64(${addr}, true)`;
    }
    if (kind === "i64") {
        return `${dvExpr}.getBigInt64(${addr}, true)`;
    }
    const rawLoad = `${dvExpr}.getInt32(${addr}, true)`;
    return emitDecodeWasmValue(rawLoad, type, index);
}

/**
 * Emit a TS expression converting a TypeScript value (`valExpr`) of `type`
 * into its raw WASM representation (i32/i64/f64).
 */
function emitEncodeWasmValue(
    valExpr: string,
    type: TypeExpr,
    index: ModuleTypeIndex,
): string {
    const rt = resolveRuntimeType(type, index);
    switch (rt.kind) {
        case "basic":
            switch (rt.name) {
                case "Int":
                    return `(${valExpr} | 0)`;
                case "Float":
                case "Int64":
                    return valExpr;
                case "Bool":
                    return `(${valExpr} ? 1 : 0)`;
                case "String":
                    return `__writeString(${valExpr})`;
            }
        case "named":
            if (index.records.has(rt.name)) {
                return `__writeRecord_${rt.name}(${valExpr})`;
            }
            if (index.enums.has(rt.name)) {
                return `__writeEnum_${rt.name}(${valExpr})`;
            }
            return `(${valExpr} | 0)`;
        case "array": {
            const elemKind = slotWasmKind(rt.element, index);
            if (elemKind === "f64") {
                return `((__items: ${typeToTs(rt, index)}): number => { `
                    + `const __base = __alloc(12 + __items.length * 8); `
                    + `const { dv: __dv } = __getViews(); `
                    + `__dv.setInt32(__base, ${ARRAY_MAGIC}, true); `
                    + `__dv.setInt32(__base + 4, __items.length, true); `
                    + `const __ptr = __base + 8; `
                    + `__dv.setInt32(__ptr, __items.length, true); `
                    + `for (let __i = 0; __i < __items.length; __i++) { `
                    + `__dv.setFloat64(__ptr + 4 + __i * 8, __items[__i] ?? 0, true); `
                    + `} return __ptr; })(${valExpr})`;
            }
            if (elemKind === "i64") {
                return `((__items: ${typeToTs(rt, index)}): number => { `
                    + `const __base = __alloc(12 + __items.length * 8); `
                    + `const { dv: __dv } = __getViews(); `
                    + `__dv.setInt32(__base, ${ARRAY_MAGIC}, true); `
                    + `__dv.setInt32(__base + 4, __items.length, true); `
                    + `const __ptr = __base + 8; `
                    + `__dv.setInt32(__ptr, __items.length, true); `
                    + `for (let __i = 0; __i < __items.length; __i++) { `
                    + `__dv.setBigInt64(__ptr + 4 + __i * 8, __items[__i] ?? 0n, true); `
                    + `} return __ptr; })(${valExpr})`;
            }
            const elemEncode = emitEncodeWasmValue("__el", rt.element, index);
            return `((__items: ${typeToTs(rt, index)}): number => { `
                + `const __rawElems = __items.map((__el) => ${elemEncode}); `
                + `const __base = __alloc(12 + __rawElems.length * 4); `
                + `const { dv: __dv } = __getViews(); `
                + `__dv.setInt32(__base, ${ARRAY_MAGIC}, true); `
                + `__dv.setInt32(__base + 4, __rawElems.length, true); `
                + `const __ptr = __base + 8; `
                + `__dv.setInt32(__ptr, __rawElems.length, true); `
                + `for (let __i = 0; __i < __rawElems.length; __i++) { `
                + `__dv.setInt32(__ptr + 4 + __i * 4, __rawElems[__i] ?? 0, true); `
                + `} return __ptr; })(${valExpr})`;
        }
        case "option": {
            const innerEncoded = emitEncodeWasmValue("__val", rt.inner, index);
            const innerStore = emitStoreSlot("__dv", "__ptr", 8, "__inner", rt.inner, index);
            return `((__val: ${typeToTs(rt, index)}): number => { `
                + `if (__val === null || __val === undefined) { `
                + `const __ptr = __alloc(8); `
                + `const { dv: __dv } = __getViews(); `
                + `__dv.setInt32(__ptr, 0, true); `
                + `return __ptr; } `
                + `const __inner = ${innerEncoded}; `
                + `const __ptr = __alloc(16); `
                + `const { dv: __dv } = __getViews(); `
                + `__dv.setInt32(__ptr, 1, true); `
                + `${innerStore}; `
                + `return __ptr; })(${valExpr})`;
        }
        case "result": {
            const okEncoded = emitEncodeWasmValue("__val.value", rt.ok, index);
            const okStore = emitStoreSlot("__dv", "__ptr", 8, "__payload", rt.ok, index);
            const errEncoded = emitEncodeWasmValue("__val.error", rt.err, index);
            const errStore = emitStoreSlot("__dv", "__ptr", 8, "__payload", rt.err, index);
            return `((__val: ${typeToTs(rt, index)}): number => { `
                + `if (__val.ok) { `
                + `const __payload = ${okEncoded}; `
                + `const __ptr = __alloc(16); `
                + `const { dv: __dv } = __getViews(); `
                + `__dv.setInt32(__ptr, 0, true); `
                + `${okStore}; `
                + `return __ptr; } `
                + `const __payload = ${errEncoded}; `
                + `const __ptr = __alloc(16); `
                + `const { dv: __dv } = __getViews(); `
                + `__dv.setInt32(__ptr, 1, true); `
                + `${errStore}; `
                + `return __ptr; })(${valExpr})`;
        }
        case "tuple": {
            const preWrites = rt.elements.map(
                (el, i) => `const __e${i} = ${emitEncodeWasmValue(`__val[${i}]`, el, index)};`,
            );
            const stores = rt.elements.map(
                (el, i) => `${emitStoreSlot("__dv", "__ptr", i * 8, `__e${i}`, el, index)};`,
            );
            return `((__val: ${typeToTs(rt, index)}): number => { `
                + `${preWrites.join(" ")} `
                + `const __ptr = __alloc(${rt.elements.length * 8}); `
                + `const { dv: __dv } = __getViews(); `
                + `${stores.join(" ")} `
                + `return __ptr; })(${valExpr})`;
        }
        default:
            return `(${valExpr} | 0)`;
    }
}

/**
 * Emit a TS statement storing an already-encoded WASM value (`encodedExpr`)
 * into an 8-byte slot at `ptrExpr + offset` via `dvExpr`.
 */
function emitStoreSlot(
    dvExpr: string,
    ptrExpr: string,
    offset: number,
    encodedExpr: string,
    type: TypeExpr,
    index: ModuleTypeIndex,
): string {
    const addr = offset === 0 ? ptrExpr : `${ptrExpr} + ${offset}`;
    const kind = slotWasmKind(type, index);
    if (kind === "f64") {
        return `${dvExpr}.setFloat64(${addr}, ${encodedExpr}, true)`;
    }
    if (kind === "i64") {
        return `${dvExpr}.setBigInt64(${addr}, ${encodedExpr}, true)`;
    }
    return `${dvExpr}.setInt32(${addr}, ${encodedExpr}, true)`;
}

// =============================================================================
// Record & Enum Helper Emitters
// =============================================================================

function emitRecordReader(rec: RecordDef, index: ModuleTypeIndex): string[] {
    const lines: string[] = [];
    lines.push(`    function __readRecord_${rec.name}(ptr: number): ${rec.name} {`);
    if (rec.fields.length === 0) {
        lines.push(`        void ptr;`);
        lines.push(`        return {};`);
    } else {
        lines.push(`        const { dv } = __getViews();`);
        lines.push(`        return {`);
        for (let i = 0; i < rec.fields.length; i++) {
            const f = rec.fields[i]!;
            const load = emitLoadSlot("dv", "ptr", i * 8, f.type, index);
            lines.push(`            ${formatPropKey(f.name)}: ${load},`);
        }
        lines.push(`        };`);
    }
    lines.push(`    }`);
    return lines;
}

function emitRecordWriter(rec: RecordDef, index: ModuleTypeIndex): string[] {
    const lines: string[] = [];
    lines.push(`    function __writeRecord_${rec.name}(val: ${rec.name}): number {`);
    if (rec.fields.length === 0) {
        lines.push(`        void val;`);
        lines.push(`        return __alloc(0);`);
    } else {
        // Encode all field values (allocating any nested heap children) BEFORE
        // allocating/writing into the parent record so memory.grow cannot detach dv.
        for (let i = 0; i < rec.fields.length; i++) {
            const f = rec.fields[i]!;
            const access = formatPropAccess("val", f.name);
            lines.push(`        const __f${i} = ${emitEncodeWasmValue(access, f.type, index)};`);
        }
        lines.push(`        const ptr = __alloc(${rec.fields.length * 8});`);
        lines.push(`        const { dv } = __getViews();`);
        for (let i = 0; i < rec.fields.length; i++) {
            const f = rec.fields[i]!;
            lines.push(`        ${emitStoreSlot("dv", "ptr", i * 8, `__f${i}`, f.type, index)};`);
        }
        lines.push(`        return ptr;`);
    }
    lines.push(`    }`);
    return lines;
}

function emitEnumReader(en: EnumDef, index: ModuleTypeIndex): string[] {
    const lines: string[] = [];
    lines.push(`    function __readEnum_${en.name}(ptr: number): ${en.name} {`);
    lines.push(`        const { dv } = __getViews();`);
    lines.push(`        const tag = dv.getInt32(ptr, true);`);
    lines.push(`        switch (tag) {`);
    for (let tag = 0; tag < en.variants.length; tag++) {
        const v = en.variants[tag]!;
        if (v.fields.length === 0) {
            lines.push(`            case ${tag}:`);
            lines.push(`                return { tag: ${JSON.stringify(v.name)} };`);
        } else {
            lines.push(`            case ${tag}:`);
            lines.push(`                return {`);
            lines.push(`                    tag: ${JSON.stringify(v.name)},`);
            for (let i = 0; i < v.fields.length; i++) {
                const f = v.fields[i]!;
                const load = emitLoadSlot("dv", "ptr", 8 + i * 8, f.type, index);
                lines.push(`                    ${formatPropKey(f.name)}: ${load},`);
            }
            lines.push(`                };`);
        }
    }
    lines.push(`            default:`);
    lines.push(`                throw new Error(\`Invalid ${en.name} enum tag: \${tag}\`);`);
    lines.push(`        }`);
    lines.push(`    }`);
    return lines;
}

function emitEnumWriter(en: EnumDef, index: ModuleTypeIndex): string[] {
    const lines: string[] = [];
    lines.push(`    function __writeEnum_${en.name}(val: ${en.name}): number {`);
    lines.push(`        switch (val.tag) {`);
    for (let tag = 0; tag < en.variants.length; tag++) {
        const v = en.variants[tag]!;
        lines.push(`            case ${JSON.stringify(v.name)}: {`);
        for (let i = 0; i < v.fields.length; i++) {
            const f = v.fields[i]!;
            const access = formatPropAccess("val", f.name);
            lines.push(`                const __f${i} = ${emitEncodeWasmValue(access, f.type, index)};`);
        }
        lines.push(`                const ptr = __alloc(${8 + v.fields.length * 8});`);
        lines.push(`                const { dv } = __getViews();`);
        lines.push(`                dv.setInt32(ptr, ${tag}, true);`);
        for (let i = 0; i < v.fields.length; i++) {
            const f = v.fields[i]!;
            lines.push(`                ${emitStoreSlot("dv", "ptr", 8 + i * 8, `__f${i}`, f.type, index)};`);
        }
        lines.push(`                return ptr;`);
        lines.push(`            }`);
    }
    lines.push(`            default:`);
    lines.push(`                throw new Error(\`Invalid ${en.name} enum variant: \${String((val as { tag?: unknown }).tag)}\`);`);
    lines.push(`        }`);
    lines.push(`    }`);
    return lines;
}

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/**
 * Encode raw bytes to standard base64 with zero external or Node-only imports.
 */
function encodeBase64(bytes: Uint8Array): string {
    const g = globalThis as unknown as {
        Buffer?: {
            from(data: ArrayBufferLike, byteOffset?: number, length?: number): { toString(encoding: string): string };
        };
    };
    if (typeof g.Buffer !== "undefined" && typeof g.Buffer.from === "function") {
        return g.Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
    }
    let out = "";
    for (let i = 0; i < bytes.length; i += 3) {
        const b0 = bytes[i]!;
        const b1 = i + 1 < bytes.length ? bytes[i + 1]! : 0;
        const b2 = i + 2 < bytes.length ? bytes[i + 2]! : 0;
        const n = (b0 << 16) | (b1 << 8) | b2;
        out += BASE64_ALPHABET[(n >>> 18) & 63];
        out += BASE64_ALPHABET[(n >>> 12) & 63];
        out += i + 1 < bytes.length ? BASE64_ALPHABET[(n >>> 6) & 63] : "=";
        out += i + 2 < bytes.length ? BASE64_ALPHABET[n & 63] : "=";
    }
    return out;
}

// =============================================================================
// Public Generator Entry Point
// =============================================================================

/**
 * Generate a standalone, zero-dependency TypeScript bridge for an Edict module.
 *
 * The generated file has zero external imports and includes:
 * - TypeScript interfaces and discriminated unions for all module `RecordDef`,
 *   `EnumDef`, and `TypeDef` definitions.
 * - `createBridge(instance, options?)`, `loadBridge(wasmBytes?, imports?, options?)`,
 *   and `loadBridgeSync(wasmBytes?, imports?, options?)` returning typed wrappers
 *   for `'main'` (if present) and every `FunctionDef` with `export: true`, invoked
 *   via clean `__env`-free WASM export signatures.
 * - Optional self-contained base64-embedded WASM (`options.embedWasm`) with
 *   `getEmbeddedWasmBytes()` and zero-argument `loadBridge()` / `loadBridgeSync()`.
 * - Full ABI marshalling for `Int`, `Int64` (`bigint`), `Float`, `Bool`, `String`,
 *   `Record`, `Enum`, `Array<T>`, `Option<T>`, `Result<T, E>`, and `Tuple`.
 * - `resetHeap(): void` and `autoResetHeap` (default `true`) for leak-free
 *   request-scoped execution.
 *
 * @param module - The Edict module AST whose exported functions and types to bridge
 * @param options - Optional code generation settings
 * @returns Complete, standalone TypeScript source code
 */
export function generateTsBridge(
    module: EdictModule,
    options?: TsBridgeOptions,
): string {
    const defaultAutoResetHeap = options?.defaultAutoResetHeap ?? true;
    const bridgeInterfaceName = options?.bridgeInterfaceName ?? options?.interfaceName ?? "EdictBridge";
    const hasEmbeddedWasm = options?.embedWasm !== undefined;

    const records: RecordDef[] = [];
    const enums: EnumDef[] = [];
    const aliases: TypeDef[] = [];
    const exportedFns: FunctionDef[] = [];
    const seenExports = new Set<string>();

    const index: ModuleTypeIndex = {
        records: new Map(),
        enums: new Map(),
        aliases: new Map(),
    };

    for (const def of module.definitions) {
        switch (def.kind) {
            case "record":
                records.push(def);
                index.records.set(def.name, def);
                break;
            case "enum":
                enums.push(def);
                index.enums.set(def.name, def);
                break;
            case "type":
                aliases.push(def);
                index.aliases.set(def.name, def);
                break;
            case "fn":
                if (isExportedFunction(def) && !seenExports.has(def.name)) {
                    seenExports.add(def.name);
                    exportedFns.push(def);
                }
                break;
        }
    }

    const usage: HelperUsage = {
        needsAlloc: false,
        needsGetViews: false,
        needsReadString: false,
        needsWriteString: false,
        needsResultType: false,
        readRecords: new Set(),
        writeRecords: new Set(),
        readEnums: new Set(),
        writeEnums: new Set(),
    };

    // Detect Result<T, E> inside all declared types so EdictResult is always emitted when referenced
    for (const alias of aliases) markResultTypesInTypeExpr(alias.definition, usage);
    for (const rec of records) {
        for (const f of rec.fields) markResultTypesInTypeExpr(f.type, usage);
    }
    for (const en of enums) {
        for (const v of en.variants) {
            for (const f of v.fields) markResultTypesInTypeExpr(f.type, usage);
        }
    }

    // Mark marshalling helpers needed by exported function signatures
    for (const fn of exportedFns) {
        for (const p of fn.params) {
            const pType = p.type ?? DEFAULT_INT_TYPE;
            markTypeUsage(pType, "write", index, usage);
        }
        const isVoid = fn.body.length === 0 && !fn.returnType;
        if (!isVoid) {
            const retType = fn.returnType ?? DEFAULT_INT_TYPE;
            markTypeUsage(retType, "read", index, usage);
        }
    }

    const abiManifest = buildAbiManifest(module);
    const lines: string[] = [];

    lines.push(`// Auto-generated standalone TypeScript bridge for Edict module "${module.name}"`);
    lines.push(`// Zero external dependencies - safe for Node.js, browsers, Deno, Bun, and Workers.`);
    lines.push(``);

    // --- ABI Drift Guard Constants ---
    lines.push(`/** Expected signed 32-bit FNV-1a ABI hash for module "${module.name}". */`);
    lines.push(`export const EXPECTED_ABI_HASH: number = ${abiManifest.abiHash};`);
    lines.push(`/** Expected exported WASM function names for module "${module.name}". */`);
    lines.push(`export const EXPECTED_EXPORTS: readonly string[] = ${JSON.stringify(abiManifest.exports.map((e) => e.name))};`);
    lines.push(``);

    // --- Optional Embedded WASM Binary ---
    if (hasEmbeddedWasm) {
        const encodedWasm = encodeBase64(options!.embedWasm!);
        lines.push(`const __EMBEDDED_WASM_BASE64 = ${JSON.stringify(encodedWasm)};`);
        lines.push(``);
        lines.push(`function __decodeEmbeddedWasm(): Uint8Array {`);
        lines.push(`    const g = globalThis as unknown as {`);
        lines.push(`        Buffer?: {`);
        lines.push(`            from(input: string, encoding: string): Uint8Array;`);
        lines.push(`        };`);
        lines.push(`        atob?: (data: string) => string;`);
        lines.push(`    };`);
        lines.push(`    if (typeof g.Buffer !== "undefined" && typeof g.Buffer.from === "function") {`);
        lines.push(`        return new Uint8Array(g.Buffer.from(__EMBEDDED_WASM_BASE64, "base64"));`);
        lines.push(`    }`);
        lines.push(`    if (typeof g.atob === "function") {`);
        lines.push(`        const binary = g.atob(__EMBEDDED_WASM_BASE64);`);
        lines.push(`        const bytes = new Uint8Array(binary.length);`);
        lines.push(`        for (let i = 0; i < binary.length; i++) {`);
        lines.push(`            bytes[i] = binary.charCodeAt(i);`);
        lines.push(`        }`);
        lines.push(`        return bytes;`);
        lines.push(`    }`);
        lines.push(`    throw new Error("Unable to decode embedded WASM: neither globalThis.Buffer nor globalThis.atob is available");`);
        lines.push(`}`);
        lines.push(``);
        lines.push(`/**`);
        lines.push(` * Decode and return a fresh Uint8Array copy of the embedded Edict WASM binary.`);
        lines.push(` */`);
        lines.push(`export function getEmbeddedWasmBytes(): Uint8Array {`);
        lines.push(`    return __decodeEmbeddedWasm();`);
        lines.push(`}`);
        lines.push(``);
    }

    // --- Shared utility types ---
    if (usage.needsResultType) {
        lines.push(`/** Discriminated union representing an Edict Result<T, E> value. */`);
        lines.push(`export type EdictResult<T, E> = { ok: true; value: T } | { ok: false; error: E };`);
        lines.push(``);
    }

    lines.push(`/** Runtime options for an instantiated Edict WASM bridge. */`);
    lines.push(`export interface BridgeOptions {`);
    lines.push(`    /** Reset the WASM bump-allocator heap after each call (default: ${defaultAutoResetHeap}). */`);
    lines.push(`    autoResetHeap?: boolean;`);
    lines.push(`}`);
    lines.push(``);

    // --- Type aliases ---
    for (const alias of aliases) {
        lines.push(`export type ${alias.name} = ${typeToTs(alias.definition, index)};`);
        lines.push(``);
    }

    // --- Record interfaces ---
    for (const rec of records) {
        lines.push(`export interface ${rec.name} {`);
        for (const f of rec.fields) {
            lines.push(`    ${formatPropKey(f.name)}: ${typeToTs(f.type, index)};`);
        }
        lines.push(`}`);
        lines.push(``);
    }

    // --- Enum discriminated unions ---
    for (const en of enums) {
        if (en.variants.length === 0) {
            lines.push(`export type ${en.name} = never;`);
        } else {
            lines.push(`export type ${en.name} =`);
            for (let i = 0; i < en.variants.length; i++) {
                const v = en.variants[i]!;
                const suffix = i === en.variants.length - 1 ? ";" : "";
                if (v.fields.length === 0) {
                    lines.push(`    | { tag: ${JSON.stringify(v.name)} }${suffix}`);
                } else {
                    const fieldParts = v.fields.map(
                        (f) => `${formatPropKey(f.name)}: ${typeToTs(f.type, index)}`,
                    );
                    lines.push(`    | { tag: ${JSON.stringify(v.name)}; ${fieldParts.join("; ")} }${suffix}`);
                }
            }
        }
        lines.push(``);
    }

    // --- Bridge interface ---
    lines.push(`/** Typed JS/TS interface for exported functions in module "${module.name}". */`);
    lines.push(`export interface ${bridgeInterfaceName} {`);
    for (const fn of exportedFns) {
        const paramsStr = fn.params
            .map((p, i) => `${safeParamIdent(p.name, i)}: ${typeToTs(p.type ?? DEFAULT_INT_TYPE, index)}`)
            .join(", ");
        const isVoid = fn.body.length === 0 && !fn.returnType;
        const retStr = isVoid ? "void" : typeToTs(fn.returnType ?? DEFAULT_INT_TYPE, index);
        lines.push(`    ${formatPropKey(fn.name)}(${paramsStr}): ${retStr};`);
    }
    lines.push(`    /** Reset the WASM bump-allocator heap via __heap_reset (no-op if not exported). */`);
    lines.push(`    resetHeap(): void;`);
    lines.push(`}`);
    lines.push(``);

    // --- createBridge ---
    lines.push(`/**`);
    lines.push(` * Create a typed bridge wrapping an already-instantiated Edict WebAssembly.Instance.`);
    lines.push(` */`);
    lines.push(`export function createBridge(`);
    lines.push(`    instance: WebAssembly.Instance,`);
    lines.push(`    options?: BridgeOptions,`);
    lines.push(`): ${bridgeInterfaceName} {`);
    const hasHeapExports = exportedFns.some((fn) => !isScalarOnlyFunction(fn, index));

    lines.push(`    const __exports = instance.exports as Record<string, unknown>;`);
    lines.push(`    if (typeof __exports.__abi_hash === "function") {`);
    lines.push(`        const __actualAbiHash = (__exports.__abi_hash as () => number)() | 0;`);
    lines.push(`        if (__actualAbiHash !== EXPECTED_ABI_HASH) {`);
    lines.push(`            throw new Error(\`ABI hash mismatch for module ${JSON.stringify(module.name)}: expected \${EXPECTED_ABI_HASH}, got \${__actualAbiHash}\`);`);
    lines.push(`        }`);
    lines.push(`    }`);
    for (let i = 0; i < exportedFns.length; i++) {
        const fn = exportedFns[i]!;
        const fnVar = hoistedFnIdent(fn.name, i);
        const isVoid = fn.body.length === 0 && !fn.returnType;
        const retType = fn.returnType ?? DEFAULT_INT_TYPE;
        const wasmParamSig = fn.params
            .map((p, idx) => `a${idx}: ${wasmTsType(p.type ?? DEFAULT_INT_TYPE, index)}`)
            .join(", ");
        const wasmRetSig = isVoid ? "void" : wasmTsType(retType, index);
        lines.push(`    const ${fnVar} = __exports[${JSON.stringify(fn.name)}] as ((${wasmParamSig}) => ${wasmRetSig}) | undefined;`);
        lines.push(`    if (typeof ${fnVar} !== "function") {`);
        lines.push(`        throw new Error(\`ABI mismatch for module ${JSON.stringify(module.name)}: missing required WASM export ${JSON.stringify(fn.name)}\`);`);
        lines.push(`    }`);
    }
    if (hasHeapExports) {
        lines.push(`    const __autoResetHeap = options?.autoResetHeap ?? ${defaultAutoResetHeap};`);
    } else {
        lines.push(`    void options;`);
    }
    lines.push(`    const __heapReset = typeof __exports.__heap_reset === "function"`);
    lines.push(`        ? (__exports.__heap_reset as () => void)`);
    lines.push(`        : null;`);

    if (usage.needsGetViews || usage.needsAlloc) {
        lines.push(`    const __memory = __exports.memory as WebAssembly.Memory;`);
    }

    if (usage.needsGetViews) {
        lines.push(`    let __cachedBuf = __memory.buffer;`);
        lines.push(`    let __cachedDV = new DataView(__cachedBuf);`);
        lines.push(`    let __cachedU8 = new Uint8Array(__cachedBuf);`);
        lines.push(``);
        lines.push(`    function __getViews(): { dv: DataView; u8: Uint8Array } {`);
        lines.push(`        const buf = __memory.buffer;`);
        lines.push(`        if (__cachedBuf !== buf) {`);
        lines.push(`            __cachedBuf = buf;`);
        lines.push(`            __cachedDV = new DataView(buf);`);
        lines.push(`            __cachedU8 = new Uint8Array(buf);`);
        lines.push(`        }`);
        lines.push(`        return { dv: __cachedDV, u8: __cachedU8 };`);
        lines.push(`    }`);
    }

    if (usage.needsAlloc) {
        lines.push(`    const __wasmAlloc = typeof __exports.__alloc === "function"`);
        lines.push(`        ? (__exports.__alloc as (size: number) => number)`);
        lines.push(`        : null;`);
        lines.push(`    const __getHeapPtr = typeof __exports.__get_heap_ptr === "function"`);
        lines.push(`        ? (__exports.__get_heap_ptr as () => number)`);
        lines.push(`        : null;`);
        lines.push(`    const __setHeapPtr = typeof __exports.__set_heap_ptr === "function"`);
        lines.push(`        ? (__exports.__set_heap_ptr as (v: number) => void)`);
        lines.push(`        : null;`);
        lines.push(``);
        lines.push(`    function __alloc(size: number): number {`);
        lines.push(`        if (__wasmAlloc) {`);
        lines.push(`            return __wasmAlloc(size);`);
        lines.push(`        }`);
        lines.push(`        if (!__getHeapPtr || !__setHeapPtr) {`);
        lines.push(`            throw new Error("WASM module exports neither __alloc nor __get_heap_ptr/__set_heap_ptr");`);
        lines.push(`        }`);
        lines.push(`        const ptr = __getHeapPtr();`);
        lines.push(`        const aligned = (size + 7) & ~7;`);
        lines.push(`        const newPtr = ptr + aligned;`);
        lines.push(`        const memSize = __memory.buffer.byteLength;`);
        lines.push(`        if (newPtr > memSize) {`);
        lines.push(`            const curPages = memSize >>> 16;`);
        lines.push(`            const pagesNeeded = ((newPtr - memSize) + 65535) >>> 16;`);
        lines.push(`            const growPages = pagesNeeded > curPages ? pagesNeeded : curPages;`);
        lines.push(`            let prev: number;`);
        lines.push(`            try {`);
        lines.push(`                prev = __memory.grow(growPages);`);
        lines.push(`            } catch {`);
        lines.push(`                prev = -1;`);
        lines.push(`            }`);
        lines.push(`            if (prev === -1 && growPages > pagesNeeded) {`);
        lines.push(`                try {`);
        lines.push(`                    prev = __memory.grow(pagesNeeded);`);
        lines.push(`                } catch {`);
        lines.push(`                    prev = -1;`);
        lines.push(`                }`);
        lines.push(`            }`);
        lines.push(`            if (prev === -1) {`);
        lines.push(`                throw new Error(\`WASM out of memory: requested \${size} bytes at offset \${ptr} (limit \${memSize})\`);`);
        lines.push(`            }`);
        lines.push(`        }`);
        lines.push(`        __setHeapPtr(newPtr);`);
        lines.push(`        return ptr;`);
        lines.push(`    }`);
    }

    if (usage.needsReadString) {
        lines.push(`    const __textDecoder = new TextDecoder();`);
        lines.push(``);
        lines.push(`    function __readString(ptr: number): string {`);
        lines.push(`        const { dv, u8 } = __getViews();`);
        lines.push(`        const len = dv.getInt32(ptr, true);`);
        lines.push(`        if (len === 0) return "";`);
        lines.push(`        const start = ptr + 4;`);
        lines.push(`        if (len <= 64) {`);
        lines.push(`            let ascii = true;`);
        lines.push(`            let s = "";`);
        lines.push(`            for (let i = 0; i < len; i++) {`);
        lines.push(`                const b = u8[start + i];`);
        lines.push(`                if (b === undefined || b >= 128) {`);
        lines.push(`                    ascii = false;`);
        lines.push(`                    break;`);
        lines.push(`                }`);
        lines.push(`                s += String.fromCharCode(b);`);
        lines.push(`            }`);
        lines.push(`            if (ascii) return s;`);
        lines.push(`        }`);
        lines.push(`        return __textDecoder.decode(u8.subarray(start, start + len));`);
        lines.push(`    }`);
    }

    if (usage.needsWriteString) {
        lines.push(`    const __textEncoder = new TextEncoder();`);
        lines.push(``);
        lines.push(`    function __writeString(str: string): number {`);
        lines.push(`        const slen = str.length;`);
        lines.push(`        if (slen <= 64) {`);
        lines.push(`            let ascii = true;`);
        lines.push(`            for (let i = 0; i < slen; i++) {`);
        lines.push(`                if (str.charCodeAt(i) >= 128) {`);
        lines.push(`                    ascii = false;`);
        lines.push(`                    break;`);
        lines.push(`                }`);
        lines.push(`            }`);
        lines.push(`            if (ascii) {`);
        lines.push(`                const ptr = __alloc(4 + slen);`);
        lines.push(`                const { dv, u8 } = __getViews();`);
        lines.push(`                dv.setInt32(ptr, slen, true);`);
        lines.push(`                const off = ptr + 4;`);
        lines.push(`                for (let i = 0; i < slen; i++) {`);
        lines.push(`                    u8[off + i] = str.charCodeAt(i);`);
        lines.push(`                }`);
        lines.push(`                return ptr;`);
        lines.push(`            }`);
        lines.push(`        }`);
        lines.push(`        const bytes = __textEncoder.encode(str);`);
        lines.push(`        const ptr = __alloc(4 + bytes.length);`);
        lines.push(`        const { dv, u8 } = __getViews();`);
        lines.push(`        dv.setInt32(ptr, bytes.length, true);`);
        lines.push(`        u8.set(bytes, ptr + 4);`);
        lines.push(`        return ptr;`);
        lines.push(`    }`);
    }

    // Emit needed record readers/writers
    for (const rec of records) {
        if (usage.readRecords.has(rec.name)) {
            lines.push(``);
            lines.push(...emitRecordReader(rec, index));
        }
        if (usage.writeRecords.has(rec.name)) {
            lines.push(``);
            lines.push(...emitRecordWriter(rec, index));
        }
    }

    // Emit needed enum readers/writers
    for (const en of enums) {
        if (usage.readEnums.has(en.name)) {
            lines.push(``);
            lines.push(...emitEnumReader(en, index));
        }
        if (usage.writeEnums.has(en.name)) {
            lines.push(``);
            lines.push(...emitEnumWriter(en, index));
        }
    }

    // Emit bridge return object
    lines.push(``);
    lines.push(`    return {`);

    for (let fnIdx = 0; fnIdx < exportedFns.length; fnIdx++) {
        const fn = exportedFns[fnIdx]!;
        const fnVar = hoistedFnIdent(fn.name, fnIdx);
        const paramNames = fn.params.map((p, i) => safeParamIdent(p.name, i));
        const paramsDecl = fn.params
            .map((p, i) => `${paramNames[i]}: ${typeToTs(p.type ?? DEFAULT_INT_TYPE, index)}`)
            .join(", ");
        const isVoid = fn.body.length === 0 && !fn.returnType;
        const retType = fn.returnType ?? DEFAULT_INT_TYPE;
        const retTs = isVoid ? "void" : typeToTs(retType, index);
        const scalarOnly = isScalarOnlyFunction(fn, index);

        lines.push(`        ${formatPropKey(fn.name)}(${paramsDecl}): ${retTs} {`);
        if (scalarOnly) {
            const encodedArgs = fn.params.map((p, i) =>
                emitEncodeWasmValue(paramNames[i]!, p.type ?? DEFAULT_INT_TYPE, index),
            );
            const callExpr = `${fnVar}(${encodedArgs.join(", ")})`;
            if (isVoid) {
                lines.push(`            ${callExpr};`);
            } else {
                lines.push(`            return ${emitDecodeWasmValue(callExpr, retType, index)};`);
            }
        } else {
            lines.push(`            try {`);
            const callArgs: string[] = [];
            for (let i = 0; i < fn.params.length; i++) {
                const pType = fn.params[i]!.type ?? DEFAULT_INT_TYPE;
                const argVar = `__arg${i}`;
                lines.push(`                const ${argVar} = ${emitEncodeWasmValue(paramNames[i]!, pType, index)};`);
                callArgs.push(argVar);
            }
            if (isVoid) {
                lines.push(`                ${fnVar}(${callArgs.join(", ")});`);
            } else {
                const callExpr = `${fnVar}(${callArgs.join(", ")})`;
                if (isHeapType(retType, index) || resolveRuntimeType(retType, index).kind === "basic") {
                    lines.push(`                const __raw = ${callExpr};`);
                    lines.push(`                return ${emitDecodeWasmValue("__raw", retType, index)};`);
                } else {
                    lines.push(`                return ${callExpr};`);
                }
            }
            lines.push(`            } finally {`);
            lines.push(`                if (__autoResetHeap && __heapReset) {`);
            lines.push(`                    __heapReset();`);
            lines.push(`                }`);
            lines.push(`            }`);
        }
        lines.push(`        },`);
    }

    lines.push(`        resetHeap(): void {`);
    lines.push(`            if (__heapReset) {`);
    lines.push(`                __heapReset();`);
    lines.push(`            }`);
    lines.push(`        },`);
    lines.push(`    };`);
    lines.push(`}`);
    lines.push(``);

    // --- loadBridge ---
    if (hasEmbeddedWasm) {
        lines.push(`/**`);
        lines.push(` * Instantiate a compiled Edict WASM binary (or the embedded WASM binary when omitted) and return a typed bridge.`);
        lines.push(` */`);
        lines.push(`export async function loadBridge(`);
        lines.push(`    wasmBytes?: Uint8Array,`);
        lines.push(`    imports?: WebAssembly.Imports,`);
        lines.push(`    options?: BridgeOptions,`);
        lines.push(`): Promise<${bridgeInterfaceName}> {`);
        lines.push(`    const __wasmSource = wasmBytes ?? __decodeEmbeddedWasm();`);
        lines.push(`    const { instance } = await WebAssembly.instantiate(__wasmSource as unknown as BufferSource, imports ?? {});`);
        lines.push(`    return createBridge(instance, options);`);
        lines.push(`}`);
        lines.push(``);

        // --- loadBridgeSync ---
        lines.push(`/**`);
        lines.push(` * Synchronously instantiate a compiled Edict WASM binary (or the embedded WASM binary when omitted) and return a typed bridge.`);
        lines.push(` */`);
        lines.push(`export function loadBridgeSync(`);
        lines.push(`    wasmBytes?: Uint8Array,`);
        lines.push(`    imports?: WebAssembly.Imports,`);
        lines.push(`    options?: BridgeOptions,`);
        lines.push(`): ${bridgeInterfaceName} {`);
        lines.push(`    const __wasmSource = wasmBytes ?? __decodeEmbeddedWasm();`);
        lines.push(`    const mod = new WebAssembly.Module(__wasmSource as unknown as BufferSource);`);
        lines.push(`    const instance = new WebAssembly.Instance(mod, imports ?? {});`);
        lines.push(`    return createBridge(instance, options);`);
        lines.push(`}`);
        lines.push(``);
    } else {
        lines.push(`/**`);
        lines.push(` * Instantiate a compiled Edict WASM binary and return a typed bridge.`);
        lines.push(` */`);
        lines.push(`export async function loadBridge(`);
        lines.push(`    wasmBytes: Uint8Array,`);
        lines.push(`    imports?: WebAssembly.Imports,`);
        lines.push(`    options?: BridgeOptions,`);
        lines.push(`): Promise<${bridgeInterfaceName}> {`);
        lines.push(`    const { instance } = await WebAssembly.instantiate(wasmBytes as unknown as BufferSource, imports ?? {});`);
        lines.push(`    return createBridge(instance, options);`);
        lines.push(`}`);
        lines.push(``);

        // --- loadBridgeSync ---
        lines.push(`/**`);
        lines.push(` * Synchronously instantiate a compiled Edict WASM binary and return a typed bridge.`);
        lines.push(` */`);
        lines.push(`export function loadBridgeSync(`);
        lines.push(`    wasmBytes: Uint8Array,`);
        lines.push(`    imports?: WebAssembly.Imports,`);
        lines.push(`    options?: BridgeOptions,`);
        lines.push(`): ${bridgeInterfaceName} {`);
        lines.push(`    const mod = new WebAssembly.Module(wasmBytes as unknown as BufferSource);`);
        lines.push(`    const instance = new WebAssembly.Instance(mod, imports ?? {});`);
        lines.push(`    return createBridge(instance, options);`);
        lines.push(`}`);
        lines.push(``);
    }

    return lines.join("\n");
}

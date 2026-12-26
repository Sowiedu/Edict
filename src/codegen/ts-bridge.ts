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
// - Bytes:    [len: i32 (LE)][raw bytes...] allocated via __alloc(4 + byteLen),
//             marshalled as independent Uint8Array copies safe after __heap_reset.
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
    Expression,
    FunctionDef,
    RecordDef,
    EnumDef,
    TypeDef,
} from "../ast/nodes.js";
import type { FunctionType, TypeExpr } from "../ast/types.js";
import { BUILTIN_FUNCTIONS } from "../builtins/builtin-meta.js";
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
     * Name of the generated TypeScript interface describing typed host import
     * handlers when the module declares typed external imports or calls
     * host-imported builtins. Defaults to `"HostImports"` when
     * `bridgeInterfaceName` is `"EdictBridge"`, or
     * `${bridgeInterfaceName}HostImports` otherwise.
     */
    hostImportsInterfaceName?: string;
    /**
     * Optional compiled WASM binary to embed directly as base64 inside the
     * generated TypeScript bridge. When provided, the generated file exports
     * `getEmbeddedWasmBytes()` and `getEmbeddedWasmModule()` (lazy-compiled
     * cached `WebAssembly.Module`), and makes the WASM binary argument optional
     * in `loadBridge()`, `loadBridgeSync()`, and `loadAsyncBridge()`, enabling
     * zero-config single-file imports in browsers, Vite, Vitest, Node.js, Deno,
     * Bun, and edge workers.
     */
    embedWasm?: Uint8Array;
    /**
     * When `true` and the module has typed host imports, also emit WebAssembly
     * JSPI (`WebAssembly.Suspending` / `WebAssembly.promising`) async wrappers:
     * `AsyncHostImports`, `Async<BridgeInterface>`, `createAsyncHostImports()`,
     * `createAsyncBridge()`, and `loadAsyncBridge()`, allowing host handlers to
     * return Promises transparently. Defaults to `false`.
     */
    asyncHostImports?: boolean;
    /**
     * When `true`, synchronous host import handlers (`createHostImports`) receive
     * zero-copy borrowed `Uint8Array` views (`subarray` over WASM linear memory)
     * for `Bytes` parameters instead of independent copies. The view is only
     * valid for the synchronous duration of the host call (before any WASM
     * allocation, `memory.grow`, or `__heap_reset`). Async JSPI host imports
     * (`createAsyncHostImports`) always copy `Bytes` safely across `await`.
     * Defaults to `false`.
     */
    borrowHostImportBytes?: boolean;
    /**
     * Target runtime environment for the generated TypeScript bridge.
     * - `"default"` (default): works in Node.js, browsers, Deno, Bun, and edge
     *   runtimes; accepts `Uint8Array | WebAssembly.Module` and enables
     *   optional Node `Buffer` fast paths when available at runtime.
     * - `"workers"`: generates a strict Cloudflare Workers (`workerd`) bridge
     *   accepting only a statically imported `WebAssembly.Module` (no
     *   `Uint8Array`, `BufferSource`, `new WebAssembly.Module`, or Node
     *   `Buffer` references), compiling cleanly against
     *   `@cloudflare/workers-types`. Cannot be combined with `embedWasm`.
     */
    target?: "default" | "workers";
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
            const isVoid = isVoidReturn(fn, index);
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
    needsGetDV: boolean;
    needsReadString: boolean;
    needsWriteString: boolean;
    needsWriteStringBatch: boolean;
    needsReadBytes: boolean;
    needsBorrowBytes: boolean;
    needsWriteBytes: boolean;
    needsResultType: boolean;
    readRecords: Set<string>;
    writeRecords: Set<string>;
    writeRecordArrays: Set<string>;
    readEnums: Set<string>;
    writeEnums: Set<string>;
}

interface HostImportEntry {
    moduleName: string;
    importName: string;
    fnType: FunctionType;
}

interface HostImportGroup {
    moduleName: string;
    entries: HostImportEntry[];
}

function createEmptyHelperUsage(): HelperUsage {
    return {
        needsAlloc: false,
        needsGetViews: false,
        needsGetDV: false,
        needsReadString: false,
        needsWriteString: false,
        needsWriteStringBatch: false,
        needsReadBytes: false,
        needsBorrowBytes: false,
        needsWriteBytes: false,
        needsResultType: false,
        readRecords: new Set(),
        writeRecords: new Set(),
        writeRecordArrays: new Set(),
        readEnums: new Set(),
        writeEnums: new Set(),
    };
}

function mergeHelperUsage(a: HelperUsage, b: HelperUsage): HelperUsage {
    return {
        needsAlloc: a.needsAlloc || b.needsAlloc,
        needsGetViews: a.needsGetViews || b.needsGetViews,
        needsGetDV: a.needsGetDV || b.needsGetDV,
        needsReadString: a.needsReadString || b.needsReadString,
        needsWriteString: a.needsWriteString || b.needsWriteString,
        needsWriteStringBatch: a.needsWriteStringBatch || b.needsWriteStringBatch,
        needsReadBytes: a.needsReadBytes || b.needsReadBytes,
        needsBorrowBytes: a.needsBorrowBytes || b.needsBorrowBytes,
        needsWriteBytes: a.needsWriteBytes || b.needsWriteBytes,
        needsResultType: a.needsResultType || b.needsResultType,
        readRecords: new Set([...a.readRecords, ...b.readRecords]),
        writeRecords: new Set([...a.writeRecords, ...b.writeRecords]),
        writeRecordArrays: new Set([...a.writeRecordArrays, ...b.writeRecordArrays]),
        readEnums: new Set([...a.readEnums, ...b.readEnums]),
        writeEnums: new Set([...a.writeEnums, ...b.writeEnums]),
    };
}

function hasAnyRuntimeHelper(u: HelperUsage): boolean {
    return u.needsGetViews
        || u.needsGetDV
        || u.needsAlloc
        || u.needsReadString
        || u.needsWriteString
        || u.needsWriteStringBatch
        || u.needsReadBytes
        || u.needsBorrowBytes
        || u.needsWriteBytes
        || u.readRecords.size > 0
        || u.writeRecords.size > 0
        || u.writeRecordArrays.size > 0
        || u.readEnums.size > 0
        || u.writeEnums.size > 0;
}

function getRuntimeHelperNames(
    u: HelperUsage,
    records: RecordDef[],
    enums: EnumDef[],
): string[] {
    const names: string[] = [];
    if (u.needsGetDV) names.push("__getDV");
    if (u.needsAlloc) names.push("__alloc");
    if (u.needsReadString) names.push("__readString");
    if (u.needsWriteString) names.push("__writeString");
    if (u.needsWriteStringBatch) {
        names.push("__allocStringBatch", "__writeStringAt", "__finishStringBatch", "__writeStringBatchSlow");
    }
    if (u.needsReadBytes) names.push("__readBytes");
    if (u.needsBorrowBytes) names.push("__borrowBytes");
    if (u.needsWriteBytes) names.push("__writeBytes");
    for (const rec of records) {
        if (u.readRecords.has(rec.name)) names.push(`__readRecord_${rec.name}`);
        if (u.writeRecords.has(rec.name)) names.push(`__writeRecord_${rec.name}`);
        if (u.writeRecordArrays.has(rec.name)) names.push(`__writeRecordArray_${rec.name}`);
    }
    for (const en of enums) {
        if (u.readEnums.has(en.name)) names.push(`__readEnum_${en.name}`);
        if (u.writeEnums.has(en.name)) names.push(`__writeEnum_${en.name}`);
    }
    return names;
}

function needsUint8View(u: HelperUsage): boolean {
    return u.needsReadString
        || u.needsWriteString
        || u.needsWriteStringBatch
        || u.needsReadBytes
        || u.needsBorrowBytes
        || u.needsWriteBytes;
}

function needsNodeBuf(u: HelperUsage, isWorkers: boolean): boolean {
    return !isWorkers && (u.needsReadString || u.needsWriteString || u.needsWriteStringBatch);
}

function emitNodeBufferDecls(eagerBufExpr: string | null): string[] {
    const lines: string[] = [
        `    interface __NodeBuf {`,
        `        toString(encoding: "utf8", start: number, end: number): string;`,
        `        write(str: string, offset: number, length: number, encoding: "utf8"): number;`,
        `        utf8Write?(str: string, offset: number, length: number): number;`,
        `        copy?(target: Uint8Array, targetStart?: number, sourceStart?: number, sourceEnd?: number): number;`,
        `    }`,
        `    const __NodeBuffer = (globalThis as unknown as {`,
        `        Buffer?: {`,
        `            from(buf: ArrayBufferLike): __NodeBuf;`,
        `            byteLength?(str: string, encoding: "utf8"): number;`,
        `        };`,
        `    }).Buffer;`,
        `    const __nodeBufCtor = typeof __NodeBuffer !== "undefined" && typeof __NodeBuffer.from === "function"`,
        `        ? __NodeBuffer`,
        `        : null;`,
    ];
    if (eagerBufExpr !== null) {
        lines.push(`    let __cachedNodeBuf: __NodeBuf | null = __nodeBufCtor ? __nodeBufCtor.from(${eagerBufExpr}) : null;`);
    } else {
        lines.push(`    let __cachedNodeBuf: __NodeBuf | null = null;`);
    }
    return lines;
}

/**
 * Collect all typed host imports required by an Edict module:
 * 1. Declared external imports in `module.imports` with `imp.types[name]` of kind `fn_type`.
 * 2. Referenced host-only builtins (where `BUILTIN_FUNCTIONS.get(name)?.wasmImport[0] !== "__wasm"`)
 *    called anywhere in module function or constant bodies.
 *
 * Returns groups sorted deterministically by module namespace then import name.
 */
function collectHostImports(module: EdictModule): HostImportGroup[] {
    const groups = new Map<string, Map<string, HostImportEntry>>();
    const addEntry = (moduleName: string, importName: string, fnType: FunctionType): void => {
        let modMap = groups.get(moduleName);
        if (!modMap) {
            modMap = new Map();
            groups.set(moduleName, modMap);
        }
        if (!modMap.has(importName)) {
            modMap.set(importName, { moduleName, importName, fnType });
        }
    };

    // 1. Declared external imports with fn_type signatures
    for (const imp of module.imports) {
        for (const name of imp.names) {
            if (BUILTIN_FUNCTIONS.has(name)) continue;
            const declaredType = imp.types?.[name];
            if (declaredType && declaredType.kind === "fn_type") {
                addEntry(imp.module, name, declaredType);
            }
        }
    }

    // 2. Referenced host-only builtins called in module bodies
    const userDefinedNames = new Set<string>();
    for (const def of module.definitions) {
        if (def.kind === "fn" || def.kind === "const" || def.kind === "tool") {
            userDefinedNames.add(def.name);
        }
    }

    const visitExpr = (expr: Expression): void => {
        switch (expr.kind) {
            case "literal":
            case "ident":
                break;
            case "binop":
                visitExpr(expr.left);
                visitExpr(expr.right);
                break;
            case "unop":
                visitExpr(expr.operand);
                break;
            case "call":
                if (expr.fn.kind === "ident" && !userDefinedNames.has(expr.fn.name)) {
                    const builtin = BUILTIN_FUNCTIONS.get(expr.fn.name);
                    if (builtin && builtin.wasmImport[0] !== "__wasm") {
                        addEntry(builtin.wasmImport[0], builtin.wasmImport[1], builtin.type);
                    }
                }
                visitExpr(expr.fn);
                for (const arg of expr.args) visitExpr(arg);
                break;
            case "if":
                visitExpr(expr.condition);
                for (const e of expr.then) visitExpr(e);
                if (expr.else) {
                    for (const e of expr.else) visitExpr(e);
                }
                break;
            case "let":
                visitExpr(expr.value);
                break;
            case "match":
                visitExpr(expr.target);
                for (const arm of expr.arms) {
                    for (const e of arm.body) visitExpr(e);
                }
                break;
            case "array":
            case "tuple_expr":
                for (const e of expr.elements) visitExpr(e);
                break;
            case "record_expr":
            case "enum_constructor":
                for (const f of expr.fields) visitExpr(f.value);
                break;
            case "access":
                visitExpr(expr.target);
                break;
            case "lambda":
            case "block":
                for (const e of expr.body) visitExpr(e);
                break;
            case "string_interp":
                for (const p of expr.parts) visitExpr(p);
                break;
            case "forall":
            case "exists":
                visitExpr(expr.range.from);
                visitExpr(expr.range.to);
                visitExpr(expr.body);
                break;
            case "tool_call":
                for (const a of expr.args) visitExpr(a.value);
                if (expr.fallback) visitExpr(expr.fallback);
                break;
        }
    };

    for (const def of module.definitions) {
        if (def.kind === "fn") {
            for (const e of def.body) visitExpr(e);
        } else if (def.kind === "const") {
            visitExpr(def.value);
        }
    }

    return [...groups.entries()]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([moduleName, modMap]) => ({
            moduleName,
            entries: [...modMap.values()].sort((a, b) =>
                a.importName < b.importName ? -1 : a.importName > b.importName ? 1 : 0,
            ),
        }));
}

function isExportedFunction(fn: FunctionDef): boolean {
    if (fn.name === "main") return true;
    return (fn as FunctionDef & { export?: boolean }).export === true;
}

function hoistedFnIdent(name: string, index: number): string {
    return VALID_JS_IDENT.test(name) ? `__fn_${name}` : `__fn_${index}`;
}

/**
 * Determine whether a TypeExpr resolves to the Void basic type.
 */
function isVoidType(type: TypeExpr | undefined, index: ModuleTypeIndex): boolean {
    if (!type) return false;
    const rt = resolveRuntimeType(type, index);
    return rt.kind === "basic" && (rt.name as string) === "Void";
}

/**
 * Determine whether an exported function has a void return type (either empty
 * body without explicit returnType, or returnType resolving to Void).
 */
function isVoidReturn(fn: FunctionDef, index: ModuleTypeIndex): boolean {
    if (fn.body.length === 0 && !fn.returnType) return true;
    return isVoidType(fn.returnType, index);
}

/**
 * Resolve the TypeScript parameter identifier for a host import parameter,
 * honoring optional `paramNames` metadata on `FunctionType` when present.
 */
function getHostImportParamName(fnType: FunctionType, index: number): string {
    const rawName = (fnType as { paramNames?: string[] }).paramNames?.[index];
    return rawName ? safeParamIdent(rawName, index) : `arg${index}`;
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
    const isVoid = isVoidReturn(fn, index);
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
            switch (type.name as string) {
                case "Int":
                case "Float":
                    return "number";
                case "Int64":
                    return "bigint";
                case "Bool":
                    return "boolean";
                case "String":
                    return "string";
                case "Bytes":
                    return "Uint8Array";
                case "Void":
                    return "void";
                default:
                    return "number";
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
            return rt.name === "String" || (rt.name as string) === "Bytes";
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

function isStringType(type: TypeExpr, index: ModuleTypeIndex): boolean {
    const rt = resolveRuntimeType(type, index);
    return rt.kind === "basic" && rt.name === "String";
}

function getBatchedStringParamIndices(fn: FunctionDef, index: ModuleTypeIndex): number[] {
    const indices: number[] = [];
    for (let i = 0; i < fn.params.length; i++) {
        if (isStringType(fn.params[i]!.type ?? DEFAULT_INT_TYPE, index)) {
            indices.push(i);
        }
    }
    return indices.length >= 2 ? indices : [];
}

function emitExportedFnParamMarshalling(
    fn: FunctionDef,
    paramNames: string[],
    index: ModuleTypeIndex,
    indent: string,
    standalone: boolean,
): { lines: string[]; callArgs: string[] } {
    const lines: string[] = [];
    const callArgs = fn.params.map((_, i) => `__arg${i}`);
    const batchIndices = getBatchedStringParamIndices(fn, index);

    if (batchIndices.length < 2) {
        for (let i = 0; i < fn.params.length; i++) {
            const pType = fn.params[i]!.type ?? DEFAULT_INT_TYPE;
            lines.push(`${indent}const __arg${i} = ${emitEncodeWasmValue(paramNames[i]!, pType, index)};`);
        }
        return { lines, callArgs };
    }

    const batchSet = new Set(batchIndices);
    for (let i = 0; i < fn.params.length; i++) {
        if (!batchSet.has(i)) {
            const pType = fn.params[i]!.type ?? DEFAULT_INT_TYPE;
            lines.push(`${indent}const __arg${i} = ${emitEncodeWasmValue(paramNames[i]!, pType, index)};`);
        }
    }

    for (const i of batchIndices) {
        lines.push(`${indent}const __sl${i} = ${paramNames[i]!}.length;`);
    }
    for (const i of batchIndices) {
        lines.push(`${indent}let __arg${i}: number;`);
    }

    const orExpr = batchIndices.map((i) => `__sl${i}`).join(" | ");
    const sumExpr = batchIndices.map((i) => `__sl${i}`).join(" + ");
    const fastPad = 11 * batchIndices.length;
    const slowArgs = batchIndices.map((i) => paramNames[i]!).join(", ");

    lines.push(`${indent}if (((${orExpr}) >>> 10) === 0) {`);
    lines.push(`${indent}    const __strTotal = (${fastPad} + (${sumExpr}) * 3) & ~7;`);
    if (standalone) {
        lines.push(`${indent}    const __strBase = __alloc(__strTotal);`);
        lines.push(`${indent}    if (__cachedBuf.byteLength === 0) __syncViews();`);
    } else {
        lines.push(`${indent}    const __strBase = __allocStringBatch(__strTotal);`);
    }
    lines.push(`${indent}    let __strOff = __strBase;`);
    for (const i of batchIndices) {
        lines.push(`${indent}    __arg${i} = __strOff;`);
        lines.push(`${indent}    __strOff = __writeStringAt(${paramNames[i]!}, __strOff, __sl${i});`);
    }
    if (standalone) {
        lines.push(`${indent}    if (!__autoResetHeap || __strTotal - (__strOff - __strBase) > 4096) {`);
        lines.push(`${indent}        __finishStringBatch(__strBase, __strTotal, __strOff);`);
        lines.push(`${indent}    }`);
    } else {
        lines.push(`${indent}    __finishStringBatch(__strBase, __strTotal, __strOff);`);
    }
    lines.push(`${indent}} else {`);
    lines.push(`${indent}    const __strPtrs = __writeStringBatchSlow([${slowArgs}]);`);
    for (let k = 0; k < batchIndices.length; k++) {
        lines.push(`${indent}    __arg${batchIndices[k]!} = __strPtrs[${k}] as number;`);
    }
    lines.push(`${indent}}`);

    return { lines, callArgs };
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
    borrowBytes = false,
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
            } else if ((rt.name as string) === "Bytes") {
                usage.needsGetViews = true;
                if (dir === "read") {
                    if (borrowBytes) {
                        usage.needsBorrowBytes = true;
                    } else {
                        usage.needsReadBytes = true;
                    }
                } else {
                    usage.needsWriteBytes = true;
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
                if (rec.fields.length > 0) usage.needsGetViews = true;
                if (dir === "write") usage.needsAlloc = true;
                for (const f of rec.fields) {
                    markTypeUsage(f.type, dir, index, usage, false);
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
                        markTypeUsage(f.type, dir, index, usage, false);
                    }
                }
            }
            break;
        }
        case "array": {
            if (dir === "write") {
                const elemRt = resolveRuntimeType(rt.element, index);
                const elemRec = elemRt.kind === "named" ? index.records.get(elemRt.name) : undefined;
                if (elemRec && elemRec.fields.length > 0) {
                    if (usage.writeRecordArrays.has(elemRec.name)) return;
                    usage.writeRecordArrays.add(elemRec.name);
                    usage.needsGetViews = true;
                    usage.needsAlloc = true;
                    for (const f of elemRec.fields) {
                        markTypeUsage(f.type, "write", index, usage, false);
                    }
                    return;
                }
            }
            usage.needsGetViews = true;
            usage.needsGetDV = true;
            if (dir === "write") usage.needsAlloc = true;
            markTypeUsage(rt.element, dir, index, usage, borrowBytes);
            break;
        }
        case "option":
            usage.needsGetViews = true;
            usage.needsGetDV = true;
            if (dir === "write") usage.needsAlloc = true;
            markTypeUsage(rt.inner, dir, index, usage, borrowBytes);
            break;
        case "result":
            usage.needsResultType = true;
            usage.needsGetViews = true;
            usage.needsGetDV = true;
            if (dir === "write") usage.needsAlloc = true;
            markTypeUsage(rt.ok, dir, index, usage, borrowBytes);
            markTypeUsage(rt.err, dir, index, usage, borrowBytes);
            break;
        case "tuple":
            if (rt.elements.length > 0) {
                usage.needsGetViews = true;
                usage.needsGetDV = true;
            }
            if (dir === "write") usage.needsAlloc = true;
            for (const el of rt.elements) {
                markTypeUsage(el, dir, index, usage, borrowBytes);
            }
            break;
    }
}

/**
 * Record ONLY the runtime helpers directly referenced at the call site by
 * `emitDecodeWasmValue` (`dir === "read"`) or `emitEncodeWasmValue`
 * (`dir === "write"`), without descending into record/enum helper bodies.
 * Ensures destructured bindings from `__createBridgeRuntime` have zero unused locals.
 */
function markDirectTypeUsage(
    type: TypeExpr,
    dir: "read" | "write",
    index: ModuleTypeIndex,
    direct: HelperUsage,
    borrowBytes = false,
): void {
    const rt = resolveRuntimeType(type, index);
    switch (rt.kind) {
        case "basic":
            if (rt.name === "String") {
                if (dir === "read") direct.needsReadString = true;
                else direct.needsWriteString = true;
            } else if ((rt.name as string) === "Bytes") {
                if (dir === "read") {
                    if (borrowBytes) direct.needsBorrowBytes = true;
                    else direct.needsReadBytes = true;
                } else {
                    direct.needsWriteBytes = true;
                }
            }
            break;
        case "named":
            if (index.records.has(rt.name)) {
                if (dir === "read") direct.readRecords.add(rt.name);
                else direct.writeRecords.add(rt.name);
            } else if (index.enums.has(rt.name)) {
                if (dir === "read") direct.readEnums.add(rt.name);
                else direct.writeEnums.add(rt.name);
            }
            break;
        case "array": {
            if (dir === "write") {
                const elemRt = resolveRuntimeType(rt.element, index);
                const elemRec = elemRt.kind === "named" ? index.records.get(elemRt.name) : undefined;
                if (elemRec && elemRec.fields.length > 0) {
                    direct.writeRecordArrays.add(elemRec.name);
                    return;
                }
            }
            direct.needsGetViews = true;
            direct.needsGetDV = true;
            if (dir === "write") direct.needsAlloc = true;
            if (slotWasmKind(rt.element, index) === "i32") {
                markDirectTypeUsage(rt.element, dir, index, direct, borrowBytes);
            }
            break;
        }
        case "option":
            direct.needsGetViews = true;
            direct.needsGetDV = true;
            if (dir === "write") direct.needsAlloc = true;
            if (dir === "write" || slotWasmKind(rt.inner, index) === "i32") {
                markDirectTypeUsage(rt.inner, dir, index, direct, borrowBytes);
            }
            break;
        case "result":
            direct.needsGetViews = true;
            direct.needsGetDV = true;
            if (dir === "write") direct.needsAlloc = true;
            if (dir === "write" || slotWasmKind(rt.ok, index) === "i32") {
                markDirectTypeUsage(rt.ok, dir, index, direct, borrowBytes);
            }
            if (dir === "write" || slotWasmKind(rt.err, index) === "i32") {
                markDirectTypeUsage(rt.err, dir, index, direct, borrowBytes);
            }
            break;
        case "tuple":
            if (rt.elements.length === 0) {
                if (dir === "write") direct.needsAlloc = true;
            } else {
                direct.needsGetViews = true;
                direct.needsGetDV = true;
                if (dir === "write") direct.needsAlloc = true;
                for (const el of rt.elements) {
                    if (dir === "write" || slotWasmKind(el, index) === "i32") {
                        markDirectTypeUsage(el, dir, index, direct, borrowBytes);
                    }
                }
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
    borrowBytes = false,
): string {
    const rt = resolveRuntimeType(type, index);
    switch (rt.kind) {
        case "basic":
            switch (rt.name as string) {
                case "Int":
                case "Float":
                case "Int64":
                    return rawExpr;
                case "Bool":
                    return `(${rawExpr} !== 0)`;
                case "String":
                    return `__readString(${rawExpr})`;
                case "Bytes":
                    return borrowBytes ? `__borrowBytes(${rawExpr})` : `__readBytes(${rawExpr})`;
                default:
                    return rawExpr;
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
                    + `const __dv = __getDV(); `
                    + `const __len = __dv.getInt32(__arrPtr, true); `
                    + `const __out: ${typeToTs(rt, index)} = []; `
                    + `for (let __i = 0; __i < __len; __i++) { `
                    + `__out.push(__dv.getFloat64(__arrPtr + 4 + __i * 8, true)); `
                    + `} return __out; })(${rawExpr})`;
            }
            if (elemKind === "i64") {
                return `((__arrPtr: number): ${typeToTs(rt, index)} => { `
                    + `const __dv = __getDV(); `
                    + `const __len = __dv.getInt32(__arrPtr, true); `
                    + `const __out: ${typeToTs(rt, index)} = []; `
                    + `for (let __i = 0; __i < __len; __i++) { `
                    + `__out.push(__dv.getBigInt64(__arrPtr + 4 + __i * 8, true)); `
                    + `} return __out; })(${rawExpr})`;
            }
            const elemDecode = emitDecodeWasmValue("__elem", rt.element, index, borrowBytes);
            return `((__arrPtr: number): ${typeToTs(rt, index)} => { `
                + `const __dv = __getDV(); `
                + `const __len = __dv.getInt32(__arrPtr, true); `
                + `const __out: ${typeToTs(rt, index)} = []; `
                + `for (let __i = 0; __i < __len; __i++) { `
                + `const __elem = __dv.getInt32(__arrPtr + 4 + __i * 4, true); `
                + `__out.push(${elemDecode}); `
                + `} return __out; })(${rawExpr})`;
        }
        case "option": {
            const innerLoad = emitLoadSlot("__dv", "__optPtr", 8, rt.inner, index, borrowBytes);
            return `((__optPtr: number): ${typeToTs(rt, index)} => { `
                + `const __dv = __getDV(); `
                + `if (__dv.getInt32(__optPtr, true) === 0) return null; `
                + `return ${innerLoad}; })(${rawExpr})`;
        }
        case "result": {
            const okLoad = emitLoadSlot("__dv", "__resPtr", 8, rt.ok, index, borrowBytes);
            const errLoad = emitLoadSlot("__dv", "__resPtr", 8, rt.err, index, borrowBytes);
            return `((__resPtr: number): ${typeToTs(rt, index)} => { `
                + `const __dv = __getDV(); `
                + `if (__dv.getInt32(__resPtr, true) === 0) { return { ok: true, value: ${okLoad} }; } `
                + `return { ok: false, error: ${errLoad} }; })(${rawExpr})`;
        }
        case "tuple": {
            if (rt.elements.length === 0) {
                return `((__tupPtr: number): [] => { void __tupPtr; return []; })(${rawExpr})`;
            }
            const loads = rt.elements.map((el, i) => emitLoadSlot("__dv", "__tupPtr", i * 8, el, index, borrowBytes));
            return `((__tupPtr: number): ${typeToTs(rt, index)} => { `
                + `const __dv = __getDV(); `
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
    borrowBytes = false,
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
    return emitDecodeWasmValue(rawLoad, type, index, borrowBytes);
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
            switch (rt.name as string) {
                case "Int":
                    return `(${valExpr} | 0)`;
                case "Float":
                case "Int64":
                    return valExpr;
                case "Bool":
                    return `(${valExpr} ? 1 : 0)`;
                case "String":
                    return `__writeString(${valExpr})`;
                case "Bytes":
                    return `__writeBytes(${valExpr})`;
                default:
                    return `(${valExpr} | 0)`;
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
            const elemRt = resolveRuntimeType(rt.element, index);
            const elemRec = elemRt.kind === "named" ? index.records.get(elemRt.name) : undefined;
            if (elemRec && elemRec.fields.length > 0) {
                return `__writeRecordArray_${elemRec.name}(${valExpr})`;
            }
            const elemKind = slotWasmKind(rt.element, index);
            if (elemKind === "f64") {
                return `((__items: ${typeToTs(rt, index)}): number => { `
                    + `const __base = __alloc(12 + __items.length * 8); `
                    + `const __dv = __getDV(); `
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
                    + `const __dv = __getDV(); `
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
                + `const __dv = __getDV(); `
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
                + `const __dv = __getDV(); `
                + `__dv.setInt32(__ptr, 0, true); `
                + `return __ptr; } `
                + `const __inner = ${innerEncoded}; `
                + `const __ptr = __alloc(16); `
                + `const __dv = __getDV(); `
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
                + `const __dv = __getDV(); `
                + `__dv.setInt32(__ptr, 0, true); `
                + `${okStore}; `
                + `return __ptr; } `
                + `const __payload = ${errEncoded}; `
                + `const __ptr = __alloc(16); `
                + `const __dv = __getDV(); `
                + `__dv.setInt32(__ptr, 1, true); `
                + `${errStore}; `
                + `return __ptr; })(${valExpr})`;
        }
        case "tuple": {
            if (rt.elements.length === 0) {
                return `((__val: []): number => { void __val; return __alloc(0); })(${valExpr})`;
            }
            const preWrites = rt.elements.map(
                (el, i) => `const __e${i} = ${emitEncodeWasmValue(`__val[${i}]`, el, index)};`,
            );
            const stores = rt.elements.map(
                (el, i) => `${emitStoreSlot("__dv", "__ptr", i * 8, `__e${i}`, el, index)};`,
            );
            return `((__val: ${typeToTs(rt, index)}): number => { `
                + `${preWrites.join(" ")} `
                + `const __ptr = __alloc(${rt.elements.length * 8}); `
                + `const __dv = __getDV(); `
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
        lines.push(`        __syncViews();`);
        lines.push(`        return {`);
        for (let i = 0; i < rec.fields.length; i++) {
            const f = rec.fields[i]!;
            const load = emitLoadSlot("__cachedDV", "ptr", i * 8, f.type, index);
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
        // allocating/writing into the parent record so memory.grow cannot detach __cachedDV.
        for (let i = 0; i < rec.fields.length; i++) {
            const f = rec.fields[i]!;
            const access = formatPropAccess("val", f.name);
            lines.push(`        const __f${i} = ${emitEncodeWasmValue(access, f.type, index)};`);
        }
        lines.push(`        const ptr = __alloc(${rec.fields.length * 8});`);
        lines.push(`        __syncViews();`);
        for (let i = 0; i < rec.fields.length; i++) {
            const f = rec.fields[i]!;
            lines.push(`        ${emitStoreSlot("__cachedDV", "ptr", i * 8, `__f${i}`, f.type, index)};`);
        }
        lines.push(`        return ptr;`);
    }
    lines.push(`    }`);
    return lines;
}

function emitRecordArrayWriter(rec: RecordDef, index: ModuleTypeIndex): string[] {
    const lines: string[] = [];
    const recSize = rec.fields.length * 8;
    const heapFields: Array<{ fieldIdx: number; heapIdx: number; isStr: boolean }> = [];
    const scalarFields: Array<{ fieldIdx: number }> = [];

    for (let i = 0; i < rec.fields.length; i++) {
        const f = rec.fields[i]!;
        if (isHeapType(f.type, index)) {
            heapFields.push({ fieldIdx: i, heapIdx: heapFields.length, isStr: isStringType(f.type, index) });
        } else {
            scalarFields.push({ fieldIdx: i });
        }
    }

    lines.push(`    function __writeRecordArray_${rec.name}(items: Array<${rec.name}>): number {`);
    lines.push(`        const n = items.length;`);

    if (heapFields.length === 0) {
        lines.push(`        const arrAligned = (12 + n * 4 + 7) & ~7;`);
        lines.push(`        const base = __alloc(arrAligned + n * ${recSize});`);
        lines.push(`        __syncViews();`);
        lines.push(`        const dv = __cachedDV;`);
        lines.push(`        dv.setInt32(base, ${ARRAY_MAGIC}, true);`);
        lines.push(`        dv.setInt32(base + 4, n, true);`);
        lines.push(`        const ptr = base + 8;`);
        lines.push(`        dv.setInt32(ptr, n, true);`);
        lines.push(`        const recBase = base + arrAligned;`);
        lines.push(`        for (let i = 0; i < n; i++) {`);
        lines.push(`            const el = items[i] as ${rec.name};`);
        lines.push(`            const recPtr = recBase + i * ${recSize};`);
        lines.push(`            dv.setInt32(ptr + 4 + i * 4, recPtr, true);`);
        for (const sf of scalarFields) {
            const f = rec.fields[sf.fieldIdx]!;
            const access = formatPropAccess("el", f.name);
            const encoded = emitEncodeWasmValue(access, f.type, index);
            lines.push(`            ${emitStoreSlot("dv", "recPtr", sf.fieldIdx * 8, encoded, f.type, index)};`);
        }
        lines.push(`        }`);
        lines.push(`        return ptr;`);
    } else {
        const heapCount = heapFields.length;
        const hasStringField = heapFields.some((hf) => hf.isStr);
        lines.push(`        if (n === 0) {`);
        lines.push(`            const base = __alloc(12);`);
        lines.push(`            __syncViews();`);
        lines.push(`            __cachedDV.setInt32(base, ${ARRAY_MAGIC}, true);`);
        lines.push(`            __cachedDV.setInt32(base + 4, 0, true);`);
        lines.push(`            const ptr = base + 8;`);
        lines.push(`            __cachedDV.setInt32(ptr, 0, true);`);
        lines.push(`            return ptr;`);
        lines.push(`        }`);
        if (hasStringField) {
            lines.push(`        const strCache = n >= 4 ? new Map<string, number>() : null;`);
        }
        const heapArrLen = heapCount === 1 ? `n` : `n * ${heapCount}`;
        lines.push(`        const heapPtrs = new Int32Array(${heapArrLen});`);
        lines.push(`        for (let i = 0; i < n; i++) {`);
        lines.push(`            const el = items[i] as ${rec.name};`);
        const baseIdxExpr = heapCount === 1 ? `i` : `i * ${heapCount}`;
        for (const hf of heapFields) {
            const f = rec.fields[hf.fieldIdx]!;
            const access = formatPropAccess("el", f.name);
            const slotIdxExpr = hf.heapIdx === 0 ? baseIdxExpr : `${baseIdxExpr} + ${hf.heapIdx}`;
            if (hf.isStr) {
                const sv = `__sv${hf.heapIdx}`;
                const sp = `__sp${hf.heapIdx}`;
                const sc = `__sc${hf.heapIdx}`;
                lines.push(`            const ${sv} = ${access};`);
                lines.push(`            let ${sp}: number;`);
                lines.push(`            if (strCache !== null) {`);
                lines.push(`                const ${sc} = strCache.get(${sv});`);
                lines.push(`                if (${sc} !== undefined) {`);
                lines.push(`                    ${sp} = ${sc};`);
                lines.push(`                } else {`);
                lines.push(`                    ${sp} = __writeString(${sv});`);
                lines.push(`                    strCache.set(${sv}, ${sp});`);
                lines.push(`                }`);
                lines.push(`            } else {`);
                lines.push(`                ${sp} = __writeString(${sv});`);
                lines.push(`            }`);
                lines.push(`            heapPtrs[${slotIdxExpr}] = ${sp};`);
            } else {
                const encoded = emitEncodeWasmValue(access, f.type, index);
                lines.push(`            heapPtrs[${slotIdxExpr}] = ${encoded};`);
            }
        }
        lines.push(`        }`);
        lines.push(`        const arrAligned = (12 + n * 4 + 7) & ~7;`);
        lines.push(`        const base = __alloc(arrAligned + n * ${recSize});`);
        lines.push(`        __syncViews();`);
        lines.push(`        const dv = __cachedDV;`);
        lines.push(`        dv.setInt32(base, ${ARRAY_MAGIC}, true);`);
        lines.push(`        dv.setInt32(base + 4, n, true);`);
        lines.push(`        const ptr = base + 8;`);
        lines.push(`        dv.setInt32(ptr, n, true);`);
        lines.push(`        const recBase = base + arrAligned;`);
        lines.push(`        for (let i = 0; i < n; i++) {`);
        if (scalarFields.length > 0) {
            lines.push(`            const el = items[i] as ${rec.name};`);
        }
        lines.push(`            const recPtr = recBase + i * ${recSize};`);
        lines.push(`            dv.setInt32(ptr + 4 + i * 4, recPtr, true);`);
        let nextHeapIdx = 0;
        for (let i = 0; i < rec.fields.length; i++) {
            const f = rec.fields[i]!;
            if (isHeapType(f.type, index)) {
                const slotIdxExpr = nextHeapIdx === 0 ? baseIdxExpr : `${baseIdxExpr} + ${nextHeapIdx}`;
                lines.push(`            dv.setInt32(${i === 0 ? "recPtr" : `recPtr + ${i * 8}`}, heapPtrs[${slotIdxExpr}] as number, true);`);
                nextHeapIdx++;
            } else {
                const access = formatPropAccess("el", f.name);
                const encoded = emitEncodeWasmValue(access, f.type, index);
                lines.push(`            ${emitStoreSlot("dv", "recPtr", i * 8, encoded, f.type, index)};`);
            }
        }
        lines.push(`        }`);
        lines.push(`        return ptr;`);
    }

    lines.push(`    }`);
    return lines;
}

function emitEnumReader(en: EnumDef, index: ModuleTypeIndex): string[] {
    const lines: string[] = [];
    lines.push(`    function __readEnum_${en.name}(ptr: number): ${en.name} {`);
    lines.push(`        __syncViews();`);
    lines.push(`        const tag = __cachedDV.getInt32(ptr, true);`);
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
                const load = emitLoadSlot("__cachedDV", "ptr", 8 + i * 8, f.type, index);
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
        lines.push(`                __syncViews();`);
        lines.push(`                __cachedDV.setInt32(ptr, ${tag}, true);`);
        for (let i = 0; i < v.fields.length; i++) {
            const f = v.fields[i]!;
            lines.push(`                ${emitStoreSlot("__cachedDV", "ptr", 8 + i * 8, `__f${i}`, f.type, index)};`);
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

function emitStringAndTypeHelpers(
    usage: HelperUsage,
    records: RecordDef[],
    enums: EnumDef[],
    index: ModuleTypeIndex,
    isWorkers: boolean,
    internMode: "standalone" | "runtime",
): string[] {
    const lines: string[] = [];
    const syncViewsStmt = internMode === "standalone"
        ? `if (__cachedBuf.byteLength === 0) __syncViews();`
        : `__syncViews();`;

    if (usage.needsReadString) {
        lines.push(`    const __textDecoder = new TextDecoder();`);
        lines.push(``);
        lines.push(`    function __readAscii16(start: number): string | null {`);
        lines.push(`        const u = __cachedU8;`);
        const decls16 = Array.from({ length: 16 }, (_, i) =>
            `c${i} = u[${i === 0 ? "start" : `start + ${i}`}] as number`,
        ).join(", ");
        const vars16 = Array.from({ length: 16 }, (_, i) => `c${i}`);
        lines.push(`        const ${decls16};`);
        lines.push(`        return ((${vars16.join(" | ")}) & 128) === 0 ? String.fromCharCode(${vars16.join(", ")}) : null;`);
        lines.push(`    }`);
        lines.push(``);
        lines.push(`    function __readAsciiSmall(start: number, len: number): string | null {`);
        lines.push(`        const u = __cachedU8;`);
        lines.push(`        switch (len) {`);
        for (let k = 1; k <= 15; k++) {
            const decls = Array.from({ length: k }, (_, i) =>
                `c${i} = u[${i === 0 ? "start" : `start + ${i}`}] as number`,
            ).join(", ");
            const vars = Array.from({ length: k }, (_, i) => `c${i}`);
            const check = k === 1 ? `c0 < 128` : `((${vars.join(" | ")}) & 128) === 0`;
            lines.push(`            case ${k}: {`);
            lines.push(`                const ${decls};`);
            lines.push(`                return ${check} ? String.fromCharCode(${vars.join(", ")}) : null;`);
            lines.push(`            }`);
        }
        lines.push(`            case 16:`);
        lines.push(`                return __readAscii16(start);`);
        lines.push(`            default:`);
        lines.push(`                return null;`);
        lines.push(`        }`);
        lines.push(`    }`);
        lines.push(``);
        lines.push(`    function __decodeString(ptr: number): string {`);
        lines.push(`        ${syncViewsStmt}`);
        lines.push(`        const len = __cachedDV.getInt32(ptr, true);`);
        lines.push(`        if (len === 0) return "";`);
        lines.push(`        const start = ptr + 4;`);
        lines.push(`        const end = start + len;`);
        lines.push(`        if (len > 0 && end <= __cachedU8.length) {`);
        lines.push(`            if (len <= 16) {`);
        lines.push(`                const s = __readAsciiSmall(start, len);`);
        lines.push(`                if (s !== null) return s;`);
        lines.push(`            } else if (len <= 32) {`);
        lines.push(`                const a = __readAscii16(start);`);
        lines.push(`                if (a !== null) {`);
        lines.push(`                    const b = __readAsciiSmall(start + 16, len - 16);`);
        lines.push(`                    if (b !== null) return a + b;`);
        lines.push(`                }`);
        lines.push(
            isWorkers
                ? `            } else if (len <= 64) {`
                : `            } else if (__cachedNodeBuf === null && len <= 64) {`,
        );
        lines.push(`                let s = "";`);
        lines.push(`                let i = start;`);
        lines.push(`                const end16 = start + (len & ~15);`);
        lines.push(`                let ok = true;`);
        lines.push(`                for (; i < end16; i += 16) {`);
        lines.push(`                    const chunk = __readAscii16(i);`);
        lines.push(`                    if (chunk === null) {`);
        lines.push(`                        ok = false;`);
        lines.push(`                        break;`);
        lines.push(`                    }`);
        lines.push(`                    s += chunk;`);
        lines.push(`                }`);
        lines.push(`                if (ok) {`);
        lines.push(`                    if (i === end) return s;`);
        lines.push(`                    const tail = __readAsciiSmall(i, end - i);`);
        lines.push(`                    if (tail !== null) return s + tail;`);
        lines.push(`                }`);
        lines.push(`            }`);
        lines.push(`        }`);
        if (!isWorkers) {
            lines.push(`        if (__cachedNodeBuf !== null) {`);
            lines.push(`            return __cachedNodeBuf.toString("utf8", start, end);`);
            lines.push(`        }`);
        }
        lines.push(`        return __textDecoder.decode(__cachedU8.subarray(start, end));`);
        lines.push(`    }`);
        lines.push(``);
        lines.push(`    function __readString(ptr: number): string {`);
        if (internMode === "runtime") {
            lines.push(`        if (ptr >= 0 && ptr < __heapStart && __cachedInst === getInstance()) {`);
            lines.push(`            const cached = __litCache.get(ptr);`);
            lines.push(`            if (cached !== undefined) return cached;`);
            lines.push(`        }`);
            lines.push(`        const s = __decodeString(ptr);`);
            lines.push(`        if (ptr >= 0 && ptr < __heapStart) {`);
            lines.push(`            __litCache.set(ptr, s);`);
            lines.push(`        }`);
            lines.push(`        return s;`);
        } else {
            lines.push(`        if (ptr >= 0 && ptr < __heapStart) {`);
            lines.push(`            if (__heapStartExact || !__heapResetPending) {`);
            lines.push(`                const cached = __litCache.get(ptr);`);
            lines.push(`                if (cached !== undefined) return cached;`);
            lines.push(`            } else {`);
            lines.push(`                __litCache.clear();`);
            lines.push(`                __verifyNextReset = true;`);
            lines.push(`            }`);
            lines.push(`        }`);
            lines.push(`        const s = __decodeString(ptr);`);
            lines.push(`        if (ptr >= 0 && ptr < __heapStart && (__heapStartExact || !__heapResetPending)) {`);
            lines.push(`            __litCache.set(ptr, s);`);
            lines.push(`        }`);
            lines.push(`        return s;`);
        }
        lines.push(`    }`);
    }

    if (usage.needsWriteString || usage.needsWriteStringBatch) {
        if (lines.length > 0) lines.push(``);
        lines.push(`    const __textEncoder = new TextEncoder();`);
        if (!isWorkers) {
            lines.push(`    const __asciiWriteLimit = __nodeBufCtor !== null ? 24 : 32;`);
        }
    }

    if (usage.needsWriteString) {
        lines.push(``);
        lines.push(`    function __writeString(str: string): number {`);
        lines.push(`        const slen = str.length;`);
        lines.push(`        if (slen === 0) {`);
        lines.push(`            const ptr = __alloc(4);`);
        lines.push(`            ${syncViewsStmt}`);
        lines.push(`            __cachedDV.setInt32(ptr, 0, true);`);
        lines.push(`            return ptr;`);
        lines.push(`        }`);
        lines.push(`        if (slen <= ${isWorkers ? "32" : "__asciiWriteLimit"}) {`);
        lines.push(`            const ptr = __alloc(4 + slen);`);
        lines.push(`            ${syncViewsStmt}`);
        lines.push(`            const u8 = __cachedU8;`);
        lines.push(`            const off = ptr + 4;`);
        lines.push(`            let i = 0;`);
        lines.push(`            for (; i < slen; i++) {`);
        lines.push(`                const c = str.charCodeAt(i);`);
        lines.push(`                if (c >= 128) break;`);
        lines.push(`                u8[off + i] = c;`);
        lines.push(`            }`);
        lines.push(`            if (i === slen) {`);
        lines.push(`                __cachedDV.setInt32(ptr, slen, true);`);
        lines.push(`                return ptr;`);
        lines.push(`            }`);
        lines.push(`            if (__setHeapPtr && __getHeapPtr && __getHeapPtr() === ptr + ((11 + slen) & ~7)) {`);
        lines.push(`                __setHeapPtr(ptr);`);
        lines.push(`            }`);
        lines.push(`        }`);
        lines.push(`        if (slen <= 8192) {`);
        lines.push(`            const maxLen = slen * 3;`);
        lines.push(`            const ptr = __alloc(4 + maxLen);`);
        lines.push(`            ${syncViewsStmt}`);
        if (isWorkers) {
            lines.push(`            const written = __textEncoder.encodeInto(str, __cachedU8.subarray(ptr + 4, ptr + 4 + maxLen)).written ?? 0;`);
        } else {
            lines.push(`            const nb = __cachedNodeBuf;`);
            lines.push(`            const written = nb !== null`);
            lines.push(`                ? (nb.utf8Write`);
            lines.push(`                    ? nb.utf8Write(str, ptr + 4, maxLen)`);
            lines.push(`                    : nb.write(str, ptr + 4, maxLen, "utf8"))`);
            lines.push(`                : (__textEncoder.encodeInto(str, __cachedU8.subarray(ptr + 4, ptr + 4 + maxLen)).written ?? 0);`);
        }
        lines.push(`            __cachedDV.setInt32(ptr, written, true);`);
        lines.push(`            if ((!__autoResetHeap || maxLen - written > 4096) && __setHeapPtr && __getHeapPtr && __getHeapPtr() === ptr + ((11 + maxLen) & ~7)) {`);
        lines.push(`                __setHeapPtr(ptr + ((11 + written) & ~7));`);
        lines.push(`            }`);
        lines.push(`            return ptr;`);
        lines.push(`        }`);
        if (!isWorkers) {
            lines.push(`        if (__nodeBufCtor !== null && typeof __nodeBufCtor.byteLength === "function") {`);
            lines.push(`            const byteLen = __nodeBufCtor.byteLength(str, "utf8");`);
            lines.push(`            const ptr = __alloc(4 + byteLen);`);
            lines.push(`            ${syncViewsStmt}`);
            lines.push(`            const nb = __cachedNodeBuf;`);
            lines.push(`            const written = nb !== null`);
            lines.push(`                ? (nb.utf8Write`);
            lines.push(`                    ? nb.utf8Write(str, ptr + 4, byteLen)`);
            lines.push(`                    : nb.write(str, ptr + 4, byteLen, "utf8"))`);
            lines.push(`                : (__textEncoder.encodeInto(str, __cachedU8.subarray(ptr + 4, ptr + 4 + byteLen)).written ?? 0);`);
            lines.push(`            __cachedDV.setInt32(ptr, written, true);`);
            lines.push(`            return ptr;`);
            lines.push(`        }`);
        }
        lines.push(`        const bytes = __textEncoder.encode(str);`);
        lines.push(`        const ptr = __alloc(4 + bytes.length);`);
        lines.push(`        ${syncViewsStmt}`);
        lines.push(`        __cachedDV.setInt32(ptr, bytes.length, true);`);
        lines.push(`        __cachedU8.set(bytes, ptr + 4);`);
        lines.push(`        return ptr;`);
        lines.push(`    }`);
    }

    if (usage.needsWriteStringBatch) {
        if (internMode === "runtime") {
            lines.push(``);
            lines.push(`    function __allocStringBatch(total: number): number {`);
            lines.push(`        const base = __alloc(total);`);
            lines.push(`        ${syncViewsStmt}`);
            lines.push(`        return base;`);
            lines.push(`    }`);
        }
        lines.push(``);
        lines.push(`    function __writeStringAtUtf8(str: string, ptr: number, slen: number): number {`);
        lines.push(`        const maxLen = slen * 3;`);
        if (isWorkers) {
            lines.push(`        const written = __textEncoder.encodeInto(str, __cachedU8.subarray(ptr + 4, ptr + 4 + maxLen)).written ?? 0;`);
        } else {
            lines.push(`        const nb = __cachedNodeBuf;`);
            lines.push(`        const written = nb !== null`);
            lines.push(`            ? (nb.utf8Write`);
            lines.push(`                ? nb.utf8Write(str, ptr + 4, maxLen)`);
            lines.push(`                : nb.write(str, ptr + 4, maxLen, "utf8"))`);
            lines.push(`            : (__textEncoder.encodeInto(str, __cachedU8.subarray(ptr + 4, ptr + 4 + maxLen)).written ?? 0);`);
        }
        lines.push(`        __cachedDV.setInt32(ptr, written, true);`);
        lines.push(`        return ptr + ((11 + written) & ~7);`);
        lines.push(`    }`);
        lines.push(``);
        lines.push(`    function __writeStringAt(str: string, ptr: number, slen: number): number {`);
        lines.push(
            isWorkers
                ? `        if (slen <= 32) {`
                : `        if (slen <= __asciiWriteLimit) {`,
        );
        lines.push(`            const u8 = __cachedU8;`);
        lines.push(`            const off = ptr + 4;`);
        lines.push(`            let i = 0;`);
        lines.push(`            for (; i < slen; i++) {`);
        lines.push(`                const c = str.charCodeAt(i);`);
        lines.push(`                if (c >= 128) break;`);
        lines.push(`                u8[off + i] = c;`);
        lines.push(`            }`);
        lines.push(`            if (i === slen) {`);
        lines.push(`                __cachedDV.setInt32(ptr, slen, true);`);
        lines.push(`                return ptr + ((11 + slen) & ~7);`);
        lines.push(`            }`);
        lines.push(`        }`);
        lines.push(`        return __writeStringAtUtf8(str, ptr, slen);`);
        lines.push(`    }`);
        lines.push(``);
        lines.push(`    function __finishStringBatch(base: number, total: number, end: number): void {`);
        lines.push(`        if ((!__autoResetHeap || total - (end - base) > 4096) && __setHeapPtr && __getHeapPtr && __getHeapPtr() === base + total) {`);
        lines.push(`            __setHeapPtr(end);`);
        lines.push(`        }`);
        lines.push(`    }`);
        lines.push(``);
        lines.push(`    function __writeStringBatchSlow(strs: readonly string[]): number[] {`);
        lines.push(`        const n = strs.length;`);
        lines.push(`        const ptrs = new Array<number>(n);`);
        lines.push(`        let total = 0;`);
        lines.push(`        for (let i = 0; i < n; i++) {`);
        lines.push(`            const slen = (strs[i] as string).length;`);
        lines.push(`            if (slen <= 1024) total += (11 + slen * 3) & ~7;`);
        lines.push(`        }`);
        lines.push(`        if (total > 0) {`);
        lines.push(`            const base = __alloc(total);`);
        lines.push(`            ${syncViewsStmt}`);
        lines.push(`            let off = base;`);
        lines.push(`            for (let i = 0; i < n; i++) {`);
        lines.push(`                const s = strs[i] as string;`);
        lines.push(`                const slen = s.length;`);
        lines.push(`                if (slen <= 1024) {`);
        lines.push(`                    ptrs[i] = off;`);
        lines.push(`                    off = __writeStringAt(s, off, slen);`);
        lines.push(`                }`);
        lines.push(`            }`);
        lines.push(`            __finishStringBatch(base, total, off);`);
        lines.push(`        }`);
        lines.push(`        for (let i = 0; i < n; i++) {`);
        lines.push(`            const s = strs[i] as string;`);
        lines.push(`            if (s.length > 1024) {`);
        lines.push(`                ptrs[i] = __writeString(s);`);
        lines.push(`            }`);
        lines.push(`        }`);
        lines.push(`        return ptrs;`);
        lines.push(`    }`);
    }

    if (usage.needsReadBytes) {
        const hasNodeBuf = needsNodeBuf(usage, isWorkers);
        if (lines.length > 0) lines.push(``);
        lines.push(`    let __bytesSlab: ArrayBuffer | null = null;`);
        lines.push(`    let __bytesSlabOff = 0;`);
        if (!isWorkers && !hasNodeBuf) {
            lines.push(`    const __bytesCopy = ((): ((this: Uint8Array, target: Uint8Array, targetStart?: number, sourceStart?: number, sourceEnd?: number) => number) | null => {`);
            lines.push(`        const b = (globalThis as unknown as {`);
            lines.push(`            Buffer?: {`);
            lines.push(`                prototype?: {`);
            lines.push(`                    copy?: (this: Uint8Array, target: Uint8Array, targetStart?: number, sourceStart?: number, sourceEnd?: number) => number;`);
            lines.push(`                };`);
            lines.push(`            };`);
            lines.push(`        }).Buffer;`);
            lines.push(`        if (typeof b === "undefined" || typeof b.prototype?.copy !== "function") return null;`);
            lines.push(`        try {`);
            lines.push(`            const s = new Uint8Array(1);`);
            lines.push(`            const d = new Uint8Array(1);`);
            lines.push(`            s[0] = 42;`);
            lines.push(`            return b.prototype.copy.call(s, d, 0, 0, 1) === 1 && d[0] === 42 ? b.prototype.copy : null;`);
            lines.push(`        } catch {`);
            lines.push(`            return null;`);
            lines.push(`        }`);
            lines.push(`    })();`);
        }
        lines.push(``);
        lines.push(`    function __readBytes(ptr: number): Uint8Array {`);
        lines.push(`        ${syncViewsStmt}`);
        lines.push(`        const len = __cachedDV.getInt32(ptr, true);`);
        lines.push(`        if (len <= 0) return new Uint8Array(0);`);
        lines.push(`        const start = ptr + 4;`);
        lines.push(`        if (len <= 64) return __cachedU8.slice(start, start + len);`);
        lines.push(`        if (len <= 4096) {`);
        lines.push(`            if (__bytesSlab === null || __bytesSlabOff + len > 8192) {`);
        lines.push(`                __bytesSlab = new ArrayBuffer(8192);`);
        lines.push(`                __bytesSlabOff = 0;`);
        lines.push(`            }`);
        lines.push(`            const out = new Uint8Array(__bytesSlab, __bytesSlabOff, len);`);
        lines.push(`            __bytesSlabOff += len;`);
        if (isWorkers) {
            lines.push(`            out.set(__cachedU8.subarray(start, start + len));`);
        } else if (hasNodeBuf) {
            lines.push(`            if (__cachedNodeBuf !== null && __cachedNodeBuf.copy) {`);
            lines.push(`                __cachedNodeBuf.copy(out, 0, start, start + len);`);
            lines.push(`            } else {`);
            lines.push(`                out.set(__cachedU8.subarray(start, start + len));`);
            lines.push(`            }`);
        } else {
            lines.push(`            if (__bytesCopy !== null) {`);
            lines.push(`                __bytesCopy.call(__cachedU8, out, 0, start, start + len);`);
            lines.push(`            } else {`);
            lines.push(`                out.set(__cachedU8.subarray(start, start + len));`);
            lines.push(`            }`);
        }
        lines.push(`            return out;`);
        lines.push(`        }`);
        lines.push(`        return __cachedU8.slice(start, start + len);`);
        lines.push(`    }`);
    }

    if (usage.needsBorrowBytes) {
        if (lines.length > 0) lines.push(``);
        lines.push(`    function __borrowBytes(ptr: number): Uint8Array {`);
        lines.push(`        ${syncViewsStmt}`);
        lines.push(`        const len = __cachedDV.getInt32(ptr, true);`);
        lines.push(`        return len <= 0 ? new Uint8Array(0) : __cachedU8.subarray(ptr + 4, ptr + 4 + len);`);
        lines.push(`    }`);
    }

    if (usage.needsWriteBytes) {
        if (lines.length > 0) lines.push(``);
        lines.push(`    function __writeBytes(bytes: Uint8Array): number {`);
        lines.push(`        const len = bytes.byteLength;`);
        lines.push(`        const ptr = __alloc(4 + len);`);
        lines.push(`        ${syncViewsStmt}`);
        lines.push(`        __cachedDV.setInt32(ptr, len, true);`);
        lines.push(`        __cachedU8.set(bytes, ptr + 4);`);
        lines.push(`        return ptr;`);
        lines.push(`    }`);
    }

    for (const rec of records) {
        if (usage.readRecords.has(rec.name)) {
            lines.push(``);
            lines.push(...emitRecordReader(rec, index));
        }
        if (usage.writeRecords.has(rec.name)) {
            lines.push(``);
            lines.push(...emitRecordWriter(rec, index));
        }
        if (usage.writeRecordArrays.has(rec.name)) {
            lines.push(``);
            lines.push(...emitRecordArrayWriter(rec, index));
        }
    }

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

    return lines;
}

function emitBridgeRuntime(
    unionUsage: HelperUsage,
    records: RecordDef[],
    enums: EnumDef[],
    index: ModuleTypeIndex,
    isWorkers: boolean,
): string[] {
    const lines: string[] = [];
    const needsU8 = needsUint8View(unionUsage);
    const runtimeParams = (unionUsage.needsWriteString || unionUsage.needsWriteStringBatch)
        ? `getInstance: () => WebAssembly.Instance, __autoResetHeap = false`
        : `getInstance: () => WebAssembly.Instance`;
    lines.push(`function __createBridgeRuntime(${runtimeParams}) {`);

    if (!unionUsage.needsGetViews && !unionUsage.needsAlloc) {
        lines.push(`    void getInstance;`);
    } else {
        lines.push(`    let __cachedInst: WebAssembly.Instance | null = null;`);
        lines.push(`    let __cachedMem: WebAssembly.Memory | null = null;`);
        if (unionUsage.needsReadString) {
            lines.push(`    let __heapStart = 0;`);
            lines.push(`    const __litCache = new Map<number, string>();`);
        }
        if (unionUsage.needsAlloc) {
            lines.push(`    let __wasmAlloc: ((size: number) => number) | null = null;`);
            lines.push(`    let __getHeapPtr: (() => number) | null = null;`);
            lines.push(`    let __setHeapPtr: ((v: number) => void) | null = null;`);
        }
        lines.push(``);
        lines.push(`    function __syncInstance(): void {`);
        lines.push(`        const inst = getInstance();`);
        lines.push(`        if (__cachedInst !== inst) {`);
        lines.push(`            __cachedInst = inst;`);
        lines.push(`            const exports = inst.exports as Record<string, unknown>;`);
        lines.push(`            __cachedMem = exports.memory as WebAssembly.Memory;`);
        if (unionUsage.needsReadString) {
            lines.push(`            __heapStart = typeof exports.__get_heap_start === "function"`);
            lines.push(`                ? (exports.__get_heap_start as () => number)()`);
            lines.push(`                : 0;`);
            lines.push(`            __litCache.clear();`);
        }
        if (unionUsage.needsAlloc) {
            lines.push(`            __wasmAlloc = typeof exports.__alloc === "function"`);
            lines.push(`                ? (exports.__alloc as (size: number) => number)`);
            lines.push(`                : null;`);
            lines.push(`            __getHeapPtr = typeof exports.__get_heap_ptr === "function"`);
            lines.push(`                ? (exports.__get_heap_ptr as () => number)`);
            lines.push(`                : null;`);
            lines.push(`            __setHeapPtr = typeof exports.__set_heap_ptr === "function"`);
            lines.push(`                ? (exports.__set_heap_ptr as (v: number) => void)`);
            lines.push(`                : null;`);
        }
        lines.push(`        }`);
        lines.push(`    }`);
    }

    if (unionUsage.needsGetViews) {
        lines.push(`    let __cachedBuf: ${isWorkers ? "ArrayBuffer" : "ArrayBufferLike"} = new ArrayBuffer(0);`);
        lines.push(`    let __cachedDV = new DataView(__cachedBuf);`);
        if (needsU8) {
            lines.push(`    let __cachedU8 = new Uint8Array(__cachedBuf);`);
        }
        if (needsNodeBuf(unionUsage, isWorkers)) {
            lines.push(...emitNodeBufferDecls(null));
        }
        lines.push(``);
        lines.push(`    function __syncViews(): void {`);
        lines.push(`        const inst = getInstance();`);
        lines.push(`        if (__cachedInst !== inst || __cachedBuf.byteLength === 0) {`);
        lines.push(`            if (__cachedInst !== inst) {`);
        lines.push(`                __syncInstance();`);
        lines.push(`            }`);
        lines.push(`            if (__cachedMem === null) {`);
        lines.push(`                throw new Error("WASM instance exports no memory");`);
        lines.push(`            }`);
        lines.push(`            const buf = __cachedMem.buffer;`);
        lines.push(`            __cachedBuf = buf;`);
        lines.push(`            __cachedDV = new DataView(buf);`);
        if (needsU8) {
            lines.push(`            __cachedU8 = new Uint8Array(buf);`);
        }
        if (needsNodeBuf(unionUsage, isWorkers)) {
            lines.push(`            __cachedNodeBuf = __nodeBufCtor ? __nodeBufCtor.from(buf) : null;`);
        }
        lines.push(`        }`);
        lines.push(`    }`);
        if (unionUsage.needsGetDV) {
            lines.push(``);
            lines.push(`    function __getDV(): DataView {`);
            lines.push(`        __syncViews();`);
            lines.push(`        return __cachedDV;`);
            lines.push(`    }`);
        }
    }

    if (unionUsage.needsAlloc) {
        lines.push(``);
        lines.push(`    function __alloc(size: number): number {`);
        lines.push(`        __syncInstance();`);
        lines.push(`        if (__wasmAlloc) {`);
        lines.push(`            return __wasmAlloc(size);`);
        lines.push(`        }`);
        lines.push(`        if (!__getHeapPtr || !__setHeapPtr || !__cachedMem) {`);
        lines.push(`            throw new Error("WASM module exports neither __alloc nor __get_heap_ptr/__set_heap_ptr");`);
        lines.push(`        }`);
        lines.push(`        const ptr = __getHeapPtr();`);
        lines.push(`        const aligned = (size + 7) & ~7;`);
        lines.push(`        const newPtr = ptr + aligned;`);
        lines.push(`        const memSize = __cachedMem.buffer.byteLength;`);
        lines.push(`        if (newPtr > memSize) {`);
        lines.push(`            const curPages = memSize >>> 16;`);
        lines.push(`            const pagesNeeded = ((newPtr - memSize) + 65535) >>> 16;`);
        lines.push(`            const growPages = pagesNeeded > curPages ? pagesNeeded : curPages;`);
        lines.push(`            let prev: number;`);
        lines.push(`            try {`);
        lines.push(`                prev = __cachedMem.grow(growPages);`);
        lines.push(`            } catch {`);
        lines.push(`                prev = -1;`);
        lines.push(`            }`);
        lines.push(`            if (prev === -1 && growPages > pagesNeeded) {`);
        lines.push(`                try {`);
        lines.push(`                    prev = __cachedMem.grow(pagesNeeded);`);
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

    lines.push(...emitStringAndTypeHelpers(unionUsage, records, enums, index, isWorkers, "runtime"));

    const exportedHelpers = getRuntimeHelperNames(unionUsage, records, enums);
    lines.push(``);
    lines.push(`    return { ${exportedHelpers.join(", ")} };`);
    lines.push(`}`);
    return lines;
}

function emitCreateHostImports(
    moduleName: string,
    hostImportsInterfaceName: string,
    groups: HostImportGroup[],
    hostDirectNames: string[],
    index: ModuleTypeIndex,
    borrowHostImportBytes: boolean,
): string[] {
    const lines: string[] = [];
    lines.push(`/**`);
    lines.push(` * Create a WebAssembly.Imports object wrapping typed JS/TS host handlers with`);
    lines.push(` * automatic linear-memory marshalling for module "${moduleName}".`);
    lines.push(` */`);
    lines.push(`export function createHostImports(`);
    lines.push(`    handlers: ${hostImportsInterfaceName},`);
    lines.push(`    getInstance: () => WebAssembly.Instance,`);
    lines.push(`): WebAssembly.Imports {`);

    if (hostDirectNames.length === 0) {
        lines.push(`    void getInstance;`);
    } else {
        lines.push(`    const { ${hostDirectNames.join(", ")} } = __createBridgeRuntime(getInstance);`);
    }

    lines.push(``);
    lines.push(`    return {`);
    for (const group of groups) {
        lines.push(`        ${formatPropKey(group.moduleName)}: {`);
        for (const entry of group.entries) {
            const wasmParams = entry.fnType.params
                .map((p, i) => `arg${i}: ${wasmTsType(p, index)}`)
                .join(", ");
            const retType = entry.fnType.returnType as TypeExpr | undefined;
            const isVoid = !retType || isVoidType(retType, index);
            const wasmRet = isVoid ? "void" : wasmTsType(retType, index);
            const modAccess = formatPropAccess("handlers", group.moduleName);
            const fnAccess = formatPropAccess(modAccess, entry.importName);

            lines.push(`            ${formatPropKey(entry.importName)}(${wasmParams}): ${wasmRet} {`);
            const decodedArgs: string[] = [];
            for (let i = 0; i < entry.fnType.params.length; i++) {
                const pType = entry.fnType.params[i]!;
                const pVar = `__p${i}`;
                lines.push(`                const ${pVar} = ${emitDecodeWasmValue(`arg${i}`, pType, index, borrowHostImportBytes)};`);
                decodedArgs.push(pVar);
            }
            const callExpr = `${fnAccess}(${decodedArgs.join(", ")})`;
            if (isVoid) {
                lines.push(`                ${callExpr};`);
            } else {
                lines.push(`                const __res = ${callExpr};`);
                lines.push(`                return ${emitEncodeWasmValue("__res", retType, index)};`);
            }
            lines.push(`            },`);
        }
        lines.push(`        },`);
    }
    lines.push(`    };`);
    lines.push(`}`);
    return lines;
}

function emitCreateAsyncHostImports(
    moduleName: string,
    asyncHostImportsName: string,
    groups: HostImportGroup[],
    hostDirectNames: string[],
    index: ModuleTypeIndex,
): string[] {
    const lines: string[] = [];
    lines.push(`/**`);
    lines.push(` * Create a WebAssembly.Imports object wrapping sync or async (Promise-returning)`);
    lines.push(` * JS/TS host handlers via WebAssembly JSPI (WebAssembly.Suspending) with`);
    lines.push(` * automatic linear-memory marshalling for module "${moduleName}".`);
    lines.push(` */`);
    lines.push(`export function createAsyncHostImports(`);
    lines.push(`    handlers: ${asyncHostImportsName},`);
    lines.push(`    getInstance: () => WebAssembly.Instance,`);
    lines.push(`): WebAssembly.Imports {`);
    lines.push(`    const __Suspending = (WebAssembly as unknown as {`);
    lines.push(`        Suspending?: new (fn: (...args: never[]) => unknown) => WebAssembly.ImportValue;`);
    lines.push(`    }).Suspending;`);
    lines.push(`    if (typeof __Suspending !== "function") {`);
    lines.push(`        throw new Error("WebAssembly JSPI (WebAssembly.Suspending) is required for async host imports");`);
    lines.push(`    }`);

    if (hostDirectNames.length === 0) {
        lines.push(`    void getInstance;`);
    } else {
        lines.push(`    const { ${hostDirectNames.join(", ")} } = __createBridgeRuntime(getInstance);`);
    }

    lines.push(``);
    lines.push(`    return {`);
    for (const group of groups) {
        lines.push(`        ${formatPropKey(group.moduleName)}: {`);
        for (const entry of group.entries) {
            const wasmParams = entry.fnType.params
                .map((p, i) => `arg${i}: ${wasmTsType(p, index)}`)
                .join(", ");
            const retType = entry.fnType.returnType as TypeExpr | undefined;
            const isVoid = !retType || isVoidType(retType, index);
            const wasmRet = isVoid ? "Promise<void>" : `Promise<${wasmTsType(retType, index)}>`;
            const modAccess = formatPropAccess("handlers", group.moduleName);
            const fnAccess = formatPropAccess(modAccess, entry.importName);

            lines.push(`            ${formatPropKey(entry.importName)}: new __Suspending(async (${wasmParams}): ${wasmRet} => {`);
            const decodedArgs: string[] = [];
            for (let i = 0; i < entry.fnType.params.length; i++) {
                const pType = entry.fnType.params[i]!;
                const pVar = `__p${i}`;
                lines.push(`                const ${pVar} = ${emitDecodeWasmValue(`arg${i}`, pType, index)};`);
                decodedArgs.push(pVar);
            }
            const callExpr = `${fnAccess}(${decodedArgs.join(", ")})`;
            if (isVoid) {
                lines.push(`                await ${callExpr};`);
            } else {
                lines.push(`                const __res = await ${callExpr};`);
                lines.push(`                return ${emitEncodeWasmValue("__res", retType, index)};`);
            }
            lines.push(`            }),`);
        }
        lines.push(`        },`);
    }
    lines.push(`    };`);
    lines.push(`}`);
    return lines;
}

function emitCreateAsyncBridge(
    moduleName: string,
    asyncBridgeInterfaceName: string,
    exportedFns: FunctionDef[],
    bridgeDirectNames: string[],
    runtimeNeedsAutoResetHeap: boolean,
    defaultAutoResetHeap: boolean,
    index: ModuleTypeIndex,
): string[] {
    const lines: string[] = [];
    lines.push(`/**`);
    lines.push(` * Create an async JSPI-enabled typed bridge wrapping an already-instantiated`);
    lines.push(` * Edict WebAssembly.Instance using WebAssembly.promising.`);
    lines.push(` */`);
    lines.push(`export function createAsyncBridge(`);
    lines.push(`    instance: WebAssembly.Instance,`);
    lines.push(`    options?: BridgeOptions,`);
    lines.push(`): ${asyncBridgeInterfaceName} {`);
    lines.push(`    const __promising = (WebAssembly as unknown as {`);
    lines.push(`        promising?: <T extends (...args: never[]) => unknown>(fn: T) => (...args: Parameters<T>) => Promise<ReturnType<T>>;`);
    lines.push(`    }).promising;`);
    lines.push(`    if (typeof __promising !== "function") {`);
    lines.push(`        throw new Error("WebAssembly JSPI (WebAssembly.promising) is required for async host imports");`);
    lines.push(`    }`);
    lines.push(`    const __exports = instance.exports as Record<string, unknown>;`);
    lines.push(`    if (typeof __exports.__abi_hash === "function") {`);
    lines.push(`        const __actualAbiHash = (__exports.__abi_hash as () => number)() | 0;`);
    lines.push(`        if (__actualAbiHash !== EXPECTED_ABI_HASH) {`);
    lines.push(`            throw new Error(\`ABI hash mismatch for module ${JSON.stringify(moduleName)}: expected \${EXPECTED_ABI_HASH}, got \${__actualAbiHash}\`);`);
    lines.push(`        }`);
    lines.push(`    }`);

    if (exportedFns.length === 0) {
        lines.push(`    void __promising;`);
        lines.push(`    void options;`);
    } else {
        for (let i = 0; i < exportedFns.length; i++) {
            const fn = exportedFns[i]!;
            const fnVar = hoistedFnIdent(fn.name, i);
            const rawVar = `__raw_${i}`;
            const isVoid = isVoidReturn(fn, index);
            const retType = fn.returnType ?? DEFAULT_INT_TYPE;
            const wasmParamSig = fn.params
                .map((p, idx) => `a${idx}: ${wasmTsType(p.type ?? DEFAULT_INT_TYPE, index)}`)
                .join(", ");
            const wasmRetSig = isVoid ? "void" : wasmTsType(retType, index);
            lines.push(`    const ${rawVar} = __exports[${JSON.stringify(fn.name)}] as ((${wasmParamSig}) => ${wasmRetSig}) | undefined;`);
            lines.push(`    if (typeof ${rawVar} !== "function") {`);
            lines.push(`        throw new Error(\`ABI mismatch for module ${JSON.stringify(moduleName)}: missing required WASM export ${JSON.stringify(fn.name)}\`);`);
            lines.push(`    }`);
            lines.push(`    const ${fnVar} = __promising(${rawVar});`);
        }
        lines.push(`    const __autoResetHeap = options?.autoResetHeap ?? ${defaultAutoResetHeap};`);
        lines.push(`    let __inFlight = 0;`);
    }

    lines.push(`    const __heapReset = typeof __exports.__heap_reset === "function"`);
    lines.push(`        ? (__exports.__heap_reset as () => void)`);
    lines.push(`        : null;`);

    if (bridgeDirectNames.length > 0) {
        const runtimeArgs = runtimeNeedsAutoResetHeap ? `() => instance, __autoResetHeap` : `() => instance`;
        lines.push(`    const { ${bridgeDirectNames.join(", ")} } = __createBridgeRuntime(${runtimeArgs});`);
    }

    lines.push(``);
    lines.push(`    return {`);
    for (let fnIdx = 0; fnIdx < exportedFns.length; fnIdx++) {
        const fn = exportedFns[fnIdx]!;
        const fnVar = hoistedFnIdent(fn.name, fnIdx);
        const paramNames = fn.params.map((p, i) => safeParamIdent(p.name, i));
        const paramsDecl = fn.params
            .map((p, i) => `${paramNames[i]}: ${typeToTs(p.type ?? DEFAULT_INT_TYPE, index)}`)
            .join(", ");
        const isVoid = isVoidReturn(fn, index);
        const retType = fn.returnType ?? DEFAULT_INT_TYPE;
        const retTs = isVoid ? "void" : typeToTs(retType, index);

        lines.push(`        async ${formatPropKey(fn.name)}(${paramsDecl}): Promise<${retTs}> {`);
        lines.push(`            __inFlight++;`);
        lines.push(`            try {`);
        const { lines: paramLines, callArgs } = emitExportedFnParamMarshalling(
            fn,
            paramNames,
            index,
            "                ",
            false,
        );
        lines.push(...paramLines);
        if (isVoid) {
            lines.push(`                await ${fnVar}(${callArgs.join(", ")});`);
        } else {
            lines.push(`                const __raw = await ${fnVar}(${callArgs.join(", ")});`);
            lines.push(`                return ${emitDecodeWasmValue("__raw", retType, index)};`);
        }
        lines.push(`            } finally {`);
        lines.push(`                __inFlight--;`);
        lines.push(`                if (__inFlight === 0 && __autoResetHeap && __heapReset) {`);
        lines.push(`                    __heapReset();`);
        lines.push(`                }`);
        lines.push(`            }`);
        lines.push(`        },`);
    }
    lines.push(`        resetHeap(): void {`);
    lines.push(`            if (__heapReset) {`);
    lines.push(`                __heapReset();`);
    lines.push(`            }`);
    lines.push(`        },`);
    lines.push(`    };`);
    lines.push(`}`);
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
 *   and `loadBridgeSync(wasmBytes?, imports?, options?)` accepting either raw
 *   `Uint8Array` or a precompiled `WebAssembly.Module`, returning typed wrappers
 *   for `'main'` (if present) and every `FunctionDef` with `export: true`, invoked
 *   via clean `__env`-free WASM export signatures.
 * - Optional self-contained base64-embedded WASM (`options.embedWasm`) with
 *   `getEmbeddedWasmBytes()`, lazy-cached `getEmbeddedWasmModule()`, and
 *   zero-argument `loadBridge()` / `loadBridgeSync()`.
 * - Optional WebAssembly JSPI async host adapters (`options.asyncHostImports`)
 *   with `AsyncHostImports`, `Async<BridgeInterface>`, `createAsyncHostImports()`,
 *   `createAsyncBridge()`, and `loadAsyncBridge()`.
 * - Optional `options.target: "workers"` mode for Cloudflare Workers (`workerd`)
 *   emitting static `WebAssembly.Module`-only loaders and omitting Node `Buffer`
 *   references so output typechecks cleanly against `@cloudflare/workers-types`.
 * - Full ABI marshalling for `Int`, `Int64` (`bigint`), `Float`, `Bool`, `String`,
 *   `Bytes` (`Uint8Array`), `Void`, `Record`, `Enum`, `Array<T>`, `Option<T>`,
 *   `Result<T, E>`, and `Tuple`.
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
    const target = options?.target ?? "default";
    const isWorkers = target === "workers";
    if (isWorkers && options?.embedWasm !== undefined) {
        throw new Error(
            'Cannot combine target: "workers" with embedWasm: Workers/workerd forbids runtime WebAssembly compilation from raw bytes; import a static WebAssembly.Module instead.',
        );
    }
    const defaultAutoResetHeap = options?.defaultAutoResetHeap ?? true;
    const bridgeInterfaceName = options?.bridgeInterfaceName ?? options?.interfaceName ?? "EdictBridge";
    const hostImportsInterfaceName = options?.hostImportsInterfaceName
        ?? (bridgeInterfaceName === "EdictBridge"
            ? "HostImports"
            : `${bridgeInterfaceName}HostImports`);
    const hasEmbeddedWasm = options?.embedWasm !== undefined;
    const wantAsyncHostImports = options?.asyncHostImports === true;
    const borrowHostImportBytes = options?.borrowHostImportBytes === true;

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

    const hostImportGroups = collectHostImports(module);
    const hasHostImports = hostImportGroups.length > 0;
    const emitAsyncHost = wantAsyncHostImports && hasHostImports;
    const asyncHostImportsName = `Async${hostImportsInterfaceName}`;
    const asyncBridgeInterfaceName = `Async${bridgeInterfaceName}`;

    const usage = createEmptyHelperUsage();
    const hostUsage = createEmptyHelperUsage();
    const bridgeDirect = createEmptyHelperUsage();
    const syncHostDirect = createEmptyHelperUsage();
    const asyncHostDirect = createEmptyHelperUsage();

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
        const batchIndices = getBatchedStringParamIndices(fn, index);
        const batchSet = new Set(batchIndices);
        if (batchIndices.length >= 2) {
            usage.needsWriteStringBatch = true;
            usage.needsWriteString = true;
            usage.needsAlloc = true;
            usage.needsGetViews = true;
            bridgeDirect.needsWriteStringBatch = true;
        }
        for (let i = 0; i < fn.params.length; i++) {
            const pType = fn.params[i]!.type ?? DEFAULT_INT_TYPE;
            markTypeUsage(pType, "write", index, usage);
            if (!batchSet.has(i)) {
                markDirectTypeUsage(pType, "write", index, bridgeDirect);
            }
        }
        const isVoid = isVoidReturn(fn, index);
        if (!isVoid) {
            const retType = fn.returnType ?? DEFAULT_INT_TYPE;
            markTypeUsage(retType, "read", index, usage);
            markDirectTypeUsage(retType, "read", index, bridgeDirect);
        }
    }

    // Mark marshalling helpers needed by host import signatures (mirror direction:
    // host params come from WASM -> read, host returns go into WASM -> write).
    for (const group of hostImportGroups) {
        for (const entry of group.entries) {
            for (const pType of entry.fnType.params) {
                markResultTypesInTypeExpr(pType, hostUsage);
                markTypeUsage(pType, "read", index, hostUsage, borrowHostImportBytes);
                markDirectTypeUsage(pType, "read", index, syncHostDirect, borrowHostImportBytes);
                if (emitAsyncHost) {
                    markTypeUsage(pType, "read", index, hostUsage, false);
                    markDirectTypeUsage(pType, "read", index, asyncHostDirect, false);
                }
            }
            const retType = entry.fnType.returnType as TypeExpr | undefined;
            if (retType && !isVoidType(retType, index)) {
                markResultTypesInTypeExpr(retType, hostUsage);
                markTypeUsage(retType, "write", index, hostUsage);
                markDirectTypeUsage(retType, "write", index, syncHostDirect);
                if (emitAsyncHost) {
                    markDirectTypeUsage(retType, "write", index, asyncHostDirect);
                }
            }
        }
    }

    const unionUsage = mergeHelperUsage(usage, hostUsage);
    const bridgeDirectNames = getRuntimeHelperNames(bridgeDirect, records, enums);
    const syncHostDirectNames = getRuntimeHelperNames(syncHostDirect, records, enums);
    const asyncHostDirectNames = getRuntimeHelperNames(asyncHostDirect, records, enums);

    const abiManifest = buildAbiManifest(module);
    const lines: string[] = [];

    lines.push(`// Auto-generated standalone TypeScript bridge for Edict module "${module.name}"`);
    if (isWorkers) {
        lines.push(`// Zero external dependencies - Cloudflare Workers (workerd) target (static WebAssembly.Module only).`);
    } else {
        lines.push(`// Zero external dependencies - safe for Node.js, browsers, Deno, Bun, and Workers.`);
    }
    lines.push(``);

    // --- ABI Drift Guard Constants ---
    lines.push(`/** Expected signed 32-bit FNV-1a ABI hash for module "${module.name}". */`);
    lines.push(`export const EXPECTED_ABI_HASH: number = ${abiManifest.abiHash};`);
    lines.push(`/** Expected exported WASM function names for module "${module.name}". */`);
    lines.push(`export const EXPECTED_EXPORTS: readonly string[] = ${JSON.stringify(abiManifest.exports.map((e) => e.name))};`);
    lines.push(``);

    // --- Optional Embedded WASM Binary & Lazy Cached WebAssembly.Module ---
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
        lines.push(`let __cachedEmbeddedModule: WebAssembly.Module | null = null;`);
        lines.push(`/** Compile (once) and return the cached embedded WebAssembly.Module. */`);
        lines.push(`export function getEmbeddedWasmModule(): WebAssembly.Module {`);
        lines.push(`    if (!__cachedEmbeddedModule) {`);
        lines.push(`        __cachedEmbeddedModule = new WebAssembly.Module(__decodeEmbeddedWasm() as unknown as BufferSource);`);
        lines.push(`    }`);
        lines.push(`    return __cachedEmbeddedModule;`);
        lines.push(`}`);
        lines.push(``);
    }

    // --- Shared utility types ---
    if (usage.needsResultType || hostUsage.needsResultType) {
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

    // --- Host imports interface (only when module has typed host imports) ---
    if (hasHostImports) {
        lines.push(`/** Typed JS/TS host effect handlers required by module "${module.name}". */`);
        lines.push(`export interface ${hostImportsInterfaceName} {`);
        for (const group of hostImportGroups) {
            lines.push(`    ${formatPropKey(group.moduleName)}: {`);
            for (const entry of group.entries) {
                const paramsStr = entry.fnType.params
                    .map((p, i) => `${getHostImportParamName(entry.fnType, i)}: ${typeToTs(p, index)}`)
                    .join(", ");
                const retType = entry.fnType.returnType as TypeExpr | undefined;
                const retStr = !retType || isVoidType(retType, index) ? "void" : typeToTs(retType, index);
                lines.push(`        ${formatPropKey(entry.importName)}(${paramsStr}): ${retStr};`);
            }
            lines.push(`    };`);
        }
        lines.push(`}`);
        lines.push(``);
    }

    // --- Async host imports interface (when asyncHostImports is enabled) ---
    if (emitAsyncHost) {
        lines.push(`/** Typed async-capable JS/TS host effect handlers (sync or Promise) required by module "${module.name}". */`);
        lines.push(`export interface ${asyncHostImportsName} {`);
        for (const group of hostImportGroups) {
            lines.push(`    ${formatPropKey(group.moduleName)}: {`);
            for (const entry of group.entries) {
                const paramsStr = entry.fnType.params
                    .map((p, i) => `${getHostImportParamName(entry.fnType, i)}: ${typeToTs(p, index)}`)
                    .join(", ");
                const retType = entry.fnType.returnType as TypeExpr | undefined;
                const retStr = !retType || isVoidType(retType, index) ? "void" : typeToTs(retType, index);
                lines.push(`        ${formatPropKey(entry.importName)}(${paramsStr}): ${retStr} | Promise<${retStr}>;`);
            }
            lines.push(`    };`);
        }
        lines.push(`}`);
        lines.push(``);
    }

    // --- Bridge interface ---
    lines.push(`/** Typed JS/TS interface for exported functions in module "${module.name}". */`);
    lines.push(`export interface ${bridgeInterfaceName} {`);
    for (const fn of exportedFns) {
        const paramsStr = fn.params
            .map((p, i) => `${safeParamIdent(p.name, i)}: ${typeToTs(p.type ?? DEFAULT_INT_TYPE, index)}`)
            .join(", ");
        const isVoid = isVoidReturn(fn, index);
        const retStr = isVoid ? "void" : typeToTs(fn.returnType ?? DEFAULT_INT_TYPE, index);
        lines.push(`    ${formatPropKey(fn.name)}(${paramsStr}): ${retStr};`);
    }
    lines.push(`    /** Reset the WASM bump-allocator heap via __heap_reset (no-op if not exported). */`);
    lines.push(`    resetHeap(): void;`);
    lines.push(`}`);
    lines.push(``);

    // --- Async bridge interface (when asyncHostImports is enabled) ---
    if (emitAsyncHost) {
        lines.push(`/** Typed async JSPI JS/TS interface for exported functions in module "${module.name}". */`);
        lines.push(`export interface ${asyncBridgeInterfaceName} {`);
        for (const fn of exportedFns) {
            const paramsStr = fn.params
                .map((p, i) => `${safeParamIdent(p.name, i)}: ${typeToTs(p.type ?? DEFAULT_INT_TYPE, index)}`)
                .join(", ");
            const isVoid = isVoidReturn(fn, index);
            const retStr = isVoid ? "void" : typeToTs(fn.returnType ?? DEFAULT_INT_TYPE, index);
            lines.push(`    ${formatPropKey(fn.name)}(${paramsStr}): Promise<${retStr}>;`);
        }
        lines.push(`    /** Reset the WASM bump-allocator heap via __heap_reset (no-op if not exported). */`);
        lines.push(`    resetHeap(): void;`);
        lines.push(`}`);
        lines.push(``);
    }

    // --- Shared deduplicated runtime helper factory (only for host-importing modules) ---
    if (hasHostImports && hasAnyRuntimeHelper(unionUsage)) {
        lines.push(...emitBridgeRuntime(unionUsage, records, enums, index, isWorkers));
        lines.push(``);
    }

    if (hasHostImports) {
        lines.push(...emitCreateHostImports(
            module.name,
            hostImportsInterfaceName,
            hostImportGroups,
            syncHostDirectNames,
            index,
            borrowHostImportBytes,
        ));
        lines.push(``);
    }

    if (emitAsyncHost) {
        lines.push(...emitCreateAsyncHostImports(
            module.name,
            asyncHostImportsName,
            hostImportGroups,
            asyncHostDirectNames,
            index,
        ));
        lines.push(``);
    }

    // --- createBridge ---
    lines.push(`/**`);
    lines.push(` * Create a typed bridge wrapping an already-instantiated Edict WebAssembly.Instance.`);
    lines.push(` */`);
    lines.push(`export function createBridge(`);
    lines.push(`    instance: WebAssembly.Instance,`);
    lines.push(`    options?: BridgeOptions,`);
    lines.push(`): ${bridgeInterfaceName} {`);
    const hostAllocatesHeap = hasHostImports && hostUsage.needsAlloc;
    const hasHeapExports = exportedFns.some((fn) => !isScalarOnlyFunction(fn, index) || hostAllocatesHeap);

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
        const isVoid = isVoidReturn(fn, index);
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

    const runtimeNeedsAutoResetHeap = unionUsage.needsWriteString || unionUsage.needsWriteStringBatch;
    if (hasHostImports) {
        if (bridgeDirectNames.length > 0) {
            const runtimeArgs = runtimeNeedsAutoResetHeap ? `() => instance, __autoResetHeap` : `() => instance`;
            lines.push(`    const { ${bridgeDirectNames.join(", ")} } = __createBridgeRuntime(${runtimeArgs});`);
        }
    } else {
        if (usage.needsGetViews || usage.needsAlloc) {
            lines.push(`    const __memory = __exports.memory as WebAssembly.Memory;`);
        }

        if (usage.needsGetViews) {
            const needsU8 = needsUint8View(usage);
            lines.push(`    let __cachedBuf = __memory.buffer;`);
            lines.push(`    let __cachedDV = new DataView(__cachedBuf);`);
            if (needsU8) {
                lines.push(`    let __cachedU8 = new Uint8Array(__cachedBuf);`);
            }
            if (needsNodeBuf(usage, isWorkers)) {
                lines.push(...emitNodeBufferDecls("__cachedBuf"));
            }
            lines.push(``);
            lines.push(`    function __syncViews(): void {`);
            lines.push(`        if (__cachedBuf.byteLength === 0) {`);
            lines.push(`            const buf = __memory.buffer;`);
            lines.push(`            __cachedBuf = buf;`);
            lines.push(`            __cachedDV = new DataView(buf);`);
            if (needsU8) {
                lines.push(`            __cachedU8 = new Uint8Array(buf);`);
            }
            if (needsNodeBuf(usage, isWorkers)) {
                lines.push(`            __cachedNodeBuf = __nodeBufCtor ? __nodeBufCtor.from(buf) : null;`);
            }
            lines.push(`        }`);
            lines.push(`    }`);
            if (usage.needsGetDV) {
                lines.push(``);
                lines.push(`    function __getDV(): DataView {`);
                lines.push(`        __syncViews();`);
                lines.push(`        return __cachedDV;`);
                lines.push(`    }`);
            }
        }

        if (usage.needsAlloc || usage.needsReadString) {
            lines.push(`    const __getHeapPtr = typeof __exports.__get_heap_ptr === "function"`);
            lines.push(`        ? (__exports.__get_heap_ptr as () => number)`);
            lines.push(`        : null;`);
        }

        if (usage.needsReadString) {
            lines.push(`    const __getHeapStart = typeof __exports.__get_heap_start === "function"`);
            lines.push(`        ? (__exports.__get_heap_start as () => number)`);
            lines.push(`        : null;`);
            lines.push(`    const __litCache = new Map<number, string>();`);
            lines.push(`    let __heapStart = __getHeapStart ? __getHeapStart() : (__getHeapPtr ? __getHeapPtr() : 0);`);
            lines.push(`    let __heapStartExact = __getHeapStart !== null || __heapStart === 0;`);
            lines.push(`    let __heapResetPending = false;`);
            lines.push(`    let __verifyNextReset = false;`);
        }

        if (usage.needsAlloc) {
            lines.push(`    const __wasmAlloc = typeof __exports.__alloc === "function"`);
            lines.push(`        ? (__exports.__alloc as (size: number) => number)`);
            lines.push(`        : null;`);
            lines.push(`    const __setHeapPtr = typeof __exports.__set_heap_ptr === "function"`);
            lines.push(`        ? (__exports.__set_heap_ptr as (v: number) => void)`);
            lines.push(`        : null;`);
            lines.push(``);
            lines.push(`    function __allocFallback(size: number): number {`);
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
            lines.push(``);
            lines.push(`    function __alloc(size: number): number {`);
            lines.push(`        const ptr = __wasmAlloc ? __wasmAlloc(size) : __allocFallback(size);`);
            if (usage.needsReadString) {
                lines.push(`        if (!__heapStartExact && ptr < __heapStart) {`);
                lines.push(`            __heapStart = ptr;`);
                lines.push(`            __litCache.clear();`);
                lines.push(`        }`);
            }
            lines.push(`        return ptr;`);
            lines.push(`    }`);
        }

        lines.push(...emitStringAndTypeHelpers(usage, records, enums, index, isWorkers, "standalone"));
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
        const isVoid = isVoidReturn(fn, index);
        const retType = fn.returnType ?? DEFAULT_INT_TYPE;
        const retTs = isVoid ? "void" : typeToTs(retType, index);
        const scalarOnly = isScalarOnlyFunction(fn, index) && !hostAllocatesHeap;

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
            const { lines: paramLines, callArgs } = emitExportedFnParamMarshalling(
                fn,
                paramNames,
                index,
                "                ",
                !hasHostImports,
            );
            lines.push(...paramLines);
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
            if (!hasHostImports && usage.needsReadString) {
                lines.push(`                    if (!__heapStartExact) {`);
                lines.push(`                        if (__verifyNextReset && __getHeapPtr) {`);
                lines.push(`                            const __h = __getHeapPtr();`);
                lines.push(`                            if (__h < __heapStart) {`);
                lines.push(`                                __heapStart = __h;`);
                lines.push(`                                __litCache.clear();`);
                lines.push(`                            }`);
                lines.push(`                            __heapStartExact = true;`);
                lines.push(`                            __verifyNextReset = false;`);
                lines.push(`                            __heapResetPending = false;`);
                lines.push(`                        } else {`);
                lines.push(`                            __heapResetPending = true;`);
                lines.push(`                        }`);
                lines.push(`                    }`);
            }
            lines.push(`                }`);
            lines.push(`            }`);
        }
        lines.push(`        },`);
    }

    lines.push(`        resetHeap(): void {`);
    lines.push(`            if (__heapReset) {`);
    lines.push(`                __heapReset();`);
    if (!hasHostImports && usage.needsReadString) {
        lines.push(`                if (!__heapStartExact && __getHeapPtr) {`);
        lines.push(`                    const __h = __getHeapPtr();`);
        lines.push(`                    if (__h < __heapStart) {`);
        lines.push(`                        __heapStart = __h;`);
        lines.push(`                        __litCache.clear();`);
        lines.push(`                    }`);
        lines.push(`                    __heapStartExact = true;`);
        lines.push(`                    __verifyNextReset = false;`);
        lines.push(`                    __heapResetPending = false;`);
        lines.push(`                }`);
    }
    lines.push(`            }`);
    lines.push(`        },`);
    lines.push(`    };`);
    lines.push(`}`);
    lines.push(``);

    if (emitAsyncHost) {
        lines.push(...emitCreateAsyncBridge(
            module.name,
            asyncBridgeInterfaceName,
            exportedFns,
            bridgeDirectNames,
            runtimeNeedsAutoResetHeap,
            defaultAutoResetHeap,
            index,
        ));
        lines.push(``);
    }

    // --- loadBridge, loadBridgeSync, and optional loadAsyncBridge ---
    if (isWorkers) {
        if (hasHostImports) {
            lines.push(`/**`);
            lines.push(` * Instantiate a statically imported Edict WebAssembly.Module with typed host handlers and return a typed bridge.`);
            lines.push(` */`);
            lines.push(`export async function loadBridge(`);
            lines.push(`    wasmModule: WebAssembly.Module,`);
            lines.push(`    handlers: ${hostImportsInterfaceName},`);
            lines.push(`    options?: BridgeOptions,`);
            lines.push(`): Promise<${bridgeInterfaceName}> {`);
            lines.push(`    let __inst: WebAssembly.Instance | null = null;`);
            lines.push(`    const __wasmImports = createHostImports(handlers, () => {`);
            lines.push(`        if (!__inst) {`);
            lines.push(`            throw new Error("WASM instance not yet initialized");`);
            lines.push(`        }`);
            lines.push(`        return __inst;`);
            lines.push(`    });`);
            lines.push(`    const instance = await WebAssembly.instantiate(wasmModule, __wasmImports);`);
            lines.push(`    __inst = instance;`);
            lines.push(`    return createBridge(instance, options);`);
            lines.push(`}`);
            lines.push(``);

            lines.push(`/**`);
            lines.push(` * Synchronously instantiate a statically imported Edict WebAssembly.Module with typed host handlers and return a typed bridge.`);
            lines.push(` */`);
            lines.push(`export function loadBridgeSync(`);
            lines.push(`    wasmModule: WebAssembly.Module,`);
            lines.push(`    handlers: ${hostImportsInterfaceName},`);
            lines.push(`    options?: BridgeOptions,`);
            lines.push(`): ${bridgeInterfaceName} {`);
            lines.push(`    let __inst: WebAssembly.Instance | null = null;`);
            lines.push(`    const __wasmImports = createHostImports(handlers, () => {`);
            lines.push(`        if (!__inst) {`);
            lines.push(`            throw new Error("WASM instance not yet initialized");`);
            lines.push(`        }`);
            lines.push(`        return __inst;`);
            lines.push(`    });`);
            lines.push(`    const instance = new WebAssembly.Instance(wasmModule, __wasmImports);`);
            lines.push(`    __inst = instance;`);
            lines.push(`    return createBridge(instance, options);`);
            lines.push(`}`);
            lines.push(``);

            if (emitAsyncHost) {
                lines.push(`/**`);
                lines.push(` * Instantiate a statically imported Edict WebAssembly.Module with sync or async JSPI host handlers and return an async typed bridge.`);
                lines.push(` */`);
                lines.push(`export async function loadAsyncBridge(`);
                lines.push(`    wasmModule: WebAssembly.Module,`);
                lines.push(`    handlers: ${asyncHostImportsName},`);
                lines.push(`    options?: BridgeOptions,`);
                lines.push(`): Promise<${asyncBridgeInterfaceName}> {`);
                lines.push(`    let __inst: WebAssembly.Instance | null = null;`);
                lines.push(`    const __wasmImports = createAsyncHostImports(handlers, () => {`);
                lines.push(`        if (!__inst) {`);
                lines.push(`            throw new Error("WASM instance not yet initialized");`);
                lines.push(`        }`);
                lines.push(`        return __inst;`);
                lines.push(`    });`);
                lines.push(`    const instance = await WebAssembly.instantiate(wasmModule, __wasmImports);`);
                lines.push(`    __inst = instance;`);
                lines.push(`    return createAsyncBridge(instance, options);`);
                lines.push(`}`);
                lines.push(``);
            }
        } else {
            lines.push(`/**`);
            lines.push(` * Instantiate a statically imported Edict WebAssembly.Module and return a typed bridge.`);
            lines.push(` */`);
            lines.push(`export async function loadBridge(`);
            lines.push(`    wasmModule: WebAssembly.Module,`);
            lines.push(`    imports?: WebAssembly.Imports,`);
            lines.push(`    options?: BridgeOptions,`);
            lines.push(`): Promise<${bridgeInterfaceName}> {`);
            lines.push(`    const instance = await WebAssembly.instantiate(wasmModule, imports ?? {});`);
            lines.push(`    return createBridge(instance, options);`);
            lines.push(`}`);
            lines.push(``);

            lines.push(`/**`);
            lines.push(` * Synchronously instantiate a statically imported Edict WebAssembly.Module and return a typed bridge.`);
            lines.push(` */`);
            lines.push(`export function loadBridgeSync(`);
            lines.push(`    wasmModule: WebAssembly.Module,`);
            lines.push(`    imports?: WebAssembly.Imports,`);
            lines.push(`    options?: BridgeOptions,`);
            lines.push(`): ${bridgeInterfaceName} {`);
            lines.push(`    const instance = new WebAssembly.Instance(wasmModule, imports ?? {});`);
            lines.push(`    return createBridge(instance, options);`);
            lines.push(`}`);
            lines.push(``);
        }
    } else if (hasHostImports) {
        if (hasEmbeddedWasm) {
            lines.push(`/**`);
            lines.push(` * Instantiate a compiled Edict WASM binary or precompiled WebAssembly.Module (or the cached embedded WebAssembly.Module when omitted) with typed host handlers and return a typed bridge.`);
            lines.push(` */`);
            lines.push(`export async function loadBridge(`);
            lines.push(`    handlers: ${hostImportsInterfaceName},`);
            lines.push(`    options?: BridgeOptions,`);
            lines.push(`    wasmBytes?: Uint8Array | WebAssembly.Module,`);
            lines.push(`): Promise<${bridgeInterfaceName}> {`);
            lines.push(`    const __wasmSource = wasmBytes ?? getEmbeddedWasmModule();`);
            lines.push(`    let __inst: WebAssembly.Instance | null = null;`);
            lines.push(`    const __wasmImports = createHostImports(handlers, () => {`);
            lines.push(`        if (!__inst) {`);
            lines.push(`            throw new Error("WASM instance not yet initialized");`);
            lines.push(`        }`);
            lines.push(`        return __inst;`);
            lines.push(`    });`);
            lines.push(`    const instance = __wasmSource instanceof WebAssembly.Module`);
            lines.push(`        ? await WebAssembly.instantiate(__wasmSource, __wasmImports)`);
            lines.push(`        : (await WebAssembly.instantiate(__wasmSource as unknown as BufferSource, __wasmImports)).instance;`);
            lines.push(`    __inst = instance;`);
            lines.push(`    return createBridge(instance, options);`);
            lines.push(`}`);
            lines.push(``);

            lines.push(`/**`);
            lines.push(` * Synchronously instantiate a compiled Edict WASM binary or precompiled WebAssembly.Module (or the cached embedded WebAssembly.Module when omitted) with typed host handlers and return a typed bridge.`);
            lines.push(` */`);
            lines.push(`export function loadBridgeSync(`);
            lines.push(`    handlers: ${hostImportsInterfaceName},`);
            lines.push(`    options?: BridgeOptions,`);
            lines.push(`    wasmBytes?: Uint8Array | WebAssembly.Module,`);
            lines.push(`): ${bridgeInterfaceName} {`);
            lines.push(`    const __wasmSource = wasmBytes ?? getEmbeddedWasmModule();`);
            lines.push(`    let __inst: WebAssembly.Instance | null = null;`);
            lines.push(`    const __wasmImports = createHostImports(handlers, () => {`);
            lines.push(`        if (!__inst) {`);
            lines.push(`            throw new Error("WASM instance not yet initialized");`);
            lines.push(`        }`);
            lines.push(`        return __inst;`);
            lines.push(`    });`);
            lines.push(`    const mod = __wasmSource instanceof WebAssembly.Module`);
            lines.push(`        ? __wasmSource`);
            lines.push(`        : new WebAssembly.Module(__wasmSource as unknown as BufferSource);`);
            lines.push(`    const instance = new WebAssembly.Instance(mod, __wasmImports);`);
            lines.push(`    __inst = instance;`);
            lines.push(`    return createBridge(instance, options);`);
            lines.push(`}`);
            lines.push(``);

            if (emitAsyncHost) {
                lines.push(`/**`);
                lines.push(` * Instantiate a compiled Edict WASM binary or precompiled WebAssembly.Module (or the cached embedded WebAssembly.Module when omitted) with sync or async JSPI host handlers and return an async typed bridge.`);
                lines.push(` */`);
                lines.push(`export async function loadAsyncBridge(`);
                lines.push(`    handlers: ${asyncHostImportsName},`);
                lines.push(`    options?: BridgeOptions,`);
                lines.push(`    wasmSource?: Uint8Array | WebAssembly.Module,`);
                lines.push(`): Promise<${asyncBridgeInterfaceName}> {`);
                lines.push(`    const __wasmSource = wasmSource ?? getEmbeddedWasmModule();`);
                lines.push(`    let __inst: WebAssembly.Instance | null = null;`);
                lines.push(`    const __wasmImports = createAsyncHostImports(handlers, () => {`);
                lines.push(`        if (!__inst) {`);
                lines.push(`            throw new Error("WASM instance not yet initialized");`);
                lines.push(`        }`);
                lines.push(`        return __inst;`);
                lines.push(`    });`);
                lines.push(`    const instance = __wasmSource instanceof WebAssembly.Module`);
                lines.push(`        ? await WebAssembly.instantiate(__wasmSource, __wasmImports)`);
                lines.push(`        : (await WebAssembly.instantiate(__wasmSource as unknown as BufferSource, __wasmImports)).instance;`);
                lines.push(`    __inst = instance;`);
                lines.push(`    return createAsyncBridge(instance, options);`);
                lines.push(`}`);
                lines.push(``);
            }
        } else {
            lines.push(`/**`);
            lines.push(` * Instantiate a compiled Edict WASM binary or precompiled WebAssembly.Module with typed host handlers and return a typed bridge.`);
            lines.push(` */`);
            lines.push(`export async function loadBridge(`);
            lines.push(`    wasmBytes: Uint8Array | WebAssembly.Module,`);
            lines.push(`    handlers: ${hostImportsInterfaceName},`);
            lines.push(`    options?: BridgeOptions,`);
            lines.push(`): Promise<${bridgeInterfaceName}> {`);
            lines.push(`    let __inst: WebAssembly.Instance | null = null;`);
            lines.push(`    const __wasmImports = createHostImports(handlers, () => {`);
            lines.push(`        if (!__inst) {`);
            lines.push(`            throw new Error("WASM instance not yet initialized");`);
            lines.push(`        }`);
            lines.push(`        return __inst;`);
            lines.push(`    });`);
            lines.push(`    const instance = wasmBytes instanceof WebAssembly.Module`);
            lines.push(`        ? await WebAssembly.instantiate(wasmBytes, __wasmImports)`);
            lines.push(`        : (await WebAssembly.instantiate(wasmBytes as unknown as BufferSource, __wasmImports)).instance;`);
            lines.push(`    __inst = instance;`);
            lines.push(`    return createBridge(instance, options);`);
            lines.push(`}`);
            lines.push(``);

            lines.push(`/**`);
            lines.push(` * Synchronously instantiate a compiled Edict WASM binary or precompiled WebAssembly.Module with typed host handlers and return a typed bridge.`);
            lines.push(` */`);
            lines.push(`export function loadBridgeSync(`);
            lines.push(`    wasmBytes: Uint8Array | WebAssembly.Module,`);
            lines.push(`    handlers: ${hostImportsInterfaceName},`);
            lines.push(`    options?: BridgeOptions,`);
            lines.push(`): ${bridgeInterfaceName} {`);
            lines.push(`    let __inst: WebAssembly.Instance | null = null;`);
            lines.push(`    const __wasmImports = createHostImports(handlers, () => {`);
            lines.push(`        if (!__inst) {`);
            lines.push(`            throw new Error("WASM instance not yet initialized");`);
            lines.push(`        }`);
            lines.push(`        return __inst;`);
            lines.push(`    });`);
            lines.push(`    const mod = wasmBytes instanceof WebAssembly.Module`);
            lines.push(`        ? wasmBytes`);
            lines.push(`        : new WebAssembly.Module(wasmBytes as unknown as BufferSource);`);
            lines.push(`    const instance = new WebAssembly.Instance(mod, __wasmImports);`);
            lines.push(`    __inst = instance;`);
            lines.push(`    return createBridge(instance, options);`);
            lines.push(`}`);
            lines.push(``);

            if (emitAsyncHost) {
                lines.push(`/**`);
                lines.push(` * Instantiate a compiled Edict WASM binary or precompiled WebAssembly.Module with sync or async JSPI host handlers and return an async typed bridge.`);
                lines.push(` */`);
                lines.push(`export async function loadAsyncBridge(`);
                lines.push(`    wasmSource: Uint8Array | WebAssembly.Module,`);
                lines.push(`    handlers: ${asyncHostImportsName},`);
                lines.push(`    options?: BridgeOptions,`);
                lines.push(`): Promise<${asyncBridgeInterfaceName}> {`);
                lines.push(`    let __inst: WebAssembly.Instance | null = null;`);
                lines.push(`    const __wasmImports = createAsyncHostImports(handlers, () => {`);
                lines.push(`        if (!__inst) {`);
                lines.push(`            throw new Error("WASM instance not yet initialized");`);
                lines.push(`        }`);
                lines.push(`        return __inst;`);
                lines.push(`    });`);
                lines.push(`    const instance = wasmSource instanceof WebAssembly.Module`);
                lines.push(`        ? await WebAssembly.instantiate(wasmSource, __wasmImports)`);
                lines.push(`        : (await WebAssembly.instantiate(wasmSource as unknown as BufferSource, __wasmImports)).instance;`);
                lines.push(`    __inst = instance;`);
                lines.push(`    return createAsyncBridge(instance, options);`);
                lines.push(`}`);
                lines.push(``);
            }
        }
    } else if (hasEmbeddedWasm) {
        lines.push(`/**`);
        lines.push(` * Instantiate a compiled Edict WASM binary or precompiled WebAssembly.Module (or the cached embedded WebAssembly.Module when omitted) and return a typed bridge.`);
        lines.push(` */`);
        lines.push(`export async function loadBridge(`);
        lines.push(`    wasmBytes?: Uint8Array | WebAssembly.Module,`);
        lines.push(`    imports?: WebAssembly.Imports,`);
        lines.push(`    options?: BridgeOptions,`);
        lines.push(`): Promise<${bridgeInterfaceName}> {`);
        lines.push(`    const __wasmSource = wasmBytes ?? getEmbeddedWasmModule();`);
        lines.push(`    const instance = __wasmSource instanceof WebAssembly.Module`);
        lines.push(`        ? await WebAssembly.instantiate(__wasmSource, imports ?? {})`);
        lines.push(`        : (await WebAssembly.instantiate(__wasmSource as unknown as BufferSource, imports ?? {})).instance;`);
        lines.push(`    return createBridge(instance, options);`);
        lines.push(`}`);
        lines.push(``);

        // --- loadBridgeSync ---
        lines.push(`/**`);
        lines.push(` * Synchronously instantiate a compiled Edict WASM binary or precompiled WebAssembly.Module (or the cached embedded WebAssembly.Module when omitted) and return a typed bridge.`);
        lines.push(` */`);
        lines.push(`export function loadBridgeSync(`);
        lines.push(`    wasmBytes?: Uint8Array | WebAssembly.Module,`);
        lines.push(`    imports?: WebAssembly.Imports,`);
        lines.push(`    options?: BridgeOptions,`);
        lines.push(`): ${bridgeInterfaceName} {`);
        lines.push(`    const __wasmSource = wasmBytes ?? getEmbeddedWasmModule();`);
        lines.push(`    const mod = __wasmSource instanceof WebAssembly.Module`);
        lines.push(`        ? __wasmSource`);
        lines.push(`        : new WebAssembly.Module(__wasmSource as unknown as BufferSource);`);
        lines.push(`    const instance = new WebAssembly.Instance(mod, imports ?? {});`);
        lines.push(`    return createBridge(instance, options);`);
        lines.push(`}`);
        lines.push(``);
    } else {
        lines.push(`/**`);
        lines.push(` * Instantiate a compiled Edict WASM binary or precompiled WebAssembly.Module and return a typed bridge.`);
        lines.push(` */`);
        lines.push(`export async function loadBridge(`);
        lines.push(`    wasmBytes: Uint8Array | WebAssembly.Module,`);
        lines.push(`    imports?: WebAssembly.Imports,`);
        lines.push(`    options?: BridgeOptions,`);
        lines.push(`): Promise<${bridgeInterfaceName}> {`);
        lines.push(`    const instance = wasmBytes instanceof WebAssembly.Module`);
        lines.push(`        ? await WebAssembly.instantiate(wasmBytes, imports ?? {})`);
        lines.push(`        : (await WebAssembly.instantiate(wasmBytes as unknown as BufferSource, imports ?? {})).instance;`);
        lines.push(`    return createBridge(instance, options);`);
        lines.push(`}`);
        lines.push(``);

        // --- loadBridgeSync ---
        lines.push(`/**`);
        lines.push(` * Synchronously instantiate a compiled Edict WASM binary or precompiled WebAssembly.Module and return a typed bridge.`);
        lines.push(` */`);
        lines.push(`export function loadBridgeSync(`);
        lines.push(`    wasmBytes: Uint8Array | WebAssembly.Module,`);
        lines.push(`    imports?: WebAssembly.Imports,`);
        lines.push(`    options?: BridgeOptions,`);
        lines.push(`): ${bridgeInterfaceName} {`);
        lines.push(`    const mod = wasmBytes instanceof WebAssembly.Module`);
        lines.push(`        ? wasmBytes`);
        lines.push(`        : new WebAssembly.Module(wasmBytes as unknown as BufferSource);`);
        lines.push(`    const instance = new WebAssembly.Instance(mod, imports ?? {});`);
        lines.push(`    return createBridge(instance, options);`);
        lines.push(`}`);
        lines.push(``);
    }

    return lines.join("\n");
}

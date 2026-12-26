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
    Pattern,
    RecordDef,
    EnumDef,
    TypeDef,
} from "../ast/nodes.js";
import type { FunctionType, TypeExpr } from "../ast/types.js";
import { BUILTIN_FUNCTIONS } from "../builtins/builtin-meta.js";
import { ARRAY_MAGIC } from "./wasm-constants.js";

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
    needsEnsureInstance: boolean;
    needsCheckViews: boolean;
    needsReadString: boolean;
    needsWriteString: boolean;
    needsWriteStringAt: boolean;
    needsWriteScratchStr1: boolean;
    needsWriteStringArray: boolean;
    needsFinishStringBatch: boolean;
    needsWriteStringBatchSlow: boolean;
    needsAllocStringBatch: boolean;
    needsTryScratchBytes1: boolean;
    needsTryScratchStr1: boolean;
    needsScratchMulti: boolean;
    needsWriteBytesAt: boolean;
    needsHostScratchLifecycle: boolean;
    needsRecScratch: boolean;
    needsReadBytes: boolean;
    needsBorrowBytes: boolean;
    needsWriteBytes: boolean;
    needsPushExtBytes: boolean;
    needsGetExtBytes: boolean;
    needsExtMark: boolean;
    needsExtRelease: boolean;
    needsExtRead: boolean;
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
        needsEnsureInstance: false,
        needsCheckViews: false,
        needsReadString: false,
        needsWriteString: false,
        needsWriteStringAt: false,
        needsWriteScratchStr1: false,
        needsWriteStringArray: false,
        needsFinishStringBatch: false,
        needsWriteStringBatchSlow: false,
        needsAllocStringBatch: false,
        needsTryScratchBytes1: false,
        needsTryScratchStr1: false,
        needsScratchMulti: false,
        needsWriteBytesAt: false,
        needsHostScratchLifecycle: false,
        needsRecScratch: false,
        needsReadBytes: false,
        needsBorrowBytes: false,
        needsWriteBytes: false,
        needsPushExtBytes: false,
        needsGetExtBytes: false,
        needsExtMark: false,
        needsExtRelease: false,
        needsExtRead: false,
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
        needsEnsureInstance: a.needsEnsureInstance || b.needsEnsureInstance,
        needsCheckViews: a.needsCheckViews || b.needsCheckViews,
        needsReadString: a.needsReadString || b.needsReadString,
        needsWriteString: a.needsWriteString || b.needsWriteString,
        needsWriteStringAt: a.needsWriteStringAt || b.needsWriteStringAt,
        needsWriteScratchStr1: a.needsWriteScratchStr1 || b.needsWriteScratchStr1,
        needsWriteStringArray: a.needsWriteStringArray || b.needsWriteStringArray,
        needsFinishStringBatch: a.needsFinishStringBatch || b.needsFinishStringBatch,
        needsWriteStringBatchSlow: a.needsWriteStringBatchSlow || b.needsWriteStringBatchSlow,
        needsAllocStringBatch: a.needsAllocStringBatch || b.needsAllocStringBatch,
        needsTryScratchBytes1: a.needsTryScratchBytes1 || b.needsTryScratchBytes1,
        needsTryScratchStr1: a.needsTryScratchStr1 || b.needsTryScratchStr1,
        needsScratchMulti: a.needsScratchMulti || b.needsScratchMulti,
        needsWriteBytesAt: a.needsWriteBytesAt || b.needsWriteBytesAt,
        needsHostScratchLifecycle: a.needsHostScratchLifecycle || b.needsHostScratchLifecycle,
        needsRecScratch: a.needsRecScratch || b.needsRecScratch,
        needsReadBytes: a.needsReadBytes || b.needsReadBytes,
        needsBorrowBytes: a.needsBorrowBytes || b.needsBorrowBytes,
        needsWriteBytes: a.needsWriteBytes || b.needsWriteBytes,
        needsPushExtBytes: a.needsPushExtBytes || b.needsPushExtBytes,
        needsGetExtBytes: a.needsGetExtBytes || b.needsGetExtBytes,
        needsExtMark: a.needsExtMark || b.needsExtMark,
        needsExtRelease: a.needsExtRelease || b.needsExtRelease,
        needsExtRead: a.needsExtRead || b.needsExtRead,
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
        || u.needsEnsureInstance
        || u.needsCheckViews
        || u.needsAlloc
        || u.needsReadString
        || u.needsWriteString
        || u.needsWriteStringAt
        || u.needsWriteScratchStr1
        || u.needsWriteStringArray
        || u.needsFinishStringBatch
        || u.needsWriteStringBatchSlow
        || u.needsAllocStringBatch
        || u.needsTryScratchBytes1
        || u.needsTryScratchStr1
        || u.needsScratchMulti
        || u.needsWriteBytesAt
        || u.needsHostScratchLifecycle
        || u.needsRecScratch
        || u.needsReadBytes
        || u.needsBorrowBytes
        || u.needsWriteBytes
        || u.needsPushExtBytes
        || u.needsGetExtBytes
        || u.needsExtMark
        || u.needsExtRelease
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
    if (u.needsEnsureInstance) names.push("__ensureInstance");
    if (u.needsCheckViews) names.push("__checkViews");
    if (u.needsGetDV) names.push("__getDV");
    if (u.needsAlloc) names.push("__alloc");
    if (u.needsReadString) names.push("__readString");
    if (u.needsWriteString) names.push("__writeString");
    if (u.needsWriteStringArray) names.push("__writeStringArray");
    if (u.needsAllocStringBatch) names.push("__allocStringBatch");
    if (u.needsWriteStringAt) names.push("__writeStringAt");
    if (u.needsFinishStringBatch) names.push("__finishStringBatch");
    if (u.needsWriteStringBatchSlow) names.push("__writeStringBatchSlow");
    if (u.needsTryScratchBytes1) names.push("__tryScratchBytes1");
    if (u.needsTryScratchStr1) names.push("__tryScratchStr1");
    if (u.needsScratchMulti) names.push("__beginScratch");
    if (u.needsWriteBytesAt) names.push("__writeBytesAt");
    if (u.needsHostScratchLifecycle) {
        names.push("__enterAllocCall");
        names.push("__exitAllocCall");
    }
    if (u.needsReadBytes) names.push("__readBytes");
    if (u.needsBorrowBytes) names.push("__borrowBytes");
    if (u.needsWriteBytes) names.push("__writeBytes");
    if (u.needsPushExtBytes) names.push("__pushExtBytes");
    if (u.needsGetExtBytes) names.push("__getExtBytes");
    if (u.needsExtMark) names.push("__markExt");
    if (u.needsExtRelease) names.push("__releaseExt");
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
        || u.needsWriteStringAt
        || u.needsWriteScratchStr1
        || u.needsTryScratchBytes1
        || u.needsTryScratchStr1
        || u.needsScratchMulti
        || u.needsWriteBytesAt
        || u.needsReadBytes
        || u.needsBorrowBytes
        || u.needsWriteBytes;
}

function needsNodeBuf(u: HelperUsage, isWorkers: boolean): boolean {
    return !isWorkers && (u.needsReadString || u.needsWriteString || u.needsWriteStringAt || u.needsWriteScratchStr1);
}

function emitNodeBufferDecls(eagerBufExpr: string | null): string[] {
    const lines: string[] = [
        `    interface __NodeBuf {`,
        `        toString(encoding: "utf8", start: number, end: number): string;`,
        `        utf8Slice?(start: number, end: number): string;`,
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
    if (fn.body.length === 0) return true;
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
 * Verified zero-allocation WASM leaf builtins.
 *
 * Every entry in this allowlist has been verified in Stage 2 WASM codegen
 * to emit zero calls to `__alloc`,
 * zero reads/writes of `__heap_ptr`, zero `memory.grow`, and zero `call_indirect`.
 * Builtins returning heap values (`String`, `Bytes`, `Array`, `Option`, `Result`,
 * records, JSON/Map builders, regex, crypto) or performing host calls are intentionally
 * excluded so any call to them conservatively marks the caller as heap-allocating.
 */
const ZERO_ALLOC_BUILTINS: ReadonlySet<string> = new Set([
    // Pure math and numeric conversions
    "abs",
    "min",
    "max",
    "pow",
    "sqrt",
    "floor",
    "ceil",
    "round",
    "floorFloat",
    "ceilFloat",
    "roundFloat",
    "float_exp",
    "float_log",
    "float_pow",
    "intToFloat",
    "floatToInt",
    "floatToInt64",
    "intToInt64",
    "int64ToInt",
    "int64ToFloat",
    // 32-bit bitwise operations
    "bit_and",
    "bit_or",
    "bit_xor",
    "bit_not",
    "bit_shl",
    "bit_shr",
    "bit_ushr",
    // Pure read-only string inspections
    "string_length",
    "string_byte_length",
    "string_byte_at",
    "string_charCodeAt",
    "string_indexOf",
    "string_startsWith",
    "string_endsWith",
    "string_contains",
    "string_contains_ci",
    "string_glob_match",
    "string_compare_locale",
    // Pure read-only array inspections
    "array_length",
    "array_get",
    "array_isEmpty",
    "array_contains",
    // Pure read-only bytes inspections and in-place zeroing
    "bytes_length",
    "bytes_byte_at",
    "bytes_is_valid_base64",
    "bytes_is_valid_base64_strict",
    "bytes_u16_le_at",
    "bytes_u32_le_at",
    "bytes_u16_be_at",
    "bytes_u32_be_at",
    "bytes_ct_eq",
    "bytes_zero",
    // Pure read-only JSON DOM scalar/handle inspections
    "json_bool",
    "json_int",
    "json_float",
    "json_is_int",
    "json_len",
    "json_at",
    "json_has",
    "json_field",
    // Pure read-only Map inspections
    "map_get",
    "map_has",
    "map_size",
    // Pure scalar datetime arithmetic
    "diffMs",
    "datetime_week_start",
]);

function isNumericType(type: TypeExpr | null | undefined, index: ModuleTypeIndex): boolean {
    if (!type) return false;
    const rt = resolveRuntimeType(type, index);
    return rt.kind === "basic" && (rt.name === "Int" || rt.name === "Int64" || rt.name === "Float");
}

function bindPatternTypes(
    pattern: Pattern,
    targetType: TypeExpr | null,
    env: Map<string, TypeExpr | null>,
    index: ModuleTypeIndex,
): void {
    switch (pattern.kind) {
        case "binding":
            env.set(pattern.name, targetType);
            break;
        case "constructor": {
            const rt = targetType ? resolveRuntimeType(targetType, index) : null;
            for (let i = 0; i < pattern.fields.length; i++) {
                let fieldType: TypeExpr | null = null;
                if (rt) {
                    if (rt.kind === "option" && pattern.name === "Some" && i === 0) {
                        fieldType = rt.inner;
                    } else if (rt.kind === "result" && i === 0) {
                        fieldType = pattern.name === "Ok" ? rt.ok : pattern.name === "Err" ? rt.err : null;
                    } else if (rt.kind === "named") {
                        const en = index.enums.get(rt.name);
                        const variant = en?.variants.find((v) => v.name === pattern.name);
                        fieldType = variant?.fields[i]?.type ?? null;
                    }
                }
                bindPatternTypes(pattern.fields[i]!, fieldType, env, index);
            }
            break;
        }
        case "literal_pattern":
        case "wildcard":
            break;
    }
}

function inferSimpleExprType(
    expr: Expression,
    env: Map<string, TypeExpr | null>,
    userFns: ReadonlyMap<string, FunctionDef>,
    constTypes: ReadonlyMap<string, TypeExpr>,
    index: ModuleTypeIndex,
): TypeExpr | null {
    switch (expr.kind) {
        case "literal":
            if (expr.type) return expr.type;
            if (typeof expr.value === "number") {
                return Number.isInteger(expr.value)
                    ? { kind: "basic", name: "Int" }
                    : { kind: "basic", name: "Float" };
            }
            if (typeof expr.value === "boolean") return { kind: "basic", name: "Bool" };
            return { kind: "basic", name: "String" };
        case "ident":
            if (env.has(expr.name)) return env.get(expr.name) ?? null;
            return constTypes.get(expr.name) ?? null;
        case "unop":
            if (expr.op === "not") return { kind: "basic", name: "Bool" };
            return inferSimpleExprType(expr.operand, env, userFns, constTypes, index) ?? DEFAULT_INT_TYPE;
        case "binop":
            if (expr.op === "-" || expr.op === "*" || expr.op === "/" || expr.op === "%") {
                return inferSimpleExprType(expr.left, env, userFns, constTypes, index)
                    ?? inferSimpleExprType(expr.right, env, userFns, constTypes, index)
                    ?? DEFAULT_INT_TYPE;
            }
            if (expr.op === "+") {
                const lt = inferSimpleExprType(expr.left, env, userFns, constTypes, index);
                const rt = inferSimpleExprType(expr.right, env, userFns, constTypes, index);
                if (isNumericType(lt, index) && isNumericType(rt, index)) {
                    return lt;
                }
                return null;
            }
            return { kind: "basic", name: "Bool" };
        case "call":
            if (expr.fn.kind === "ident" && !env.has(expr.fn.name)) {
                if (expr.fn.name === "array_get" && expr.args.length >= 1) {
                    const arrType = inferSimpleExprType(expr.args[0]!, env, userFns, constTypes, index);
                    const arrRt = arrType ? resolveRuntimeType(arrType, index) : null;
                    if (arrRt && arrRt.kind === "array") {
                        return arrRt.element;
                    }
                }
                const ufn = userFns.get(expr.fn.name);
                if (ufn) return ufn.returnType ?? null;
                const builtin = BUILTIN_FUNCTIONS.get(expr.fn.name);
                if (builtin) return builtin.type.returnType;
            }
            return null;
        case "access": {
            const targetType = inferSimpleExprType(expr.target, env, userFns, constTypes, index);
            if (!targetType) return null;
            const rt = resolveRuntimeType(targetType, index);
            if (rt.kind === "named") {
                const rec = index.records.get(rt.name);
                const field = rec?.fields.find((f) => f.name === expr.field);
                return field?.type ?? null;
            }
            if (rt.kind === "tuple") {
                const idx = Number.parseInt(expr.field, 10);
                return Number.isInteger(idx) && idx >= 0 && idx < rt.elements.length
                    ? rt.elements[idx]!
                    : null;
            }
            return null;
        }
        case "if": {
            if (!expr.else || expr.else.length === 0 || expr.then.length === 0) return null;
            const thenEnv = new Map(env);
            let thenType: TypeExpr | null = null;
            for (const e of expr.then) {
                if (e.kind === "let") {
                    thenEnv.set(e.name, e.type ?? inferSimpleExprType(e.value, thenEnv, userFns, constTypes, index));
                    thenType = null;
                } else {
                    thenType = inferSimpleExprType(e, thenEnv, userFns, constTypes, index);
                }
            }
            const elseEnv = new Map(env);
            let elseType: TypeExpr | null = null;
            for (const e of expr.else) {
                if (e.kind === "let") {
                    elseEnv.set(e.name, e.type ?? inferSimpleExprType(e.value, elseEnv, userFns, constTypes, index));
                    elseType = null;
                } else {
                    elseType = inferSimpleExprType(e, elseEnv, userFns, constTypes, index);
                }
            }
            if (isNumericType(thenType, index) && isNumericType(elseType, index)) {
                return thenType;
            }
            return null;
        }
        case "block": {
            const blockEnv = new Map(env);
            let lastType: TypeExpr | null = null;
            for (const e of expr.body) {
                if (e.kind === "let") {
                    blockEnv.set(e.name, e.type ?? inferSimpleExprType(e.value, blockEnv, userFns, constTypes, index));
                    lastType = null;
                } else {
                    lastType = inferSimpleExprType(e, blockEnv, userFns, constTypes, index);
                }
            }
            return lastType;
        }
        case "match": {
            if (expr.arms.length === 0) return null;
            const targetType = inferSimpleExprType(expr.target, env, userFns, constTypes, index);
            let firstNumeric: TypeExpr | null = null;
            for (const arm of expr.arms) {
                if (arm.body.length === 0) return null;
                const armEnv = new Map(env);
                bindPatternTypes(arm.pattern, targetType, armEnv, index);
                let armType: TypeExpr | null = null;
                for (const e of arm.body) {
                    if (e.kind === "let") {
                        armEnv.set(e.name, e.type ?? inferSimpleExprType(e.value, armEnv, userFns, constTypes, index));
                        armType = null;
                    } else {
                        armType = inferSimpleExprType(e, armEnv, userFns, constTypes, index);
                    }
                }
                if (!isNumericType(armType, index)) return null;
                if (firstNumeric === null) firstNumeric = armType;
            }
            return firstNumeric;
        }
        default:
            return null;
    }
}

/**
 * Sound transitive call-graph analysis over `module.definitions` returning the
 * set of module function names that may allocate on the WASM linear heap.
 *
 * Any function NOT in the returned set is statically proven never to call
 * `__alloc`, never to read or mutate `__heap_ptr`, and never to invoke host
 * imports or indirect closures.
 */
function analyzeHeapAllocatingFunctions(
    module: EdictModule,
    index: ModuleTypeIndex,
): Set<string> {
    const userFns = new Map<string, FunctionDef>();
    const constTypes = new Map<string, TypeExpr>();
    for (const def of module.definitions) {
        if (def.kind === "fn") {
            userFns.set(def.name, def);
        } else if (def.kind === "const") {
            constTypes.set(def.name, def.type);
        }
    }

    const hostImportNames = new Set<string>();
    for (const imp of module.imports) {
        for (const name of imp.names) {
            const builtin = BUILTIN_FUNCTIONS.get(name);
            if (!builtin || builtin.wasmImport[0] !== "__wasm") {
                hostImportNames.add(name);
            }
        }
    }

    const mayAlloc = new Set<string>();
    const callEdges = new Map<string, Set<string>>();

    for (const fn of userFns.values()) {
        let directAlloc = false;
        const callees = new Set<string>();

        const visitBlock = (exprs: Expression[], parentEnv: Map<string, TypeExpr | null>): void => {
            const env = new Map(parentEnv);
            for (const e of exprs) {
                if (directAlloc) return;
                if (e.kind === "let") {
                    visitExpr(e.value, env);
                    if (directAlloc) return;
                    env.set(e.name, e.type ?? inferSimpleExprType(e.value, env, userFns, constTypes, index));
                } else {
                    visitExpr(e, env);
                }
            }
        };

        const visitExpr = (expr: Expression, env: Map<string, TypeExpr | null>): void => {
            if (directAlloc) return;
            switch (expr.kind) {
                case "literal":
                    break;
                case "ident":
                    // Referencing a user function in value position allocates a closure pair
                    if (!env.has(expr.name) && userFns.has(expr.name)) {
                        directAlloc = true;
                    }
                    break;
                case "binop":
                    visitExpr(expr.left, env);
                    visitExpr(expr.right, env);
                    if (!directAlloc && expr.op === "+") {
                        const lt = inferSimpleExprType(expr.left, env, userFns, constTypes, index);
                        const rt = inferSimpleExprType(expr.right, env, userFns, constTypes, index);
                        if (!isNumericType(lt, index) || !isNumericType(rt, index)) {
                            directAlloc = true;
                        }
                    }
                    break;
                case "unop":
                    visitExpr(expr.operand, env);
                    break;
                case "access":
                    visitExpr(expr.target, env);
                    break;
                case "call":
                    for (const arg of expr.args) {
                        visitExpr(arg, env);
                        if (directAlloc) return;
                    }
                    if (expr.fn.kind === "ident" && !env.has(expr.fn.name)) {
                        const callee = expr.fn.name;
                        if (userFns.has(callee)) {
                            callees.add(callee);
                        } else if (ZERO_ALLOC_BUILTINS.has(callee) && !hostImportNames.has(callee)) {
                            // Verified zero-alloc WASM leaf builtin
                        } else {
                            directAlloc = true;
                        }
                    } else {
                        // Indirect call (closure, param, or non-ident callee)
                        directAlloc = true;
                    }
                    break;
                case "if":
                    visitExpr(expr.condition, env);
                    if (!expr.else || expr.else.length === 0) {
                        // if-without-else constructs an Option<T> via __alloc
                        directAlloc = true;
                        return;
                    }
                    visitBlock(expr.then, env);
                    visitBlock(expr.else, env);
                    break;
                case "let":
                    visitExpr(expr.value, env);
                    env.set(expr.name, expr.type ?? inferSimpleExprType(expr.value, env, userFns, constTypes, index));
                    break;
                case "block":
                    visitBlock(expr.body, env);
                    break;
                case "match": {
                    visitExpr(expr.target, env);
                    if (directAlloc) return;
                    const targetType = inferSimpleExprType(expr.target, env, userFns, constTypes, index);
                    for (const arm of expr.arms) {
                        const armEnv = new Map(env);
                        bindPatternTypes(arm.pattern, targetType, armEnv, index);
                        visitBlock(arm.body, armEnv);
                        if (directAlloc) return;
                    }
                    break;
                }
                case "array":
                case "tuple_expr":
                case "record_expr":
                case "enum_constructor":
                case "lambda":
                case "string_interp":
                case "tool_call":
                case "forall":
                case "exists":
                    directAlloc = true;
                    break;
            }
        };

        const initEnv = new Map<string, TypeExpr | null>();
        for (const p of fn.params) {
            initEnv.set(p.name, p.type ?? DEFAULT_INT_TYPE);
        }
        visitBlock(fn.body, initEnv);

        if (directAlloc) {
            mayAlloc.add(fn.name);
        } else {
            callEdges.set(fn.name, callees);
        }
    }

    // Transitive fixed-point propagation over direct user-function calls
    let changed = true;
    while (changed) {
        changed = false;
        for (const [fnName, callees] of callEdges) {
            if (mayAlloc.has(fnName)) continue;
            for (const callee of callees) {
                if (mayAlloc.has(callee)) {
                    mayAlloc.add(fnName);
                    changed = true;
                    break;
                }
            }
        }
    }

    return mayAlloc;
}

/** Result of static pass-through Bytes analysis over an Edict module. */
export interface PassThroughBytesAnalysis {
    /**
     * Map from exported function name to the set of 0-based parameter indices
     * whose `Bytes` arguments are statically proven never to be byte-inspected
     * inside WASM.
     */
    passThroughExportParams: Map<string, Set<number>>;
    /**
     * Set of host import keys (`"${moduleName}.${importName}"`) returning `Bytes`
     * whose return values are statically proven never to be byte-inspected inside WASM.
     */
    passThroughHostReturns: Set<string>;
    /**
     * Set of user function names that may (directly or transitively, or via
     * indirect/tool calls) invoke a host import in `passThroughHostReturns`.
     */
    mayCallPassThroughHostReturn: Set<string>;
}

const EMPTY_SOURCE_SET: ReadonlySet<string> = new Set();

function buildModuleTypeIndex(module: EdictModule): ModuleTypeIndex {
    const index: ModuleTypeIndex = {
        records: new Map(),
        enums: new Map(),
        aliases: new Map(),
    };
    for (const def of module.definitions) {
        if (def.kind === "record") index.records.set(def.name, def);
        else if (def.kind === "enum") index.enums.set(def.name, def);
        else if (def.kind === "type") index.aliases.set(def.name, def);
    }
    return index;
}

function typeContainsBytes(
    type: TypeExpr | null | undefined,
    index: ModuleTypeIndex,
    seen: Set<string> = new Set(),
): boolean {
    if (!type) return true;
    const rt = resolveRuntimeType(type, index);
    switch (rt.kind) {
        case "basic":
            return (rt.name as string) === "Bytes";
        case "unit_type":
            return false;
        case "named": {
            if (seen.has(rt.name)) return false;
            const nextSeen = new Set(seen);
            nextSeen.add(rt.name);
            const rec = index.records.get(rt.name);
            if (rec) {
                return rec.fields.some((f) => typeContainsBytes(f.type, index, nextSeen));
            }
            const en = index.enums.get(rt.name);
            if (en) {
                return en.variants.some((v) =>
                    v.fields.some((f) => typeContainsBytes(f.type, index, nextSeen)),
                );
            }
            return true;
        }
        case "array":
            return typeContainsBytes(rt.element, index, seen);
        case "option":
            return typeContainsBytes(rt.inner, index, seen);
        case "result":
            return typeContainsBytes(rt.ok, index, seen) || typeContainsBytes(rt.err, index, seen);
        case "tuple":
            return rt.elements.some((el) => typeContainsBytes(el, index, seen));
        default:
            return true;
    }
}

function needsGetExtBytesForDecode(type: TypeExpr, index: ModuleTypeIndex): boolean {
    const rt = resolveRuntimeType(type, index);
    switch (rt.kind) {
        case "basic":
            return (rt.name as string) === "Bytes";
        case "array":
            return slotWasmKind(rt.element, index) === "i32"
                && needsGetExtBytesForDecode(rt.element, index);
        case "option":
            return slotWasmKind(rt.inner, index) === "i32"
                && needsGetExtBytesForDecode(rt.inner, index);
        case "result":
            return (slotWasmKind(rt.ok, index) === "i32" && needsGetExtBytesForDecode(rt.ok, index))
                || (slotWasmKind(rt.err, index) === "i32" && needsGetExtBytesForDecode(rt.err, index));
        case "tuple":
            return rt.elements.some((el) =>
                slotWasmKind(el, index) === "i32" && needsGetExtBytesForDecode(el, index),
            );
        default:
            return false;
    }
}

function collectPatternBindingNames(pattern: Pattern, out: Set<string>): void {
    switch (pattern.kind) {
        case "binding":
            out.add(pattern.name);
            break;
        case "constructor":
            for (const f of pattern.fields) collectPatternBindingNames(f, out);
            break;
        case "literal_pattern":
        case "wildcard":
            break;
    }
}

function collectFreeIdentsInBlock(
    exprs: Expression[],
    bound: ReadonlySet<string>,
    out: Set<string>,
): void {
    const localBound = new Set(bound);
    for (const e of exprs) {
        if (e.kind === "let") {
            collectFreeIdentsInExpr(e.value, localBound, out);
            localBound.add(e.name);
        } else {
            collectFreeIdentsInExpr(e, localBound, out);
        }
    }
}

function collectFreeIdentsInExpr(
    expr: Expression,
    bound: ReadonlySet<string>,
    out: Set<string>,
): void {
    switch (expr.kind) {
        case "literal":
            break;
        case "ident":
            if (!bound.has(expr.name)) out.add(expr.name);
            break;
        case "binop":
            collectFreeIdentsInExpr(expr.left, bound, out);
            collectFreeIdentsInExpr(expr.right, bound, out);
            break;
        case "unop":
            collectFreeIdentsInExpr(expr.operand, bound, out);
            break;
        case "call":
            collectFreeIdentsInExpr(expr.fn, bound, out);
            for (const a of expr.args) collectFreeIdentsInExpr(a, bound, out);
            break;
        case "if":
            collectFreeIdentsInExpr(expr.condition, bound, out);
            collectFreeIdentsInBlock(expr.then, bound, out);
            if (expr.else) collectFreeIdentsInBlock(expr.else, bound, out);
            break;
        case "let":
            collectFreeIdentsInExpr(expr.value, bound, out);
            break;
        case "match":
            collectFreeIdentsInExpr(expr.target, bound, out);
            for (const arm of expr.arms) {
                const armBound = new Set(bound);
                collectPatternBindingNames(arm.pattern, armBound);
                collectFreeIdentsInBlock(arm.body, armBound, out);
            }
            break;
        case "array":
        case "tuple_expr":
            for (const el of expr.elements) collectFreeIdentsInExpr(el, bound, out);
            break;
        case "record_expr":
        case "enum_constructor":
            for (const f of expr.fields) collectFreeIdentsInExpr(f.value, bound, out);
            break;
        case "access":
            collectFreeIdentsInExpr(expr.target, bound, out);
            break;
        case "lambda": {
            const lamBound = new Set(bound);
            for (const p of expr.params) lamBound.add(p.name);
            collectFreeIdentsInBlock(expr.body, lamBound, out);
            break;
        }
        case "block":
            collectFreeIdentsInBlock(expr.body, bound, out);
            break;
        case "string_interp":
            for (const p of expr.parts) collectFreeIdentsInExpr(p, bound, out);
            break;
        case "forall":
        case "exists": {
            collectFreeIdentsInExpr(expr.range.from, bound, out);
            collectFreeIdentsInExpr(expr.range.to, bound, out);
            const qBound = new Set(bound);
            qBound.add(expr.variable);
            collectFreeIdentsInExpr(expr.body, qBound, out);
            break;
        }
        case "tool_call":
            for (const a of expr.args) collectFreeIdentsInExpr(a.value, bound, out);
            if (expr.fallback) collectFreeIdentsInExpr(expr.fallback, bound, out);
            break;
    }
}

function inferBytesFlowExprType(
    expr: Expression,
    typeEnv: ReadonlyMap<string, TypeExpr | null>,
    userFns: ReadonlyMap<string, FunctionDef>,
    constTypes: ReadonlyMap<string, TypeExpr>,
    hostImports: ReadonlyMap<string, { key: string; fnType: FunctionType }>,
    index: ModuleTypeIndex,
): TypeExpr | null {
    switch (expr.kind) {
        case "literal":
            if (expr.type) return expr.type;
            if (typeof expr.value === "number") {
                return Number.isInteger(expr.value)
                    ? { kind: "basic", name: "Int" }
                    : { kind: "basic", name: "Float" };
            }
            if (typeof expr.value === "boolean") return { kind: "basic", name: "Bool" };
            return { kind: "basic", name: "String" };
        case "ident":
            if (typeEnv.has(expr.name)) return typeEnv.get(expr.name) ?? null;
            return constTypes.get(expr.name) ?? null;
        case "unop":
            if (expr.op === "not") return { kind: "basic", name: "Bool" };
            return inferBytesFlowExprType(expr.operand, typeEnv, userFns, constTypes, hostImports, index);
        case "binop":
            if (expr.op === "-" || expr.op === "*" || expr.op === "/" || expr.op === "%") {
                return inferBytesFlowExprType(expr.left, typeEnv, userFns, constTypes, hostImports, index)
                    ?? inferBytesFlowExprType(expr.right, typeEnv, userFns, constTypes, hostImports, index);
            }
            if (expr.op === "+") {
                const lt = inferBytesFlowExprType(expr.left, typeEnv, userFns, constTypes, hostImports, index);
                if (lt) return lt;
                return inferBytesFlowExprType(expr.right, typeEnv, userFns, constTypes, hostImports, index);
            }
            return { kind: "basic", name: "Bool" };
        case "call":
            if (expr.fn.kind === "ident" && !typeEnv.has(expr.fn.name)) {
                const callee = expr.fn.name;
                if (callee === "array_get" && expr.args.length >= 1) {
                    const arrType = inferBytesFlowExprType(expr.args[0]!, typeEnv, userFns, constTypes, hostImports, index);
                    const arrRt = arrType ? resolveRuntimeType(arrType, index) : null;
                    if (arrRt && arrRt.kind === "array") return arrRt.element;
                }
                const ufn = userFns.get(callee);
                if (ufn) return ufn.returnType ?? null;
                const himp = hostImports.get(callee);
                if (himp) return himp.fnType.returnType;
                const builtin = BUILTIN_FUNCTIONS.get(callee);
                if (builtin) return builtin.type.returnType;
            }
            return null;
        case "record_expr":
            return { kind: "named", name: expr.name };
        case "enum_constructor":
            if (index.enums.has(expr.enumName)) {
                return { kind: "named", name: expr.enumName };
            }
            return null;
        case "tuple_expr": {
            const elems = expr.elements.map((el) =>
                inferBytesFlowExprType(el, typeEnv, userFns, constTypes, hostImports, index),
            );
            if (elems.every((t): t is TypeExpr => t !== null)) {
                return { kind: "tuple", elements: elems };
            }
            return null;
        }
        case "access": {
            const targetType = inferBytesFlowExprType(expr.target, typeEnv, userFns, constTypes, hostImports, index);
            if (!targetType) return null;
            const rt = resolveRuntimeType(targetType, index);
            if (rt.kind === "named") {
                const rec = index.records.get(rt.name);
                const field = rec?.fields.find((f) => f.name === expr.field);
                return field?.type ?? null;
            }
            if (rt.kind === "tuple") {
                const idx = Number.parseInt(expr.field, 10);
                return Number.isInteger(idx) && idx >= 0 && idx < rt.elements.length
                    ? rt.elements[idx]!
                    : null;
            }
            return null;
        }
        case "if": {
            if (!expr.else || expr.else.length === 0) return null;
            if (expr.then.length === 0) return null;
            const thenEnv = new Map(typeEnv);
            let thenType: TypeExpr | null = null;
            for (const e of expr.then) {
                if (e.kind === "let") {
                    thenEnv.set(e.name, e.type ?? inferBytesFlowExprType(e.value, thenEnv, userFns, constTypes, hostImports, index));
                    thenType = null;
                } else {
                    thenType = inferBytesFlowExprType(e, thenEnv, userFns, constTypes, hostImports, index);
                }
            }
            if (thenType) return thenType;
            const elseEnv = new Map(typeEnv);
            let elseType: TypeExpr | null = null;
            for (const e of expr.else) {
                if (e.kind === "let") {
                    elseEnv.set(e.name, e.type ?? inferBytesFlowExprType(e.value, elseEnv, userFns, constTypes, hostImports, index));
                    elseType = null;
                } else {
                    elseType = inferBytesFlowExprType(e, elseEnv, userFns, constTypes, hostImports, index);
                }
            }
            return elseType;
        }
        case "block": {
            const blockEnv = new Map(typeEnv);
            let lastType: TypeExpr | null = null;
            for (const e of expr.body) {
                if (e.kind === "let") {
                    blockEnv.set(e.name, e.type ?? inferBytesFlowExprType(e.value, blockEnv, userFns, constTypes, hostImports, index));
                    lastType = null;
                } else {
                    lastType = inferBytesFlowExprType(e, blockEnv, userFns, constTypes, hostImports, index);
                }
            }
            return lastType;
        }
        case "string_interp":
            return { kind: "basic", name: "String" };
        default:
            return null;
    }
}

/**
 * Sound conservative static pass-through analysis for `Bytes` values in an
 * Edict module.
 *
 * Identifies:
 * - Exported function `Bytes` parameters (`passThroughExportParams`) that are
 *   statically proven never to be byte-inspected inside WASM.
 * - Host imports returning `Bytes` (`passThroughHostReturns`) whose return
 *   values are statically proven never to be byte-inspected inside WASM.
 *
 * Allowed uses of a pass-through `Bytes` value are `bytes_length(x)`, passing
 * `x` as a `Bytes` argument to a host import, passing `x` to a user function
 * parameter that is itself proven pass-through (via call-graph fixed-point
 * propagation), flowing through `let`/`if`/`match`/`block`, and returning `x`
 * directly or inside a container (`Record`/`Enum`/`Option`/`Result`/`Tuple`/`Array`)
 * whose `Bytes` payload is never inspected. Any other builtin, binary/unary
 * operator, lambda capture, indirect call, or `tool_call` conservatively marks
 * the source non-pass-through.
 *
 * @param module - The Edict module AST to analyze
 * @param existingIndex - Optional precomputed module type index
 * @returns Pass-through exported parameter map and host return import key set
 */
export function analyzePassThroughBytes(
    module: EdictModule,
    existingIndex?: ModuleTypeIndex,
): PassThroughBytesAnalysis {
    const index = existingIndex ?? buildModuleTypeIndex(module);
    const userFns = new Map<string, FunctionDef>();
    const constTypes = new Map<string, TypeExpr>();
    const exportedFns: FunctionDef[] = [];
    const seenExports = new Set<string>();

    for (const def of module.definitions) {
        if (def.kind === "fn") {
            userFns.set(def.name, def);
            if (isExportedFunction(def) && !seenExports.has(def.name)) {
                seenExports.add(def.name);
                exportedFns.push(def);
            }
        } else if (def.kind === "const") {
            constTypes.set(def.name, def.type);
        }
    }

    // Map call-site identifier -> host import key ("mod.name") and FunctionType
    const hostImportsByCall = new Map<string, { key: string; fnType: FunctionType }>();
    const hostReturnTypesByKey = new Map<string, TypeExpr>();

    for (const imp of module.imports) {
        for (const name of imp.names) {
            if (BUILTIN_FUNCTIONS.has(name)) continue;
            const declaredType = imp.types?.[name];
            if (declaredType && declaredType.kind === "fn_type") {
                const key = `${imp.module}.${name}`;
                hostImportsByCall.set(name, { key, fnType: declaredType });
                hostReturnTypesByKey.set(key, declaredType.returnType);
            }
        }
    }
    for (const [name, builtin] of BUILTIN_FUNCTIONS) {
        if (builtin.wasmImport[0] !== "__wasm" && !userFns.has(name) && !hostImportsByCall.has(name)) {
            const key = `${builtin.wasmImport[0]}.${builtin.wasmImport[1]}`;
            hostImportsByCall.set(name, { key, fnType: builtin.type });
            hostReturnTypesByKey.set(key, builtin.type.returnType);
        }
    }

    const tainted = new Set<string>();
    const calledHostKeys = new Set<string>();
    const retParamIndices = new Map<string, Set<number>>();
    const retHostKeys = new Map<string, Set<string>>();
    for (const fnName of userFns.keys()) {
        retParamIndices.set(fnName, new Set());
        retHostKeys.set(fnName, new Set());
    }

    const unionSources = (
        a: ReadonlySet<string>,
        b: ReadonlySet<string>,
    ): ReadonlySet<string> => {
        if (a.size === 0) return b;
        if (b.size === 0) return a;
        const out = new Set<string>(a);
        for (const s of b) out.add(s);
        return out;
    };

    const bindPatternSources = (
        pattern: Pattern,
        targetType: TypeExpr | null,
        targetSrcs: ReadonlySet<string>,
        srcEnv: Map<string, ReadonlySet<string>>,
        typeEnv: Map<string, TypeExpr | null>,
    ): void => {
        switch (pattern.kind) {
            case "binding":
                typeEnv.set(pattern.name, targetType);
                srcEnv.set(
                    pattern.name,
                    targetType && !typeContainsBytes(targetType, index)
                        ? EMPTY_SOURCE_SET
                        : targetSrcs,
                );
                break;
            case "constructor": {
                const rt = targetType ? resolveRuntimeType(targetType, index) : null;
                for (let i = 0; i < pattern.fields.length; i++) {
                    let fieldType: TypeExpr | null = null;
                    if (rt) {
                        if (rt.kind === "option" && pattern.name === "Some" && i === 0) {
                            fieldType = rt.inner;
                        } else if (rt.kind === "result" && i === 0) {
                            fieldType = pattern.name === "Ok"
                                ? rt.ok
                                : pattern.name === "Err"
                                    ? rt.err
                                    : null;
                        } else if (rt.kind === "named") {
                            const en = index.enums.get(rt.name);
                            const variant = en?.variants.find((v) => v.name === pattern.name);
                            fieldType = variant?.fields[i]?.type ?? null;
                        }
                    }
                    const fieldSrcs = fieldType && !typeContainsBytes(fieldType, index)
                        ? EMPTY_SOURCE_SET
                        : targetSrcs;
                    bindPatternSources(pattern.fields[i]!, fieldType, fieldSrcs, srcEnv, typeEnv);
                }
                break;
            }
            case "literal_pattern":
            case "wildcard":
                break;
        }
    };

    const patternHasLiteral = (pattern: Pattern): boolean => {
        if (pattern.kind === "literal_pattern") return true;
        if (pattern.kind === "constructor") {
            return pattern.fields.some((f) => patternHasLiteral(f));
        }
        return false;
    };

    const userCallEdges = new Map<string, Set<string>>();
    const userHostCalls = new Map<string, Set<string>>();
    const userMayCallAnyHost = new Set<string>();
    for (const fnName of userFns.keys()) {
        userCallEdges.set(fnName, new Set());
        userHostCalls.set(fnName, new Set());
    }
    let currentFnName: string | null = null;

    let changed = true;
    while (changed) {
        changed = false;

        const taintAll = (srcs: ReadonlySet<string>): void => {
            for (const s of srcs) {
                if (!tainted.has(s)) {
                    tainted.add(s);
                    changed = true;
                }
            }
        };

        const evalBlock = (
            exprs: Expression[],
            parentSrcEnv: Map<string, ReadonlySet<string>>,
            parentTypeEnv: Map<string, TypeExpr | null>,
        ): ReadonlySet<string> => {
            const srcEnv = new Map(parentSrcEnv);
            const typeEnv = new Map(parentTypeEnv);
            let last: ReadonlySet<string> = EMPTY_SOURCE_SET;
            for (const e of exprs) {
                if (e.kind === "let") {
                    const vSrcs = evalExpr(e.value, srcEnv, typeEnv);
                    const vType = e.type ?? inferBytesFlowExprType(e.value, typeEnv, userFns, constTypes, hostImportsByCall, index);
                    srcEnv.set(e.name, vSrcs);
                    typeEnv.set(e.name, vType);
                    last = EMPTY_SOURCE_SET;
                } else {
                    last = evalExpr(e, srcEnv, typeEnv);
                }
            }
            return last;
        };

        const evalExpr = (
            expr: Expression,
            srcEnv: Map<string, ReadonlySet<string>>,
            typeEnv: Map<string, TypeExpr | null>,
        ): ReadonlySet<string> => {
            switch (expr.kind) {
                case "literal":
                    return EMPTY_SOURCE_SET;
                case "ident": {
                    if (srcEnv.has(expr.name)) {
                        return srcEnv.get(expr.name) ?? EMPTY_SOURCE_SET;
                    }
                    // User function referenced in value position escapes as an indirect closure
                    const escapedFn = userFns.get(expr.name);
                    if (escapedFn) {
                        for (let i = 0; i < escapedFn.params.length; i++) {
                            const tok = `P:${escapedFn.name}:${i}`;
                            if (!tainted.has(tok)) {
                                tainted.add(tok);
                                changed = true;
                            }
                        }
                        const escapedRetHosts = retHostKeys.get(escapedFn.name);
                        if (escapedRetHosts) {
                            for (const hk of escapedRetHosts) {
                                const tok = `H:${hk}`;
                                if (!tainted.has(tok)) {
                                    tainted.add(tok);
                                    changed = true;
                                }
                            }
                        }
                    }
                    return EMPTY_SOURCE_SET;
                }
                case "binop": {
                    taintAll(evalExpr(expr.left, srcEnv, typeEnv));
                    taintAll(evalExpr(expr.right, srcEnv, typeEnv));
                    return EMPTY_SOURCE_SET;
                }
                case "unop": {
                    taintAll(evalExpr(expr.operand, srcEnv, typeEnv));
                    return EMPTY_SOURCE_SET;
                }
                case "let": {
                    const vSrcs = evalExpr(expr.value, srcEnv, typeEnv);
                    const vType = expr.type ?? inferBytesFlowExprType(expr.value, typeEnv, userFns, constTypes, hostImportsByCall, index);
                    srcEnv.set(expr.name, vSrcs);
                    typeEnv.set(expr.name, vType);
                    return EMPTY_SOURCE_SET;
                }
                case "block":
                    return evalBlock(expr.body, srcEnv, typeEnv);
                case "if": {
                    taintAll(evalExpr(expr.condition, srcEnv, typeEnv));
                    const thenSrcs = evalBlock(expr.then, srcEnv, typeEnv);
                    const elseSrcs = expr.else ? evalBlock(expr.else, srcEnv, typeEnv) : EMPTY_SOURCE_SET;
                    return unionSources(thenSrcs, elseSrcs);
                }
                case "match": {
                    const targetSrcs = evalExpr(expr.target, srcEnv, typeEnv);
                    const targetType = inferBytesFlowExprType(expr.target, typeEnv, userFns, constTypes, hostImportsByCall, index);
                    let out: ReadonlySet<string> = EMPTY_SOURCE_SET;
                    for (const arm of expr.arms) {
                        if (targetSrcs.size > 0 && patternHasLiteral(arm.pattern)) {
                            taintAll(targetSrcs);
                        }
                        const armSrcEnv = new Map(srcEnv);
                        const armTypeEnv = new Map(typeEnv);
                        bindPatternSources(arm.pattern, targetType, targetSrcs, armSrcEnv, armTypeEnv);
                        const armSrcs = evalBlock(arm.body, armSrcEnv, armTypeEnv);
                        out = unionSources(out, armSrcs);
                    }
                    return out;
                }
                case "array":
                case "tuple_expr": {
                    let out: ReadonlySet<string> = EMPTY_SOURCE_SET;
                    for (const el of expr.elements) {
                        out = unionSources(out, evalExpr(el, srcEnv, typeEnv));
                    }
                    return out;
                }
                case "record_expr":
                case "enum_constructor": {
                    let out: ReadonlySet<string> = EMPTY_SOURCE_SET;
                    for (const f of expr.fields) {
                        out = unionSources(out, evalExpr(f.value, srcEnv, typeEnv));
                    }
                    return out;
                }
                case "access": {
                    const targetSrcs = evalExpr(expr.target, srcEnv, typeEnv);
                    if (targetSrcs.size === 0) return EMPTY_SOURCE_SET;
                    const fieldType = inferBytesFlowExprType(expr, typeEnv, userFns, constTypes, hostImportsByCall, index);
                    if (fieldType && !typeContainsBytes(fieldType, index)) {
                        return EMPTY_SOURCE_SET;
                    }
                    return targetSrcs;
                }
                case "string_interp": {
                    for (const p of expr.parts) {
                        taintAll(evalExpr(p, srcEnv, typeEnv));
                    }
                    return EMPTY_SOURCE_SET;
                }
                case "lambda": {
                    // Any captured outer variable is conservatively tainted
                    const lamBound = new Set<string>(expr.params.map((p) => p.name));
                    const freeIdents = new Set<string>();
                    collectFreeIdentsInBlock(expr.body, lamBound, freeIdents);
                    for (const name of freeIdents) {
                        const captured = srcEnv.get(name);
                        if (captured) taintAll(captured);
                    }
                    // Also inspect lambda body for host calls (tainting returned Bytes)
                    const lamSrcEnv = new Map<string, ReadonlySet<string>>();
                    const lamTypeEnv = new Map<string, TypeExpr | null>();
                    for (const p of expr.params) {
                        lamSrcEnv.set(p.name, EMPTY_SOURCE_SET);
                        lamTypeEnv.set(p.name, p.type ?? null);
                    }
                    const lamRet = evalBlock(expr.body, lamSrcEnv, lamTypeEnv);
                    taintAll(lamRet);
                    return EMPTY_SOURCE_SET;
                }
                case "tool_call": {
                    if (currentFnName !== null) userMayCallAnyHost.add(currentFnName);
                    for (const a of expr.args) {
                        taintAll(evalExpr(a.value, srcEnv, typeEnv));
                    }
                    if (expr.fallback) {
                        taintAll(evalExpr(expr.fallback, srcEnv, typeEnv));
                    }
                    return EMPTY_SOURCE_SET;
                }
                case "forall":
                case "exists": {
                    taintAll(evalExpr(expr.range.from, srcEnv, typeEnv));
                    taintAll(evalExpr(expr.range.to, srcEnv, typeEnv));
                    const qSrcEnv = new Map(srcEnv);
                    const qTypeEnv = new Map(typeEnv);
                    qSrcEnv.set(expr.variable, EMPTY_SOURCE_SET);
                    qTypeEnv.set(expr.variable, DEFAULT_INT_TYPE);
                    taintAll(evalExpr(expr.body, qSrcEnv, qTypeEnv));
                    return EMPTY_SOURCE_SET;
                }
                case "call": {
                    const argSrcs = expr.args.map((a) => evalExpr(a, srcEnv, typeEnv));
                    if (expr.fn.kind !== "ident" || srcEnv.has(expr.fn.name)) {
                        // Indirect call: taint callee and every argument
                        if (currentFnName !== null) userMayCallAnyHost.add(currentFnName);
                        taintAll(evalExpr(expr.fn, srcEnv, typeEnv));
                        for (const s of argSrcs) taintAll(s);
                        return EMPTY_SOURCE_SET;
                    }
                    const callee = expr.fn.name;
                    const ufn = userFns.get(callee);
                    if (ufn) {
                        if (currentFnName !== null) userCallEdges.get(currentFnName)!.add(callee);
                        for (let k = 0; k < argSrcs.length; k++) {
                            if (tainted.has(`P:${callee}:${k}`)) {
                                taintAll(argSrcs[k]!);
                            }
                        }
                        const out = new Set<string>();
                        const calleeRetHosts = retHostKeys.get(callee);
                        if (calleeRetHosts) {
                            for (const hk of calleeRetHosts) out.add(`H:${hk}`);
                        }
                        const calleeRetParams = retParamIndices.get(callee);
                        if (calleeRetParams) {
                            for (const k of calleeRetParams) {
                                const aSrc = argSrcs[k];
                                if (aSrc) {
                                    for (const tok of aSrc) out.add(tok);
                                }
                            }
                        }
                        return out;
                    }
                    const himp = hostImportsByCall.get(callee);
                    if (himp) {
                        if (currentFnName !== null) userHostCalls.get(currentFnName)!.add(himp.key);
                        calledHostKeys.add(himp.key);
                        for (let k = 0; k < argSrcs.length; k++) {
                            const pType = himp.fnType.params[k];
                            if (!pType || !isBytesType(pType, index)) {
                                taintAll(argSrcs[k]!);
                            }
                        }
                        if (isBytesType(himp.fnType.returnType, index)) {
                            return new Set<string>([`H:${himp.key}`]);
                        }
                        return EMPTY_SOURCE_SET;
                    }
                    if (callee === "bytes_length") {
                        // bytes_length is explicitly safe on negative-handle Bytes
                        return EMPTY_SOURCE_SET;
                    }
                    // Every other builtin (bytes_byte_at, bytes_slice, bytes_concat,
                    // bytes_append, bytes_to_string, bytes_to_hex, sha256, hmac_*, etc.)
                    // inspects or mutates bytes in linear memory -> taint all arguments
                    for (const s of argSrcs) taintAll(s);
                    return EMPTY_SOURCE_SET;
                }
            }
        };

        for (const fn of userFns.values()) {
            currentFnName = fn.name;
            const initSrcEnv = new Map<string, ReadonlySet<string>>();
            const initTypeEnv = new Map<string, TypeExpr | null>();
            for (let i = 0; i < fn.params.length; i++) {
                const p = fn.params[i]!;
                initSrcEnv.set(p.name, new Set<string>([`P:${fn.name}:${i}`]));
                initTypeEnv.set(p.name, p.type ?? DEFAULT_INT_TYPE);
            }
            const retSrcs = evalBlock(fn.body, initSrcEnv, initTypeEnv);
            currentFnName = null;
            const paramSet = retParamIndices.get(fn.name)!;
            const hostSet = retHostKeys.get(fn.name)!;
            const prefix = `P:${fn.name}:`;
            for (const tok of retSrcs) {
                if (tok.startsWith(prefix)) {
                    const idxNum = Number.parseInt(tok.slice(prefix.length), 10);
                    if (!paramSet.has(idxNum)) {
                        paramSet.add(idxNum);
                        changed = true;
                    }
                } else if (tok.startsWith("H:")) {
                    const hk = tok.slice(2);
                    if (!hostSet.has(hk)) {
                        hostSet.add(hk);
                        changed = true;
                    }
                }
            }
        }

        for (const def of module.definitions) {
            if (def.kind === "const") {
                const cRet = evalExpr(def.value, new Map(), new Map());
                taintAll(cRet);
            }
        }
    }

    const passThroughExportParams = new Map<string, Set<number>>();
    for (const fn of exportedFns) {
        const ptSet = new Set<number>();
        for (let i = 0; i < fn.params.length; i++) {
            const pType = fn.params[i]!.type ?? DEFAULT_INT_TYPE;
            if (isBytesType(pType, index) && !tainted.has(`P:${fn.name}:${i}`)) {
                ptSet.add(i);
            }
        }
        if (ptSet.size > 0) {
            passThroughExportParams.set(fn.name, ptSet);
        }
    }

    const passThroughHostReturns = new Set<string>();
    for (const key of calledHostKeys) {
        const retType = hostReturnTypesByKey.get(key);
        if (retType && isBytesType(retType, index) && !tainted.has(`H:${key}`)) {
            passThroughHostReturns.add(key);
        }
    }

    const mayCallPassThroughHostReturn = new Set<string>();
    if (passThroughHostReturns.size > 0) {
        for (const fnName of userFns.keys()) {
            if (userMayCallAnyHost.has(fnName)) {
                mayCallPassThroughHostReturn.add(fnName);
                continue;
            }
            const hCalls = userHostCalls.get(fnName);
            if (hCalls) {
                for (const hk of hCalls) {
                    if (passThroughHostReturns.has(hk)) {
                        mayCallPassThroughHostReturn.add(fnName);
                        break;
                    }
                }
            }
        }
        let reachChanged = true;
        while (reachChanged) {
            reachChanged = false;
            for (const [caller, callees] of userCallEdges) {
                if (mayCallPassThroughHostReturn.has(caller)) continue;
                for (const callee of callees) {
                    if (mayCallPassThroughHostReturn.has(callee)) {
                        mayCallPassThroughHostReturn.add(caller);
                        reachChanged = true;
                        break;
                    }
                }
            }
        }
    }

    return {
        passThroughExportParams,
        passThroughHostReturns,
        mayCallPassThroughHostReturn,
    };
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

function isBytesType(type: TypeExpr, index: ModuleTypeIndex): boolean {
    const rt = resolveRuntimeType(type, index);
    return rt.kind === "basic" && (rt.name as string) === "Bytes";
}

/**
 * Determine whether an exported function qualifies for the
 * zero-crossing scratch-at-`__heapStart` fast path:
 * - statically proven never to allocate on the WASM heap and never to invoke
 *   host imports (`!mayAllocFns.has(fn.name)`)
 * - takes 1 or more `String` / `Bytes` parameters and zero other heap parameters
 */
function isScratchFastPathEligible(
    fn: FunctionDef,
    index: ModuleTypeIndex,
    mayAllocFns: ReadonlySet<string>,
): boolean {
    if (mayAllocFns.has(fn.name)) return false;
    let hasStrOrBytes = false;
    for (const p of fn.params) {
        const pType = p.type ?? DEFAULT_INT_TYPE;
        if (isStringType(pType, index) || isBytesType(pType, index)) {
            hasStrOrBytes = true;
        } else if (isHeapType(pType, index)) {
            return false;
        }
    }
    return hasStrOrBytes;
}

function classifyScratchFn(
    fn: FunctionDef,
    index: ModuleTypeIndex,
): "single-str" | "single-bytes" | "multi" {
    let count = 0;
    let lastKind: "str" | "bytes" = "str";
    for (const p of fn.params) {
        const pType = p.type ?? DEFAULT_INT_TYPE;
        if (isStringType(pType, index)) {
            count++;
            lastKind = "str";
        } else if (isBytesType(pType, index)) {
            count++;
            lastKind = "bytes";
        }
    }
    if (count === 1) {
        return lastKind === "str" ? "single-str" : "single-bytes";
    }
    return "multi";
}

function returnNeedsViewSync(type: TypeExpr, index: ModuleTypeIndex): boolean {
    const rt = resolveRuntimeType(type, index);
    switch (rt.kind) {
        case "basic":
            return rt.name === "String" || (rt.name as string) === "Bytes";
        case "named": {
            const rec = index.records.get(rt.name);
            if (rec) return rec.fields.length > 0;
            return index.enums.has(rt.name);
        }
        case "array":
        case "option":
        case "result":
            return true;
        case "tuple":
            return rt.elements.length > 0;
        default:
            return false;
    }
}

function isSingleStringScratchFn(fn: FunctionDef, index: ModuleTypeIndex): boolean {
    let heapCount = 0;
    let isStr = false;
    for (const p of fn.params) {
        const pType = p.type ?? DEFAULT_INT_TYPE;
        if (isStringType(pType, index)) {
            heapCount++;
            isStr = true;
        } else if (isHeapType(pType, index)) {
            return false;
        }
    }
    return heapCount === 1 && isStr;
}

/**
 * Emit the zero-crossing scratch-at-`__heapStart` fast path for a non-allocating
 * standalone function taking `String` and/or `Bytes` parameters.
 *
 * Uses hoisted `__scratchLimit` (0 whenever `!__scratchReady`, updated in
 * `__syncViews()` after `memory.grow()`) so both readiness and capacity checks
 * collapse into a single integer comparison, with zero `__alloc` calls, zero
 * `__heapReset` calls, and zero `try/finally`.
 */
function emitScratchFastPath(
    fn: FunctionDef,
    fnVar: string,
    paramNames: string[],
    isVoid: boolean,
    retType: TypeExpr,
    index: ModuleTypeIndex,
    indent: string,
): string[] {
    const lines: string[] = [];
    const strParams: number[] = [];
    const bytesParams: number[] = [];
    const heapParamOrder: Array<{ idx: number; kind: "str" | "bytes" }> = [];

    for (let i = 0; i < fn.params.length; i++) {
        const pType = fn.params[i]!.type ?? DEFAULT_INT_TYPE;
        if (isStringType(pType, index)) {
            strParams.push(i);
            heapParamOrder.push({ idx: i, kind: "str" });
        } else if (isBytesType(pType, index)) {
            bytesParams.push(i);
            heapParamOrder.push({ idx: i, kind: "bytes" });
        }
    }

    lines.push(`${indent}if (__cachedBuf.byteLength === 0) __syncViews();`);
    for (const i of strParams) {
        lines.push(`${indent}const __sl${i} = ${paramNames[i]!}.length;`);
    }
    for (const i of bytesParams) {
        lines.push(`${indent}const __bl${i} = ${paramNames[i]!}.byteLength;`);
    }

    const guards: string[] = [];
    for (const i of strParams) {
        guards.push(`__sl${i} <= 1024`);
    }
    if (heapParamOrder.length === 1) {
        const only = heapParamOrder[0]!;
        if (only.kind === "str") {
            guards.push(`4 + __sl${only.idx} * 3 <= __scratchLimit`);
        } else {
            guards.push(`4 + __bl${only.idx} <= __scratchLimit`);
        }
    } else {
        const needTerms: string[] = [];
        for (const hp of heapParamOrder) {
            if (hp.kind === "str") {
                needTerms.push(`((11 + __sl${hp.idx} * 3) & ~7)`);
            } else {
                needTerms.push(`((11 + __bl${hp.idx}) & ~7)`);
            }
        }
        guards.push(`(${needTerms.join(" + ")}) <= __scratchLimit`);
    }

    lines.push(`${indent}if (${guards.join(" && ")}) {`);
    const bodyIndent = `${indent}    `;
    const argExprs: string[] = new Array<string>(fn.params.length);

    if (heapParamOrder.length === 1) {
        const only = heapParamOrder[0]!;
        if (only.kind === "str") {
            lines.push(`${bodyIndent}__writeScratchStr1(${paramNames[only.idx]!}, __sl${only.idx});`);
        } else {
            lines.push(`${bodyIndent}__cachedDV.setInt32(__heapStart, __bl${only.idx}, true);`);
            lines.push(`${bodyIndent}if (__bl${only.idx} > 0) __cachedU8.set(${paramNames[only.idx]!}, __heapStart + 4);`);
        }
        argExprs[only.idx] = "__heapStart";
    } else {
        lines.push(`${bodyIndent}let __sOff = __heapStart;`);
        for (let k = 0; k < heapParamOrder.length; k++) {
            const hp = heapParamOrder[k]!;
            const isLast = k === heapParamOrder.length - 1;
            const ptrVar = `__sa${hp.idx}`;
            lines.push(`${bodyIndent}const ${ptrVar} = __sOff;`);
            if (hp.kind === "str") {
                if (isLast) {
                    lines.push(`${bodyIndent}__writeStringAt(${paramNames[hp.idx]!}, __sOff, __sl${hp.idx});`);
                } else {
                    lines.push(`${bodyIndent}__sOff = __writeStringAt(${paramNames[hp.idx]!}, __sOff, __sl${hp.idx});`);
                }
            } else {
                lines.push(`${bodyIndent}__cachedDV.setInt32(__sOff, __bl${hp.idx}, true);`);
                lines.push(`${bodyIndent}if (__bl${hp.idx} > 0) __cachedU8.set(${paramNames[hp.idx]!}, __sOff + 4);`);
                if (!isLast) {
                    lines.push(`${bodyIndent}__sOff += (11 + __bl${hp.idx}) & ~7;`);
                }
            }
            argExprs[hp.idx] = ptrVar;
        }
    }

    for (let i = 0; i < fn.params.length; i++) {
        if (argExprs[i] === undefined) {
            const pType = fn.params[i]!.type ?? DEFAULT_INT_TYPE;
            argExprs[i] = emitEncodeWasmValue(paramNames[i]!, pType, index);
        }
    }

    const callExpr = `${fnVar}(${argExprs.join(", ")})`;
    if (isVoid) {
        lines.push(`${bodyIndent}${callExpr};`);
        lines.push(`${bodyIndent}return;`);
    } else {
        lines.push(...emitReturnDecodeStatements(callExpr, retType, index, bodyIndent, true, true));
    }

    lines.push(`${indent}}`);
    return lines;
}

/**
 * Emit the zero-crossing scratch-at-`__heapStart` fast path for a non-allocating
 * exported function in a host-importing module using `__createBridgeRuntime`
 * scratch helpers (`__tryScratchBytes1`, `__tryScratchStr1`, or `__beginScratch`).
 */
function emitHostScratchFastPath(
    fn: FunctionDef,
    fnVar: string,
    paramNames: string[],
    isVoid: boolean,
    retType: TypeExpr,
    index: ModuleTypeIndex,
    indent: string,
): string[] {
    const lines: string[] = [];
    const strParams: number[] = [];
    const bytesParams: number[] = [];
    const heapParamOrder: Array<{ idx: number; kind: "str" | "bytes" }> = [];

    for (let i = 0; i < fn.params.length; i++) {
        const pType = fn.params[i]!.type ?? DEFAULT_INT_TYPE;
        if (isStringType(pType, index)) {
            strParams.push(i);
            heapParamOrder.push({ idx: i, kind: "str" });
        } else if (isBytesType(pType, index)) {
            bytesParams.push(i);
            heapParamOrder.push({ idx: i, kind: "bytes" });
        }
    }

    const argExprs: string[] = new Array<string>(fn.params.length);
    for (let i = 0; i < fn.params.length; i++) {
        const pType = fn.params[i]!.type ?? DEFAULT_INT_TYPE;
        if (!isStringType(pType, index) && !isBytesType(pType, index)) {
            argExprs[i] = emitEncodeWasmValue(paramNames[i]!, pType, index);
        }
    }

    if (heapParamOrder.length === 1) {
        const only = heapParamOrder[0]!;
        const ptrVar = `__sp${only.idx}`;
        const helper = only.kind === "str" ? "__tryScratchStr1" : "__tryScratchBytes1";
        lines.push(`${indent}const ${ptrVar} = ${helper}(${paramNames[only.idx]!});`);
        lines.push(`${indent}if (${ptrVar} >= 0) {`);
        argExprs[only.idx] = ptrVar;
        const callExpr = `${fnVar}(${argExprs.join(", ")})`;
        if (isVoid) {
            lines.push(`${indent}    ${callExpr};`);
            lines.push(`${indent}    return;`);
        } else {
            lines.push(...emitReturnDecodeStatements(callExpr, retType, index, `${indent}    `, false, true));
        }
        lines.push(`${indent}}`);
        return lines;
    }

    for (const i of strParams) {
        lines.push(`${indent}const __sl${i} = ${paramNames[i]!}.length;`);
    }
    for (const i of bytesParams) {
        lines.push(`${indent}const __bl${i} = ${paramNames[i]!}.byteLength;`);
    }

    const needTerms: string[] = [];
    for (const hp of heapParamOrder) {
        if (hp.kind === "str") {
            needTerms.push(`((11 + __sl${hp.idx} * 3) & ~7)`);
        } else {
            needTerms.push(`((11 + __bl${hp.idx}) & ~7)`);
        }
    }
    const maxBytesExpr = needTerms.join(" + ");

    const innerIndent = strParams.length > 0 ? `${indent}    ` : indent;
    if (strParams.length > 0) {
        lines.push(`${indent}if (${strParams.map((i) => `__sl${i} <= 1024`).join(" && ")}) {`);
    }
    lines.push(`${innerIndent}let __sOff = __beginScratch(${maxBytesExpr});`);
    lines.push(`${innerIndent}if (__sOff >= 0) {`);
    const bodyIndent = `${innerIndent}    `;
    for (let k = 0; k < heapParamOrder.length; k++) {
        const hp = heapParamOrder[k]!;
        const isLast = k === heapParamOrder.length - 1;
        const ptrVar = `__sa${hp.idx}`;
        lines.push(`${bodyIndent}const ${ptrVar} = __sOff;`);
        if (hp.kind === "str") {
            if (isLast) {
                lines.push(`${bodyIndent}__writeStringAt(${paramNames[hp.idx]!}, __sOff, __sl${hp.idx});`);
            } else {
                lines.push(`${bodyIndent}__sOff = __writeStringAt(${paramNames[hp.idx]!}, __sOff, __sl${hp.idx});`);
            }
        } else {
            if (isLast) {
                lines.push(`${bodyIndent}__writeBytesAt(${paramNames[hp.idx]!}, __sOff);`);
            } else {
                lines.push(`${bodyIndent}__sOff = __writeBytesAt(${paramNames[hp.idx]!}, __sOff);`);
            }
        }
        argExprs[hp.idx] = ptrVar;
    }
    const callExpr = `${fnVar}(${argExprs.join(", ")})`;
    if (isVoid) {
        lines.push(`${bodyIndent}${callExpr};`);
        lines.push(`${bodyIndent}return;`);
    } else {
        lines.push(...emitReturnDecodeStatements(callExpr, retType, index, bodyIndent, false, true));
    }
    lines.push(`${innerIndent}}`);
    if (strParams.length > 0) {
        lines.push(`${indent}}`);
    }
    return lines;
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
    ptParams?: ReadonlySet<number>,
): { lines: string[]; callArgs: string[] } {
    const lines: string[] = [];
    const callArgs = fn.params.map((_, i) => `__arg${i}`);
    const batchIndices = getBatchedStringParamIndices(fn, index);

    if (batchIndices.length < 2) {
        for (let i = 0; i < fn.params.length; i++) {
            const pType = fn.params[i]!.type ?? DEFAULT_INT_TYPE;
            const encoded = ptParams?.has(i)
                ? `__pushExtBytes(${paramNames[i]!})`
                : emitEncodeWasmValue(paramNames[i]!, pType, index);
            lines.push(`${indent}const __arg${i} = ${encoded};`);
        }
        return { lines, callArgs };
    }

    const batchSet = new Set(batchIndices);
    for (let i = 0; i < fn.params.length; i++) {
        if (!batchSet.has(i)) {
            const pType = fn.params[i]!.type ?? DEFAULT_INT_TYPE;
            const encoded = ptParams?.has(i)
                ? `__pushExtBytes(${paramNames[i]!})`
                : emitEncodeWasmValue(paramNames[i]!, pType, index);
            lines.push(`${indent}const __arg${i} = ${encoded};`);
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
    lines.push(`${indent}    if (!__autoResetHeap || (__strTotal > 4096 && __strTotal - (__strOff - __strBase) > 4096)) {`);
    lines.push(`${indent}        __finishStringBatch(__strBase, __strTotal, __strOff);`);
    lines.push(`${indent}    }`);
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
    needsDVOnRead = true,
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
                    markTypeUsage(f.type, dir, index, usage, false, needsDVOnRead);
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
                        markTypeUsage(f.type, dir, index, usage, false, needsDVOnRead);
                    }
                }
            }
            break;
        }
        case "array": {
            if (dir === "write") {
                if (isStringType(rt.element, index)) {
                    usage.needsWriteStringArray = true;
                    usage.needsGetViews = true;
                    usage.needsAlloc = true;
                    usage.needsWriteStringAt = true;
                    usage.needsFinishStringBatch = true;
                    usage.needsWriteString = true;
                    return;
                }
                const elemRt = resolveRuntimeType(rt.element, index);
                const elemRec = elemRt.kind === "named" ? index.records.get(elemRt.name) : undefined;
                if (elemRec && elemRec.fields.length > 0) {
                    if (usage.writeRecordArrays.has(elemRec.name)) return;
                    usage.writeRecordArrays.add(elemRec.name);
                    usage.needsGetViews = true;
                    usage.needsAlloc = true;
                    let heapCount = 0;
                    let allHeapAreString = true;
                    for (const f of elemRec.fields) {
                        if (isHeapType(f.type, index)) {
                            heapCount++;
                            if (!isStringType(f.type, index)) {
                                allHeapAreString = false;
                            }
                        }
                        markTypeUsage(f.type, "write", index, usage, false, needsDVOnRead);
                    }
                    if (heapCount > 0) {
                        usage.needsRecScratch = true;
                        if (allHeapAreString) {
                            usage.needsWriteStringAt = true;
                            usage.needsFinishStringBatch = true;
                        }
                    }
                    return;
                }
            }
            usage.needsGetViews = true;
            if (dir === "write" || needsDVOnRead) usage.needsGetDV = true;
            if (dir === "write") usage.needsAlloc = true;
            markTypeUsage(rt.element, dir, index, usage, borrowBytes, needsDVOnRead);
            break;
        }
        case "option":
            usage.needsGetViews = true;
            if (dir === "write" || needsDVOnRead) usage.needsGetDV = true;
            if (dir === "write") usage.needsAlloc = true;
            markTypeUsage(rt.inner, dir, index, usage, borrowBytes, needsDVOnRead);
            break;
        case "result":
            usage.needsResultType = true;
            usage.needsGetViews = true;
            if (dir === "write" || needsDVOnRead) usage.needsGetDV = true;
            if (dir === "write") usage.needsAlloc = true;
            markTypeUsage(rt.ok, dir, index, usage, borrowBytes, needsDVOnRead);
            markTypeUsage(rt.err, dir, index, usage, borrowBytes, needsDVOnRead);
            break;
        case "tuple":
            if (rt.elements.length > 0) {
                usage.needsGetViews = true;
                if (dir === "write" || needsDVOnRead) usage.needsGetDV = true;
            }
            if (dir === "write") usage.needsAlloc = true;
            for (const el of rt.elements) {
                markTypeUsage(el, dir, index, usage, borrowBytes, needsDVOnRead);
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
                if (isStringType(rt.element, index)) {
                    direct.needsWriteStringArray = true;
                    return;
                }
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
    useCachedDV = false,
    useExtBytes = false,
): string {
    const rt = resolveRuntimeType(type, index);
    const dvBind = useCachedDV ? `const __dv = __cachedDV;` : `const __dv = __getDV();`;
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
                case "Bytes": {
                    const fallback = borrowBytes ? "__borrowBytes" : "__readBytes";
                    if (useExtBytes) {
                        if (VALID_JS_IDENT.test(rawExpr)) {
                            return `(${rawExpr} < 0 ? __getExtBytes(${rawExpr}) : ${fallback}(${rawExpr}))`;
                        }
                        return `((__bp: number): Uint8Array => __bp < 0 ? __getExtBytes(__bp) : ${fallback}(__bp))(${rawExpr})`;
                    }
                    return `${fallback}(${rawExpr})`;
                }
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
                    + `${dvBind} `
                    + `const __len = __dv.getInt32(__arrPtr, true); `
                    + `const __out: ${typeToTs(rt, index)} = []; `
                    + `for (let __i = 0; __i < __len; __i++) { `
                    + `__out.push(__dv.getFloat64(__arrPtr + 4 + __i * 8, true)); `
                    + `} return __out; })(${rawExpr})`;
            }
            if (elemKind === "i64") {
                return `((__arrPtr: number): ${typeToTs(rt, index)} => { `
                    + `${dvBind} `
                    + `const __len = __dv.getInt32(__arrPtr, true); `
                    + `const __out: ${typeToTs(rt, index)} = []; `
                    + `for (let __i = 0; __i < __len; __i++) { `
                    + `__out.push(__dv.getBigInt64(__arrPtr + 4 + __i * 8, true)); `
                    + `} return __out; })(${rawExpr})`;
            }
            const elemDecode = emitDecodeWasmValue("__elem", rt.element, index, borrowBytes, useCachedDV, useExtBytes);
            return `((__arrPtr: number): ${typeToTs(rt, index)} => { `
                + `${dvBind} `
                + `const __len = __dv.getInt32(__arrPtr, true); `
                + `const __out: ${typeToTs(rt, index)} = []; `
                + `for (let __i = 0; __i < __len; __i++) { `
                + `const __elem = __dv.getInt32(__arrPtr + 4 + __i * 4, true); `
                + `__out.push(${elemDecode}); `
                + `} return __out; })(${rawExpr})`;
        }
        case "option": {
            const innerLoad = emitLoadSlot("__dv", "__optPtr", 8, rt.inner, index, borrowBytes, useCachedDV, useExtBytes);
            return `((__optPtr: number): ${typeToTs(rt, index)} => { `
                + `${dvBind} `
                + `if (__dv.getInt32(__optPtr, true) === 0) return null; `
                + `return ${innerLoad}; })(${rawExpr})`;
        }
        case "result": {
            const okLoad = emitLoadSlot("__dv", "__resPtr", 8, rt.ok, index, borrowBytes, useCachedDV, useExtBytes);
            const errLoad = emitLoadSlot("__dv", "__resPtr", 8, rt.err, index, borrowBytes, useCachedDV, useExtBytes);
            return `((__resPtr: number): ${typeToTs(rt, index)} => { `
                + `${dvBind} `
                + `if (__dv.getInt32(__resPtr, true) === 0) { return { ok: true, value: ${okLoad} }; } `
                + `return { ok: false, error: ${errLoad} }; })(${rawExpr})`;
        }
        case "tuple": {
            if (rt.elements.length === 0) {
                return `((__tupPtr: number): [] => { void __tupPtr; return []; })(${rawExpr})`;
            }
            const loads = rt.elements.map((el, i) => emitLoadSlot("__dv", "__tupPtr", i * 8, el, index, borrowBytes, useCachedDV, useExtBytes));
            return `((__tupPtr: number): ${typeToTs(rt, index)} => { `
                + `${dvBind} `
                + `return [${loads.join(", ")}]; })(${rawExpr})`;
        }
        default:
            return rawExpr;
    }
}

/**
 * Emit return statements for decoding a top-level WASM function result.
 * In standalone mode (`standalone === true`), syncs cached views at most once
 * and emits direct inline decoding for `Option`, `Result`, and `Tuple` without
 * IIFE closures or redundant `__getDV()` / `__syncViews()` calls.
 */
function emitReturnDecodeStatements(
    callExpr: string,
    retType: TypeExpr,
    index: ModuleTypeIndex,
    indent: string,
    standalone: boolean,
    viewsAlreadySynced = false,
): string[] {
    if (!isHeapType(retType, index)) {
        return [`${indent}return ${emitDecodeWasmValue(callExpr, retType, index, false, standalone)};`];
    }
    const lines: string[] = [];
    lines.push(`${indent}const __raw = ${callExpr};`);
    if (standalone && !viewsAlreadySynced && returnNeedsViewSync(retType, index)) {
        lines.push(`${indent}if (__cachedBuf.byteLength === 0) __syncViews();`);
    }
    const dvExpr = standalone ? "__cachedDV" : "__dv";
    const rt = resolveRuntimeType(retType, index);
    switch (rt.kind) {
        case "option": {
            if (!standalone) lines.push(`${indent}const __dv = __getDV();`);
            const innerLoad = emitLoadSlot(dvExpr, "__raw", 8, rt.inner, index, false, standalone);
            lines.push(`${indent}if (${dvExpr}.getInt32(__raw, true) === 0) return null;`);
            lines.push(`${indent}return ${innerLoad};`);
            return lines;
        }
        case "result": {
            if (!standalone) lines.push(`${indent}const __dv = __getDV();`);
            const okLoad = emitLoadSlot(dvExpr, "__raw", 8, rt.ok, index, false, standalone);
            const errLoad = emitLoadSlot(dvExpr, "__raw", 8, rt.err, index, false, standalone);
            lines.push(`${indent}if (${dvExpr}.getInt32(__raw, true) === 0) {`);
            lines.push(`${indent}    return { ok: true, value: ${okLoad} };`);
            lines.push(`${indent}}`);
            lines.push(`${indent}return { ok: false, error: ${errLoad} };`);
            return lines;
        }
        case "tuple": {
            if (rt.elements.length === 0) {
                lines.push(`${indent}void __raw;`);
                lines.push(`${indent}return [];`);
                return lines;
            }
            if (!standalone) lines.push(`${indent}const __dv = __getDV();`);
            const loads = rt.elements.map((el, i) => emitLoadSlot(dvExpr, "__raw", i * 8, el, index, false, standalone));
            lines.push(`${indent}return [${loads.join(", ")}];`);
            return lines;
        }
        default:
            lines.push(`${indent}return ${emitDecodeWasmValue("__raw", retType, index, false, standalone)};`);
            return lines;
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
    useCachedDV = false,
    useExtBytes = false,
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
    return emitDecodeWasmValue(rawLoad, type, index, borrowBytes, useCachedDV, useExtBytes);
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
            if (isStringType(rt.element, index)) {
                return `__writeStringArray(${valExpr})`;
            }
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

function emitRecordReader(
    rec: RecordDef,
    index: ModuleTypeIndex,
    internMode: "standalone" | "runtime",
): string[] {
    const lines: string[] = [];
    const standalone = internMode === "standalone";
    lines.push(`    function __readRecord_${rec.name}(ptr: number): ${rec.name} {`);
    if (rec.fields.length === 0) {
        lines.push(`        void ptr;`);
        lines.push(`        return {};`);
    } else {
        if (!standalone) {
            lines.push(`        if (__cachedBuf.byteLength === 0) __syncViews();`);
        }
        lines.push(`        const dv = __cachedDV;`);
        lines.push(`        return {`);
        for (let i = 0; i < rec.fields.length; i++) {
            const f = rec.fields[i]!;
            const load = emitLoadSlot("dv", "ptr", i * 8, f.type, index, false, standalone);
            lines.push(`            ${formatPropKey(f.name)}: ${load},`);
        }
        lines.push(`        };`);
    }
    lines.push(`    }`);
    return lines;
}

function emitRecordWriter(
    rec: RecordDef,
    index: ModuleTypeIndex,
    internMode: "standalone" | "runtime",
): string[] {
    const lines: string[] = [];
    const allocFn = internMode === "runtime" ? "__allocFast" : "__alloc";
    lines.push(`    function __writeRecord_${rec.name}(val: ${rec.name}): number {`);
    if (rec.fields.length === 0) {
        lines.push(`        void val;`);
        lines.push(`        return ${allocFn}(0);`);
    } else {
        // Encode all field values (allocating any nested heap children) BEFORE
        // allocating/writing into the parent record so memory.grow cannot detach __cachedDV.
        for (let i = 0; i < rec.fields.length; i++) {
            const f = rec.fields[i]!;
            const access = formatPropAccess("val", f.name);
            lines.push(`        const __f${i} = ${emitEncodeWasmValue(access, f.type, index)};`);
        }
        lines.push(`        const ptr = ${allocFn}(${rec.fields.length * 8});`);
        lines.push(`        if (__cachedBuf.byteLength === 0) __syncViews();`);
        for (let i = 0; i < rec.fields.length; i++) {
            const f = rec.fields[i]!;
            lines.push(`        ${emitStoreSlot("__cachedDV", "ptr", i * 8, `__f${i}`, f.type, index)};`);
        }
        lines.push(`        return ptr;`);
    }
    lines.push(`    }`);
    return lines;
}

function emitRecordArrayWriter(
    rec: RecordDef,
    index: ModuleTypeIndex,
    internMode: "standalone" | "runtime",
): string[] {
    const lines: string[] = [];
    const allocFn = internMode === "runtime" ? "__allocFast" : "__alloc";
    const syncViewsStmt = `if (__cachedBuf.byteLength === 0) __syncViews();`;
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
        lines.push(`        const base = ${allocFn}(arrAligned + n * ${recSize});`);
        lines.push(`        ${syncViewsStmt}`);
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
        const allHeapAreString = heapFields.every((hf) => hf.isStr);

        lines.push(`        if (n === 0) {`);
        lines.push(`            const base = ${allocFn}(12);`);
        lines.push(`            ${syncViewsStmt}`);
        lines.push(`            __cachedDV.setInt32(base, ${ARRAY_MAGIC}, true);`);
        lines.push(`            __cachedDV.setInt32(base + 4, 0, true);`);
        lines.push(`            const ptr = base + 8;`);
        lines.push(`            __cachedDV.setInt32(ptr, 0, true);`);
        lines.push(`            return ptr;`);
        lines.push(`        }`);

        if (allHeapAreString) {
            // Pass 1 (pure JS, 0 WASM calls, 0 JS allocations): check lengths <= 1024 and sum total chars
            lines.push(`        let strSum = 0;`);
            lines.push(`        let anyBig = false;`);
            lines.push(`        for (let i = 0; i < n; i++) {`);
            lines.push(`            const el = items[i] as ${rec.name};`);
            const lenVars: string[] = [];
            for (const hf of heapFields) {
                const f = rec.fields[hf.fieldIdx]!;
                const access = formatPropAccess("el", f.name);
                const lv = `__l${hf.heapIdx}`;
                lenVars.push(lv);
                lines.push(`            const ${lv} = ${access}.length;`);
            }
            lines.push(`            if (${lenVars.map((lv) => `${lv} > 1024`).join(" || ")}) {`);
            lines.push(`                anyBig = true;`);
            lines.push(`                break;`);
            lines.push(`            }`);
            lines.push(`            strSum += ${lenVars.join(" + ")};`);
            lines.push(`        }`);
            lines.push(`        if (!anyBig) {`);
            lines.push(`            const arrAligned = (12 + n * 4 + 7) & ~7;`);
            lines.push(`            const strTotalMax = (n * ${heapCount * 11} + strSum * 3) & ~7;`);
            lines.push(`            const slabTotal = arrAligned + n * ${recSize} + strTotalMax;`);
            lines.push(`            const base = ${allocFn}(slabTotal);`);
            lines.push(`            ${syncViewsStmt}`);
            lines.push(`            const dv = __cachedDV;`);
            lines.push(`            dv.setInt32(base, ${ARRAY_MAGIC}, true);`);
            lines.push(`            dv.setInt32(base + 4, n, true);`);
            lines.push(`            const ptr = base + 8;`);
            lines.push(`            dv.setInt32(ptr, n, true);`);
            lines.push(`            const recBase = base + arrAligned;`);
            lines.push(`            let strOff = recBase + n * ${recSize};`);
            for (const hf of heapFields) {
                lines.push(`            let __ls${hf.heapIdx}: string | undefined;`);
                lines.push(`            let __lp${hf.heapIdx} = 0;`);
            }
            lines.push(`            for (let i = 0; i < n; i++) {`);
            lines.push(`                const el = items[i] as ${rec.name};`);
            lines.push(`                const recPtr = recBase + i * ${recSize};`);
            lines.push(`                dv.setInt32(ptr + 4 + i * 4, recPtr, true);`);
            let nextStrIdx = 0;
            for (let i = 0; i < rec.fields.length; i++) {
                const f = rec.fields[i]!;
                const access = formatPropAccess("el", f.name);
                if (isHeapType(f.type, index)) {
                    const k = nextStrIdx++;
                    const slotAddr = i === 0 ? "recPtr" : `recPtr + ${i * 8}`;
                    lines.push(`                const __sv${k} = ${access};`);
                    lines.push(`                if (__sv${k} === __ls${k}) {`);
                    lines.push(`                    dv.setInt32(${slotAddr}, __lp${k}, true);`);
                    lines.push(`                } else {`);
                    lines.push(`                    __ls${k} = __sv${k};`);
                    lines.push(`                    __lp${k} = strOff;`);
                    lines.push(`                    dv.setInt32(${slotAddr}, strOff, true);`);
                    lines.push(`                    strOff = __writeStringAt(__sv${k}, strOff, __sv${k}.length);`);
                    lines.push(`                }`);
                } else {
                    const encoded = emitEncodeWasmValue(access, f.type, index);
                    lines.push(`                ${emitStoreSlot("dv", "recPtr", i * 8, encoded, f.type, index)};`);
                }
            }
            lines.push(`            }`);
            lines.push(`            if (!__autoResetHeap || (slabTotal > 4096 && slabTotal - (strOff - base) > 4096)) {`);
            lines.push(`                __finishStringBatch(base, slabTotal, strOff);`);
            lines.push(`            }`);
            lines.push(`            return ptr;`);
            lines.push(`        }`);
        }

        // Reusable scratch-stack path (used for mixed/non-String heap fields and >1024-char fallback)
        const heapArrLen = heapCount === 1 ? `n` : `n * ${heapCount}`;
        lines.push(`        const scratchBase = __acquireRecScratch(${heapArrLen});`);
        lines.push(`        try {`);
        for (const hf of heapFields) {
            if (hf.isStr) {
                lines.push(`            let __fls${hf.heapIdx}: string | undefined;`);
                lines.push(`            let __flp${hf.heapIdx} = 0;`);
            }
        }
        lines.push(`            for (let i = 0; i < n; i++) {`);
        lines.push(`                const el = items[i] as ${rec.name};`);
        const baseIdxExpr = heapCount === 1 ? `scratchBase + i` : `scratchBase + i * ${heapCount}`;
        for (const hf of heapFields) {
            const f = rec.fields[hf.fieldIdx]!;
            const access = formatPropAccess("el", f.name);
            const slotIdxExpr = hf.heapIdx === 0 ? baseIdxExpr : `${baseIdxExpr} + ${hf.heapIdx}`;
            if (hf.isStr) {
                const sv = `__sv${hf.heapIdx}`;
                lines.push(`                const ${sv} = ${access};`);
                lines.push(`                if (${sv} === __fls${hf.heapIdx}) {`);
                lines.push(`                    __recScratch[${slotIdxExpr}] = __flp${hf.heapIdx};`);
                lines.push(`                } else {`);
                lines.push(`                    const __sp${hf.heapIdx} = __writeString(${sv});`);
                lines.push(`                    __fls${hf.heapIdx} = ${sv};`);
                lines.push(`                    __flp${hf.heapIdx} = __sp${hf.heapIdx};`);
                lines.push(`                    __recScratch[${slotIdxExpr}] = __sp${hf.heapIdx};`);
                lines.push(`                }`);
            } else {
                const encoded = emitEncodeWasmValue(access, f.type, index);
                lines.push(`                const __hp${hf.heapIdx} = ${encoded};`);
                lines.push(`                __recScratch[${slotIdxExpr}] = __hp${hf.heapIdx};`);
            }
        }
        lines.push(`            }`);
        lines.push(`            const arrAligned = (12 + n * 4 + 7) & ~7;`);
        lines.push(`            const base = ${allocFn}(arrAligned + n * ${recSize});`);
        lines.push(`            ${syncViewsStmt}`);
        lines.push(`            const dv = __cachedDV;`);
        lines.push(`            const scratch = __recScratch;`);
        lines.push(`            dv.setInt32(base, ${ARRAY_MAGIC}, true);`);
        lines.push(`            dv.setInt32(base + 4, n, true);`);
        lines.push(`            const ptr = base + 8;`);
        lines.push(`            dv.setInt32(ptr, n, true);`);
        lines.push(`            const recBase = base + arrAligned;`);
        lines.push(`            for (let i = 0; i < n; i++) {`);
        if (scalarFields.length > 0) {
            lines.push(`                const el = items[i] as ${rec.name};`);
        }
        lines.push(`                const recPtr = recBase + i * ${recSize};`);
        lines.push(`                dv.setInt32(ptr + 4 + i * 4, recPtr, true);`);
        let nextHeapIdx = 0;
        for (let i = 0; i < rec.fields.length; i++) {
            const f = rec.fields[i]!;
            if (isHeapType(f.type, index)) {
                const slotIdxExpr = nextHeapIdx === 0 ? baseIdxExpr : `${baseIdxExpr} + ${nextHeapIdx}`;
                lines.push(`                dv.setInt32(${i === 0 ? "recPtr" : `recPtr + ${i * 8}`}, scratch[${slotIdxExpr}] as number, true);`);
                nextHeapIdx++;
            } else {
                const access = formatPropAccess("el", f.name);
                const encoded = emitEncodeWasmValue(access, f.type, index);
                lines.push(`                ${emitStoreSlot("dv", "recPtr", i * 8, encoded, f.type, index)};`);
            }
        }
        lines.push(`            }`);
        lines.push(`            return ptr;`);
        lines.push(`        } finally {`);
        lines.push(`            __recScratchTop = scratchBase;`);
        lines.push(`        }`);
    }

    lines.push(`    }`);
    return lines;
}

function emitEnumReader(
    en: EnumDef,
    index: ModuleTypeIndex,
    internMode: "standalone" | "runtime",
): string[] {
    const lines: string[] = [];
    const standalone = internMode === "standalone";
    lines.push(`    function __readEnum_${en.name}(ptr: number): ${en.name} {`);
    if (!standalone) {
        lines.push(`        if (__cachedBuf.byteLength === 0) __syncViews();`);
    }
    lines.push(`        const dv = __cachedDV;`);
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
                const load = emitLoadSlot("dv", "ptr", 8 + i * 8, f.type, index, false, standalone);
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

function emitEnumWriter(
    en: EnumDef,
    index: ModuleTypeIndex,
    internMode: "standalone" | "runtime",
): string[] {
    const lines: string[] = [];
    const allocFn = internMode === "runtime" ? "__allocFast" : "__alloc";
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
        lines.push(`                const ptr = ${allocFn}(${8 + v.fields.length * 8});`);
        lines.push(`                if (__cachedBuf.byteLength === 0) __syncViews();`);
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
    const allocFn = internMode === "runtime" ? "__allocFast" : "__alloc";
    const syncViewsStmt = `if (__cachedBuf.byteLength === 0) __syncViews();`;

    if (usage.needsReadString) {
        lines.push(`    const __textDecoder = new TextDecoder();`);
        if (!isWorkers && internMode === "standalone") {
            lines.push(`    const __hasUtf8Slice = __cachedNodeBuf !== null && typeof __cachedNodeBuf.utf8Slice === "function";`);
        }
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
        lines.push(`    function __decodeStringSlow(start: number, end: number, len: number): string {`);
        lines.push(
            isWorkers
                ? `        if (len > 32 && len <= 64 && end <= __cachedU8.length) {`
                : `        if (__cachedNodeBuf === null && len > 32 && len <= 64 && end <= __cachedU8.length) {`,
        );
        lines.push(`            let s = "";`);
        lines.push(`            let i = start;`);
        lines.push(`            const end16 = start + (len & ~15);`);
        lines.push(`            let ok = true;`);
        lines.push(`            for (; i < end16; i += 16) {`);
        lines.push(`                const chunk = __readAscii16(i);`);
        lines.push(`                if (chunk === null) {`);
        lines.push(`                    ok = false;`);
        lines.push(`                    break;`);
        lines.push(`                }`);
        lines.push(`                s += chunk;`);
        lines.push(`            }`);
        lines.push(`            if (ok) {`);
        lines.push(`                if (i === end) return s;`);
        lines.push(`                const tail = __readAsciiSmall(i, end - i);`);
        lines.push(`                if (tail !== null) return s + tail;`);
        lines.push(`            }`);
        lines.push(`        }`);
        if (!isWorkers) {
            lines.push(`        if (__hasUtf8Slice) {`);
            lines.push(`            return ((__cachedNodeBuf as __NodeBuf).utf8Slice as (s: number, e: number) => string)(start, end);`);
            lines.push(`        }`);
            lines.push(`        if (__cachedNodeBuf !== null) {`);
            lines.push(`            return __cachedNodeBuf.toString("utf8", start, end);`);
            lines.push(`        }`);
        }
        lines.push(`        return __textDecoder.decode(__cachedU8.subarray(start, end));`);
        lines.push(`    }`);
        lines.push(``);
        lines.push(`    function __decodeString(ptr: number): string {`);
        if (internMode === "runtime") {
            lines.push(`        if (__cachedBuf.byteLength === 0) __syncViews();`);
        }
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
        lines.push(`            }`);
        lines.push(`        }`);
        lines.push(`        return __decodeStringSlow(start, end, len);`);
        lines.push(`    }`);
        lines.push(``);
        lines.push(`    function __readLiteralString(ptr: number): string {`);
        lines.push(`        if (__heapStartExact || !__heapResetPending) {`);
        lines.push(`            const cached = __litCache.get(ptr);`);
        lines.push(`            if (cached !== undefined) return cached;`);
        lines.push(`            const s = __decodeString(ptr);`);
        lines.push(`            __litCache.set(ptr, s);`);
        lines.push(`            return s;`);
        lines.push(`        }`);
        lines.push(`        __litCache.clear();`);
        lines.push(`        __verifyNextReset = true;`);
        lines.push(`        return __decodeString(ptr);`);
        lines.push(`    }`);
        lines.push(``);
        lines.push(`    function __readString(ptr: number): string {`);
        lines.push(`        if ((ptr >>> 0) < __heapStart) {`);
        lines.push(`            return __readLiteralString(ptr);`);
        lines.push(`        }`);
        lines.push(`        return __decodeString(ptr);`);
        lines.push(`    }`);
    }

    const hasAnyStrWriter = usage.needsWriteString || usage.needsWriteStringAt || usage.needsWriteScratchStr1;
    if (hasAnyStrWriter) {
        if (lines.length > 0) lines.push(``);
        lines.push(`    const __textEncoder = new TextEncoder();`);
        if (!isWorkers) {
            lines.push(`    const __asciiWriteLimit = __nodeBufCtor !== null ? 12 : 32;`);
            if (internMode === "standalone") {
                lines.push(`    const __hasUtf8Write = __cachedNodeBuf !== null && typeof __cachedNodeBuf.utf8Write === "function";`);
            }
        }
    }

    const emitNodeUtf8WriteExpr = (strExpr: string, offExpr: string, maxExpr: string): string[] => {
        if (isWorkers) {
            return [`            const written = __textEncoder.encodeInto(${strExpr}, __cachedU8.subarray(${offExpr}, ${offExpr} + ${maxExpr})).written ?? 0;`];
        }
        return [
            `            const written = __hasUtf8Write`,
            `                ? ((__cachedNodeBuf as __NodeBuf).utf8Write as (s: string, o: number, l: number) => number)(${strExpr}, ${offExpr}, ${maxExpr})`,
            `                : (__cachedNodeBuf !== null`,
            `                    ? __cachedNodeBuf.write(${strExpr}, ${offExpr}, ${maxExpr}, "utf8")`,
            `                    : (__textEncoder.encodeInto(${strExpr}, __cachedU8.subarray(${offExpr}, ${offExpr} + ${maxExpr})).written ?? 0));`,
        ];
    };

    if (usage.needsWriteString) {
        lines.push(``);
        lines.push(`    function __writeStringLarge(str: string): number {`);
        if (!isWorkers) {
            lines.push(`        if (__nodeBufCtor !== null && typeof __nodeBufCtor.byteLength === "function") {`);
            lines.push(`            const byteLen = __nodeBufCtor.byteLength(str, "utf8");`);
            lines.push(`            const ptr = ${allocFn}(4 + byteLen);`);
            lines.push(`            ${syncViewsStmt}`);
            lines.push(...emitNodeUtf8WriteExpr("str", "ptr + 4", "byteLen"));
            lines.push(`            __cachedDV.setInt32(ptr, written, true);`);
            lines.push(`            return ptr;`);
            lines.push(`        }`);
        }
        lines.push(`        const bytes = __textEncoder.encode(str);`);
        lines.push(`        const ptr = ${allocFn}(4 + bytes.length);`);
        lines.push(`        ${syncViewsStmt}`);
        lines.push(`        __cachedDV.setInt32(ptr, bytes.length, true);`);
        lines.push(`        __cachedU8.set(bytes, ptr + 4);`);
        lines.push(`        return ptr;`);
        lines.push(`    }`);
        lines.push(``);
        lines.push(`    function __writeString(str: string): number {`);
        lines.push(`        const slen = str.length;`);
        lines.push(`        if (slen <= ${isWorkers ? "32" : "__asciiWriteLimit"}) {`);
        lines.push(`            const ptr = ${allocFn}(4 + slen);`);
        lines.push(`            ${syncViewsStmt}`);
        lines.push(`            const u8 = __cachedU8;`);
        lines.push(`            const off = ptr + 4;`);
        lines.push(`            let hi = 0;`);
        lines.push(`            for (let i = 0; i < slen; i++) {`);
        lines.push(`                const c = str.charCodeAt(i);`);
        lines.push(`                hi |= c;`);
        lines.push(`                u8[off + i] = c;`);
        lines.push(`            }`);
        lines.push(`            if (hi < 128) {`);
        lines.push(`                __cachedDV.setInt32(ptr, slen, true);`);
        lines.push(`                return ptr;`);
        lines.push(`            }`);
        lines.push(`            if (__setHeapPtr && __getHeapPtr && __getHeapPtr() === ptr + ((11 + slen) & ~7)) {`);
        lines.push(`                __setHeapPtr(ptr);`);
        lines.push(`            }`);
        lines.push(`        }`);
        lines.push(`        if (slen <= 8192) {`);
        lines.push(`            const maxLen = slen * 3;`);
        lines.push(`            const ptr = ${allocFn}(4 + maxLen);`);
        lines.push(`            ${syncViewsStmt}`);
        lines.push(...emitNodeUtf8WriteExpr("str", "ptr + 4", "maxLen"));
        lines.push(`            __cachedDV.setInt32(ptr, written, true);`);
        lines.push(`            if ((!__autoResetHeap || maxLen - written > 4096) && __setHeapPtr && __getHeapPtr && __getHeapPtr() === ptr + ((11 + maxLen) & ~7)) {`);
        lines.push(`                __setHeapPtr(ptr + ((11 + written) & ~7));`);
        lines.push(`            }`);
        lines.push(`            return ptr;`);
        lines.push(`        }`);
        lines.push(`        return __writeStringLarge(str);`);
        lines.push(`    }`);
    }

    if (internMode === "runtime" && usage.needsAllocStringBatch) {
        lines.push(``);
        lines.push(`    function __allocStringBatch(total: number): number {`);
        lines.push(`        const base = ${allocFn}(total);`);
        lines.push(`        ${syncViewsStmt}`);
        lines.push(`        return base;`);
        lines.push(`    }`);
    }

    if (usage.needsWriteStringAt) {
        lines.push(``);
        lines.push(`    function __writeStringAt(str: string, ptr: number, slen: number): number {`);
        lines.push(
            isWorkers
                ? `        if (slen <= 32) {`
                : `        if (slen <= __asciiWriteLimit) {`,
        );
        lines.push(`            const u8 = __cachedU8;`);
        lines.push(`            const off = ptr + 4;`);
        lines.push(`            let hi = 0;`);
        lines.push(`            for (let i = 0; i < slen; i++) {`);
        lines.push(`                const c = str.charCodeAt(i);`);
        lines.push(`                hi |= c;`);
        lines.push(`                u8[off + i] = c;`);
        lines.push(`            }`);
        lines.push(`            if (hi < 128) {`);
        lines.push(`                __cachedDV.setInt32(ptr, slen, true);`);
        lines.push(`                return ptr + ((11 + slen) & ~7);`);
        lines.push(`            }`);
        lines.push(`        }`);
        lines.push(`        const maxLen = slen * 3;`);
        for (const l of emitNodeUtf8WriteExpr("str", "ptr + 4", "maxLen")) {
            lines.push(l.slice(4));
        }
        lines.push(`        __cachedDV.setInt32(ptr, written, true);`);
        lines.push(`        return ptr + ((11 + written) & ~7);`);
        lines.push(`    }`);
    }

    if (usage.needsWriteScratchStr1) {
        lines.push(``);
        lines.push(`    function __writeScratchStr1(str: string, slen: number): void {`);
        lines.push(
            isWorkers
                ? `        if (slen <= 32) {`
                : `        if (slen <= __asciiWriteLimit) {`,
        );
        lines.push(`            const u8 = __cachedU8;`);
        lines.push(`            const off = __heapStart + 4;`);
        lines.push(`            let hi = 0;`);
        lines.push(`            for (let i = 0; i < slen; i++) {`);
        lines.push(`                const c = str.charCodeAt(i);`);
        lines.push(`                hi |= c;`);
        lines.push(`                u8[off + i] = c;`);
        lines.push(`            }`);
        lines.push(`            if (hi < 128) {`);
        lines.push(`                __cachedDV.setInt32(__heapStart, slen, true);`);
        lines.push(`                return;`);
        lines.push(`            }`);
        lines.push(`        }`);
        lines.push(`        const maxLen = slen * 3;`);
        for (const l of emitNodeUtf8WriteExpr("str", "__heapStart + 4", "maxLen")) {
            lines.push(l.slice(4));
        }
        lines.push(`        __cachedDV.setInt32(__heapStart, written, true);`);
        lines.push(`    }`);
    }

    if (internMode === "runtime" && usage.needsTryScratchBytes1) {
        lines.push(``);
        lines.push(`    function __tryScratchBytes1(bytes: Uint8Array): number {`);
        lines.push(`        if (__cachedBuf.byteLength === 0) __syncViews();`);
        lines.push(`        const len = bytes.byteLength;`);
        lines.push(`        if (4 + len <= __scratchLimit) {`);
        lines.push(`            __cachedDV.setInt32(__heapStart, len, true);`);
        lines.push(`            if (len > 0) __cachedU8.set(bytes, __heapStart + 4);`);
        lines.push(`            return __heapStart;`);
        lines.push(`        }`);
        lines.push(`        return -1;`);
        lines.push(`    }`);
    }

    if (internMode === "runtime" && usage.needsTryScratchStr1) {
        lines.push(``);
        lines.push(`    function __tryScratchStr1(str: string): number {`);
        lines.push(`        if (__cachedBuf.byteLength === 0) __syncViews();`);
        lines.push(`        const slen = str.length;`);
        lines.push(`        if (slen <= 1024 && 4 + slen * 3 <= __scratchLimit) {`);
        lines.push(`            __writeScratchStr1(str, slen);`);
        lines.push(`            return __heapStart;`);
        lines.push(`        }`);
        lines.push(`        return -1;`);
        lines.push(`    }`);
    }

    if (internMode === "runtime" && usage.needsScratchMulti) {
        lines.push(``);
        lines.push(`    function __beginScratch(maxBytes: number): number {`);
        lines.push(`        if (__cachedBuf.byteLength === 0) __syncViews();`);
        lines.push(`        return maxBytes <= __scratchLimit ? __heapStart : -1;`);
        lines.push(`    }`);
    }

    if (internMode === "runtime" && usage.needsWriteBytesAt) {
        lines.push(``);
        lines.push(`    function __writeBytesAt(bytes: Uint8Array, ptr: number): number {`);
        lines.push(`        const len = bytes.byteLength;`);
        lines.push(`        __cachedDV.setInt32(ptr, len, true);`);
        lines.push(`        if (len > 0) __cachedU8.set(bytes, ptr + 4);`);
        lines.push(`        return ptr + ((11 + len) & ~7);`);
        lines.push(`    }`);
    }

    if (usage.needsFinishStringBatch) {
        lines.push(``);
        lines.push(`    function __finishStringBatch(base: number, total: number, end: number): void {`);
        lines.push(`        if ((!__autoResetHeap || total - (end - base) > 4096) && __setHeapPtr && __getHeapPtr && __getHeapPtr() === base + total) {`);
        lines.push(`            __setHeapPtr(end);`);
        lines.push(`        }`);
        lines.push(`    }`);
    }

    if (usage.needsWriteStringBatchSlow) {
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
        lines.push(`            const base = ${allocFn}(total);`);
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
        lines.push(`            if (!__autoResetHeap || (total > 4096 && total - (off - base) > 4096)) {`);
        lines.push(`                __finishStringBatch(base, total, off);`);
        lines.push(`            }`);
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

    if (usage.needsWriteStringArray) {
        lines.push(``);
        lines.push(`    function __writeStringArray(items: Array<string>): number {`);
        lines.push(`        const n = items.length;`);
        lines.push(`        if (n === 0) {`);
        lines.push(`            const base = ${allocFn}(12);`);
        lines.push(`            ${syncViewsStmt}`);
        lines.push(`            __cachedDV.setInt32(base, ${ARRAY_MAGIC}, true);`);
        lines.push(`            __cachedDV.setInt32(base + 4, 0, true);`);
        lines.push(`            const ptr = base + 8;`);
        lines.push(`            __cachedDV.setInt32(ptr, 0, true);`);
        lines.push(`            return ptr;`);
        lines.push(`        }`);
        lines.push(`        let strMax = 0;`);
        lines.push(`        let hasBig = false;`);
        lines.push(`        for (let i = 0; i < n; i++) {`);
        lines.push(`            const slen = (items[i] as string).length;`);
        lines.push(`            if (slen > 1024) {`);
        lines.push(`                hasBig = true;`);
        lines.push(`            } else {`);
        lines.push(`                strMax += (11 + slen * 3) & ~7;`);
        lines.push(`            }`);
        lines.push(`        }`);
        lines.push(`        const arrAligned = (12 + n * 4 + 7) & ~7;`);
        lines.push(`        const slabTotal = arrAligned + strMax;`);
        lines.push(`        const base = ${allocFn}(slabTotal);`);
        lines.push(`        ${syncViewsStmt}`);
        lines.push(`        const dv = __cachedDV;`);
        lines.push(`        dv.setInt32(base, ${ARRAY_MAGIC}, true);`);
        lines.push(`        dv.setInt32(base + 4, n, true);`);
        lines.push(`        const ptr = base + 8;`);
        lines.push(`        dv.setInt32(ptr, n, true);`);
        lines.push(`        let off = base + arrAligned;`);
        lines.push(`        if (!hasBig) {`);
        lines.push(`            for (let i = 0; i < n; i++) {`);
        lines.push(`                const s = items[i] as string;`);
        lines.push(`                dv.setInt32(ptr + 4 + i * 4, off, true);`);
        lines.push(`                off = __writeStringAt(s, off, s.length);`);
        lines.push(`            }`);
        lines.push(`            if (!__autoResetHeap || (slabTotal > 4096 && slabTotal - (off - base) > 4096)) {`);
        lines.push(`                __finishStringBatch(base, slabTotal, off);`);
        lines.push(`            }`);
        lines.push(`            return ptr;`);
        lines.push(`        }`);
        lines.push(`        for (let i = 0; i < n; i++) {`);
        lines.push(`            const s = items[i] as string;`);
        lines.push(`            const slen = s.length;`);
        lines.push(`            if (slen <= 1024) {`);
        lines.push(`                dv.setInt32(ptr + 4 + i * 4, off, true);`);
        lines.push(`                off = __writeStringAt(s, off, slen);`);
        lines.push(`            }`);
        lines.push(`        }`);
        lines.push(`        if (!__autoResetHeap || (slabTotal > 4096 && slabTotal - (off - base) > 4096)) {`);
        lines.push(`            __finishStringBatch(base, slabTotal, off);`);
        lines.push(`        }`);
        lines.push(`        for (let i = 0; i < n; i++) {`);
        lines.push(`            const s = items[i] as string;`);
        lines.push(`            if (s.length > 1024) {`);
        lines.push(`                const bigPtr = __writeString(s);`);
        lines.push(`                __cachedDV.setInt32(ptr + 4 + i * 4, bigPtr, true);`);
        lines.push(`            }`);
        lines.push(`        }`);
        lines.push(`        return ptr;`);
        lines.push(`    }`);
    }

    if (usage.needsRecScratch) {
        if (lines.length > 0) lines.push(``);
        lines.push(`    let __recScratch = new Int32Array(256);`);
        lines.push(`    let __recScratchTop = 0;`);
        lines.push(``);
        lines.push(`    function __acquireRecScratch(count: number): number {`);
        lines.push(`        const start = __recScratchTop;`);
        lines.push(`        const needed = start + count;`);
        lines.push(`        if (needed > __recScratch.length) {`);
        lines.push(`            let newCap = __recScratch.length;`);
        lines.push(`            while (newCap < needed) newCap *= 2;`);
        lines.push(`            const next = new Int32Array(newCap);`);
        lines.push(`            next.set(__recScratch.subarray(0, start));`);
        lines.push(`            __recScratch = next;`);
        lines.push(`        }`);
        lines.push(`        __recScratchTop = needed;`);
        lines.push(`        return start;`);
        lines.push(`    }`);
    }

    if (usage.needsReadBytes) {
        const hasNodeBuf = needsNodeBuf(usage, isWorkers);
        if (lines.length > 0) lines.push(``);
        lines.push(`    let __bytesSlab: ArrayBuffer | null = null;`);
        lines.push(`    let __bytesSlabOff = 0;`);
        if (!isWorkers && hasNodeBuf && internMode === "standalone") {
            lines.push(`    const __hasNodeCopy = __cachedNodeBuf !== null && typeof __cachedNodeBuf.copy === "function";`);
        }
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
        if (internMode === "runtime") {
            lines.push(`        if (__cachedBuf.byteLength === 0) __syncViews();`);
            if (usage.needsExtRead) {
                lines.push(`        if (ptr < 0) return __extState.refs[(-ptr) - 1] as Uint8Array;`);
            }
        } else if (usage.needsExtRead) {
            lines.push(`        if (ptr < 0) return __extRefs[(-ptr) - 1] as Uint8Array;`);
        }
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
            lines.push(`            if (__hasNodeCopy) {`);
            lines.push(`                ((__cachedNodeBuf as __NodeBuf).copy as (target: Uint8Array, targetStart?: number, sourceStart?: number, sourceEnd?: number) => number)(out, 0, start, start + len);`);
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
        lines.push(`        const len = __cachedDV.getInt32(ptr, true);`);
        lines.push(`        return len <= 0 ? new Uint8Array(0) : __cachedU8.subarray(ptr + 4, ptr + 4 + len);`);
        lines.push(`    }`);
    }

    if (usage.needsWriteBytes) {
        if (lines.length > 0) lines.push(``);
        lines.push(`    function __writeBytes(bytes: Uint8Array): number {`);
        lines.push(`        const len = bytes.byteLength;`);
        lines.push(`        const ptr = ${allocFn}(4 + len);`);
        lines.push(`        ${syncViewsStmt}`);
        lines.push(`        __cachedDV.setInt32(ptr, len, true);`);
        lines.push(`        if (len > 0) __cachedU8.set(bytes, ptr + 4);`);
        lines.push(`        return ptr;`);
        lines.push(`    }`);
    }

    if (internMode === "standalone" && usage.needsPushExtBytes) {
        if (lines.length > 0) lines.push(``);
        lines.push(`    function __pushExtBytes(bytes: Uint8Array): number {`);
        lines.push(`        if (__extLensPtr >= 0 && __extTop < 64) {`);
        lines.push(`            if (__cachedBuf.byteLength === 0) __syncViews();`);
        lines.push(`            const __s = __extTop++;`);
        lines.push(`            __extRefs[__s] = bytes;`);
        lines.push(`            __cachedDV.setInt32(__extLensPtr + (__s << 2), bytes.byteLength, true);`);
        lines.push(`            return -(__s + 1);`);
        lines.push(`        }`);
        lines.push(`        return __writeBytes(bytes);`);
        lines.push(`    }`);
    }

    for (const rec of records) {
        if (usage.readRecords.has(rec.name)) {
            lines.push(``);
            lines.push(...emitRecordReader(rec, index, internMode));
        }
        if (usage.writeRecords.has(rec.name)) {
            lines.push(``);
            lines.push(...emitRecordWriter(rec, index, internMode));
        }
        if (usage.writeRecordArrays.has(rec.name)) {
            lines.push(``);
            lines.push(...emitRecordArrayWriter(rec, index, internMode));
        }
    }

    for (const en of enums) {
        if (usage.readEnums.has(en.name)) {
            lines.push(``);
            lines.push(...emitEnumReader(en, index, internMode));
        }
        if (usage.writeEnums.has(en.name)) {
            lines.push(``);
            lines.push(...emitEnumWriter(en, index, internMode));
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
    const hasNodeBuf = needsNodeBuf(unionUsage, isWorkers);
    const hasAnyStrWriter = unionUsage.needsWriteString
        || unionUsage.needsWriteStringAt
        || unionUsage.needsWriteScratchStr1;
    const hasHostScratch = unionUsage.needsHostScratchLifecycle;
    const needsHeapStart = unionUsage.needsReadString || hasHostScratch;
    const hasExtState = unionUsage.needsPushExtBytes
        || unionUsage.needsGetExtBytes
        || unionUsage.needsExtMark
        || unionUsage.needsExtRelease
        || unionUsage.needsExtRead;
    const needsMem = unionUsage.needsGetViews || unionUsage.needsAlloc || hasExtState;

    if (hasExtState) {
        lines.push(`interface __ExtState {`);
        lines.push(`    refs: (Uint8Array | null)[];`);
        lines.push(`    top: number;`);
        lines.push(`    lensPtr: number;`);
        lines.push(`}`);
        lines.push(`const __extStates = new WeakMap<WebAssembly.Memory, __ExtState>();`);
        lines.push(``);
    }

    lines.push(`function __createBridgeRuntime(`);
    lines.push(`    getInstance: (() => WebAssembly.Instance) | null,`);
    lines.push(`    __autoResetHeap = false,`);
    lines.push(`    __eagerBind = false,`);
    lines.push(`) {`);
    lines.push(`    let __cachedInst: WebAssembly.Instance | null = null;`);
    if (needsMem) {
        lines.push(`    let __cachedMem: WebAssembly.Memory | null = null;`);
    }
    if (hasExtState) {
        lines.push(`    let __extState: __ExtState = { refs: new Array<Uint8Array | null>(64), top: 0, lensPtr: -1 };`);
    }
    lines.push(`    let __rawHeapReset: (() => void) | null = null;`);
    lines.push(`    let __doAutoReset = false;`);
    lines.push(`    let __heapReset: () => void = () => {};`);
    if (needsHeapStart) {
        lines.push(`    let __getHeapStart: (() => number) | null = null;`);
        lines.push(`    let __heapStart = 0;`);
    }
    if (unionUsage.needsReadString) {
        lines.push(`    const __litCache = new Map<number, string>();`);
        lines.push(`    let __heapStartExact = false;`);
        lines.push(`    let __heapResetPending = false;`);
        lines.push(`    let __verifyNextReset = false;`);
    }
    if (hasHostScratch) {
        lines.push(`    let __scratchReady = false;`);
        lines.push(`    let __baseScratchLimit = 0;`);
        lines.push(`    let __scratchLimit = 0;`);
        lines.push(`    let __inCall = 0;`);
    }
    if (unionUsage.needsAlloc || unionUsage.needsReadString) {
        lines.push(`    let __getHeapPtr: (() => number) | null = null;`);
    }
    if (unionUsage.needsAlloc) {
        lines.push(`    let __setHeapPtr: ((v: number) => void) | null = null;`);
        lines.push(`    let __wasmAlloc: ((size: number) => number) | null = null;`);
        lines.push(`    let __allocFast: (size: number) => number = __allocFallback;`);
    }

    if (unionUsage.needsGetViews) {
        lines.push(`    let __cachedBuf: ${isWorkers ? "ArrayBuffer" : "ArrayBufferLike"} = new ArrayBuffer(0);`);
        lines.push(`    let __cachedDV = new DataView(__cachedBuf);`);
        if (needsU8) {
            lines.push(`    let __cachedU8 = new Uint8Array(__cachedBuf);`);
        }
        if (hasNodeBuf) {
            lines.push(...emitNodeBufferDecls(null));
            if (unionUsage.needsReadString) {
                lines.push(`    let __hasUtf8Slice = false;`);
            }
            if (hasAnyStrWriter) {
                lines.push(`    let __hasUtf8Write = false;`);
            }
            if (unionUsage.needsReadBytes) {
                lines.push(`    let __hasNodeCopy = false;`);
            }
        }
    }

    if (unionUsage.needsReadString) {
        lines.push(``);
        lines.push(`    function __afterHeapReset(): void {`);
        lines.push(`        if (__verifyNextReset && __getHeapPtr) {`);
        lines.push(`            const __h = __getHeapPtr();`);
        lines.push(`            if (__h < __heapStart) {`);
        lines.push(`                __heapStart = __h;`);
        lines.push(`                __litCache.clear();`);
        lines.push(`            }`);
        lines.push(`            __heapStartExact = true;`);
        lines.push(`            __verifyNextReset = false;`);
        lines.push(`            __heapResetPending = false;`);
        lines.push(`        } else {`);
        lines.push(`            __heapResetPending = true;`);
        lines.push(`        }`);
        lines.push(`    }`);
    }

    lines.push(``);
    lines.push(`    function __syncInstance(inst: WebAssembly.Instance): void {`);
    lines.push(`        __cachedInst = inst;`);
    lines.push(`        const exports = inst.exports as Record<string, unknown>;`);
    if (needsMem) {
        lines.push(`        __cachedMem = (exports.memory as WebAssembly.Memory | undefined) ?? null;`);
    }
    if (hasExtState) {
        lines.push(`        if (__cachedMem !== null) {`);
        lines.push(`            let __ext = __extStates.get(__cachedMem);`);
        lines.push(`            if (__ext === undefined) {`);
        lines.push(`                __ext = {`);
        lines.push(`                    refs: new Array<Uint8Array | null>(64),`);
        lines.push(`                    top: 0,`);
        lines.push(`                    lensPtr: typeof exports.__get_ext_lens_ptr === "function"`);
        lines.push(`                        ? (exports.__get_ext_lens_ptr as () => number)()`);
        lines.push(`                        : -1,`);
        lines.push(`                };`);
        lines.push(`                __extStates.set(__cachedMem, __ext);`);
        lines.push(`            }`);
        lines.push(`            __extState = __ext;`);
        lines.push(`        }`);
    }
    if (needsHeapStart) {
        lines.push(`        __getHeapStart = typeof exports.__get_heap_start === "function"`);
        lines.push(`            ? (exports.__get_heap_start as () => number)`);
        lines.push(`            : null;`);
    }
    if (unionUsage.needsAlloc || unionUsage.needsReadString) {
        lines.push(`        __getHeapPtr = typeof exports.__get_heap_ptr === "function"`);
        lines.push(`            ? (exports.__get_heap_ptr as () => number)`);
        lines.push(`            : null;`);
    }
    if (unionUsage.needsAlloc) {
        lines.push(`        __setHeapPtr = typeof exports.__set_heap_ptr === "function"`);
        lines.push(`            ? (exports.__set_heap_ptr as (v: number) => void)`);
        lines.push(`            : null;`);
    }
    if (unionUsage.needsReadString) {
        lines.push(`        __litCache.clear();`);
        lines.push(`        __heapStart = __getHeapStart ? __getHeapStart() : (__getHeapPtr ? __getHeapPtr() : 0);`);
        lines.push(`        __heapStartExact = __getHeapStart !== null || __heapStart === 0;`);
        lines.push(`        __heapResetPending = false;`);
        lines.push(`        __verifyNextReset = false;`);
    } else if (hasHostScratch) {
        lines.push(`        __heapStart = __getHeapStart ? __getHeapStart() : 0;`);
    }
    if (hasHostScratch) {
        lines.push(`        __scratchReady = __autoResetHeap && __getHeapStart !== null && __heapStart > 0;`);
    }
    lines.push(`        __rawHeapReset = typeof exports.__heap_reset === "function"`);
    lines.push(`            ? (exports.__heap_reset as () => void)`);
    lines.push(`            : null;`);
    lines.push(`        __doAutoReset = __autoResetHeap && __rawHeapReset !== null;`);
    if (unionUsage.needsReadString) {
        lines.push(`        __heapReset = __rawHeapReset !== null`);
        lines.push(`            ? (__heapStartExact ? __rawHeapReset : () => {`);
        lines.push(`                (__rawHeapReset as () => void)();`);
        lines.push(`                if (!__heapStartExact) __afterHeapReset();`);
        lines.push(`            })`);
        lines.push(`            : () => {};`);
    } else {
        lines.push(`        __heapReset = __rawHeapReset ?? (() => {});`);
    }
    if (unionUsage.needsAlloc) {
        lines.push(`        __wasmAlloc = typeof exports.__alloc === "function"`);
        lines.push(`            ? (exports.__alloc as (size: number) => number)`);
        lines.push(`            : null;`);
        if (unionUsage.needsReadString) {
            lines.push(`        __allocFast = __wasmAlloc !== null && __heapStartExact`);
            lines.push(`            ? __wasmAlloc`);
            lines.push(`            : (size: number): number => {`);
            lines.push(`                const ptr = __wasmAlloc ? __wasmAlloc(size) : __allocFallback(size);`);
            lines.push(`                if (!__heapStartExact && ptr < __heapStart) {`);
            lines.push(`                    __heapStart = ptr;`);
            lines.push(`                    __litCache.clear();`);
            lines.push(`                }`);
            lines.push(`                return ptr;`);
            lines.push(`            };`);
        } else {
            lines.push(`        __allocFast = __wasmAlloc ?? __allocFallback;`);
        }
    }
    if (unionUsage.needsGetViews) {
        lines.push(`        if (__cachedMem === null) {`);
        lines.push(`            throw new Error("WASM instance exports no memory");`);
        lines.push(`        }`);
        lines.push(`        const buf = __cachedMem.buffer;`);
        lines.push(`        __cachedBuf = buf;`);
        lines.push(`        __cachedDV = new DataView(buf);`);
        if (needsU8) {
            lines.push(`        __cachedU8 = new Uint8Array(buf);`);
        }
        if (hasNodeBuf) {
            lines.push(`        __cachedNodeBuf = __nodeBufCtor ? __nodeBufCtor.from(buf) : null;`);
            if (unionUsage.needsReadString) {
                lines.push(`        __hasUtf8Slice = __cachedNodeBuf !== null && typeof __cachedNodeBuf.utf8Slice === "function";`);
            }
            if (hasAnyStrWriter) {
                lines.push(`        __hasUtf8Write = __cachedNodeBuf !== null && typeof __cachedNodeBuf.utf8Write === "function";`);
            }
            if (unionUsage.needsReadBytes) {
                lines.push(`        __hasNodeCopy = __cachedNodeBuf !== null && typeof __cachedNodeBuf.copy === "function";`);
            }
        }
        if (hasHostScratch) {
            lines.push(`        __baseScratchLimit = __scratchReady ? (__cachedU8.byteLength - __heapStart) : 0;`);
            lines.push(`        __scratchLimit = __inCall === 0 ? __baseScratchLimit : 0;`);
        }
    }
    lines.push(`    }`);

    if (unionUsage.needsEnsureInstance) {
        lines.push(``);
        lines.push(`    function __ensureInstance(): void {`);
        lines.push(`        if (getInstance === null) {`);
        if (unionUsage.needsGetViews) {
            lines.push(`            if (__cachedBuf.byteLength === 0) __syncViews();`);
        } else {
            lines.push(`            if (__cachedInst === null) {`);
            lines.push(`                throw new Error("WASM instance not yet initialized");`);
            lines.push(`            }`);
        }
        lines.push(`            return;`);
        lines.push(`        }`);
        lines.push(`        const inst = getInstance();`);
        lines.push(`        if (__cachedInst !== inst) {`);
        lines.push(`            __syncInstance(inst);`);
        if (unionUsage.needsGetViews) {
            lines.push(`        } else if (__cachedBuf.byteLength === 0) {`);
            lines.push(`            __syncViews();`);
        }
        lines.push(`        }`);
        lines.push(`    }`);
    }

    if (unionUsage.needsCheckViews) {
        lines.push(``);
        lines.push(`    function __checkViews(): void {`);
        lines.push(`        if (__cachedBuf.byteLength === 0) __syncViews();`);
        lines.push(`    }`);
    }

    if (unionUsage.needsGetViews) {
        lines.push(``);
        lines.push(`    function __syncViews(): void {`);
        lines.push(`        if (__cachedInst === null) {`);
        lines.push(`            if (getInstance === null) {`);
        lines.push(`                throw new Error("WASM instance not yet initialized");`);
        lines.push(`            }`);
        lines.push(`            __syncInstance(getInstance());`);
        lines.push(`            return;`);
        lines.push(`        }`);
        lines.push(`        if (__cachedBuf.byteLength === 0) {`);
        lines.push(`            if (__cachedMem === null) {`);
        lines.push(`                throw new Error("WASM instance exports no memory");`);
        lines.push(`            }`);
        lines.push(`            const buf = __cachedMem.buffer;`);
        lines.push(`            __cachedBuf = buf;`);
        lines.push(`            __cachedDV = new DataView(buf);`);
        if (needsU8) {
            lines.push(`            __cachedU8 = new Uint8Array(buf);`);
        }
        if (hasNodeBuf) {
            lines.push(`            __cachedNodeBuf = __nodeBufCtor ? __nodeBufCtor.from(buf) : null;`);
            if (unionUsage.needsReadString) {
                lines.push(`            __hasUtf8Slice = __cachedNodeBuf !== null && typeof __cachedNodeBuf.utf8Slice === "function";`);
            }
            if (hasAnyStrWriter) {
                lines.push(`            __hasUtf8Write = __cachedNodeBuf !== null && typeof __cachedNodeBuf.utf8Write === "function";`);
            }
            if (unionUsage.needsReadBytes) {
                lines.push(`            __hasNodeCopy = __cachedNodeBuf !== null && typeof __cachedNodeBuf.copy === "function";`);
            }
        }
        if (hasHostScratch) {
            lines.push(`            __baseScratchLimit = __scratchReady ? (__cachedU8.byteLength - __heapStart) : 0;`);
            lines.push(`            __scratchLimit = __inCall === 0 ? __baseScratchLimit : 0;`);
        }
        lines.push(`        }`);
        lines.push(`    }`);
        if (unionUsage.needsGetDV) {
            lines.push(``);
            lines.push(`    function __getDV(): DataView {`);
            lines.push(`        if (__cachedBuf.byteLength === 0) __syncViews();`);
            lines.push(`        return __cachedDV;`);
            lines.push(`    }`);
        }
    }

    if (unionUsage.needsAlloc) {
        lines.push(``);
        lines.push(`    function __allocFallback(size: number): number {`);
        lines.push(`        if (__cachedInst === null) {`);
        lines.push(`            if (getInstance === null) {`);
        lines.push(`                throw new Error("WASM instance not yet initialized");`);
        lines.push(`            }`);
        lines.push(`            __syncInstance(getInstance());`);
        lines.push(`            if (__allocFast !== __allocFallback) {`);
        lines.push(`                return __allocFast(size);`);
        lines.push(`            }`);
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
        lines.push(``);
        lines.push(`    function __alloc(size: number): number {`);
        lines.push(`        return __allocFast(size);`);
        lines.push(`    }`);
    }

    lines.push(``);
    lines.push(`    function __resetHeap(): void {`);
    lines.push(`        if (__rawHeapReset) {`);
    lines.push(`            __rawHeapReset();`);
    if (unionUsage.needsReadString) {
        lines.push(`            if (!__heapStartExact && __getHeapPtr) {`);
        lines.push(`                const __h = __getHeapPtr();`);
        lines.push(`                if (__h < __heapStart) {`);
        lines.push(`                    __heapStart = __h;`);
        lines.push(`                    __litCache.clear();`);
        lines.push(`                }`);
        lines.push(`                __heapStartExact = true;`);
        lines.push(`                __verifyNextReset = false;`);
        lines.push(`                __heapResetPending = false;`);
        lines.push(`            }`);
    }
    lines.push(`        }`);
    lines.push(`    }`);

    if (hasHostScratch) {
        lines.push(``);
        lines.push(`    function __enterAllocCall(): void {`);
        lines.push(`        __inCall++;`);
        lines.push(`        __scratchLimit = 0;`);
        lines.push(`    }`);
        lines.push(``);
        lines.push(`    function __exitAllocCall(): void {`);
        lines.push(`        if (--__inCall === 0) {`);
        lines.push(`            if (__doAutoReset) __heapReset();`);
        lines.push(`            __scratchLimit = __baseScratchLimit;`);
        lines.push(`        }`);
        lines.push(`    }`);
    }

    lines.push(...emitStringAndTypeHelpers(unionUsage, records, enums, index, isWorkers, "runtime"));

    if (unionUsage.needsPushExtBytes) {
        lines.push(``);
        lines.push(`    function __pushExtBytes(bytes: Uint8Array): number {`);
        lines.push(`        const __s = __extState.top;`);
        lines.push(`        if (__extState.lensPtr >= 0 && __s < 64) {`);
        lines.push(`            if (__cachedBuf.byteLength === 0) __syncViews();`);
        lines.push(`            __extState.top = __s + 1;`);
        lines.push(`            __extState.refs[__s] = bytes;`);
        lines.push(`            __cachedDV.setInt32(__extState.lensPtr + (__s << 2), bytes.byteLength, true);`);
        lines.push(`            return -(__s + 1);`);
        lines.push(`        }`);
        lines.push(`        return __writeBytes(bytes);`);
        lines.push(`    }`);
    }
    if (unionUsage.needsGetExtBytes) {
        lines.push(``);
        lines.push(`    function __getExtBytes(ptr: number): Uint8Array {`);
        lines.push(`        return __extState.refs[(-ptr) - 1] as Uint8Array;`);
        lines.push(`    }`);
    }
    if (unionUsage.needsExtMark) {
        lines.push(``);
        lines.push(`    function __markExt(): number {`);
        lines.push(`        return __extState.top;`);
        lines.push(`    }`);
    }
    if (unionUsage.needsExtRelease) {
        lines.push(``);
        lines.push(`    function __releaseExt(mark: number): void {`);
        lines.push(`        const refs = __extState.refs;`);
        lines.push(`        let top = __extState.top;`);
        lines.push(`        while (top > mark) refs[--top] = null;`);
        lines.push(`        __extState.top = mark;`);
        lines.push(`    }`);
    }

    lines.push(``);
    lines.push(`    if (__eagerBind && getInstance !== null) {`);
    lines.push(`        __syncInstance(getInstance());`);
    lines.push(`    }`);

    const exportedHelpers = getRuntimeHelperNames(unionUsage, records, enums);
    const returnProps = exportedHelpers.map((name) =>
        name === "__alloc" ? `__alloc: __eagerBind ? __allocFast : __alloc` : name,
    );
    returnProps.push("__doAutoReset", "__heapReset", "__resetHeap", "__bindInstance: __syncInstance");
    lines.push(``);
    lines.push(`    const __rt = { ${returnProps.join(", ")} };`);
    lines.push(`    __rt.__bindInstance = (inst: WebAssembly.Instance): void => {`);
    lines.push(`        if (__cachedInst === inst) return;`);
    lines.push(`        __syncInstance(inst);`);
    lines.push(`        __rt.__doAutoReset = __doAutoReset;`);
    lines.push(`        __rt.__heapReset = __heapReset;`);
    if (unionUsage.needsAlloc) {
        lines.push(`        __rt.__alloc = __allocFast;`);
    }
    lines.push(`    };`);
    lines.push(`    return __rt;`);
    lines.push(`}`);
    lines.push(``);
    lines.push(`type __BridgeRuntime = ReturnType<typeof __createBridgeRuntime>;`);
    return lines;
}

function emitCreateHostImports(
    moduleName: string,
    hostImportsInterfaceName: string,
    groups: HostImportGroup[],
    hostDirectNames: string[],
    index: ModuleTypeIndex,
    borrowHostImportBytes: boolean,
    passThroughHostReturns: ReadonlySet<string>,
    useExtBytes: boolean,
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

    lines.push(`    return __createHostImportsWithRuntime(__createBridgeRuntime(getInstance), handlers, false);`);
    lines.push(`}`);
    lines.push(``);
    lines.push(`function __createHostImportsWithRuntime(`);
    lines.push(`    __rt: __BridgeRuntime,`);
    lines.push(`    handlers: ${hostImportsInterfaceName},`);
    lines.push(`    __preBound: boolean,`);
    lines.push(`): WebAssembly.Imports {`);
    lines.push(`    const { ${hostDirectNames.join(", ")} } = __rt;`);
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
            const entryNeedsRuntime = entry.fnType.params.some((p) => isHeapType(p, index))
                || (!!retType && !isVoid && isHeapType(retType, index));
            const entryNeedsCheckViews = borrowHostImportBytes
                && entry.fnType.params.some((p) => isBytesType(p, index));

            lines.push(`            ${formatPropKey(entry.importName)}(${wasmParams}): ${wasmRet} {`);
            if (entryNeedsRuntime) {
                if (entryNeedsCheckViews) {
                    lines.push(`                if (__preBound) {`);
                    lines.push(`                    __checkViews();`);
                    lines.push(`                } else {`);
                    lines.push(`                    __ensureInstance();`);
                    lines.push(`                }`);
                } else {
                    lines.push(`                if (!__preBound) {`);
                    lines.push(`                    __ensureInstance();`);
                    lines.push(`                }`);
                }
            }
            const decodedArgs: string[] = [];
            for (let i = 0; i < entry.fnType.params.length; i++) {
                const pType = entry.fnType.params[i]!;
                const pVar = `__p${i}`;
                lines.push(`                const ${pVar} = ${emitDecodeWasmValue(`arg${i}`, pType, index, borrowHostImportBytes, false, useExtBytes)};`);
                decodedArgs.push(pVar);
            }
            const callExpr = `${fnAccess}(${decodedArgs.join(", ")})`;
            if (isVoid) {
                lines.push(`                ${callExpr};`);
            } else {
                lines.push(`                const __res = ${callExpr};`);
                const importKey = `${group.moduleName}.${entry.importName}`;
                const encodedRet = isBytesType(retType, index) && passThroughHostReturns.has(importKey)
                    ? `__pushExtBytes(__res)`
                    : emitEncodeWasmValue("__res", retType, index);
                lines.push(`                return ${encodedRet};`);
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
    passThroughHostReturns: ReadonlySet<string>,
    useExtBytes: boolean,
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

    if (hostDirectNames.length === 0) {
        lines.push(`    const __Suspending = (WebAssembly as unknown as {`);
        lines.push(`        Suspending?: new (fn: (...args: never[]) => unknown) => WebAssembly.ImportValue;`);
        lines.push(`    }).Suspending;`);
        lines.push(`    if (typeof __Suspending !== "function") {`);
        lines.push(`        throw new Error("WebAssembly JSPI (WebAssembly.Suspending) is required for async host imports");`);
        lines.push(`    }`);
        lines.push(`    void getInstance;`);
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

    lines.push(`    return __createAsyncHostImportsWithRuntime(__createBridgeRuntime(getInstance), handlers, false);`);
    lines.push(`}`);
    lines.push(``);
    lines.push(`function __createAsyncHostImportsWithRuntime(`);
    lines.push(`    __rt: __BridgeRuntime,`);
    lines.push(`    handlers: ${asyncHostImportsName},`);
    lines.push(`    __preBound: boolean,`);
    lines.push(`): WebAssembly.Imports {`);
    lines.push(`    const __Suspending = (WebAssembly as unknown as {`);
    lines.push(`        Suspending?: new (fn: (...args: never[]) => unknown) => WebAssembly.ImportValue;`);
    lines.push(`    }).Suspending;`);
    lines.push(`    if (typeof __Suspending !== "function") {`);
    lines.push(`        throw new Error("WebAssembly JSPI (WebAssembly.Suspending) is required for async host imports");`);
    lines.push(`    }`);
    lines.push(`    const { ${hostDirectNames.join(", ")} } = __rt;`);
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
            const entryNeedsRuntime = entry.fnType.params.some((p) => isHeapType(p, index))
                || (!!retType && !isVoid && isHeapType(retType, index));

            lines.push(`            ${formatPropKey(entry.importName)}: new __Suspending(async (${wasmParams}): ${wasmRet} => {`);
            if (entryNeedsRuntime) {
                lines.push(`                if (!__preBound) {`);
                lines.push(`                    __ensureInstance();`);
                lines.push(`                }`);
            }
            const decodedArgs: string[] = [];
            for (let i = 0; i < entry.fnType.params.length; i++) {
                const pType = entry.fnType.params[i]!;
                const pVar = `__p${i}`;
                lines.push(`                const ${pVar} = ${emitDecodeWasmValue(`arg${i}`, pType, index, false, false, useExtBytes)};`);
                decodedArgs.push(pVar);
            }
            const callExpr = `${fnAccess}(${decodedArgs.join(", ")})`;
            if (isVoid) {
                lines.push(`                await ${callExpr};`);
            } else {
                lines.push(`                const __res = await ${callExpr};`);
                const importKey = `${group.moduleName}.${entry.importName}`;
                const encodedRet = isBytesType(retType, index) && passThroughHostReturns.has(importKey)
                    ? `__pushExtBytes(__res)`
                    : emitEncodeWasmValue("__res", retType, index);
                lines.push(`                return ${encodedRet};`);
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
    asyncBridgeDirectNames: string[],
    asyncBridgeNeedsAutoResetParam: boolean,
    hasRuntime: boolean,
    defaultAutoResetHeap: boolean,
    index: ModuleTypeIndex,
    passThroughExportParams: ReadonlyMap<string, Set<number>>,
    hasExtRelease: boolean,
): string[] {
    const lines: string[] = [];
    if (hasRuntime) {
        lines.push(`function __createAsyncBridgeWithRuntime(`);
        lines.push(`    __rt: __BridgeRuntime,`);
        lines.push(`    instance: WebAssembly.Instance,`);
        if (asyncBridgeNeedsAutoResetParam) {
            lines.push(`    __autoResetHeap: boolean,`);
        }
        lines.push(`): ${asyncBridgeInterfaceName} {`);
    } else {
        lines.push(`/**`);
        lines.push(` * Create an async JSPI-enabled typed bridge wrapping an already-instantiated`);
        lines.push(` * Edict WebAssembly.Instance using WebAssembly.promising.`);
        lines.push(` */`);
        lines.push(`export function createAsyncBridge(`);
        lines.push(`    instance: WebAssembly.Instance,`);
        lines.push(`    options?: BridgeOptions,`);
        lines.push(`): ${asyncBridgeInterfaceName} {`);
    }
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
        if (!hasRuntime) {
            lines.push(`    void options;`);
        }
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
        if (!hasRuntime) {
            lines.push(`    const __autoResetHeap = options?.autoResetHeap ?? ${defaultAutoResetHeap};`);
        }
        lines.push(`    let __inFlight = 0;`);
    }

    if (hasRuntime) {
        lines.push(`    __rt.__bindInstance(instance);`);
        const destructured = exportedFns.length > 0
            ? [...asyncBridgeDirectNames, "__doAutoReset", "__heapReset", "__resetHeap"].join(", ")
            : "__resetHeap";
        lines.push(`    const { ${destructured} } = __rt;`);
    } else {
        lines.push(`    const __rawHeapReset = typeof __exports.__heap_reset === "function"`);
        lines.push(`        ? (__exports.__heap_reset as () => void)`);
        lines.push(`        : null;`);
        if (exportedFns.length > 0) {
            lines.push(`    const __doAutoReset = __autoResetHeap && __rawHeapReset !== null;`);
            lines.push(`    const __heapReset: () => void = __rawHeapReset ?? (() => {});`);
        }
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
            passThroughExportParams.get(fn.name),
        );
        lines.push(...paramLines);
        if (isVoid) {
            lines.push(`                await ${fnVar}(${callArgs.join(", ")});`);
        } else {
            const callExpr = `await ${fnVar}(${callArgs.join(", ")})`;
            lines.push(...emitReturnDecodeStatements(callExpr, retType, index, "                ", false, false));
        }
        lines.push(`            } finally {`);
        lines.push(`                __inFlight--;`);
        if (hasExtRelease) {
            lines.push(`                if (__inFlight === 0) {`);
            lines.push(`                    __releaseExt(0);`);
            lines.push(`                    if (__doAutoReset) {`);
            lines.push(`                        __heapReset();`);
            lines.push(`                    }`);
            lines.push(`                }`);
        } else {
            lines.push(`                if (__inFlight === 0 && __doAutoReset) {`);
            lines.push(`                    __heapReset();`);
            lines.push(`                }`);
        }
        lines.push(`            }`);
        lines.push(`        },`);
    }
    lines.push(`        resetHeap(): void {`);
    if (hasRuntime) {
        lines.push(`            __resetHeap();`);
    } else {
        lines.push(`            if (__rawHeapReset) {`);
        lines.push(`                __rawHeapReset();`);
        lines.push(`            }`);
    }
    lines.push(`        },`);
    lines.push(`    };`);
    lines.push(`}`);

    if (hasRuntime) {
        lines.push(``);
        lines.push(`/**`);
        lines.push(` * Create an async JSPI-enabled typed bridge wrapping an already-instantiated`);
        lines.push(` * Edict WebAssembly.Instance using WebAssembly.promising.`);
        lines.push(` */`);
        lines.push(`export function createAsyncBridge(`);
        lines.push(`    instance: WebAssembly.Instance,`);
        lines.push(`    options?: BridgeOptions,`);
        lines.push(`): ${asyncBridgeInterfaceName} {`);
        lines.push(`    const __autoResetHeap = options?.autoResetHeap ?? ${defaultAutoResetHeap};`);
        lines.push(`    const __rt = __createBridgeRuntime(null, __autoResetHeap);`);
        lines.push(`    return __createAsyncBridgeWithRuntime(__rt, instance${asyncBridgeNeedsAutoResetParam ? ", __autoResetHeap" : ""});`);
        lines.push(`}`);
    }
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
    const asyncBridgeDirect = createEmptyHelperUsage();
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

    const mayAllocFns = analyzeHeapAllocatingFunctions(module, index);
    const passThrough = analyzePassThroughBytes(module, index);
    const hasAnyPassThroughBytes = passThrough.passThroughExportParams.size > 0
        || passThrough.passThroughHostReturns.size > 0;
    const scratchEligibleFns = new Set<string>();
    const extScopeFns = new Set<string>();
    const ptOnlyZeroAllocFns = new Set<string>();

    // Mark marshalling helpers needed by exported function signatures
    for (const fn of exportedFns) {
        const fnPtParams = passThrough.passThroughExportParams.get(fn.name);
        const hasPtParams = fnPtParams !== undefined && fnPtParams.size > 0;
        const fnNeedsExtScope = hasPtParams
            || passThrough.mayCallPassThroughHostReturn.has(fn.name);
        if (fnNeedsExtScope) {
            extScopeFns.add(fn.name);
            if (hasHostImports) {
                usage.needsExtMark = true;
                usage.needsExtRelease = true;
                bridgeDirect.needsExtMark = true;
                bridgeDirect.needsExtRelease = true;
            }
        }
        const fnIsVoid = isVoidReturn(fn, index);
        const fnRetType = fn.returnType ?? DEFAULT_INT_TYPE;
        if (
            hasPtParams
            && !mayAllocFns.has(fn.name)
            && !passThrough.mayCallPassThroughHostReturn.has(fn.name)
            && (fnIsVoid || !isHeapType(fnRetType, index))
            && fn.params.every((p, i) => !isHeapType(p.type ?? DEFAULT_INT_TYPE, index) || fnPtParams!.has(i))
        ) {
            ptOnlyZeroAllocFns.add(fn.name);
        }
        const scratchEligible = !hasPtParams && isScratchFastPathEligible(fn, index, mayAllocFns);
        const singleStrScratch = scratchEligible && isSingleStringScratchFn(fn, index);
        if (scratchEligible) {
            scratchEligibleFns.add(fn.name);
            if (hasHostImports) {
                const scratchKind = classifyScratchFn(fn, index);
                usage.needsGetViews = true;
                if (scratchKind === "single-bytes") {
                    usage.needsTryScratchBytes1 = true;
                    bridgeDirect.needsTryScratchBytes1 = true;
                } else if (scratchKind === "single-str") {
                    usage.needsTryScratchStr1 = true;
                    usage.needsWriteScratchStr1 = true;
                    bridgeDirect.needsTryScratchStr1 = true;
                } else {
                    usage.needsScratchMulti = true;
                    bridgeDirect.needsScratchMulti = true;
                    for (const p of fn.params) {
                        const pType = p.type ?? DEFAULT_INT_TYPE;
                        if (isStringType(pType, index)) {
                            usage.needsWriteStringAt = true;
                            bridgeDirect.needsWriteStringAt = true;
                        } else if (isBytesType(pType, index)) {
                            usage.needsWriteBytesAt = true;
                            bridgeDirect.needsWriteBytesAt = true;
                        }
                    }
                }
            }
        }
        const batchIndices = getBatchedStringParamIndices(fn, index);
        const batchSet = new Set(batchIndices);
        if (batchIndices.length >= 2) {
            usage.needsWriteStringAt = true;
            usage.needsFinishStringBatch = true;
            usage.needsWriteStringBatchSlow = true;
            usage.needsWriteString = true;
            usage.needsAlloc = true;
            usage.needsGetViews = true;
            if (hasHostImports) {
                usage.needsAllocStringBatch = true;
                bridgeDirect.needsAllocStringBatch = true;
                asyncBridgeDirect.needsAllocStringBatch = true;
            }
            bridgeDirect.needsWriteStringAt = true;
            bridgeDirect.needsFinishStringBatch = true;
            bridgeDirect.needsWriteStringBatchSlow = true;
            asyncBridgeDirect.needsWriteStringAt = true;
            asyncBridgeDirect.needsFinishStringBatch = true;
            asyncBridgeDirect.needsWriteStringBatchSlow = true;
        }
        for (let i = 0; i < fn.params.length; i++) {
            const pType = fn.params[i]!.type ?? DEFAULT_INT_TYPE;
            if (!hasHostImports && scratchEligible && isStringType(pType, index)) {
                if (singleStrScratch) {
                    usage.needsWriteScratchStr1 = true;
                } else {
                    usage.needsWriteStringAt = true;
                }
                usage.needsGetViews = true;
            }
            if (fnPtParams?.has(i)) {
                usage.needsPushExtBytes = true;
                usage.needsWriteBytes = true;
                usage.needsAlloc = true;
                usage.needsGetViews = true;
                bridgeDirect.needsPushExtBytes = true;
                asyncBridgeDirect.needsPushExtBytes = true;
            } else {
                markTypeUsage(pType, "write", index, usage, false, hasHostImports);
                if (!batchSet.has(i)) {
                    markDirectTypeUsage(pType, "write", index, bridgeDirect);
                    markDirectTypeUsage(pType, "write", index, asyncBridgeDirect);
                }
            }
        }
        const isVoid = isVoidReturn(fn, index);
        if (!isVoid) {
            const retType = fn.returnType ?? DEFAULT_INT_TYPE;
            markTypeUsage(retType, "read", index, usage, false, hasHostImports);
            markDirectTypeUsage(retType, "read", index, bridgeDirect);
            markDirectTypeUsage(retType, "read", index, asyncBridgeDirect);
        }
    }

    if (emitAsyncHost && hasAnyPassThroughBytes && exportedFns.length > 0) {
        usage.needsExtRelease = true;
        asyncBridgeDirect.needsExtRelease = true;
    }

    const hasHostScratch = hasHostImports && scratchEligibleFns.size > 0;
    if (hasHostScratch) {
        usage.needsHostScratchLifecycle = true;
        bridgeDirect.needsHostScratchLifecycle = true;
    }

    // Mark marshalling helpers needed by host import signatures (mirror direction:
    // host params come from WASM -> read, host returns go into WASM -> write).
    for (const group of hostImportGroups) {
        for (const entry of group.entries) {
            if (borrowHostImportBytes && entry.fnType.params.some((p) => isBytesType(p, index))) {
                syncHostDirect.needsCheckViews = true;
                hostUsage.needsCheckViews = true;
            }
            for (const pType of entry.fnType.params) {
                markResultTypesInTypeExpr(pType, hostUsage);
                markTypeUsage(pType, "read", index, hostUsage, borrowHostImportBytes);
                markDirectTypeUsage(pType, "read", index, syncHostDirect, borrowHostImportBytes);
                if (hasAnyPassThroughBytes && needsGetExtBytesForDecode(pType, index)) {
                    hostUsage.needsGetExtBytes = true;
                    syncHostDirect.needsGetExtBytes = true;
                    if (emitAsyncHost) {
                        asyncHostDirect.needsGetExtBytes = true;
                    }
                }
                if (emitAsyncHost) {
                    markTypeUsage(pType, "read", index, hostUsage, false);
                    markDirectTypeUsage(pType, "read", index, asyncHostDirect, false);
                }
            }
            const retType = entry.fnType.returnType as TypeExpr | undefined;
            if (retType && !isVoidType(retType, index)) {
                markResultTypesInTypeExpr(retType, hostUsage);
                const importKey = `${group.moduleName}.${entry.importName}`;
                if (isBytesType(retType, index) && passThrough.passThroughHostReturns.has(importKey)) {
                    hostUsage.needsPushExtBytes = true;
                    hostUsage.needsWriteBytes = true;
                    hostUsage.needsAlloc = true;
                    hostUsage.needsGetViews = true;
                    syncHostDirect.needsPushExtBytes = true;
                    if (emitAsyncHost) {
                        asyncHostDirect.needsPushExtBytes = true;
                    }
                } else {
                    markTypeUsage(retType, "write", index, hostUsage);
                    markDirectTypeUsage(retType, "write", index, syncHostDirect);
                    if (emitAsyncHost) {
                        markDirectTypeUsage(retType, "write", index, asyncHostDirect);
                    }
                }
            }
        }
    }

    if (hasAnyPassThroughBytes) {
        if (usage.needsReadBytes) usage.needsExtRead = true;
        if (hostUsage.needsReadBytes) hostUsage.needsExtRead = true;
    }

    const syncHostPreEnsure = getRuntimeHelperNames(syncHostDirect, records, enums);
    if (syncHostPreEnsure.length > 0) {
        syncHostDirect.needsEnsureInstance = true;
        hostUsage.needsEnsureInstance = true;
    }
    const asyncHostPreEnsure = getRuntimeHelperNames(asyncHostDirect, records, enums);
    if (emitAsyncHost && asyncHostPreEnsure.length > 0) {
        asyncHostDirect.needsEnsureInstance = true;
        hostUsage.needsEnsureInstance = true;
    }

    const unionUsage = mergeHelperUsage(usage, hostUsage);
    const hasRuntime = hasHostImports && hasAnyRuntimeHelper(unionUsage);
    const bridgeDirectNames = getRuntimeHelperNames(bridgeDirect, records, enums);
    const asyncBridgeDirectNames = getRuntimeHelperNames(asyncBridgeDirect, records, enums);
    const syncHostDirectNames = getRuntimeHelperNames(syncHostDirect, records, enums);
    const asyncHostDirectNames = getRuntimeHelperNames(asyncHostDirect, records, enums);
    const syncHostUsesRuntime = hasRuntime && syncHostDirectNames.length > 0;
    const asyncHostUsesRuntime = emitAsyncHost && hasRuntime && asyncHostDirectNames.length > 0;
    const bridgeNeedsAutoResetParam = bridgeDirect.needsFinishStringBatch;
    const asyncBridgeNeedsAutoResetParam = exportedFns.length > 0 && asyncBridgeDirect.needsFinishStringBatch;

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
    if (hasRuntime) {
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
            passThrough.passThroughHostReturns,
            hasAnyPassThroughBytes,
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
            passThrough.passThroughHostReturns,
            hasAnyPassThroughBytes,
        ));
        lines.push(``);
    }

    // --- createBridge ---
    const hasHeapExports = exportedFns.some((fn) =>
        !isScalarOnlyFunction(fn, index) || mayAllocFns.has(fn.name),
    );
    const hasScratchFastPath = !hasHostImports && scratchEligibleFns.size > 0;

    if (hasRuntime) {
        lines.push(`function __createBridgeWithRuntime(`);
        lines.push(`    __rt: __BridgeRuntime,`);
        lines.push(`    instance: WebAssembly.Instance,`);
        if (bridgeNeedsAutoResetParam) {
            lines.push(`    __autoResetHeap: boolean,`);
        }
        lines.push(`): ${bridgeInterfaceName} {`);
    } else {
        lines.push(`/**`);
        lines.push(` * Create a typed bridge wrapping an already-instantiated Edict WebAssembly.Instance.`);
        lines.push(` */`);
        lines.push(`export function createBridge(`);
        lines.push(`    instance: WebAssembly.Instance,`);
        lines.push(`    options?: BridgeOptions,`);
        lines.push(`): ${bridgeInterfaceName} {`);
    }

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
    if (!hasRuntime) {
        if (hasHeapExports) {
            lines.push(`    const __autoResetHeap = options?.autoResetHeap ?? ${defaultAutoResetHeap};`);
        } else {
            lines.push(`    void options;`);
        }
    }
    if (hasHostImports) {
        if (hasRuntime) {
            lines.push(`    __rt.__bindInstance(instance);`);
            const extraRuntimeProps = hasHostScratch
                ? ["__resetHeap"]
                : hasHeapExports
                    ? ["__doAutoReset", "__heapReset", "__resetHeap"]
                    : ["__resetHeap"];
            const destructured = [...bridgeDirectNames, ...extraRuntimeProps].join(", ");
            lines.push(`    const { ${destructured} } = __rt;`);
        } else {
            lines.push(`    const __rawHeapReset = typeof __exports.__heap_reset === "function"`);
            lines.push(`        ? (__exports.__heap_reset as () => void)`);
            lines.push(`        : null;`);
            if (hasHeapExports) {
                lines.push(`    const __doAutoReset = __autoResetHeap && __rawHeapReset !== null;`);
                lines.push(`    const __heapReset: () => void = __rawHeapReset ?? (() => {});`);
            }
        }
    } else {
        lines.push(`    const __rawHeapReset = typeof __exports.__heap_reset === "function"`);
        lines.push(`        ? (__exports.__heap_reset as () => void)`);
        lines.push(`        : null;`);
        if (usage.needsGetViews || usage.needsAlloc) {
            lines.push(`    const __memory = __exports.memory as WebAssembly.Memory;`);
        }

        if (usage.needsAlloc || usage.needsReadString) {
            lines.push(`    const __getHeapPtr = typeof __exports.__get_heap_ptr === "function"`);
            lines.push(`        ? (__exports.__get_heap_ptr as () => number)`);
            lines.push(`        : null;`);
        }

        if (usage.needsAlloc) {
            lines.push(`    const __setHeapPtr = typeof __exports.__set_heap_ptr === "function"`);
            lines.push(`        ? (__exports.__set_heap_ptr as (v: number) => void)`);
            lines.push(`        : null;`);
        }

        if (usage.needsReadString || hasScratchFastPath) {
            lines.push(`    const __getHeapStart = typeof __exports.__get_heap_start === "function"`);
            lines.push(`        ? (__exports.__get_heap_start as () => number)`);
            lines.push(`        : null;`);
            if (usage.needsReadString) {
                lines.push(`    const __litCache = new Map<number, string>();`);
                lines.push(`    let __heapStart = __getHeapStart ? __getHeapStart() : (__getHeapPtr ? __getHeapPtr() : 0);`);
                lines.push(`    let __heapStartExact = __getHeapStart !== null || __heapStart === 0;`);
                lines.push(`    let __heapResetPending = false;`);
                lines.push(`    let __verifyNextReset = false;`);
                lines.push(``);
                lines.push(`    function __afterHeapReset(): void {`);
                lines.push(`        if (__verifyNextReset && __getHeapPtr) {`);
                lines.push(`            const __h = __getHeapPtr();`);
                lines.push(`            if (__h < __heapStart) {`);
                lines.push(`                __heapStart = __h;`);
                lines.push(`                __litCache.clear();`);
                lines.push(`            }`);
                lines.push(`            __heapStartExact = true;`);
                lines.push(`            __verifyNextReset = false;`);
                lines.push(`            __heapResetPending = false;`);
                lines.push(`        } else {`);
                lines.push(`            __heapResetPending = true;`);
                lines.push(`        }`);
                lines.push(`    }`);
            } else {
                lines.push(`    const __heapStart = __getHeapStart ? __getHeapStart() : 0;`);
            }
            if (hasScratchFastPath) {
                lines.push(`    const __scratchReady = __autoResetHeap && __getHeapStart !== null && __heapStart > 0;`);
            }
        }

        if (hasHeapExports) {
            lines.push(`    const __doAutoReset = __autoResetHeap && __rawHeapReset !== null;`);
            if (usage.needsReadString) {
                lines.push(`    const __heapReset: () => void = __rawHeapReset !== null`);
                lines.push(`        ? (__heapStartExact ? __rawHeapReset : () => {`);
                lines.push(`            __rawHeapReset();`);
                lines.push(`            if (!__heapStartExact) __afterHeapReset();`);
                lines.push(`        })`);
                lines.push(`        : () => {};`);
            } else {
                lines.push(`    const __heapReset: () => void = __rawHeapReset ?? (() => {});`);
            }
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
            if (hasScratchFastPath) {
                lines.push(`    let __scratchLimit = __scratchReady ? (__cachedU8.byteLength - __heapStart) : 0;`);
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
            if (hasScratchFastPath) {
                lines.push(`            __scratchLimit = __scratchReady ? (__cachedU8.byteLength - __heapStart) : 0;`);
            }
            lines.push(`        }`);
            lines.push(`    }`);
            if (usage.needsGetDV) {
                lines.push(``);
                lines.push(`    function __getDV(): DataView {`);
                lines.push(`        if (__cachedBuf.byteLength === 0) __syncViews();`);
                lines.push(`        return __cachedDV;`);
                lines.push(`    }`);
            }
        }

        if (usage.needsAlloc) {
            lines.push(`    const __wasmAlloc = typeof __exports.__alloc === "function"`);
            lines.push(`        ? (__exports.__alloc as (size: number) => number)`);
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
            if (usage.needsReadString) {
                lines.push(`    const __alloc: (size: number) => number = __wasmAlloc !== null && __heapStartExact`);
                lines.push(`        ? __wasmAlloc`);
                lines.push(`        : (size: number): number => {`);
                lines.push(`            const ptr = __wasmAlloc ? __wasmAlloc(size) : __allocFallback(size);`);
                lines.push(`            if (!__heapStartExact && ptr < __heapStart) {`);
                lines.push(`                __heapStart = ptr;`);
                lines.push(`                __litCache.clear();`);
                lines.push(`            }`);
                lines.push(`            return ptr;`);
                lines.push(`        };`);
            } else {
                lines.push(`    const __alloc: (size: number) => number = __wasmAlloc ?? __allocFallback;`);
            }
        }

        if (usage.needsPushExtBytes) {
            lines.push(`    const __extRefs: (Uint8Array | null)[] = new Array(64);`);
            lines.push(`    let __extTop = 0;`);
            lines.push(`    const __extLensPtr = typeof __exports.__get_ext_lens_ptr === "function"`);
            lines.push(`        ? (__exports.__get_ext_lens_ptr as () => number)()`);
            lines.push(`        : -1;`);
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
        const scalarOnly = isScalarOnlyFunction(fn, index) && !mayAllocFns.has(fn.name);
        const fnNeedsExtScope = extScopeFns.has(fn.name);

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
        } else if (ptOnlyZeroAllocFns.has(fn.name)) {
            const fnPtParams = passThrough.passThroughExportParams.get(fn.name)!;
            if (hasHostImports) {
                lines.push(`            const __extMark = __markExt();`);
            } else {
                lines.push(`            const __extMark = __extTop;`);
            }
            lines.push(`            let __wroteHeap = false;`);
            lines.push(`            try {`);
            const callArgs: string[] = [];
            for (let i = 0; i < fn.params.length; i++) {
                const pType = fn.params[i]!.type ?? DEFAULT_INT_TYPE;
                const pName = paramNames[i]!;
                if (fnPtParams.has(i)) {
                    const hVar = `__h${i}`;
                    lines.push(`                const ${hVar} = __pushExtBytes(${pName});`);
                    if (hasHostScratch) {
                        lines.push(`                if (${hVar} >= 0 && !__wroteHeap) { __wroteHeap = true; __enterAllocCall(); }`);
                    } else {
                        lines.push(`                if (${hVar} >= 0) __wroteHeap = true;`);
                    }
                    callArgs.push(hVar);
                } else {
                    callArgs.push(emitEncodeWasmValue(pName, pType, index));
                }
            }
            const callExpr = `${fnVar}(${callArgs.join(", ")})`;
            if (isVoid) {
                lines.push(`                ${callExpr};`);
            } else {
                lines.push(`                return ${emitDecodeWasmValue(callExpr, retType, index)};`);
            }
            lines.push(`            } finally {`);
            if (hasHostImports) {
                lines.push(`                __releaseExt(__extMark);`);
            } else {
                lines.push(`                while (__extTop > __extMark) __extRefs[--__extTop] = null;`);
            }
            if (hasHostScratch) {
                lines.push(`                if (__wroteHeap) __exitAllocCall();`);
            } else {
                lines.push(`                if (__wroteHeap && __doAutoReset) __heapReset();`);
            }
            lines.push(`            }`);
        } else {
            if (scratchEligibleFns.has(fn.name)) {
                if (hasHostImports) {
                    lines.push(...emitHostScratchFastPath(fn, fnVar, paramNames, isVoid, retType, index, "            "));
                } else {
                    lines.push(...emitScratchFastPath(fn, fnVar, paramNames, isVoid, retType, index, "            "));
                }
            }
            if (fnNeedsExtScope) {
                if (hasHostImports) {
                    lines.push(`            const __extMark = __markExt();`);
                } else {
                    lines.push(`            const __extMark = __extTop;`);
                }
            }
            if (hasHostScratch) {
                lines.push(`            __enterAllocCall();`);
            }
            lines.push(`            try {`);
            const { lines: paramLines, callArgs } = emitExportedFnParamMarshalling(
                fn,
                paramNames,
                index,
                "                ",
                !hasHostImports,
                passThrough.passThroughExportParams.get(fn.name),
            );
            lines.push(...paramLines);
            if (isVoid) {
                lines.push(`                ${fnVar}(${callArgs.join(", ")});`);
            } else {
                const callExpr = `${fnVar}(${callArgs.join(", ")})`;
                lines.push(...emitReturnDecodeStatements(callExpr, retType, index, "                ", !hasHostImports, false));
            }
            lines.push(`            } finally {`);
            if (fnNeedsExtScope) {
                if (hasHostImports) {
                    lines.push(`                __releaseExt(__extMark);`);
                } else {
                    lines.push(`                while (__extTop > __extMark) __extRefs[--__extTop] = null;`);
                }
            }
            if (hasHostScratch) {
                lines.push(`                __exitAllocCall();`);
            } else {
                lines.push(`                if (__doAutoReset) __heapReset();`);
            }
            lines.push(`            }`);
        }
        lines.push(`        },`);
    }

    lines.push(`        resetHeap(): void {`);
    if (hasRuntime) {
        lines.push(`            __resetHeap();`);
    } else {
        lines.push(`            if (__rawHeapReset) {`);
        lines.push(`                __rawHeapReset();`);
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
    }
    lines.push(`        },`);
    lines.push(`    };`);
    lines.push(`}`);
    lines.push(``);

    if (hasRuntime) {
        lines.push(`/**`);
        lines.push(` * Create a typed bridge wrapping an already-instantiated Edict WebAssembly.Instance.`);
        lines.push(` */`);
        lines.push(`export function createBridge(`);
        lines.push(`    instance: WebAssembly.Instance,`);
        lines.push(`    options?: BridgeOptions,`);
        lines.push(`): ${bridgeInterfaceName} {`);
        lines.push(`    const __autoResetHeap = options?.autoResetHeap ?? ${defaultAutoResetHeap};`);
        lines.push(`    const __rt = __createBridgeRuntime(null, __autoResetHeap);`);
        lines.push(`    return __createBridgeWithRuntime(__rt, instance${bridgeNeedsAutoResetParam ? ", __autoResetHeap" : ""});`);
        lines.push(`}`);
        lines.push(``);
    }

    if (emitAsyncHost) {
        lines.push(...emitCreateAsyncBridge(
            module.name,
            asyncBridgeInterfaceName,
            exportedFns,
            asyncBridgeDirectNames,
            asyncBridgeNeedsAutoResetParam,
            hasRuntime,
            defaultAutoResetHeap,
            index,
            passThrough.passThroughExportParams,
            asyncBridgeDirect.needsExtRelease,
        ));
        lines.push(``);
    }

    const emitHostLoadBody = (
        mode: "sync" | "async" | "jspi",
        sourceExpr: string,
        isModuleOnly: boolean,
    ): string[] => {
        const body: string[] = [];
        const useSharedRuntime = mode === "jspi" ? asyncHostUsesRuntime : syncHostUsesRuntime;
        const instantiateLines = isModuleOnly
            ? (mode === "sync"
                ? [`    const instance = new WebAssembly.Instance(${sourceExpr}, __wasmImports);`]
                : [`    const instance = await WebAssembly.instantiate(${sourceExpr}, __wasmImports);`])
            : (mode === "sync"
                ? [
                    `    const mod = ${sourceExpr} instanceof WebAssembly.Module`,
                    `        ? ${sourceExpr}`,
                    `        : new WebAssembly.Module(${sourceExpr} as unknown as BufferSource);`,
                    `    const instance = new WebAssembly.Instance(mod, __wasmImports);`,
                ]
                : [
                    `    const instance = ${sourceExpr} instanceof WebAssembly.Module`,
                    `        ? await WebAssembly.instantiate(${sourceExpr}, __wasmImports)`,
                    `        : (await WebAssembly.instantiate(${sourceExpr} as unknown as BufferSource, __wasmImports)).instance;`,
                ]);

        if (useSharedRuntime) {
            body.push(`    const __autoResetHeap = options?.autoResetHeap ?? ${defaultAutoResetHeap};`);
            body.push(`    const __rt = __createBridgeRuntime(null, __autoResetHeap);`);
            const hostFactory = mode === "jspi"
                ? "__createAsyncHostImportsWithRuntime"
                : "__createHostImportsWithRuntime";
            body.push(`    const __wasmImports = ${hostFactory}(__rt, handlers, true);`);
            body.push(...instantiateLines);
            body.push(`    __rt.__bindInstance(instance);`);
            if (mode === "jspi") {
                body.push(`    return __createAsyncBridgeWithRuntime(__rt, instance${asyncBridgeNeedsAutoResetParam ? ", __autoResetHeap" : ""});`);
            } else {
                body.push(`    return __createBridgeWithRuntime(__rt, instance${bridgeNeedsAutoResetParam ? ", __autoResetHeap" : ""});`);
            }
        } else {
            const hostFactory = mode === "jspi" ? "createAsyncHostImports" : "createHostImports";
            body.push(`    const __wasmImports = ${hostFactory}(handlers, () => {`);
            body.push(`        throw new Error("WASM instance not yet initialized");`);
            body.push(`    });`);
            body.push(...instantiateLines);
            if (mode === "jspi") {
                body.push(`    return createAsyncBridge(instance, options);`);
            } else {
                body.push(`    return createBridge(instance, options);`);
            }
        }
        return body;
    };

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
            lines.push(...emitHostLoadBody("async", "wasmModule", true));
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
            lines.push(...emitHostLoadBody("sync", "wasmModule", true));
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
                lines.push(...emitHostLoadBody("jspi", "wasmModule", true));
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
            lines.push(...emitHostLoadBody("async", "__wasmSource", false));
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
            lines.push(...emitHostLoadBody("sync", "__wasmSource", false));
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
                lines.push(...emitHostLoadBody("jspi", "__wasmSource", false));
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
            lines.push(...emitHostLoadBody("async", "wasmBytes", false));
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
            lines.push(...emitHostLoadBody("sync", "wasmBytes", false));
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
                lines.push(...emitHostLoadBody("jspi", "wasmSource", false));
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

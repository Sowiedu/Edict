// =============================================================================
// Static WASM Linker for Stage 2 Edict Modules + WASI Adapters
// =============================================================================
// Pure TypeScript WebAssembly binary parser, bytecode rewriter, and static
// linker that binds a Stage 2 self-hosted Edict WASM binary (`userWasm`) to
// a pure-WASM WASI Preview 1 or Preview 2 adapter module (`adapterWasm`):
//
//   - Replaces every `host.<name>` import in `userWasm` with the matching
//     exported adapter function in `adapterWasm` (verifying signatures match
//     and ZERO `host.*` imports remain after linking).
//   - Resolves every `__user.<name>` import in `adapterWasm` (such as
//     `__alloc`, `__get_heap_ptr`, `__set_heap_ptr`, `main`, or an HTTP
//     handler export) directly to `userWasm`'s internal function index.
//   - Keeps ONLY the adapter's external WASI imports (`wasi_snapshot_preview1`
//     or `wasi:*@0.2.0`) in the final module's import section.
//   - Places adapter static data segments and scratch space cleanly at
//     `adapterBase = align8(max(userHeapStart, maxActiveDataEnd))` in memory 0,
//     bumping `userWasm`'s `__heap_start` and `__heap_ptr` globals to
//     `newHeapStart` so user static pointers remain untouched and runtime
//     allocations never collide with adapter static data or scratch space.
//   - Accurately remaps all function, type, and global indices across Code
//     (`call`, `return_call`, `ref.func`, `call_indirect`, `return_call_indirect`,
//     block types, `global.get`/`global.set`), Export, Start, and Element
//     segments (preserving closures and higher-order function tables).

import type * as binaryen from "./wasm-encoder.js";

// =============================================================================
// Public Types
// =============================================================================

/** Decoded WebAssembly function type signature (raw valtype bytes). */
export interface WasmFuncSignature {
    /** Parameter value type bytes (e.g. `0x7F` = i32, `0x7E` = i64, `0x7C` = f64). */
    params: number[];
    /** Result value type bytes. */
    results: number[];
}

/** Parsed WebAssembly import entry. */
export interface WasmImportEntry {
    /** Import module name (e.g. `"host"`, `"__user"`, `"wasi_snapshot_preview1"`). */
    module: string;
    /** Import field name. */
    name: string;
    /** External kind byte (`0x00` = func, `0x01` = table, `0x02` = mem, `0x03` = global). */
    kind: number;
    /** Function type index (valid when `kind === 0x00`). */
    typeIdx: number;
}

/** Parsed WebAssembly export entry. */
export interface WasmExportEntry {
    /** Exported name. */
    name: string;
    /** External kind byte (`0x00` = func, `0x01` = table, `0x02` = mem, `0x03` = global). */
    kind: number;
    /** Exported item index in its respective index space. */
    idx: number;
}

/** Parsed WebAssembly linear memory declaration. */
export interface WasmMemoryEntry {
    /** Raw encoded limits bytes. */
    raw: Uint8Array;
    /** Minimum initial pages (64 KiB each). */
    minPages: number;
    /** Optional maximum pages (64 KiB each). */
    maxPages?: number;
}

/** Parsed WebAssembly core module broken into individual sections. */
export interface ParsedWasmModule {
    /** Raw bytes of each function type entry in Section 1. */
    types: Uint8Array[];
    /** Decoded signatures matching `types` 1:1. */
    typeSigs: WasmFuncSignature[];
    /** Parsed function imports in Section 2. */
    imports: WasmImportEntry[];
    /** Type indices of defined functions in Section 3. */
    funcTypeIndices: number[];
    /** Raw table entries in Section 4. */
    tables: Uint8Array[];
    /** Parsed memory entries in Section 5. */
    memories: WasmMemoryEntry[];
    /** Raw global entries in Section 6. */
    globals: Uint8Array[];
    /** Parsed export entries in Section 7. */
    exports: WasmExportEntry[];
    /** Optional start function index from Section 8. */
    start?: number;
    /** Raw element segment bytes in Section 9. */
    elementSegments: Uint8Array[];
    /** Raw function bodies (without leading byte-length prefix) in Section 10. */
    codeBodies: Uint8Array[];
    /** Raw data segment bytes in Section 11. */
    dataSegments: Uint8Array[];
}

/** Inspection summary of a Stage 2 compiled user WASM binary before WASI linking. */
export interface UserWasmInspection {
    /** Full parsed WASM sections. */
    parsed: ParsedWasmModule;
    /** Names of all `host.<name>` imports emitted by Stage 2. */
    hostImports: string[];
    /** Any non-`host` imports emitted by Stage 2. */
    otherImports: Array<{ module: string; name: string }>;
    /** Exported functions mapped by export name to their function index and signature. */
    exportFuncs: Map<string, { funcIdx: number; sig: WasmFuncSignature }>;
    /** Global index holding `__heap_start` (dynamically discovered via `__get_heap_start`). */
    heapStartGlobalIdx: number;
    /** Global index holding `__heap_ptr` (dynamically discovered via `__get_heap_ptr`). */
    heapPtrGlobalIdx: number;
    /** 8-byte-aligned address right after all user static data and initial heap start. */
    adapterStaticBase: number;
    /** User module's minimum memory pages. */
    memoryMinPages: number;
    /** User module's maximum memory pages (if bounded). */
    memoryMaxPages?: number;
}

/** Options controlling static WASI adapter linking. */
export interface LinkWasiAdapterOptions {
    /** New 8-byte-aligned heap start address placed after adapter static data and scratch buffer. */
    newHeapStart: number;
    /** Adapter export names to publish in the linked output binary (e.g. `["_start"]`). */
    adapterExportsToPublish: readonly string[];
    /** Optional set of user function export names to preserve in the linked output binary. */
    preserveUserExports?: ReadonlySet<string>;
}

// =============================================================================
// Static String Pool for Adapter Modules (replaces Stage 0 StringTable)
// =============================================================================

const TEXT_DECODER = new TextDecoder();
const TEXT_ENCODER = new TextEncoder();

/**
 * Lightweight static string interner for WASI adapter modules.
 *
 * Lays out length-prefixed Edict strings (`[byteLen: i32][utf8 bytes]`,
 * 4-byte aligned) starting at `baseOffset` in linear memory 0 so they never
 * overlap with the Stage 2 user module's static data segments.
 */
export class StaticStringPool {
    private readonly offsets = new Map<string, number>();
    private readonly entries: Array<{ offset: number; data: Uint8Array }> = [];
    private cursor: number;

    /**
     * Create a static string pool starting at the given linear memory offset.
     *
     * @param baseOffset - Starting byte offset (4-byte aligned)
     */
    constructor(baseOffset: number) {
        this.cursor = Math.max(8, Math.ceil(baseOffset / 4) * 4);
    }

    /**
     * Intern a UTF-8 string as a length-prefixed Edict string and return its base pointer.
     *
     * @param text - UTF-8 string content
     * @returns Byte offset in linear memory 0
     */
    intern(text: string): number {
        const existing = this.offsets.get(text);
        if (existing !== undefined) return existing;

        const utf8 = TEXT_ENCODER.encode(text);
        const buf = new Uint8Array(4 + utf8.length);
        const view = new DataView(buf.buffer);
        view.setUint32(0, utf8.length, true);
        buf.set(utf8, 4);

        const offset = this.cursor;
        this.offsets.set(text, offset);
        this.entries.push({ offset, data: buf });
        this.cursor = Math.ceil((offset + buf.length) / 4) * 4;
        return offset;
    }

    /** Current byte offset immediately after all interned strings. */
    get endOffset(): number {
        return this.cursor;
    }

    /**
     * Convert all interned strings into `wasm-encoder` active data segments.
     *
     * @param mod - Target `wasm-encoder` module instance
     * @returns Array of memory segments for `mod.setMemory()`
     */
    toMemorySegments(mod: binaryen.Module): binaryen.MemorySegment[] {
        return this.entries.map(e => ({
            offset: mod.i32.const(e.offset),
            data: e.data,
            passive: false,
        }));
    }
}

// =============================================================================
// LEB128 & Binary Helpers
// =============================================================================

function readU32(bytes: Uint8Array, pos: number): [number, number] {
    let result = 0;
    let shift = 0;
    while (true) {
        const b = bytes[pos++]!;
        result |= (b & 0x7F) << shift;
        if ((b & 0x80) === 0) return [result >>> 0, pos];
        shift += 7;
    }
}

function readS32(bytes: Uint8Array, pos: number): [number, number] {
    let result = 0;
    let shift = 0;
    let b = 0;
    while (true) {
        b = bytes[pos++]!;
        result |= (b & 0x7F) << shift;
        shift += 7;
        if ((b & 0x80) === 0) break;
    }
    if (shift < 32 && (b & 0x40) !== 0) {
        result |= ~0 << shift;
    }
    return [result | 0, pos];
}

function skipLeb(bytes: Uint8Array, pos: number): number {
    while ((bytes[pos++]! & 0x80) !== 0) {
        // advance past continuation bytes
    }
    return pos;
}

function encodeU32(value: number): number[] {
    const out: number[] = [];
    let v = value >>> 0;
    do {
        let b = v & 0x7F;
        v >>>= 7;
        if (v !== 0) b |= 0x80;
        out.push(b);
    } while (v !== 0);
    return out;
}

function encodeS32(value: number): number[] {
    let v = value | 0;
    const out: number[] = [];
    while (true) {
        const b = v & 0x7F;
        v >>= 7;
        if ((v === 0 && (b & 0x40) === 0) || (v === -1 && (b & 0x40) !== 0)) {
            out.push(b);
            break;
        }
        out.push(b | 0x80);
    }
    return out;
}

function encodeString(s: string): number[] {
    const b = TEXT_ENCODER.encode(s);
    const out = encodeU32(b.length);
    for (let i = 0; i < b.length; i++) out.push(b[i]!);
    return out;
}

function appendBytes(dst: number[], src: ArrayLike<number>): void {
    for (let i = 0; i < src.length; i++) dst.push(src[i]!);
}

function appendSection(dst: number[], id: number, payload: number[]): void {
    dst.push(id);
    appendBytes(dst, encodeU32(payload.length));
    appendBytes(dst, payload);
}

function skipInitExpr(bytes: Uint8Array, pos: number): number {
    while (pos < bytes.length) {
        const op = bytes[pos++]!;
        if (op === 0x0B) return pos; // end
        if (op === 0x41 || op === 0x42 || op === 0x23 || op === 0xD0 || op === 0xD2) {
            pos = skipLeb(bytes, pos);
        } else if (op === 0x43) {
            pos += 4;
        } else if (op === 0x44) {
            pos += 8;
        } else if (op === 0xFD) {
            const [subOp, p2] = readU32(bytes, pos);
            pos = p2;
            if (subOp === 12) {
                pos += 16; // v128.const (16-byte literal)
            } else {
                throw new Error(`Unsupported WASM init expression 0xFD sub-opcode ${subOp}`);
            }
        } else if (
            op === 0x6A || op === 0x6B || op === 0x6C // i32.add/sub/mul (extended const)
            || op === 0x7C || op === 0x7D || op === 0x7E // i64.add/sub/mul (extended const)
        ) {
            // no immediates
        } else {
            throw new Error(`Unsupported WASM init expression opcode 0x${op.toString(16)}`);
        }
    }
    throw new Error("Unterminated WASM init expression");
}

function rewriteInitExpr(
    bytes: Uint8Array,
    start: number,
    end: number,
    remapFunc: (idx: number) => number,
    remapGlobal: (idx: number) => number,
): number[] {
    const out: number[] = [];
    let pos = start;
    while (pos < end) {
        const op = bytes[pos++]!;
        out.push(op);
        if (op === 0x0B) break;
        if (op === 0x23) {
            const [gidx, nextPos] = readU32(bytes, pos);
            appendBytes(out, encodeU32(remapGlobal(gidx)));
            pos = nextPos;
        } else if (op === 0xD2) {
            const [fidx, nextPos] = readU32(bytes, pos);
            appendBytes(out, encodeU32(remapFunc(fidx)));
            pos = nextPos;
        } else if (op === 0x41 || op === 0x42 || op === 0xD0) {
            const nextPos = skipLeb(bytes, pos);
            appendBytes(out, bytes.subarray(pos, nextPos));
            pos = nextPos;
        } else if (op === 0x43) {
            appendBytes(out, bytes.subarray(pos, pos + 4));
            pos += 4;
        } else if (op === 0x44) {
            appendBytes(out, bytes.subarray(pos, pos + 8));
            pos += 8;
        } else if (op === 0xFD) {
            const [subOp, p2] = readU32(bytes, pos);
            appendBytes(out, encodeU32(subOp));
            pos = p2;
            if (subOp === 12) {
                appendBytes(out, bytes.subarray(pos, pos + 16));
                pos += 16;
            }
        }
    }
    return out;
}

function signaturesEqual(a: WasmFuncSignature, b: WasmFuncSignature): boolean {
    return (
        a.params.length === b.params.length
        && a.results.length === b.results.length
        && a.params.every((t, i) => t === b.params[i])
        && a.results.every((t, i) => t === b.results[i])
    );
}

function formatValType(t: number): string {
    if (t === 0x7F) return "i32";
    if (t === 0x7E) return "i64";
    if (t === 0x7D) return "f32";
    if (t === 0x7C) return "f64";
    if (t === 0x7B) return "v128";
    if (t === 0x70) return "funcref";
    if (t === 0x6F) return "externref";
    return `0x${t.toString(16)}`;
}

function formatSig(sig: WasmFuncSignature): string {
    return `(${sig.params.map(formatValType).join(", ")}) -> (${sig.results.map(formatValType).join(", ")})`;
}

// =============================================================================
// WASM Binary Parser
// =============================================================================

/**
 * Parse a core WebAssembly binary module into its constituent sections.
 *
 * Supports Sections 1..11 (Type, Import, Function, Table, Memory, Global,
 * Export, Start, Element, Code, Data), skipping custom (0) and data-count (12)
 * sections.
 *
 * @param bytes - Valid core WebAssembly binary bytes
 * @returns Parsed section data
 */
export function parseWasmModule(bytes: Uint8Array): ParsedWasmModule {
    if (
        bytes.length < 8
        || bytes[0] !== 0x00
        || bytes[1] !== 0x61
        || bytes[2] !== 0x73
        || bytes[3] !== 0x6D
    ) {
        throw new Error("Invalid WASM binary header");
    }

    const parsed: ParsedWasmModule = {
        types: [],
        typeSigs: [],
        imports: [],
        funcTypeIndices: [],
        tables: [],
        memories: [],
        globals: [],
        exports: [],
        elementSegments: [],
        codeBodies: [],
        dataSegments: [],
    };

    let pos = 8;
    while (pos < bytes.length) {
        const secId = bytes[pos++]!;
        const [secLen, secStart] = readU32(bytes, pos);
        const secEnd = secStart + secLen;
        let p = secStart;

        if (secId === 1) {
            const [cnt, p1] = readU32(bytes, p);
            p = p1;
            for (let i = 0; i < cnt; i++) {
                const start = p;
                const form = bytes[p++]!;
                if (form !== 0x60) {
                    throw new Error(`Unsupported WASM type form 0x${form.toString(16)}`);
                }
                const [pcnt, p2] = readU32(bytes, p);
                const params: number[] = [];
                p = p2;
                for (let j = 0; j < pcnt; j++) params.push(bytes[p++]!);
                const [rcnt, p3] = readU32(bytes, p);
                const results: number[] = [];
                p = p3;
                for (let j = 0; j < rcnt; j++) results.push(bytes[p++]!);
                parsed.types.push(bytes.subarray(start, p));
                parsed.typeSigs.push({ params, results });
            }
        } else if (secId === 2) {
            const [cnt, p1] = readU32(bytes, p);
            p = p1;
            for (let i = 0; i < cnt; i++) {
                const [mlen, p2] = readU32(bytes, p);
                const modName = TEXT_DECODER.decode(bytes.subarray(p2, p2 + mlen));
                p = p2 + mlen;
                const [nlen, p3] = readU32(bytes, p);
                const name = TEXT_DECODER.decode(bytes.subarray(p3, p3 + nlen));
                p = p3 + nlen;
                const kind = bytes[p++]!;
                if (kind !== 0x00) {
                    throw new Error(`Unsupported non-function import "${modName}.${name}" (kind=${kind})`);
                }
                const [typeIdx, p4] = readU32(bytes, p);
                p = p4;
                parsed.imports.push({ module: modName, name, kind, typeIdx });
            }
        } else if (secId === 3) {
            const [cnt, p1] = readU32(bytes, p);
            p = p1;
            for (let i = 0; i < cnt; i++) {
                const [tidx, p2] = readU32(bytes, p);
                parsed.funcTypeIndices.push(tidx);
                p = p2;
            }
        } else if (secId === 4) {
            const [cnt, p1] = readU32(bytes, p);
            p = p1;
            for (let i = 0; i < cnt; i++) {
                const start = p;
                p += 1; // reftype
                const flags = bytes[p++]!;
                p = skipLeb(bytes, p);
                if ((flags & 0x01) !== 0) p = skipLeb(bytes, p);
                parsed.tables.push(bytes.subarray(start, p));
            }
        } else if (secId === 5) {
            const [cnt, p1] = readU32(bytes, p);
            p = p1;
            for (let i = 0; i < cnt; i++) {
                const start = p;
                const flags = bytes[p++]!;
                const [minPages, p2] = readU32(bytes, p);
                p = p2;
                let maxPages: number | undefined;
                if ((flags & 0x01) !== 0) {
                    const [mx, p3] = readU32(bytes, p);
                    maxPages = mx;
                    p = p3;
                }
                parsed.memories.push({
                    raw: bytes.subarray(start, p),
                    minPages,
                    ...(maxPages !== undefined ? { maxPages } : {}),
                });
            }
        } else if (secId === 6) {
            const [cnt, p1] = readU32(bytes, p);
            p = p1;
            for (let i = 0; i < cnt; i++) {
                const start = p;
                p += 2; // valtype + mutability
                p = skipInitExpr(bytes, p);
                parsed.globals.push(bytes.subarray(start, p));
            }
        } else if (secId === 7) {
            const [cnt, p1] = readU32(bytes, p);
            p = p1;
            for (let i = 0; i < cnt; i++) {
                const [nlen, p2] = readU32(bytes, p);
                const name = TEXT_DECODER.decode(bytes.subarray(p2, p2 + nlen));
                p = p2 + nlen;
                const kind = bytes[p++]!;
                const [idx, p3] = readU32(bytes, p);
                p = p3;
                parsed.exports.push({ name, kind, idx });
            }
        } else if (secId === 8) {
            const [startIdx, p1] = readU32(bytes, p);
            parsed.start = startIdx;
            p = p1;
        } else if (secId === 9) {
            const [cnt, p1] = readU32(bytes, p);
            p = p1;
            for (let i = 0; i < cnt; i++) {
                const start = p;
                const [flags, p2] = readU32(bytes, p);
                p = p2;
                if (flags === 0) {
                    p = skipInitExpr(bytes, p);
                    const [fnCnt, p3] = readU32(bytes, p);
                    p = p3;
                    for (let j = 0; j < fnCnt; j++) p = skipLeb(bytes, p);
                } else if (flags === 1 || flags === 3) {
                    p += 1; // elemkind (0x00)
                    const [fnCnt, p3] = readU32(bytes, p);
                    p = p3;
                    for (let j = 0; j < fnCnt; j++) p = skipLeb(bytes, p);
                } else if (flags === 2) {
                    p = skipLeb(bytes, p); // tableIdx
                    p = skipInitExpr(bytes, p);
                    p += 1; // elemkind (0x00)
                    const [fnCnt, p3] = readU32(bytes, p);
                    p = p3;
                    for (let j = 0; j < fnCnt; j++) p = skipLeb(bytes, p);
                } else if (flags === 4) {
                    p = skipInitExpr(bytes, p);
                    const [exprCnt, p3] = readU32(bytes, p);
                    p = p3;
                    for (let j = 0; j < exprCnt; j++) p = skipInitExpr(bytes, p);
                } else if (flags === 5 || flags === 7) {
                    p += 1; // reftype
                    const [exprCnt, p3] = readU32(bytes, p);
                    p = p3;
                    for (let j = 0; j < exprCnt; j++) p = skipInitExpr(bytes, p);
                } else if (flags === 6) {
                    p = skipLeb(bytes, p); // tableIdx
                    p = skipInitExpr(bytes, p);
                    p += 1; // reftype
                    const [exprCnt, p3] = readU32(bytes, p);
                    p = p3;
                    for (let j = 0; j < exprCnt; j++) p = skipInitExpr(bytes, p);
                } else {
                    throw new Error(`Unsupported WASM element segment flags=${flags}`);
                }
                parsed.elementSegments.push(bytes.subarray(start, p));
            }
        } else if (secId === 10) {
            const [cnt, p1] = readU32(bytes, p);
            p = p1;
            for (let i = 0; i < cnt; i++) {
                const [bodyLen, p2] = readU32(bytes, p);
                parsed.codeBodies.push(bytes.subarray(p2, p2 + bodyLen));
                p = p2 + bodyLen;
            }
        } else if (secId === 11) {
            const [cnt, p1] = readU32(bytes, p);
            p = p1;
            for (let i = 0; i < cnt; i++) {
                const start = p;
                const [flags, p2] = readU32(bytes, p);
                if (flags === 0) {
                    p = skipInitExpr(bytes, p2);
                } else if (flags === 1) {
                    p = p2;
                } else if (flags === 2) {
                    const [, pMem] = readU32(bytes, p2);
                    p = skipInitExpr(bytes, pMem);
                } else {
                    throw new Error(`Unsupported WASM data segment flags=${flags}`);
                }
                const [dlen, p3] = readU32(bytes, p);
                p = p3 + dlen;
                parsed.dataSegments.push(bytes.subarray(start, p));
            }
        }

        pos = secEnd;
    }

    return parsed;
}

// =============================================================================
// User WASM Inspection (Imports, Exports, Memory & Heap Globals)
// =============================================================================

function getFuncTypeIndex(parsed: ParsedWasmModule, funcIdx: number): number {
    if (funcIdx < parsed.imports.length) {
        return parsed.imports[funcIdx]!.typeIdx;
    }
    return parsed.funcTypeIndices[funcIdx - parsed.imports.length]!;
}

/**
 * Extract the global index from a tiny getter body of the form:
 * `(local_count = 0) global.get <idx> end`.
 */
function extractGetterGlobalIndex(body: Uint8Array): number | undefined {
    let pos = 0;
    const [localGroups, p1] = readU32(body, pos);
    if (localGroups !== 0) return undefined;
    pos = p1;
    if (body[pos] !== 0x23) return undefined; // global.get
    const [gidx, p2] = readU32(body, pos + 1);
    if (body[p2] !== 0x0B) return undefined; // end
    return gidx;
}

/**
 * Read the initial `i32.const` value from a parsed global entry, if it is an `i32`
 * initialized with a single `i32.const`.
 */
function readI32ConstGlobalInit(globalEntry: Uint8Array): number | undefined {
    if (globalEntry.length < 4 || globalEntry[0] !== 0x7F) return undefined;
    if (globalEntry[2] !== 0x41) return undefined; // i32.const
    const [val, pEnd] = readS32(globalEntry, 3);
    if (globalEntry[pEnd] !== 0x0B) return undefined;
    return val;
}

/** Rebuild a parsed `i32` global entry preserving mutability with a new `i32.const` value. */
function patchI32ConstGlobalInit(globalEntry: Uint8Array, newValue: number): Uint8Array {
    if (globalEntry.length < 4 || globalEntry[0] !== 0x7F || globalEntry[2] !== 0x41) {
        throw new Error("Expected i32.const global when patching heap start/pointer");
    }
    const out: number[] = [0x7F, globalEntry[1]!, 0x41];
    appendBytes(out, encodeS32(newValue));
    out.push(0x0B);
    return new Uint8Array(out);
}

/** Compute the highest byte offset touched by active memory 0 data segments. */
function computeMaxActiveDataEnd(dataSegments: readonly Uint8Array[]): number {
    let maxEnd = 0;
    for (const seg of dataSegments) {
        let p = 0;
        const [flags, p1] = readU32(seg, p);
        if (flags === 1) continue; // passive
        p = p1;
        if (flags === 2) {
            const [memIdx, pMem] = readU32(seg, p);
            if (memIdx !== 0) continue;
            p = pMem;
        }
        if (seg[p] !== 0x41) continue; // only static i32.const offset
        const [offset, pAfterConst] = readS32(seg, p + 1);
        if (seg[pAfterConst] !== 0x0B) continue;
        const [dlen] = readU32(seg, pAfterConst + 1);
        const end = offset + dlen;
        if (end > maxEnd) maxEnd = end;
    }
    return maxEnd;
}

/**
 * Inspect a Stage 2 compiled Edict WASM binary to discover its exact `host.*`
 * imports, exported function signatures, memory limits, and safe 8-byte-aligned
 * `adapterStaticBase` address for adapter static data and scratch buffers.
 *
 * @param userWasm - Stage 2 compiled WASM binary bytes
 * @returns Structured inspection summary
 */
export function inspectUserWasm(userWasm: Uint8Array): UserWasmInspection {
    const parsed = parseWasmModule(userWasm);
    const hostImports: string[] = [];
    const otherImports: Array<{ module: string; name: string }> = [];

    for (const imp of parsed.imports) {
        if (imp.module === "host") {
            hostImports.push(imp.name);
        } else {
            otherImports.push({ module: imp.module, name: imp.name });
        }
    }

    const exportFuncs = new Map<string, { funcIdx: number; sig: WasmFuncSignature }>();
    for (const exp of parsed.exports) {
        if (exp.kind === 0x00) {
            const tidx = getFuncTypeIndex(parsed, exp.idx);
            exportFuncs.set(exp.name, {
                funcIdx: exp.idx,
                sig: parsed.typeSigs[tidx]!,
            });
        }
    }

    // Dynamically discover __heap_start and __heap_ptr global indices from exports
    let heapStartGlobalIdx = 0;
    let heapPtrGlobalIdx = 1;
    const getHeapStartExp = exportFuncs.get("__get_heap_start");
    if (getHeapStartExp && getHeapStartExp.funcIdx >= parsed.imports.length) {
        const g = extractGetterGlobalIndex(
            parsed.codeBodies[getHeapStartExp.funcIdx - parsed.imports.length]!,
        );
        if (g !== undefined) heapStartGlobalIdx = g;
    }
    const getHeapPtrExp = exportFuncs.get("__get_heap_ptr");
    if (getHeapPtrExp && getHeapPtrExp.funcIdx >= parsed.imports.length) {
        const g = extractGetterGlobalIndex(
            parsed.codeBodies[getHeapPtrExp.funcIdx - parsed.imports.length]!,
        );
        if (g !== undefined) heapPtrGlobalIdx = g;
    }

    const globalHeapStart =
        heapStartGlobalIdx < parsed.globals.length
            ? (readI32ConstGlobalInit(parsed.globals[heapStartGlobalIdx]!) ?? 8)
            : 8;
    const maxDataEnd = computeMaxActiveDataEnd(parsed.dataSegments);
    const adapterStaticBase = Math.max(8, Math.ceil(Math.max(globalHeapStart, maxDataEnd) / 8) * 8);

    const mem0 = parsed.memories[0];
    const memoryMinPages = mem0 ? mem0.minPages : 1;
    const memoryMaxPages = mem0?.maxPages;

    return {
        parsed,
        hostImports,
        otherImports,
        exportFuncs,
        heapStartGlobalIdx,
        heapPtrGlobalIdx,
        adapterStaticBase,
        memoryMinPages,
        ...(memoryMaxPages !== undefined ? { memoryMaxPages } : {}),
    };
}

// =============================================================================
// Bytecode & Segment Remappers
// =============================================================================

/**
 * Rewrite a WASM function body, remapping all function, type, and global
 * indices accurately across MVP, bulk-memory (`0xFC`), SIMD (`0xFD`),
 * reference-type, typed-select, tail-call, and multi-value instructions.
 */
function rewriteCodeBody(
    body: Uint8Array,
    remapFunc: (idx: number) => number,
    remapType: (idx: number) => number,
    remapGlobal: (idx: number) => number,
): number[] {
    const out: number[] = [];
    let pos = 0;

    // Copy local variable declarations verbatim
    const [localGroups, p1] = readU32(body, pos);
    pos = p1;
    for (let i = 0; i < localGroups; i++) {
        const [, p2] = readU32(body, pos);
        pos = p2 + 1; // count + valtype
    }
    appendBytes(out, body.subarray(0, pos));

    while (pos < body.length) {
        const op = body[pos++]!;
        out.push(op);

        if (op === 0x02 || op === 0x03 || op === 0x04) {
            // block / loop / if: blocktype
            const bt = body[pos]!;
            if (
                bt === 0x40
                || bt === 0x7F
                || bt === 0x7E
                || bt === 0x7D
                || bt === 0x7C
                || bt === 0x7B
                || bt === 0x70
                || bt === 0x6F
            ) {
                out.push(bt);
                pos += 1;
            } else {
                const [tidx, nextPos] = readS32(body, pos);
                pos = nextPos;
                appendBytes(out, encodeS32(remapType(tidx)));
            }
        } else if (
            op === 0x0C // br
            || op === 0x0D // br_if
            || op === 0x20 // local.get
            || op === 0x21 // local.set
            || op === 0x22 // local.tee
            || op === 0x25 // table.get
            || op === 0x26 // table.set
        ) {
            const nextPos = skipLeb(body, pos);
            appendBytes(out, body.subarray(pos, nextPos));
            pos = nextPos;
        } else if (op === 0x0E) {
            // br_table: vec(labelidx) + default labelidx
            const start = pos;
            const [cnt, p2] = readU32(body, pos);
            pos = p2;
            for (let i = 0; i <= cnt; i++) pos = skipLeb(body, pos);
            appendBytes(out, body.subarray(start, pos));
        } else if (op === 0x10 || op === 0x12 || op === 0xD2) {
            // call / return_call / ref.func
            const [fidx, nextPos] = readU32(body, pos);
            pos = nextPos;
            appendBytes(out, encodeU32(remapFunc(fidx)));
        } else if (op === 0x11 || op === 0x13) {
            // call_indirect / return_call_indirect: typeidx, tableidx
            const [tidx, p2] = readU32(body, pos);
            const [tblIdx, p3] = readU32(body, p2);
            pos = p3;
            appendBytes(out, encodeU32(remapType(tidx)));
            appendBytes(out, encodeU32(tblIdx));
        } else if (op === 0x1C) {
            // typed select: vec(valtype)
            const start = pos;
            const [cnt, p2] = readU32(body, pos);
            pos = p2 + cnt;
            appendBytes(out, body.subarray(start, pos));
        } else if (op === 0x23 || op === 0x24) {
            // global.get / global.set
            const [gidx, nextPos] = readU32(body, pos);
            pos = nextPos;
            appendBytes(out, encodeU32(remapGlobal(gidx)));
        } else if (op >= 0x28 && op <= 0x3E) {
            // memory load / store: align (with optional multi-mem flag 0x40 + memidx) + offset
            const start = pos;
            const [rawAlign, p2] = readU32(body, pos);
            let pAfterMem = p2;
            if ((rawAlign & 0x40) !== 0) {
                pAfterMem = skipLeb(body, p2);
            }
            pos = skipLeb(body, pAfterMem); // offset
            appendBytes(out, body.subarray(start, pos));
        } else if (op === 0x3F || op === 0x40) {
            // memory.size / memory.grow: memidx
            const nextPos = skipLeb(body, pos);
            appendBytes(out, body.subarray(pos, nextPos));
            pos = nextPos;
        } else if (op === 0x41 || op === 0x42 || op === 0xD0) {
            // i32.const / i64.const / ref.null
            const nextPos = skipLeb(body, pos);
            appendBytes(out, body.subarray(pos, nextPos));
            pos = nextPos;
        } else if (op === 0x43) {
            // f32.const (4 bytes)
            appendBytes(out, body.subarray(pos, pos + 4));
            pos += 4;
        } else if (op === 0x44) {
            // f64.const (8 bytes)
            appendBytes(out, body.subarray(pos, pos + 8));
            pos += 8;
        } else if (op === 0xFC) {
            // 0xFC prefix: saturating trunc (0..7) + bulk memory/table ops (8..17)
            const [subOp, p2] = readU32(body, pos);
            appendBytes(out, encodeU32(subOp));
            pos = p2;
            if (subOp === 8 || subOp === 10 || subOp === 12 || subOp === 14) {
                // memory.init / memory.copy / table.init / table.copy: 2 u32 LEBs
                const start = pos;
                pos = skipLeb(body, pos);
                pos = skipLeb(body, pos);
                appendBytes(out, body.subarray(start, pos));
            } else if (
                subOp === 9
                || subOp === 11
                || subOp === 13
                || subOp === 15
                || subOp === 16
                || subOp === 17
            ) {
                // data.drop / memory.fill / elem.drop / table.grow / table.size / table.fill: 1 u32 LEB
                const start = pos;
                pos = skipLeb(body, pos);
                appendBytes(out, body.subarray(start, pos));
            }
        } else if (op === 0xFD) {
            // 0xFD prefix: WASM 1.0 SIMD (v128) instructions
            const [subOp, p2] = readU32(body, pos);
            appendBytes(out, encodeU32(subOp));
            pos = p2;
            if ((subOp >= 0 && subOp <= 11) || subOp === 92 || subOp === 93) {
                // v128.load*, v128.store, v128.load32/64_zero: memarg (align [+ memidx if 0x40] + offset)
                const start = pos;
                const [rawAlign, pAlign] = readU32(body, pos);
                let pAfterMem = pAlign;
                if ((rawAlign & 0x40) !== 0) {
                    pAfterMem = skipLeb(body, pAlign);
                }
                pos = skipLeb(body, pAfterMem); // offset
                appendBytes(out, body.subarray(start, pos));
            } else if (subOp >= 84 && subOp <= 91) {
                // v128.load{8,16,32,64}_lane / v128.store{8,16,32,64}_lane: memarg + 1-byte laneidx
                const start = pos;
                const [rawAlign, pAlign] = readU32(body, pos);
                let pAfterMem = pAlign;
                if ((rawAlign & 0x40) !== 0) {
                    pAfterMem = skipLeb(body, pAlign);
                }
                pos = skipLeb(body, pAfterMem) + 1; // offset + laneidx
                appendBytes(out, body.subarray(start, pos));
            } else if (subOp === 12 || subOp === 13) {
                // v128.const (16-byte literal) / i8x16.shuffle (16 laneidx bytes)
                appendBytes(out, body.subarray(pos, pos + 16));
                pos += 16;
            } else if (subOp >= 21 && subOp <= 34) {
                // extract_lane* / replace_lane: 1-byte laneidx
                out.push(body[pos++]!);
            }
            // All other valid WASM SIMD sub-opcodes (14..20, 35..83, 94..255) have 0 immediate bytes.
        }
    }

    return out;
}

/**
 * Rewrite an element segment (supporting all WASM element segment encodings 0..7),
 * remapping every referenced function index and global index.
 */
function rewriteElementSegment(
    seg: Uint8Array,
    remapFunc: (idx: number) => number,
    remapGlobal: (idx: number) => number,
): number[] {
    const out: number[] = [];
    let pos = 0;
    const [flags, p1] = readU32(seg, pos);
    appendBytes(out, encodeU32(flags));
    pos = p1;

    if (flags === 0) {
        const exprEnd = skipInitExpr(seg, pos);
        appendBytes(out, rewriteInitExpr(seg, pos, exprEnd, remapFunc, remapGlobal));
        pos = exprEnd;
        const [fnCount, p2] = readU32(seg, pos);
        pos = p2;
        appendBytes(out, encodeU32(fnCount));
        for (let i = 0; i < fnCount; i++) {
            const [fidx, p3] = readU32(seg, pos);
            appendBytes(out, encodeU32(remapFunc(fidx)));
            pos = p3;
        }
    } else if (flags === 1 || flags === 3) {
        out.push(seg[pos++]!); // elemkind
        const [fnCount, p2] = readU32(seg, pos);
        pos = p2;
        appendBytes(out, encodeU32(fnCount));
        for (let i = 0; i < fnCount; i++) {
            const [fidx, p3] = readU32(seg, pos);
            appendBytes(out, encodeU32(remapFunc(fidx)));
            pos = p3;
        }
    } else if (flags === 2) {
        const [tblIdx, pTbl] = readU32(seg, pos);
        appendBytes(out, encodeU32(tblIdx));
        pos = pTbl;
        const exprEnd = skipInitExpr(seg, pos);
        appendBytes(out, rewriteInitExpr(seg, pos, exprEnd, remapFunc, remapGlobal));
        pos = exprEnd;
        out.push(seg[pos++]!); // elemkind
        const [fnCount, p2] = readU32(seg, pos);
        pos = p2;
        appendBytes(out, encodeU32(fnCount));
        for (let i = 0; i < fnCount; i++) {
            const [fidx, p3] = readU32(seg, pos);
            appendBytes(out, encodeU32(remapFunc(fidx)));
            pos = p3;
        }
    } else if (flags === 4) {
        const exprEnd = skipInitExpr(seg, pos);
        appendBytes(out, rewriteInitExpr(seg, pos, exprEnd, remapFunc, remapGlobal));
        pos = exprEnd;
        const [exprCount, p2] = readU32(seg, pos);
        pos = p2;
        appendBytes(out, encodeU32(exprCount));
        for (let i = 0; i < exprCount; i++) {
            const eEnd = skipInitExpr(seg, pos);
            appendBytes(out, rewriteInitExpr(seg, pos, eEnd, remapFunc, remapGlobal));
            pos = eEnd;
        }
    } else if (flags === 5 || flags === 7) {
        out.push(seg[pos++]!); // reftype
        const [exprCount, p2] = readU32(seg, pos);
        pos = p2;
        appendBytes(out, encodeU32(exprCount));
        for (let i = 0; i < exprCount; i++) {
            const eEnd = skipInitExpr(seg, pos);
            appendBytes(out, rewriteInitExpr(seg, pos, eEnd, remapFunc, remapGlobal));
            pos = eEnd;
        }
    } else if (flags === 6) {
        const [tblIdx, pTbl] = readU32(seg, pos);
        appendBytes(out, encodeU32(tblIdx));
        pos = pTbl;
        const exprEnd = skipInitExpr(seg, pos);
        appendBytes(out, rewriteInitExpr(seg, pos, exprEnd, remapFunc, remapGlobal));
        pos = exprEnd;
        out.push(seg[pos++]!); // reftype
        const [exprCount, p2] = readU32(seg, pos);
        pos = p2;
        appendBytes(out, encodeU32(exprCount));
        for (let i = 0; i < exprCount; i++) {
            const eEnd = skipInitExpr(seg, pos);
            appendBytes(out, rewriteInitExpr(seg, pos, eEnd, remapFunc, remapGlobal));
            pos = eEnd;
        }
    } else {
        throw new Error(`Unsupported WASM element segment flags=${flags}`);
    }

    return out;
}

// =============================================================================
// Static Linker: Stage 2 User WASM + Pure-WASM WASI Adapter
// =============================================================================

/**
 * Statically link a Stage 2 compiled Edict WASM binary (`userWasm`) with a
 * pure-WASM WASI adapter module (`adapterWasm`) into a single standalone
 * core WebAssembly module with zero `host.*` imports.
 *
 * @param userWasm - Stage 2 compiled Edict WASM binary
 * @param adapterWasm - Pure-WASM WASI adapter module (built via `wasm-encoder`)
 * @param options - Heap start bump and export publication controls
 * @returns Linked standalone WebAssembly binary bytes
 */
export function linkWasiAdapter(
    userWasm: Uint8Array,
    adapterWasm: Uint8Array,
    options: LinkWasiAdapterOptions,
): Uint8Array {
    const userInfo = inspectUserWasm(userWasm);
    const user = userInfo.parsed;
    const adapter = parseWasmModule(adapterWasm);

    // Partition adapter imports into external WASI imports vs internal `__user.*` links
    const wasiImports: Array<{ oldAdapterIdx: number; entry: WasmImportEntry }> = [];
    const userLinkImports: Array<{ oldAdapterIdx: number; entry: WasmImportEntry }> = [];
    for (let i = 0; i < adapter.imports.length; i++) {
        const imp = adapter.imports[i]!;
        if (imp.module === "__user") {
            userLinkImports.push({ oldAdapterIdx: i, entry: imp });
        } else {
            if (imp.module === "host") {
                throw new Error(`Adapter module must not import "host.${imp.name}"`);
            }
            wasiImports.push({ oldAdapterIdx: i, entry: imp });
        }
    }

    // Index spaces in the linked module:
    //   Types:     [0..userTypes-1] = user, [userTypes..] = adapter
    //   Funcs:     [0..numWasi-1] = WASI imports
    //              [userFuncBase .. userFuncBase + userDefined - 1] = user defined funcs
    //              [adapterFuncBase .. adapterFuncBase + adapterDefined - 1] = adapter defined funcs
    //   Globals:   [0..userGlobals-1] = user (with heap globals patched), [userGlobals..] = adapter
    //   Memory:    memory 0 = user memory (minPages bumped to cover newHeapStart)
    //   Tables:    user tables (followed by adapter tables if any)
    const numWasi = wasiImports.length;
    const userTypeOffset = 0;
    const adapterTypeOffset = user.types.length;

    const userNumImports = user.imports.length;
    const userNumDefined = user.funcTypeIndices.length;
    const userFuncBase = numWasi;

    const adapterNumImports = adapter.imports.length;
    const adapterNumDefined = adapter.funcTypeIndices.length;
    const adapterFuncBase = numWasi + userNumDefined;

    const adapterGlobalOffset = user.globals.length;

    // Index adapter exports by name -> final linked function index & signature
    const adapterExportMap = new Map<string, { finalIdx: number; sig: WasmFuncSignature }>();
    for (const exp of adapter.exports) {
        if (exp.kind === 0x00 && exp.idx >= adapterNumImports) {
            const localDefinedIdx = exp.idx - adapterNumImports;
            const sig = adapter.typeSigs[adapter.funcTypeIndices[localDefinedIdx]!]!;
            adapterExportMap.set(exp.name, {
                finalIdx: adapterFuncBase + localDefinedIdx,
                sig,
            });
        }
    }

    // Index user exports by name -> final linked function index & signature
    const userExportMap = new Map<string, { finalIdx: number; sig: WasmFuncSignature }>();
    for (const [name, info] of userInfo.exportFuncs) {
        if (info.funcIdx >= userNumImports) {
            userExportMap.set(name, {
                finalIdx: userFuncBase + (info.funcIdx - userNumImports),
                sig: info.sig,
            });
        }
    }

    // Resolve every user import (`host.<name>`) -> matching adapter export
    const userImportTargets = new Map<number, number>();
    for (let i = 0; i < userNumImports; i++) {
        const imp = user.imports[i]!;
        if (imp.module !== "host") {
            throw new Error(
                `WASI linker cannot resolve non-host user import "${imp.module}.${imp.name}"`,
            );
        }
        const resolved = adapterExportMap.get(imp.name);
        if (!resolved) {
            throw new Error(
                `WASI adapter does not provide implementation for user import "host.${imp.name}"`,
            );
        }
        const expectedSig = user.typeSigs[imp.typeIdx]!;
        if (!signaturesEqual(expectedSig, resolved.sig)) {
            throw new Error(
                `WASI adapter signature mismatch for "host.${imp.name}": `
                + `user expects ${formatSig(expectedSig)}, adapter exports ${formatSig(resolved.sig)}`,
            );
        }
        userImportTargets.set(i, resolved.finalIdx);
    }

    // Resolve every adapter import -> WASI import index or user export
    const adapterImportTargets = new Map<number, number>();
    for (let w = 0; w < wasiImports.length; w++) {
        adapterImportTargets.set(wasiImports[w]!.oldAdapterIdx, w);
    }
    for (const ul of userLinkImports) {
        const resolved = userExportMap.get(ul.entry.name);
        if (!resolved) {
            throw new Error(
                `Stage 2 user WASM module does not export "__user.${ul.entry.name}" required by WASI adapter`,
            );
        }
        const expectedSig = adapter.typeSigs[ul.entry.typeIdx]!;
        if (!signaturesEqual(expectedSig, resolved.sig)) {
            throw new Error(
                `Signature mismatch for "__user.${ul.entry.name}": `
                + `adapter expects ${formatSig(expectedSig)}, user exports ${formatSig(resolved.sig)}`,
            );
        }
        adapterImportTargets.set(ul.oldAdapterIdx, resolved.finalIdx);
    }

    const remapUserFunc = (oldIdx: number): number =>
        oldIdx < userNumImports
            ? userImportTargets.get(oldIdx)!
            : userFuncBase + (oldIdx - userNumImports);

    const remapAdapterFunc = (oldIdx: number): number =>
        oldIdx < adapterNumImports
            ? adapterImportTargets.get(oldIdx)!
            : adapterFuncBase + (oldIdx - adapterNumImports);

    // Patch user's __heap_start and __heap_ptr globals to options.newHeapStart
    const alignedHeapStart = Math.max(
        userInfo.adapterStaticBase,
        Math.ceil(options.newHeapStart / 8) * 8,
    );
    const patchedUserGlobals = user.globals.map((g, idx) => {
        if (idx === userInfo.heapStartGlobalIdx || idx === userInfo.heapPtrGlobalIdx) {
            return patchI32ConstGlobalInit(g, alignedHeapStart);
        }
        return g;
    });

    // Compute final memory 0 limits (ensuring initial pages cover alignedHeapStart)
    const requiredMinPages = Math.max(
        userInfo.memoryMinPages,
        Math.max(1, Math.ceil(alignedHeapStart / 65536)),
    );
    const finalMaxPages =
        userInfo.memoryMaxPages !== undefined
            ? Math.max(requiredMinPages, userInfo.memoryMaxPages)
            : undefined;
    const encodedMemory0: number[] = [];
    if (finalMaxPages !== undefined) {
        encodedMemory0.push(0x01);
        appendBytes(encodedMemory0, encodeU32(requiredMinPages));
        appendBytes(encodedMemory0, encodeU32(finalMaxPages));
    } else {
        encodedMemory0.push(0x00);
        appendBytes(encodedMemory0, encodeU32(requiredMinPages));
    }

    // ── Assemble linked WASM binary ──────────────────────────────────────
    const out: number[] = [0x00, 0x61, 0x73, 0x6D, 0x01, 0x00, 0x00, 0x00];

    // Section 1: Type
    {
        const sec: number[] = encodeU32(user.types.length + adapter.types.length);
        for (const t of user.types) appendBytes(sec, t);
        for (const t of adapter.types) appendBytes(sec, t);
        appendSection(out, 1, sec);
    }

    // Section 2: Import (ONLY external WASI imports!)
    if (wasiImports.length > 0) {
        const sec: number[] = encodeU32(wasiImports.length);
        for (const w of wasiImports) {
            appendBytes(sec, encodeString(w.entry.module));
            appendBytes(sec, encodeString(w.entry.name));
            sec.push(0x00);
            appendBytes(sec, encodeU32(w.entry.typeIdx + adapterTypeOffset));
        }
        appendSection(out, 2, sec);
    }

    // Section 3: Function
    {
        const totalFuncs = userNumDefined + adapterNumDefined;
        const sec: number[] = encodeU32(totalFuncs);
        for (const tidx of user.funcTypeIndices) {
            appendBytes(sec, encodeU32(tidx + userTypeOffset));
        }
        for (const tidx of adapter.funcTypeIndices) {
            appendBytes(sec, encodeU32(tidx + adapterTypeOffset));
        }
        appendSection(out, 3, sec);
    }

    // Section 4: Table
    {
        const totalTables = user.tables.length + adapter.tables.length;
        if (totalTables > 0) {
            const sec: number[] = encodeU32(totalTables);
            for (const tbl of user.tables) appendBytes(sec, tbl);
            for (const tbl of adapter.tables) appendBytes(sec, tbl);
            appendSection(out, 4, sec);
        }
    }

    // Section 5: Memory
    {
        const sec: number[] = encodeU32(1);
        appendBytes(sec, encodedMemory0);
        appendSection(out, 5, sec);
    }

    // Section 6: Global
    {
        const totalGlobals = patchedUserGlobals.length + adapter.globals.length;
        if (totalGlobals > 0) {
            const sec: number[] = encodeU32(totalGlobals);
            for (const g of patchedUserGlobals) appendBytes(sec, g);
            for (const g of adapter.globals) appendBytes(sec, g);
            appendSection(out, 6, sec);
        }
    }

    // Section 7: Export
    {
        const publishedNames = new Set<string>(["memory"]);
        const exportsOut: WasmExportEntry[] = [{ name: "memory", kind: 0x02, idx: 0 }];

        for (const name of options.adapterExportsToPublish) {
            const entry = adapterExportMap.get(name);
            if (!entry) {
                throw new Error(`WASI adapter did not export required entrypoint "${name}"`);
            }
            if (!publishedNames.has(name)) {
                publishedNames.add(name);
                exportsOut.push({ name, kind: 0x00, idx: entry.finalIdx });
            }
        }

        if (options.preserveUserExports) {
            for (const name of options.preserveUserExports) {
                if (publishedNames.has(name)) continue;
                const entry = userExportMap.get(name);
                if (entry) {
                    publishedNames.add(name);
                    exportsOut.push({ name, kind: 0x00, idx: entry.finalIdx });
                }
            }
        }

        const sec: number[] = encodeU32(exportsOut.length);
        for (const exp of exportsOut) {
            appendBytes(sec, encodeString(exp.name));
            sec.push(exp.kind);
            appendBytes(sec, encodeU32(exp.idx));
        }
        appendSection(out, 7, sec);
    }

    // Section 8: Start (if present in user module)
    if (user.start !== undefined) {
        appendSection(out, 8, encodeU32(remapUserFunc(user.start)));
    }

    // Section 9: Element
    {
        const totalElems = user.elementSegments.length + adapter.elementSegments.length;
        if (totalElems > 0) {
            const sec: number[] = encodeU32(totalElems);
            for (const seg of user.elementSegments) {
                appendBytes(sec, rewriteElementSegment(seg, remapUserFunc, g => g));
            }
            for (const seg of adapter.elementSegments) {
                appendBytes(
                    sec,
                    rewriteElementSegment(seg, remapAdapterFunc, g => g + adapterGlobalOffset),
                );
            }
            appendSection(out, 9, sec);
        }
    }

    // Section 10: Code
    {
        const totalBodies = user.codeBodies.length + adapter.codeBodies.length;
        const sec: number[] = encodeU32(totalBodies);
        for (const body of user.codeBodies) {
            const rewritten = rewriteCodeBody(
                body,
                remapUserFunc,
                t => t + userTypeOffset,
                g => g,
            );
            appendBytes(sec, encodeU32(rewritten.length));
            appendBytes(sec, rewritten);
        }
        for (const body of adapter.codeBodies) {
            const rewritten = rewriteCodeBody(
                body,
                remapAdapterFunc,
                t => t + adapterTypeOffset,
                g => g + adapterGlobalOffset,
            );
            appendBytes(sec, encodeU32(rewritten.length));
            appendBytes(sec, rewritten);
        }
        appendSection(out, 10, sec);
    }

    // Section 11: Data
    {
        const totalData = user.dataSegments.length + adapter.dataSegments.length;
        if (totalData > 0) {
            const sec: number[] = encodeU32(totalData);
            for (const seg of user.dataSegments) appendBytes(sec, seg);
            for (const seg of adapter.dataSegments) appendBytes(sec, seg);
            appendSection(out, 11, sec);
        }
    }

    return new Uint8Array(out);
}

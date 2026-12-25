// =============================================================================
// Host Helpers — shared WASM memory utilities for builtin domain factories
// =============================================================================
// Extracted from host-functions.ts. These helpers are used by domain factory
// functions to interact with WASM linear memory (read/write strings, arrays,
// Result values, allocate heap space).

import type { EdictHostAdapter } from "../codegen/host-adapter.js";
import { ARRAY_MAGIC, STRING_MAGIC } from "../codegen/wasm-runtime-builtins.js";

// =============================================================================
// Shared runtime state — passed between host functions via closure
// =============================================================================

/** Mutable runtime state shared by all host functions during one execution. */
export interface RuntimeState {
    /** Captured stdout output parts. */
    outputParts: string[];
    /** Late-bound WASM instance — set after instantiation. */
    instance: WasmInstance | null;
    /** Optional sandbox directory for file IO. If unset, readFile/writeFile return Err. */
    sandboxDir?: string;
    /** Optional list of allowed hostnames for HTTP requests. If unset, all hosts are allowed. */
    allowedHosts?: string[];
    /** Per-execution arena for parsed JSON value handles (json_* builtins). */
    jsonNodes?: unknown[];
    /** Per-execution arena for persistent immutable string maps (map_* builtins). */
    mapNodes?: unknown[];
    /** Per-execution arena for persistent immutable byte ropes (bytes_* builtins). */
    bytesNodes?: unknown[];
    /** Per-execution cache: WASM string ptr → decoded JS string (strings are immutable). */
    strReadCache?: Map<number, string>;
    /** Fast flat-array cache for static data-segment strings (ptr < heapStart). */
    staticStrCache?: (string | undefined)[];
    /** Per-execution cache: WASM string ptr → 32-bit FNV-1a hash (paired with strReadCache). */
    strHashCache?: Map<number, number>;
    /** Per-execution intern table: short JS string → WASM string ptr (avoids duplicate heap allocations). */
    strWriteCache?: Map<string, number>;
    /** Cached __get_heap_start() constant (never changes after WASM instantiation). */
    heapStart?: number;
    /** Optional pre-parsed JS AST object for zero-overhead in-process json_parse(). */
    preloadedAst?: unknown;
    /** When true, bytes_to_base64 stores the raw Uint8Array in outputBytes and returns "". */
    rawBytesOut?: boolean;
    /** Raw binary output captured when rawBytesOut is true. */
    outputBytes?: Uint8Array;
    /** Cached linear-memory views (invalidated automatically when memory.grow detaches buffer). */
    memBuf?: ArrayBuffer;
    memU8?: Uint8Array;
    memDV?: DataView;
}

interface WasmInstance {
    readonly exports: {
        [key: string]: unknown;
        memory?: {
            readonly buffer: ArrayBuffer;
            grow?: (delta: number) => number;
        };
    };
}

/** Typed error thrown when a host-side heap allocation exceeds WASM memory bounds. */
export class EdictOomError extends Error {
    constructor(public heapUsed: number, public heapLimit: number) {
        super("edict_oom: heap exhausted");
    }
}

// =============================================================================
// Host context — unified context passed to domain factory functions
// =============================================================================

/**
 * Context passed to every host builtin factory function.
 * Bundles state, adapter, and shared encoder/decoder so each domain
 * doesn't need to create its own or take a different arg signature.
 */
export interface HostContext {
    state: RuntimeState;
    adapter: EdictHostAdapter;
    encoder: TextEncoder;
    decoder: TextDecoder;
}

// =============================================================================
// Memory helpers
// =============================================================================

export function getMemoryBuffer(state: RuntimeState): ArrayBuffer {
    return (state.instance!.exports.memory as { buffer: ArrayBuffer }).buffer;
}

function getMemoryViews(state: RuntimeState): { buf: ArrayBuffer; u8: Uint8Array; dv: DataView } {
    const buf = getMemoryBuffer(state);
    if (state.memBuf !== buf) {
        state.memBuf = buf;
        state.memU8 = new Uint8Array(buf);
        state.memDV = new DataView(buf);
        if (state.heapStart === undefined) {
            const getHeapStart = state.instance?.exports.__get_heap_start as (() => number) | undefined;
            state.heapStart = getHeapStart ? getHeapStart() : 0;
        }
    }
    return { buf, u8: state.memU8!, dv: state.memDV! };
}

/**
 * Centralized heap allocator with bounds checking.
 * Allocates `size` bytes (8-byte aligned) from the bump allocator,
 * throwing EdictOomError if the allocation would exceed WASM memory.
 */
export function allocateHeap(state: RuntimeState, size: number): number {
    const getHeapPtr = state.instance!.exports.__get_heap_ptr as () => number;
    const setHeapPtr = state.instance!.exports.__set_heap_ptr as (v: number) => void;
    const ptr = getHeapPtr();
    const aligned = (size + 7) & ~7;
    const newPtr = ptr + aligned;
    let memorySize = getMemoryBuffer(state).byteLength;
    if (newPtr > memorySize) {
        const mem = state.instance!.exports.memory;
        if (mem?.grow) {
            const curPages = memorySize >>> 16;
            const pagesNeeded = ((newPtr - memorySize) + 65535) >>> 16;
            const growPages = pagesNeeded > curPages ? pagesNeeded : curPages;
            try {
                let prev = mem.grow(growPages);
                if (prev === -1 && growPages > pagesNeeded) {
                    prev = mem.grow(pagesNeeded);
                }
                if (prev === -1) {
                    throw new EdictOomError(ptr, memorySize);
                }
                memorySize = getMemoryBuffer(state).byteLength;
            } catch (e) {
                if (e instanceof EdictOomError) throw e;
                // Geometric grow may throw RangeError on max-page cap; retry exact pagesNeeded
                if (growPages > pagesNeeded) {
                    try {
                        const prev = mem.grow(pagesNeeded);
                        if (prev === -1) throw new EdictOomError(ptr, memorySize);
                        memorySize = getMemoryBuffer(state).byteLength;
                    } catch (e2) {
                        if (e2 instanceof EdictOomError) throw e2;
                        throw new EdictOomError(ptr, memorySize);
                    }
                } else {
                    throw new EdictOomError(ptr, memorySize);
                }
            }
        }
        if (newPtr > memorySize) {
            throw new EdictOomError(ptr, memorySize);
        }
    }
    setHeapPtr(newPtr);
    return ptr;
}

/**
 * Reset the heap to its initial state (full arena wipe).
 * All heap-allocated data (records, arrays, strings, closures) is invalidated.
 * Use between logical execution phases on a reused WASM instance.
 */
export function resetHeap(state: RuntimeState): void {
    const heapReset = state.instance!.exports.__heap_reset as (() => void) | undefined;
    if (heapReset) {
        heapReset();
    }
    state.strReadCache?.clear();
    state.strHashCache?.clear();
    state.strWriteCache?.clear();
}

/**
 * Read current heap utilization — bytes used and total available.
 * Zero-cost (reads one WASM global + memory buffer size).
 */
export function getHeapUsage(state: RuntimeState): { used: number; total: number } {
    const getHeapPtr = state.instance!.exports.__get_heap_ptr as () => number;
    const getHeapStart = state.instance!.exports.__get_heap_start as (() => number) | undefined;
    const heapPtr = getHeapPtr();
    const heapStart = getHeapStart ? getHeapStart() : 0;
    const total = getMemoryBuffer(state).byteLength;
    return { used: heapPtr - heapStart, total };
}

/**
 * Mark/release wrapper — saves __heap_ptr, runs fn, restores.
 * Useful for host-side code that creates temporary WASM heap allocations
 * (e.g., intermediate string processing) that should be reclaimed after.
 */
export function withTemporaryHeap<T>(state: RuntimeState, fn: () => T): T {
    const getHeapPtr = state.instance!.exports.__get_heap_ptr as () => number;
    const setHeapPtr = state.instance!.exports.__set_heap_ptr as (v: number) => void;
    const saved = getHeapPtr();
    try {
        return fn();
    } finally {
        setHeapPtr(saved);
        state.strReadCache?.clear();
        state.strWriteCache?.clear();
    }
}

const MAX_INTERN_STR_LEN = 48;

/** Fast 32-bit FNV-1a hash for string keys. */
export function hashStringFnv1a(str: string): number {
    let h = 0x811C9DC5;
    for (let i = 0; i < str.length; i++) {
        h ^= str.charCodeAt(i);
        h = Math.imul(h, 0x01000193);
    }
    return h >>> 0;
}

/**
 * Read a length-prefixed string from WASM memory.
 * Memory format: [len:i32][data:bytes] at the given pointer.
 * Returns the decoded JS string (cached per execution since Edict strings are immutable).
 */
export function readString(state: RuntimeState, ptr: number, decoder: TextDecoder): string {
    const heapStart = state.heapStart;
    // Ultra-fast path: static interned string (ptr < heapStart) in flat array —
    // zero Map hash, zero DataView access, zero WASM export calls.
    if (heapStart !== undefined && ptr >= 0 && ptr < heapStart) {
        const sc = state.staticStrCache;
        if (sc) {
            const cached = sc[ptr];
            if (cached !== undefined) return cached;
        }
    }

    const { buf, u8, dv } = getMemoryViews(state);
    const hs = state.heapStart ?? 0;
    // Growable COW heap strings (tagged with STRING_MAGIC at ptr - 8) may be extended in place
    // when uniquely owned — never return a stale cached decode for them.
    const isGrowable = ptr >= hs + 8 && dv.getInt32(ptr - 8, true) === STRING_MAGIC;

    if (!isGrowable) {
        if (ptr >= 0 && ptr < hs) {
            const cached = state.staticStrCache?.[ptr];
            if (cached !== undefined) return cached;
        } else {
            const cache = state.strReadCache;
            if (cache) {
                const cached = cache.get(ptr);
                if (cached !== undefined) return cached;
            }
        }
    }
    const len = dv.getInt32(ptr, true); // little-endian
    const start = ptr + 4;
    let str: string;
    if (len === 0) {
        str = "";
    } else if (len <= 64) {
        // Zero-allocation ASCII fast path
        let isAscii = true;
        let s = "";
        for (let i = 0; i < len; i++) {
            const b = u8[start + i]!;
            if (b >= 128) {
                isAscii = false;
                break;
            }
            s += String.fromCharCode(b);
        }
        str = isAscii ? s : decoder.decode(new Uint8Array(buf, start, len));
    } else {
        str = decoder.decode(new Uint8Array(buf, start, len));
    }
    if (!isGrowable) {
        if (ptr >= 0 && ptr < hs) {
            if (!state.staticStrCache) state.staticStrCache = [];
            state.staticStrCache[ptr] = str;
        } else {
            if (!state.strReadCache) state.strReadCache = new Map();
            state.strReadCache.set(ptr, str);
        }
    }
    return str;
}

/**
 * Read a string from WASM memory together with its cached 32-bit FNV-1a hash.
 * Eliminates repeated hashing of interned/cached map keys across lookups.
 */
export function readStringWithHash(
    state: RuntimeState,
    ptr: number,
    decoder: TextDecoder,
): { str: string; hash: number } {
    const str = readString(state, ptr, decoder);
    const hs = state.heapStart ?? 0;
    const isGrowable = ptr >= hs + 8 && state.memDV !== undefined && state.memDV.getInt32(ptr - 8, true) === STRING_MAGIC;
    if (!isGrowable) {
        let hcache = state.strHashCache;
        if (hcache) {
            const h = hcache.get(ptr);
            if (h !== undefined) return { str, hash: h };
        } else {
            hcache = new Map();
            state.strHashCache = hcache;
        }
        const hash = hashStringFnv1a(str);
        hcache.set(ptr, hash);
        return { str, hash };
    }
    return { str, hash: hashStringFnv1a(str) };
}

/**
 * Write a string result into WASM memory as length-prefixed format:
 * [len:i32][data:bytes]. Advances __heap_ptr (8-byte aligned).
 * Short strings (<= 48 chars) are interned per execution for O(1) reuse and
 * pointer-equality fast paths in WASM __string_eq.
 * Returns ptr to the length header.
 */
export function writeStringResult(state: RuntimeState, str: string, encoder: TextEncoder): number {
    const slen = str.length;
    if (slen <= MAX_INTERN_STR_LEN) {
        let wcache = state.strWriteCache;
        if (wcache) {
            const existing = wcache.get(str);
            if (existing !== undefined) return existing;
        } else {
            wcache = new Map();
            state.strWriteCache = wcache;
        }
        // Check pure-ASCII fast path (avoids TextEncoder Uint8Array allocation)
        let ascii = true;
        for (let i = 0; i < slen; i++) {
            if (str.charCodeAt(i) >= 128) {
                ascii = false;
                break;
            }
        }
        let resultPtr: number;
        if (ascii) {
            resultPtr = allocateHeap(state, 4 + slen);
            const { u8, dv } = getMemoryViews(state);
            dv.setInt32(resultPtr, slen, true);
            const off = resultPtr + 4;
            for (let i = 0; i < slen; i++) {
                u8[off + i] = str.charCodeAt(i);
            }
        } else {
            const encoded = encoder.encode(str);
            resultPtr = allocateHeap(state, 4 + encoded.length);
            const { u8, dv } = getMemoryViews(state);
            dv.setInt32(resultPtr, encoded.length, true);
            u8.set(encoded, resultPtr + 4);
        }
        wcache.set(str, resultPtr);
        if (!state.strReadCache) state.strReadCache = new Map();
        state.strReadCache.set(resultPtr, str);
        return resultPtr;
    }
    const encoded = encoder.encode(str);
    const resultPtr = allocateHeap(state, 4 + encoded.length);
    const { u8, dv } = getMemoryViews(state);
    dv.setInt32(resultPtr, encoded.length, true);
    u8.set(encoded, resultPtr + 4);
    if (!state.strReadCache) state.strReadCache = new Map();
    state.strReadCache.set(resultPtr, str);
    return resultPtr;
}

/**
 * Allocate a new growable array on the WASM heap:
 * [ARRAY_MAGIC: i32][cap: i32][length: i32][elem0: i32]...
 * Advances __heap_ptr (8-byte aligned) and returns the array pointer (at length).
 */
export function writeArrayResult(state: RuntimeState, elements: number[]): number {
    const totalSize = 12 + elements.length * 4; // 8B header + 4B len + elements
    const basePtr = allocateHeap(state, totalSize);
    const { dv } = getMemoryViews(state);
    dv.setInt32(basePtr, ARRAY_MAGIC, true);
    dv.setInt32(basePtr + 4, elements.length, true);
    const resultPtr = basePtr + 8;
    dv.setInt32(resultPtr, elements.length, true); // write length
    for (let i = 0; i < elements.length; i++) {
        dv.setInt32(resultPtr + 4 + i * 4, elements[i]!, true);
    }
    return resultPtr;
}

/**
 * Allocate a Result value on the WASM heap: [tag: i32][pad(4)][value: i32][pad(4)]
 * tag=0 means Ok, tag=1 means Err. Total size = 16 bytes (matches enum layout).
 * Returns the pointer to the Result pair.
 */
export function writeResultValue(state: RuntimeState, tag: number, value: number): number {
    const ptr = allocateHeap(state, 16);
    const { dv } = getMemoryViews(state);
    dv.setInt32(ptr, tag, true);      // tag at offset 0
    dv.setInt32(ptr + 8, value, true); // value at offset 8 (matches EnumVariantLayout)
    return ptr;
}

/**
 * Format a Date using strftime-style tokens.
 * Supported: %Y (year), %m (month 01-12), %d (day 01-31),
 *            %H (hour 00-23), %M (min 00-59), %S (sec 00-59), %% (literal %)
 */
export function formatDateString(date: Date, fmt: string): string {
    const pad2 = (n: number): string => String(n).padStart(2, "0");
    let result = "";
    let i = 0;
    while (i < fmt.length) {
        if (fmt[i] === "%" && i + 1 < fmt.length) {
            const token = fmt[i + 1];
            switch (token) {
                case "Y": result += String(date.getUTCFullYear()); break;
                case "m": result += pad2(date.getUTCMonth() + 1); break;
                case "d": result += pad2(date.getUTCDate()); break;
                case "H": result += pad2(date.getUTCHours()); break;
                case "M": result += pad2(date.getUTCMinutes()); break;
                case "S": result += pad2(date.getUTCSeconds()); break;
                case "%": result += "%"; break;
                default: result += "%" + token; break; // unknown token → pass through
            }
            i += 2;
        } else {
            result += fmt[i];
            i++;
        }
    }
    return result;
}

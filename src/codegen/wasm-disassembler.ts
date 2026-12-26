// =============================================================================
// Pure-Edict WASM-to-WAT Disassembler Loader (dist/wat-disassembler.wasm)
// =============================================================================
// Lean, zero-Stage-0 wrapper around the 0-import pure-Edict WAT disassembler
// compiled from `bootstrap/wat-disassembler.edict.json`.
//
// Reuses a single cached `WebAssembly.Instance` and rewinds `__heap_ptr` to
// `__heap_start` via `__heap_reset` between calls for microsecond latency and
// zero WASM memory growth across repeated invocations.
//
// Browser / QuickJS safe: lazy `readFileSync` is guarded against shimmed or
// absent `node:fs`, and callers without filesystem access can inject the binary
// directly via `setWatDisassemblerWasmBytes(bytes)`.

import { readFileSync } from "node:fs";

/* eslint-disable @typescript-eslint/no-namespace */
declare namespace WebAssembly {
    interface Memory {
        readonly buffer: ArrayBuffer;
        grow(delta: number): number;
    }
    interface Exports {
        [key: string]: unknown;
        memory?: Memory;
    }
    interface Module {}
    interface Instance {
        readonly exports: Exports;
    }
}
declare const WebAssembly: {
    Module: new (bytes: Uint8Array) => WebAssembly.Module;
    Instance: new (mod: WebAssembly.Module, imports?: Record<string, Record<string, unknown>>) => WebAssembly.Instance;
};

interface NodeUtf8Buffer {
    utf8Slice?: (start: number, end: number) => string;
    toString(encoding: string, start?: number, end?: number): string;
}

interface DisassemblerRuntime {
    readonly instance: WebAssembly.Instance;
    readonly memory: WebAssembly.Memory;
    readonly alloc: (size: number) => number;
    readonly disassembleWasm: (bytesPtr: number) => number;
    readonly heapReset: () => void;
    readonly getHeapStart: (() => number) | null;
    readonly getHeapPtr: (() => number) | null;
    buf: ArrayBuffer;
    dv: DataView;
    u8: Uint8Array;
    nodeBuf: NodeUtf8Buffer | null;
}

/** Heap and linear memory snapshot for the cached disassembler instance. */
export interface PureWatDisassemblerHeapStats {
    /** Total linear memory size in bytes. */
    memoryBytes: number;
    /** Total linear memory size in 64 KiB WASM pages. */
    memoryPages: number;
    /** Base heap pointer (`__heap_start`) in bytes. */
    heapStart: number;
    /** Current bump allocator pointer (`__heap_ptr`) in bytes. */
    heapPtr: number;
}

const ERROR_PREFIX = ";; error: ";
const TEXT_DECODER = new TextDecoder("utf-8", { fatal: false });
const HAS_NODE_BUFFER = typeof Buffer !== "undefined" && typeof Buffer.from === "function";

let cachedModule: WebAssembly.Module | null | undefined = undefined;
let cachedRuntime: DisassemblerRuntime | null = null;

function createNodeBufferView(buf: ArrayBuffer): NodeUtf8Buffer | null {
    if (!HAS_NODE_BUFFER) return null;
    return Buffer.from(buf) as unknown as NodeUtf8Buffer;
}

function syncViews(rt: DisassemblerRuntime): DisassemblerRuntime {
    const buf = rt.memory.buffer;
    if (rt.buf !== buf) {
        rt.buf = buf;
        rt.dv = new DataView(buf);
        rt.u8 = new Uint8Array(buf);
        rt.nodeBuf = createNodeBufferView(buf);
    }
    return rt;
}

function decodeUtf8(rt: DisassemblerRuntime, start: number, len: number): string {
    if (len <= 0) return "";
    if (rt.nodeBuf !== null) {
        if (typeof rt.nodeBuf.utf8Slice === "function") {
            return rt.nodeBuf.utf8Slice(start, start + len);
        }
        return rt.nodeBuf.toString("utf8", start, start + len);
    }
    return TEXT_DECODER.decode(rt.u8.subarray(start, start + len));
}

function loadDisassemblerModule(): WebAssembly.Module | null {
    if (cachedModule !== undefined) return cachedModule;
    if (typeof WebAssembly === "undefined" || typeof readFileSync !== "function") {
        cachedModule = null;
        return null;
    }
    try {
        const base = typeof import.meta !== "undefined" && import.meta.url ? import.meta.url : null;
        if (!base || !base.startsWith("file:")) {
            cachedModule = null;
            return null;
        }
        const candidates = [
            new URL("../wat-disassembler.wasm", base),
            new URL("../../dist/wat-disassembler.wasm", base),
        ];
        for (const candidate of candidates) {
            try {
                const bytes = readFileSync(candidate);
                if (bytes instanceof Uint8Array && bytes.byteLength >= 8) {
                    cachedModule = new WebAssembly.Module(bytes);
                    return cachedModule;
                }
            } catch {
                // Try next candidate path
            }
        }
        cachedModule = null;
        return null;
    } catch {
        cachedModule = null;
        return null;
    }
}

function getRuntime(): DisassemblerRuntime {
    if (cachedRuntime !== null) return cachedRuntime;

    const mod = loadDisassemblerModule();
    if (mod === null) {
        throw new Error(
            "wasm_disassemble: pure-Edict WAT disassembler binary (dist/wat-disassembler.wasm) is not available",
        );
    }

    const instance = new WebAssembly.Instance(mod, {});
    const exports = instance.exports;
    const memory = exports.memory;
    const alloc = exports.__alloc as ((size: number) => number) | undefined;
    const disassembleWasm = exports.disassemble_wasm as ((bytesPtr: number) => number) | undefined;

    if (!memory || typeof alloc !== "function" || typeof disassembleWasm !== "function") {
        throw new Error(
            "wasm_disassemble: invalid wat-disassembler.wasm module (missing memory, __alloc, or disassemble_wasm export)",
        );
    }

    const rawHeapReset = exports.__heap_reset as (() => void) | undefined;
    const rawSetHeapPtr = exports.__set_heap_ptr as ((ptr: number) => void) | undefined;
    const rawGetHeapStart = exports.__get_heap_start as (() => number) | undefined;
    const rawGetHeapPtr = exports.__get_heap_ptr as (() => number) | undefined;

    let heapReset: () => void;
    if (typeof rawHeapReset === "function") {
        heapReset = rawHeapReset;
    } else if (typeof rawSetHeapPtr === "function" && typeof rawGetHeapStart === "function") {
        const start = rawGetHeapStart();
        heapReset = () => rawSetHeapPtr(start);
    } else {
        // Fallback if a custom binary omits heap reset exports: discard cached instance
        heapReset = () => {
            cachedRuntime = null;
        };
    }

    const buf = memory.buffer;
    cachedRuntime = {
        instance,
        memory,
        alloc,
        disassembleWasm,
        heapReset,
        getHeapStart: typeof rawGetHeapStart === "function" ? rawGetHeapStart : null,
        getHeapPtr: typeof rawGetHeapPtr === "function" ? rawGetHeapPtr : null,
        buf,
        dv: new DataView(buf),
        u8: new Uint8Array(buf),
        nodeBuf: createNodeBufferView(buf),
    };
    return cachedRuntime;
}

/**
 * Supply the compiled pure-Edict WAT disassembler WASM binary in memory
 * (for browser/worker runtimes or tests without `dist/wat-disassembler.wasm` on disk).
 *
 * Replaces any previously loaded module and resets the cached WASM instance.
 *
 * @param bytes - Valid 0-import `wat-disassembler.wasm` binary bytes
 */
export function setWatDisassemblerWasmBytes(bytes: Uint8Array): void {
    if (typeof WebAssembly === "undefined") {
        throw new Error("wasm_disassemble: WebAssembly is not available in this runtime");
    }
    cachedModule = new WebAssembly.Module(bytes);
    cachedRuntime = null;
}

/**
 * Returns `true` if the pure-Edict WAT disassembler WASM binary is loaded
 * (via `setWatDisassemblerWasmBytes` or `dist/wat-disassembler.wasm` on disk).
 *
 * @returns `true` when `disassembleWasmToWat` is ready to run
 */
export function isPureWatDisassemblerAvailable(): boolean {
    return loadDisassemblerModule() !== null;
}

/**
 * Returns linear memory and bump-allocator heap stats for the cached pure-Edict
 * WAT disassembler instance, or `null` if no instance has been created yet.
 *
 * @returns Memory/heap snapshot or `null`
 */
export function getPureWatDisassemblerHeapStats(): PureWatDisassemblerHeapStats | null {
    if (cachedRuntime === null) return null;
    const memoryBytes = cachedRuntime.memory.buffer.byteLength;
    return {
        memoryBytes,
        memoryPages: memoryBytes >>> 16,
        heapStart: cachedRuntime.getHeapStart ? cachedRuntime.getHeapStart() : 0,
        heapPtr: cachedRuntime.getHeapPtr ? cachedRuntime.getHeapPtr() : 0,
    };
}

/**
 * Disassemble a WebAssembly binary (`Uint8Array`) into WAT text using the
 * pure-Edict 0-import WASM disassembler without mutating `wasmBytes`.
 *
 * Reuses a cached WASM instance and rewinds `__heap_ptr` to `__heap_start`
 * after each call so repeated invocations grow zero memory pages.
 *
 * @param wasmBytes - Raw WebAssembly binary bytes
 * @returns Disassembled WAT text
 */
export function disassembleWasmToWat(wasmBytes: Uint8Array): string {
    const rt = getRuntime();
    let wat: string;

    try {
        const len = wasmBytes.byteLength;
        const ptr = rt.alloc(4 + len);
        const inViews = syncViews(rt);
        inViews.dv.setInt32(ptr, len, true);
        inViews.u8.set(wasmBytes, ptr + 4);

        const outPtr = rt.disassembleWasm(ptr);
        const outViews = syncViews(rt);
        const outLen = outViews.dv.getInt32(outPtr, true);
        wat = decodeUtf8(outViews, outPtr + 4, outLen);
    } catch (err) {
        // Discard instance after a WASM trap/OOM so subsequent calls start clean
        cachedRuntime = null;
        throw err;
    } finally {
        if (cachedRuntime === rt) {
            rt.heapReset();
        }
    }

    if (wat.startsWith(ERROR_PREFIX)) {
        throw new Error(wat.slice(ERROR_PREFIX.length));
    }
    return wat;
}

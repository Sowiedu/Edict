// =============================================================================
// String Table — Linear memory string interning for WASM codegen
// =============================================================================
// Collects all string literals at compile time, deduplicates them, and
// produces binaryen MemorySegment entries for the data section.
//
// Memory format: each string is stored as [len:i32][data:bytes]
// The returned offset points to the length header.
// To read the string data, add 4 to the offset.

import * as binaryen from "./wasm-encoder.js";

export interface InternedString {
    /** Byte offset in linear memory (points to the 4-byte length header) */
    offset: number;
    /** Byte length (UTF-8) of the string data (NOT including the 4-byte header) */
    length: number;
}

const TEXT_ENCODER = new TextEncoder();

interface CachedInternedString {
    info: InternedString;
    bytes: Uint8Array;
}

export class StringTable {
    private strings: Map<string, CachedInternedString> = new Map();
    private rawSegments: Map<string, { offset: number; bytes: Uint8Array }> = new Map();
    private nextOffset: number;

    /**
     * @param baseOffset Starting byte offset in linear memory (default 0).
     *                   Reserve space for other data before strings if needed.
     */
    constructor(baseOffset: number = 0) {
        this.nextOffset = baseOffset;
    }

    /**
     * Intern a string. Returns the (offset, length) pair.
     * Deduplicates: identical strings share the same memory.
     * The offset points to the 4-byte length header; data starts at offset+4.
     */
    intern(str: string): InternedString {
        const existing = this.strings.get(str);
        if (existing) return existing.info;

        const bytes = TEXT_ENCODER.encode(str);
        const info: InternedString = {
            offset: this.nextOffset,
            length: bytes.length,
        };
        this.strings.set(str, { info, bytes });
        this.nextOffset += 4 + bytes.length; // 4-byte header + data
        return info;
    }

    /**
     * Intern a raw read-only byte blob (such as a precompiled static regex NFA)
     * at an aligned byte offset in linear memory. Deduplicates by `key`.
     */
    internRawBytes(key: string, bytes: Uint8Array, align: number = 4): number {
        const existing = this.rawSegments.get(key);
        if (existing) return existing.offset;

        const mask = align > 1 ? align - 1 : 0;
        if (mask > 0) {
            this.nextOffset = (this.nextOffset + mask) & ~mask;
        }
        const offset = this.nextOffset;
        this.rawSegments.set(key, { offset, bytes });
        this.nextOffset += bytes.length;
        return offset;
    }

    /**
     * Total bytes used by all interned strings and raw data blobs.
     */
    get totalBytes(): number {
        return this.nextOffset;
    }

    /**
     * Number of unique strings interned.
     */
    get size(): number {
        return this.strings.size;
    }

    /**
     * Produce binaryen MemorySegment[] for setMemory.
     * Each string gets its own segment: [len:i32][data:bytes].
     */
    toMemorySegments(mod: binaryen.Module): binaryen.MemorySegment[] {
        const segments: binaryen.MemorySegment[] = [];
        for (const { info, bytes } of this.strings.values()) {
            // Build [len:i32 LE][data:bytes]
            const buf = new Uint8Array(4 + bytes.length);
            const view = new DataView(buf.buffer);
            view.setInt32(0, bytes.length, true); // little-endian length header
            buf.set(bytes, 4);
            segments.push({
                offset: mod.i32.const(info.offset),
                data: buf,
                passive: false,
            });
        }
        for (const { offset, bytes } of this.rawSegments.values()) {
            segments.push({
                offset: mod.i32.const(offset),
                data: bytes,
                passive: false,
            });
        }
        return segments;
    }
}

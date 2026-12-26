// =============================================================================
// Round 20 Pure-WASM SWAR String Builtins & O(1) string_byte_at (p19-2a, p19-3a)
// =============================================================================
// Verifies:
//   1. Exact 100% parity (native WASM === wasm-interpreter === JS String methods)
//      for string_replace, string_contains, string_indexOf, and string_contains_ci
//      across empty/1B/2B/3B/4B/7B/8B/9B/16B/39B/5KB strings, needle lengths 0..32,
//      0/1/2/many matches, overlapping needles, shrinking/growing/empty replacements,
//      single-byte mismatch at every offset, and multi-byte UTF-8 / emoji strings.
//   2. 0-match string_replace returns inputPtr directly with 0 B heap allocated.
//   3. Zero-import O(1) string_byte_at on ASCII, UTF-8 multi-byte bytes, negative/OOB
//      indices (-1), empty string (-1), zero allocations, Stage 2 sentinel extraction
//      (0 calls), and full Edict check/compile/run pipeline.
//   4. Stage 2 single-body sentinel extraction for all 5 generators.
//   5. Microbenchmarks for 5 chained string_replace calls (39 B, 0-match & 2-match)
//      and string_contains (30 B & 4 KB) with CI-safe ceilings.

import { describe, it, expect } from "vitest";
import * as binaryen from "../../src/codegen/wasm-encoder.js";
import {
    generateStringReplace,
    generateStringContains,
    generateStringIndexOf,
    generateStringContainsCi,
    generateStringByteAt,
    WASM_NATIVE_STRING_GENERATORS,
    WASM_NATIVE_ROUND20_STRING_GENERATORS,
} from "../../src/codegen/wasm-runtime-builtins.js";
import { wasmInstantiate } from "../../src/codegen/wasm-interpreter.js";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import { runDirect } from "../../src/codegen/runner.js";
import type { EdictModule } from "../../src/ast/nodes.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Emit the standard bump allocator `__alloc` used by Edict codegen. */
function emitAllocHelper(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    const size = 0, ptr = 1, newPtr = 2, curPages = 3, pagesNeeded = 4, growPages = 5;
    const body = mod.block(null, [
        mod.local.set(ptr, mod.global.get("__heap_ptr", i32)),
        mod.local.set(
            newPtr,
            mod.i32.add(
                mod.local.get(ptr, i32),
                mod.i32.and(mod.i32.add(mod.local.get(size, i32), mod.i32.const(7)), mod.i32.const(-8)),
            ),
        ),
        mod.local.set(curPages, mod.mem.size()),
        mod.if(
            mod.i32.gt_s(
                mod.local.get(newPtr, i32),
                mod.i32.shl(mod.local.get(curPages, i32), mod.i32.const(16)),
            ),
            mod.block(null, [
                mod.local.set(
                    pagesNeeded,
                    mod.i32.shr_u(
                        mod.i32.add(
                            mod.i32.sub(
                                mod.local.get(newPtr, i32),
                                mod.i32.shl(mod.local.get(curPages, i32), mod.i32.const(16)),
                            ),
                            mod.i32.const(65535),
                        ),
                        mod.i32.const(16),
                    ),
                ),
                mod.local.set(
                    growPages,
                    mod.if(
                        mod.i32.gt_s(mod.local.get(pagesNeeded, i32), mod.local.get(curPages, i32)),
                        mod.local.get(pagesNeeded, i32),
                        mod.local.get(curPages, i32),
                    ),
                ),
                mod.if(
                    mod.i32.eq(mod.mem.grow(mod.local.get(growPages, i32)), mod.i32.const(-1)),
                    mod.if(
                        mod.i32.eq(mod.mem.grow(mod.local.get(pagesNeeded, i32)), mod.i32.const(-1)),
                        mod.unreachable(),
                    ),
                ),
            ], binaryen.none),
        ),
        mod.global.set("__heap_ptr", mod.local.get(newPtr, i32)),
        mod.local.get(ptr, i32),
    ], i32);
    mod.addFunction("__alloc", binaryen.createType([i32]), i32, [i32, i32, i32, i32, i32], body);
}

interface StringHarness {
    nativeExports: Record<string, unknown>;
    interpExports: Record<string, unknown>;
    allocString: (ex: Record<string, unknown>, s: string) => number;
    readString: (ex: Record<string, unknown>, ptr: number) => string;
    getHeapPtr: (ex: Record<string, unknown>) => number;
    resetHeap: (ex: Record<string, unknown>, mark: number) => void;
}

async function buildStringHarness(): Promise<StringHarness> {
    const mod = new binaryen.Module();
    mod.setMemory(8, 1024, "memory", []);
    mod.addGlobal("__heap_start", binaryen.i32, false, mod.i32.const(16));
    mod.addGlobal("__heap_ptr", binaryen.i32, true, mod.i32.const(16));

    emitAllocHelper(mod);
    mod.addFunctionExport("__alloc", "__alloc");
    mod.addFunction(
        "__get_heap_ptr",
        binaryen.none,
        binaryen.i32,
        [],
        mod.global.get("__heap_ptr", binaryen.i32),
    );
    mod.addFunctionExport("__get_heap_ptr", "__get_heap_ptr");
    mod.addFunction(
        "__reset_heap",
        binaryen.createType([binaryen.i32]),
        binaryen.none,
        [],
        mod.global.set("__heap_ptr", mod.local.get(0, binaryen.i32)),
    );
    mod.addFunctionExport("__reset_heap", "__reset_heap");

    const fns: [string, (m: binaryen.Module) => void][] = [
        ["string_replace", generateStringReplace],
        ["string_contains", generateStringContains],
        ["string_indexOf", generateStringIndexOf],
        ["string_contains_ci", generateStringContainsCi],
        ["string_byte_at", generateStringByteAt],
    ];
    for (const [name, gen] of fns) {
        gen(mod);
        mod.addFunctionExport(name, name);
    }

    const wasmBytes = mod.emitBinary();
    const wasmModule = new WebAssembly.Module(wasmBytes as BufferSource);
    const nativeInst = await WebAssembly.instantiate(wasmModule, {});
    const interpInst = wasmInstantiate(wasmBytes, {}, { maxSteps: 50_000_000 });

    const allocString = (ex: Record<string, unknown>, s: string): number => {
        const bytes = encoder.encode(s);
        const alloc = ex.__alloc as (n: number) => number;
        const ptr = alloc(4 + bytes.length);
        const mem = ex.memory as { buffer: ArrayBuffer };
        new DataView(mem.buffer).setInt32(ptr, bytes.length, true);
        new Uint8Array(mem.buffer).set(bytes, ptr + 4);
        return ptr;
    };

    const readString = (ex: Record<string, unknown>, ptr: number): string => {
        const mem = ex.memory as { buffer: ArrayBuffer };
        const len = new DataView(mem.buffer).getInt32(ptr, true);
        return decoder.decode(new Uint8Array(mem.buffer, ptr + 4, len).slice());
    };

    const getHeapPtr = (ex: Record<string, unknown>): number =>
        (ex.__get_heap_ptr as () => number)();

    const resetHeap = (ex: Record<string, unknown>, mark: number): void => {
        (ex.__reset_heap as (m: number) => void)(mark);
    };

    return {
        nativeExports: nativeInst.exports as Record<string, unknown>,
        interpExports: interpInst.instance.exports,
        allocString,
        readString,
        getHeapPtr,
        resetHeap,
    };
}

function runBoth<T>(h: StringHarness, fn: (ex: Record<string, unknown>) => T): T {
    const nativeRes = fn(h.nativeExports);
    const interpRes = fn(h.interpExports);
    expect(interpRes).toEqual(nativeRes);
    return nativeRes;
}

function extractCodeSectionBodies(wasm: Uint8Array): Uint8Array[] {
    let pos = 8;
    const readU32 = (): number => {
        let result = 0;
        let shift = 0;
        while (true) {
            const b = wasm[pos++]!;
            result |= (b & 0x7f) << shift;
            if ((b & 0x80) === 0) return result >>> 0;
            shift += 7;
        }
    };
    while (pos < wasm.length) {
        const secId = wasm[pos++]!;
        const secLen = readU32();
        const secEnd = pos + secLen;
        if (secId === 10) {
            const count = readU32();
            const bodies: Uint8Array[] = [];
            for (let k = 0; k < count; k++) {
                const bodyLen = readU32();
                bodies.push(wasm.subarray(pos, pos + bodyLen));
                pos += bodyLen;
            }
            return bodies;
        }
        pos = secEnd;
    }
    throw new Error("Code section not found");
}

function verifyLeafSentinelExtraction(
    label: string,
    gen: (mod: binaryen.Module) => void,
): { bodyLength: number } {
    const i32 = binaryen.i32;

    const standalone = new binaryen.Module();
    standalone.setMemory(1, 16, "memory");
    gen(standalone);
    const standaloneWasm = standalone.emitBinary();
    const standaloneCompiled = new WebAssembly.Module(standaloneWasm as BufferSource);
    expect(WebAssembly.Module.imports(standaloneCompiled), `${label} standalone imports`).toEqual([]);
    const standaloneBodies = extractCodeSectionBodies(standaloneWasm);
    expect(standaloneBodies.length, `${label} must emit exactly 1 function body`).toBe(1);

    const compileWithOffset = (baseIdx: number): Uint8Array => {
        const m = new binaryen.Module();
        m.setMemory(1, 16, "memory");
        m.addGlobal("__heap_start", i32, false, m.i32.const(1024));
        m.addGlobal("__heap_ptr", i32, true, m.i32.const(1024));
        for (let i = 0; i < baseIdx; i++) {
            m.addFunctionImport(`__pad_${i}`, "p", `p${i}`, binaryen.none, binaryen.none);
        }
        m.addFunctionImport("__alloc", "p", "__alloc", binaryen.createType([i32]), i32);
        gen(m);
        const wasm = m.emitBinary();
        new WebAssembly.Module(wasm as BufferSource);
        const bodies = extractCodeSectionBodies(wasm);
        expect(bodies.length, `${label} sentinel body count`).toBe(1);
        return bodies[0]!;
    };

    const b1 = compileWithOffset(1);
    const b2 = compileWithOffset(5);
    expect(Buffer.from(b1).equals(Buffer.from(b2)), `${label} must have 0 call instructions`).toBe(true);
    return { bodyLength: standaloneBodies[0]!.length };
}

function verifyAllocOnlySentinelExtraction(
    label: string,
    gen: (mod: binaryen.Module) => void,
): { bodyLength: number; allocCallSites: number } {
    const i32 = binaryen.i32;
    const compileWithAllocIdx = (allocIdx: number): Uint8Array => {
        const m = new binaryen.Module();
        m.setMemory(1, 16, "memory");
        m.addGlobal("__heap_start", i32, false, m.i32.const(1024));
        m.addGlobal("__heap_ptr", i32, true, m.i32.const(1024));
        for (let i = 0; i < allocIdx; i++) {
            m.addFunctionImport(`__pad_${i}`, "p", `p${i}`, binaryen.none, binaryen.none);
        }
        m.addFunctionImport("__alloc", "p", "__alloc", binaryen.createType([i32]), i32);
        gen(m);
        const wasm = m.emitBinary();
        new WebAssembly.Module(wasm as BufferSource);
        const bodies = extractCodeSectionBodies(wasm);
        expect(bodies.length, `${label} must emit exactly 1 function body`).toBe(1);
        return bodies[0]!;
    };

    const bA = compileWithAllocIdx(3);
    const bB = compileWithAllocIdx(11);
    expect(bA.length, `${label} sentinel body length must match across single-byte LEB128 offsets`).toBe(bB.length);
    const diffs: number[] = [];
    for (let k = 0; k < bA.length; k++) {
        if (bA[k] !== bB[k]) {
            expect(bA[k]).toBe(3);
            expect(bB[k]).toBe(11);
            expect(k).toBeGreaterThan(0);
            expect(bA[k - 1]).toBe(0x10); // WASM call opcode
            diffs.push(k);
        }
    }
    expect(diffs.length, `${label} must have at least 1 __alloc call site`).toBeGreaterThanOrEqual(1);
    return { bodyLength: bA.length, allocCallSites: diffs.length };
}

function asciiLower(s: string): string {
    let out = "";
    for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        out += c >= 65 && c <= 90 ? String.fromCharCode(c + 32) : s[i]!;
    }
    return out;
}

function refContainsCi(haystack: string, needle: string): number {
    if (needle.length === 0) return 1;
    return asciiLower(haystack).includes(asciiLower(needle)) ? 1 : 0;
}

// =============================================================================
// 1. Exports & Stage 2 Single-Body Sentinel Extraction
// =============================================================================

describe("Round 20 exports and Stage 2 single-body sentinel extraction", () => {
    it("exports generateStringByteAt and WASM_NATIVE_ROUND20_STRING_GENERATORS", () => {
        expect(WASM_NATIVE_ROUND20_STRING_GENERATORS).toBeInstanceOf(Map);
        expect([...WASM_NATIVE_ROUND20_STRING_GENERATORS.keys()]).toEqual(["string_byte_at"]);
        expect(WASM_NATIVE_ROUND20_STRING_GENERATORS.get("string_byte_at")).toBe(generateStringByteAt);
        expect(WASM_NATIVE_STRING_GENERATORS.string_byte_at).toBe(generateStringByteAt);
    });

    it("extracts all 5 generators via Stage 2 sentinels (0-call leaves + __alloc-only string_replace)", () => {
        const sba = verifyLeafSentinelExtraction("string_byte_at", generateStringByteAt);
        const sc = verifyLeafSentinelExtraction("string_contains", generateStringContains);
        const sio = verifyLeafSentinelExtraction("string_indexOf", generateStringIndexOf);
        const scci = verifyLeafSentinelExtraction("string_contains_ci", generateStringContainsCi);
        const srep = verifyAllocOnlySentinelExtraction("string_replace", generateStringReplace);

        expect(sba.bodyLength).toBeLessThanOrEqual(32);
        expect(sc.bodyLength).toBeLessThan(700);
        expect(sio.bodyLength).toBeLessThan(850);
        expect(scci.bodyLength).toBeLessThan(700);
        expect(srep.bodyLength).toBeLessThan(1500);
        expect(srep.allocCallSites).toBe(1);

        console.log(
            `[R20 body sizes] string_byte_at=${sba.bodyLength}B, string_contains=${sc.bodyLength}B, ` +
            `string_indexOf=${sio.bodyLength}B, string_contains_ci=${scci.bodyLength}B, ` +
            `string_replace=${srep.bodyLength}B (allocSites=${srep.allocCallSites})`,
        );
    });
});

// =============================================================================
// 2. string_replace: Dual-Runtime + JS Parity & 0-Match Zero-Alloc Fast Path
// =============================================================================

describe("p19-2a: fast SWAR + bulk memory.copy string_replace", () => {
    it("matches native WASM === wasm-interpreter === JS replaceAll across lengths, overlaps, and UTF-8", async () => {
        const h = await buildStringHarness();
        const cases: [string, string, string][] = [
            // Empty & short strings (0..8 B)
            ["", "", "x"],
            ["", "a", "b"],
            ["a", "", "x"],
            ["a", "a", "b"],
            ["a", "a", ""],
            ["a", "b", "c"],
            ["a", "ab", "c"],
            ["ab", "a", "XYZ"],
            ["ab", "b", "XYZ"],
            ["ab", "ab", ""],
            ["ab", "ab", "abcdef"],
            ["abc", "bc", "1234"],
            ["abcd", "abcd", "Z"],
            ["abcdefgh", "h", "H"],
            ["abcdefgh", "a", "A"],
            ["abcdefgh", "def", ""],
            ["abcdefgh", "xyz", "000"],
            // Overlapping needles
            ["aaaa", "aa", "X"],
            ["aaaaa", "aa", "X"],
            ["aaaaaa", "aa", "abc"],
            ["ababa", "aba", "Z"],
            ["abababa", "aba", "12"],
            ["aaa", "a", ""],
            ["aaa", "a", "aa"],
            // Exact 39 B strings with 0, 1, 2, many matches
            ["the quick brown fox jumps over lazy dog", "&amp;", "&"],
            ["alpha &amp; beta &amp; gamma delta eps!", "&amp;", "&"],
            ["alpha &lt; beta &gt; gamma &quot; done!", "&lt;", "<"],
            ["0123456789abcdef0123456789abcdef0123456", "0123456789abcdef", "Z"],
            // False first-byte prefix matches
            ["&a&b&am&amp&amp;&c&d&amp;", "&amp;", "&"],
            ["aaaaaaaaabaaaaaaaaabaaaa", "aaaaab", "!"],
            ["xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx", "xxxxY", "Z"],
            // Long needles (9B, 12B, 13B, 16B, 17B, 25B) exercising i64 mid loop + overlapping tails
            ["prefix-123456789-mid-123456789-suffix", "123456789", "N9"],
            ["prefix-0123456789ab-end", "0123456789ab", "N12"],
            ["prefix-0123456789abc-mid-0123456789abc-end", "0123456789abc", "N13"],
            ["__0123456789abcdef__0123456789abcdef__", "0123456789abcdef", "N16"],
            ["__0123456789abcdefG__0123456789abcdefG__", "0123456789abcdefG", "N17"],
            ["A".repeat(20) + "0123456789abcdefghijklmno" + "B".repeat(20), "0123456789abcdefghijklmno", "LONG_OK"],
            // Multi-byte UTF-8 and emojis
            ["café au café et crème brûlée", "é", "e"],
            ["🚀->🚀->🔥->🚀", "🚀", "star"],
            ["日本語テスト日本語", "日本語", "JP"],
            ["😀🎉😀🎉😀", "😀🎉", "OK"],
            // 5 KB string with sparse and dense replacements
            ["abcd_".repeat(1024), "abcd_", "X"],
            ["a".repeat(2500) + "NEEDLE_16_BYTES!" + "b".repeat(2500), "NEEDLE_16_BYTES!", "REPLACED"],
            ["x".repeat(5120), "not_present_at_all", "Y"],
        ];

        for (const [str, search, repl] of cases) {
            const expected = search.length === 0 ? str : str.replaceAll(search, repl);
            const actual = runBoth(h, (ex) => {
                const mark = h.getHeapPtr(ex);
                try {
                    const sPtr = h.allocString(ex, str);
                    const kPtr = h.allocString(ex, search);
                    const rPtr = h.allocString(ex, repl);
                    const outPtr = (ex.string_replace as (a: number, b: number, c: number) => number)(sPtr, kPtr, rPtr);
                    return h.readString(ex, outPtr);
                } finally {
                    h.resetHeap(ex, mark);
                }
            });
            expect(actual, `replace(${JSON.stringify(str.slice(0, 40))}, ${JSON.stringify(search)}, ${JSON.stringify(repl)})`).toBe(expected);
        }
    });

    it("returns inputPtr unchanged with 0 B heap allocated on every 0-match / empty-needle / oversized-needle call", async () => {
        const h = await buildStringHarness();
        const zeroMatchCases: [string, string, string][] = [
            ["", "", "x"],
            ["", "a", "b"],
            ["hello world", "", "x"],
            ["short", "much longer needle", "y"],
            ["the quick brown fox jumps over lazy dog", "&amp;", "&"],
            ["the quick brown fox jumps over lazy dog", "Z", "z"],
            ["the quick brown fox jumps over lazy dog", "qx", "QX"],
            ["the quick brown fox jumps over lazy dog", "fox!", "FOX"],
            ["&a&b&am&amp&x&y&z&1&2&3&4&5&6&7&8&9", "&amp;", "&"],
            ["café 🚀 日本語", "missing", "x"],
            ["A".repeat(5120), "B", "C"],
            ["A".repeat(5120), "AAAAAAAAAAAAAAAB", "C"],
        ];

        for (const [str, search, repl] of zeroMatchCases) {
            const res = runBoth(h, (ex) => {
                const mark = h.getHeapPtr(ex);
                try {
                    const sPtr = h.allocString(ex, str);
                    const kPtr = h.allocString(ex, search);
                    const rPtr = h.allocString(ex, repl);
                    const heapBefore = h.getHeapPtr(ex);
                    const outPtr = (ex.string_replace as (a: number, b: number, c: number) => number)(sPtr, kPtr, rPtr);
                    const heapAfter = h.getHeapPtr(ex);
                    return {
                        samePtr: outPtr === sPtr,
                        bytesAllocated: heapAfter - heapBefore,
                        text: h.readString(ex, outPtr),
                    };
                } finally {
                    h.resetHeap(ex, mark);
                }
            });
            expect(res.samePtr, `0-match must return inputPtr for (${JSON.stringify(str.slice(0, 30))}, ${JSON.stringify(search)})`).toBe(true);
            expect(res.bytesAllocated, `0-match must allocate 0 B`).toBe(0);
            expect(res.text).toBe(str);
        }
    });

    it("handles matches at every single byte lane 0..7 across 1-byte and multi-byte needles", async () => {
        const h = await buildStringHarness();
        const needles = ["X", "XY", "XYZ", "XYZW", "XYZWA", "XYZWABCD", "XYZWABCDEFGH", "XYZWABCDEFGHIJKLM"];
        for (const needle of needles) {
            for (const base of [0, 8, 16]) {
                for (let lane = 0; lane < 8; lane++) {
                    const pre = "a".repeat(base + lane);
                    const post = "b".repeat(15 - lane);
                    const single = pre + needle + post;
                    const double = pre + needle + "c".repeat(lane) + needle + post;
                    for (const input of [single, double]) {
                        const expected = input.replaceAll(needle, "[R]");
                        const actual = runBoth(h, (ex) => {
                            const mark = h.getHeapPtr(ex);
                            try {
                                const outPtr = (ex.string_replace as (a: number, b: number, c: number) => number)(
                                    h.allocString(ex, input),
                                    h.allocString(ex, needle),
                                    h.allocString(ex, "[R]"),
                                );
                                return h.readString(ex, outPtr);
                            } finally {
                                h.resetHeap(ex, mark);
                            }
                        });
                        expect(actual).toBe(expected);
                    }
                }
            }
        }
    });
});

// =============================================================================
// 3. string_contains, string_indexOf, string_contains_ci: SWAR Parity
// =============================================================================

describe("p19-2a: fast 8-byte SWAR string_contains, string_indexOf, string_contains_ci", () => {
    it("matches JS includes / indexOf across needle lengths 0..24, all byte lanes 0..7, and 0 heap allocs", async () => {
        const h = await buildStringHarness();
        const needleLens = [0, 1, 2, 3, 4, 5, 7, 8, 9, 12, 13, 15, 16, 17, 23, 24];

        for (const nLen of needleLens) {
            const needle = Array.from({ length: nLen }, (_, k) => String.fromCharCode(65 + (k % 26))).join("");
            for (const base of [0, 8, 24]) {
                for (let lane = 0; lane < 8; lane++) {
                    const hayHit = ".".repeat(base + lane) + needle + ".".repeat(9);
                    const hayMiss = ".".repeat(base + lane + nLen + 9);
                    for (const hay of [hayHit, hayMiss]) {
                        const res = runBoth(h, (ex) => {
                            const mark = h.getHeapPtr(ex);
                            try {
                                const hPtr = h.allocString(ex, hay);
                                const nPtr = h.allocString(ex, needle);
                                const heapBefore = h.getHeapPtr(ex);
                                const c = (ex.string_contains as (a: number, b: number) => number)(hPtr, nPtr);
                                const idx = (ex.string_indexOf as (a: number, b: number) => number)(hPtr, nPtr);
                                const ci = (ex.string_contains_ci as (a: number, b: number) => number)(hPtr, nPtr);
                                const heapAfter = h.getHeapPtr(ex);
                                return { c, idx, ci, allocs: heapAfter - heapBefore };
                            } finally {
                                h.resetHeap(ex, mark);
                            }
                        });
                        expect(res.allocs).toBe(0);
                        expect(res.c).toBe(hay.includes(needle) ? 1 : 0);
                        expect(res.idx).toBe(hay.indexOf(needle));
                        expect(res.ci).toBe(refContainsCi(hay, needle));
                    }
                }
            }
        }
    });

    it("rejects single-byte mismatches at EVERY position 0..nLen-1 for needle lengths 1..25", async () => {
        const h = await buildStringHarness();
        for (let nLen = 1; nLen <= 25; nLen++) {
            const needle = Array.from({ length: nLen }, (_, k) => String.fromCharCode(97 + (k % 26))).join("");
            for (let badPos = 0; badPos < nLen; badPos++) {
                const mutated = needle.slice(0, badPos) + "!" + needle.slice(badPos + 1);
                const hay = "____" + mutated + "____";
                const res = runBoth(h, (ex) => {
                    const mark = h.getHeapPtr(ex);
                    try {
                        const hPtr = h.allocString(ex, hay);
                        const nPtr = h.allocString(ex, needle);
                        return {
                            c: (ex.string_contains as (a: number, b: number) => number)(hPtr, nPtr),
                            idx: (ex.string_indexOf as (a: number, b: number) => number)(hPtr, nPtr),
                            ci: (ex.string_contains_ci as (a: number, b: number) => number)(hPtr, nPtr),
                            repSame: (ex.string_replace as (a: number, b: number, c: number) => number)(
                                hPtr,
                                nPtr,
                                h.allocString(ex, "Z"),
                            ) === hPtr,
                        };
                    } finally {
                        h.resetHeap(ex, mark);
                    }
                });
                expect(res, `nLen=${nLen} badPos=${badPos}`).toEqual({ c: 0, idx: -1, ci: 0, repSame: true });
            }
        }
    });

    it("computes exact UTF-16 code-unit offsets in string_indexOf for UTF-8 & emoji strings", async () => {
        const h = await buildStringHarness();
        const pairs: [string, string][] = [
            ["", ""],
            ["", "a"],
            ["abc", ""],
            ["café world", "world"],
            ["🚀🔥hello", "hello"],
            ["0123456789abcdef🚀target", "target"],
            ["0123456789abcdefé€🚀target", "target"],
            ["0123456789abcdef0123456789abcdefTARGET", "TARGET"],
            ["日本語テスト🚀end", "🚀"],
            ["日本語テスト🚀end", "end"],
            ["a".repeat(4000) + "🚀" + "needle", "needle"],
            ["a".repeat(4000) + "needle", "needle"],
        ];
        for (const [hay, needle] of pairs) {
            const actual = runBoth(h, (ex) => {
                const mark = h.getHeapPtr(ex);
                try {
                    return (ex.string_indexOf as (a: number, b: number) => number)(
                        h.allocString(ex, hay),
                        h.allocString(ex, needle),
                    );
                } finally {
                    h.resetHeap(ex, mark);
                }
            });
            expect(actual, `indexOf(${JSON.stringify(hay.slice(0, 30))}, ${JSON.stringify(needle)})`).toBe(hay.indexOf(needle));
        }
    });

    it("handles ASCII case folding and rejects bit-5-only non-letter pairs in string_contains_ci", async () => {
        const h = await buildStringHarness();
        const cases: [string, string][] = [
            ["", ""],
            ["", "a"],
            ["Hello", ""],
            ["Hello WORLD!", "world!"],
            ["Hello WORLD!", "WORLD"],
            ["0123456789AbCdEfGhIjKlMnOpQrStUvWxYz", "abcdefghijklmnop"],
            ["0123456789AbCdEfGhIjKlMnOpQrStUvWxYz", "UVWXYZ"],
            ["prefix-12345-SUFFIX", "12345-suffix"],
            ["prefix-12345-SUFFIX", "-12345"],
            // Bit-5-only non-letter traps (must NOT match!)
            ["foo@bar", "foo`bar"],
            ["foo[bar", "foo{bar"],
            ["foo\\bar", "foo|bar"],
            ["foo]bar", "foo}bar"],
            ["foo^bar", "foo~bar"],
            ["foo_bar", "foo\x7fbar"],
            ["@bcdefgh", "`bcdefgh"],
            ["[bcdefgh", "{bcdefgh"],
            ["01234567890@xyz", "@xyz"],
            ["01234567890`xyz", "@xyz"],
            // Non-ASCII UTF-8 bytes differing only in bit 5 (é = C3 A9 vs É = C3 89)
            ["café", "CAFÉ"],
            ["CAFé", "café"],
            ["0123456789café", "CAFÉ"],
            ["0123456789CAFé", "café"],
            // 4 KB haystack with match at end and 0-match
            ["x".repeat(4080) + "TaRgEt_12345", "target_12345"],
            ["x".repeat(4096), "target_12345"],
        ];

        for (const [hay, needle] of cases) {
            const actual = runBoth(h, (ex) => {
                const mark = h.getHeapPtr(ex);
                try {
                    return (ex.string_contains_ci as (a: number, b: number) => number)(
                        h.allocString(ex, hay),
                        h.allocString(ex, needle),
                    );
                } finally {
                    h.resetHeap(ex, mark);
                }
            });
            expect(actual, `contains_ci(${JSON.stringify(hay.slice(0, 30))}, ${JSON.stringify(needle)})`).toBe(refContainsCi(hay, needle));
        }
    });
});

// =============================================================================
// 4. string_byte_at: O(1) Pure-WASM Leaf Builtin + E2E Pipeline
// =============================================================================

describe("p19-3a: zero-import O(1) string_byte_at", () => {
    it("returns exact unsigned UTF-8 byte (0..255) or -1 on negative/OOB with 0 allocs", async () => {
        const h = await buildStringHarness();
        const samples = [
            "",
            "A",
            "hello world",
            "café",        // 63 61 66 C3 A9
            "€",           // E2 82 AC
            "🚀",          // F0 9F 9A 80
            "😀🚀✨",
            "0123456789\x00\x7f",
        ];

        for (const s of samples) {
            const utf8 = encoder.encode(s);
            const indices = [
                -2147483648,
                -100,
                -1,
                ...Array.from({ length: utf8.length }, (_, k) => k),
                utf8.length,
                utf8.length + 1,
                2147483647,
            ];

            for (const idx of indices) {
                const expected = idx >= 0 && idx < utf8.length ? utf8[idx]! : -1;
                const res = runBoth(h, (ex) => {
                    const mark = h.getHeapPtr(ex);
                    try {
                        const sPtr = h.allocString(ex, s);
                        const heapBefore = h.getHeapPtr(ex);
                        const val = (ex.string_byte_at as (p: number, i: number) => number)(sPtr, idx);
                        const heapAfter = h.getHeapPtr(ex);
                        return { val, allocs: heapAfter - heapBefore };
                    } finally {
                        h.resetHeap(ex, mark);
                    }
                });
                expect(res.allocs).toBe(0);
                expect(res.val, `string_byte_at(${JSON.stringify(s)}, ${idx})`).toBe(expected);
            }
        }
    });

    it("type-checks, compiles with 0 host imports, and runs end-to-end in Edict", async () => {
        const ast: EdictModule = {
            kind: "module",
            id: "mod-r20-sba",
            name: "r20_string_byte_at_e2e",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    id: "fn-main",
                    name: "main",
                    params: [],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        // "A€🚀" UTF-8 bytes: [0x41, 0xE2, 0x82, 0xAC, 0xF0, 0x9F, 0x9A, 0x80] (len=8)
                        // Check byte 0 (65) + byte 1 (226) + byte 4 (240) + OOB(-1 => -1) + OOB(8 => -1) + empty(0 => -1)
                        // = 65 + 226 + 240 - 1 - 1 - 1 = 528
                        {
                            kind: "binop",
                            id: "add-5",
                            op: "+",
                            left: {
                                kind: "binop",
                                id: "add-4",
                                op: "+",
                                left: {
                                    kind: "binop",
                                    id: "add-3",
                                    op: "+",
                                    left: {
                                        kind: "binop",
                                        id: "add-2",
                                        op: "+",
                                        left: {
                                            kind: "binop",
                                            id: "add-1",
                                            op: "+",
                                            left: {
                                                kind: "call",
                                                id: "c-0",
                                                fn: { kind: "ident", id: "id-0", name: "string_byte_at" },
                                                args: [
                                                    { kind: "literal", id: "s-0", value: "A€🚀" },
                                                    { kind: "literal", id: "i-0", value: 0 },
                                                ],
                                            },
                                            right: {
                                                kind: "call",
                                                id: "c-1",
                                                fn: { kind: "ident", id: "id-1", name: "string_byte_at" },
                                                args: [
                                                    { kind: "literal", id: "s-1", value: "A€🚀" },
                                                    { kind: "literal", id: "i-1", value: 1 },
                                                ],
                                            },
                                        },
                                        right: {
                                            kind: "call",
                                            id: "c-2",
                                            fn: { kind: "ident", id: "id-2", name: "string_byte_at" },
                                            args: [
                                                { kind: "literal", id: "s-2", value: "A€🚀" },
                                                { kind: "literal", id: "i-2", value: 4 },
                                            ],
                                        },
                                    },
                                    right: {
                                        kind: "call",
                                        id: "c-3",
                                        fn: { kind: "ident", id: "id-3", name: "string_byte_at" },
                                        args: [
                                            { kind: "literal", id: "s-3", value: "A€🚀" },
                                            { kind: "literal", id: "i-3", value: -1 },
                                        ],
                                    },
                                },
                                right: {
                                    kind: "call",
                                    id: "c-4",
                                    fn: { kind: "ident", id: "id-4", name: "string_byte_at" },
                                    args: [
                                        { kind: "literal", id: "s-4", value: "A€🚀" },
                                        { kind: "literal", id: "i-4", value: 8 },
                                    ],
                                },
                            },
                            right: {
                                kind: "call",
                                id: "c-5",
                                fn: { kind: "ident", id: "id-5", name: "string_byte_at" },
                                args: [
                                    { kind: "literal", id: "s-5", value: "" },
                                    { kind: "literal", id: "i-5", value: 0 },
                                ],
                            },
                        },
                    ],
                },
            ],
        };

        const checkRes = await check(ast);
        expect(checkRes.ok, JSON.stringify(checkRes.errors)).toBe(true);
        const compiled = compile(checkRes.module!, { typeInfo: checkRes.typeInfo });
        expect(compiled.ok).toBe(true);
        const wasmMod = new WebAssembly.Module(compiled.wasm! as BufferSource);
        expect(WebAssembly.Module.imports(wasmMod)).toEqual([]);
        const runRes = await runDirect(compiled.wasm!, "main");
        expect(runRes.exitCode).toBe(0);
        expect(runRes.returnValue).toBe(528);
    });
});

// =============================================================================
// 5. Native WASM Benchmarks (CI-Safe Assertions)
// =============================================================================

describe("Round 20 native WASM microbenchmarks", () => {
    it("benchmarks 5 chained string_replace calls (39 B, 0-match & 2-match) and string_contains (30 B & 4 KB)", async () => {
        const h = await buildStringHarness();
        const ex = h.nativeExports;
        const srep = ex.string_replace as (s: number, k: number, r: number) => number;
        const sc = ex.string_contains as (s: number, k: number) => number;

        const str39NoMatch = h.allocString(ex, "the quick brown fox jumps over lazy dog"); // 39 B
        const str39TwoMatch = h.allocString(ex, "alpha &amp; beta &lt; gamma delta epsil"); // 39 B
        const needles = ["&amp;", "&lt;", "&gt;", "&quot;", "&#39;"].map((n) => h.allocString(ex, n));
        const repls = ["&", "<", ">", "\"", "'"].map((r) => h.allocString(ex, r));

        const str30 = h.allocString(ex, "0123456789abcdefghijklmnopqrst"); // 30 B
        const str4k = h.allocString(ex, "a".repeat(4090) + "TARGET"); // 4096 B
        const n30Hit = h.allocString(ex, "pqrst");
        const n30Miss = h.allocString(ex, "zzzzz");
        const n4kHit = h.allocString(ex, "TARGET");
        const n4kMiss = h.allocString(ex, "ZZZZZZ");

        const heapMark = h.getHeapPtr(ex);

        // Warmup
        for (let w = 0; w < 2000; w++) {
            let p = str39NoMatch;
            for (let k = 0; k < 5; k++) p = srep(p, needles[k]!, repls[k]!);
            let q = str39TwoMatch;
            for (let k = 0; k < 5; k++) q = srep(q, needles[k]!, repls[k]!);
            sc(str30, n30Miss);
            sc(str4k, n4kHit);
            h.resetHeap(ex, heapMark);
        }

        // 1. 5 chained string_replace on 39 B (0-match)
        const N_REP = 50_000;
        const t0 = performance.now();
        let sink = 0;
        for (let iter = 0; iter < N_REP; iter++) {
            let p = str39NoMatch;
            for (let k = 0; k < 5; k++) p = srep(p, needles[k]!, repls[k]!);
            sink ^= p;
        }
        const rep0MatchNs = ((performance.now() - t0) * 1e6) / N_REP;
        expect(h.getHeapPtr(ex)).toBe(heapMark); // 0 B allocated across 50,000 x 5 calls!

        // 2. 5 chained string_replace on 39 B (2-match)
        const t1 = performance.now();
        for (let iter = 0; iter < N_REP; iter++) {
            let q = str39TwoMatch;
            for (let k = 0; k < 5; k++) q = srep(q, needles[k]!, repls[k]!);
            sink ^= q;
            h.resetHeap(ex, heapMark);
        }
        const rep2MatchNs = ((performance.now() - t1) * 1e6) / N_REP;

        // 3. string_contains on 30 B (miss + hit)
        const N_SC30 = 200_000;
        const t2 = performance.now();
        for (let iter = 0; iter < N_SC30; iter++) {
            sink ^= sc(str30, n30Miss);
            sink ^= sc(str30, n30Hit);
        }
        const sc30Ns = ((performance.now() - t2) * 1e6) / (N_SC30 * 2);

        // 4. string_contains on 4 KB (miss + end-hit)
        const N_SC4K = 50_000;
        const t3 = performance.now();
        for (let iter = 0; iter < N_SC4K; iter++) {
            sink ^= sc(str4k, n4kMiss);
            sink ^= sc(str4k, n4kHit);
        }
        const sc4kNs = ((performance.now() - t3) * 1e6) / (N_SC4K * 2);

        expect(typeof sink).toBe("number");
        console.log(
            `[R20 bench] 5x string_replace(39B, 0-match)=${rep0MatchNs.toFixed(1)}ns, ` +
            `5x string_replace(39B, 2-match)=${rep2MatchNs.toFixed(1)}ns, ` +
            `string_contains(30B)=${sc30Ns.toFixed(1)}ns, ` +
            `string_contains(4KB)=${sc4kNs.toFixed(1)}ns`,
        );

        // CI-safe sanity ceilings
        expect(rep0MatchNs).toBeLessThan(20_000);
        expect(rep2MatchNs).toBeLessThan(30_000);
        expect(sc30Ns).toBeLessThan(5_000);
        expect(sc4kNs).toBeLessThan(20_000);
    });
});

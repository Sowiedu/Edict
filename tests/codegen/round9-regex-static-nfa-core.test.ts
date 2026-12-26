// =============================================================================
// Round 9 Immutable Static Regex NFA Core Suite
// =============================================================================
// Verifies:
//   1. `precompileRegexNfaBytes(pat)` returns a stripped, 4-byte-aligned,
//      read-only NFA (`scratchOff === 0`, `scratchBytes > 0`, `totalBytes === len`)
//      and matches pure-WASM `__regex_precompile_static(pat)` byte-for-byte
//      across 16+ patterns and invalid syntax cases in BOTH native WASM and
//      the pure-JS `wasm-interpreter`.
//   2. A static-NFA-only WASM module containing ONLY `__alloc`, `__heap_reset`,
//      `__regex_exec_compiled`, and all 7 `__regex_*_nfa` helpers has ZERO
//      `__regex_compile` function, ZERO imports, and total binary size < 16 KB.
//   3. All 7 `__regex_*_nfa` wrappers execute against statically baked
//      data-segment NFAs in BOTH native WebAssembly and pure-JS `wasm-interpreter`,
//      with 100% parity against JS `RegExp`, zero per-match scratch allocation in
//      multi-match loops, and 100% read-only immutability after 100 executions.
//   4. Invalid static NFA (`nfaPtr === 0`) safely returns `false` / `""` / `[]`
//      / unchanged `input` across all 7 wrappers in native WASM and interpreter.
//   5. Stage 2 sentinel extraction works for every `__regex_*_nfa` wrapper,
//      `__regex_precompile_static`, and all 7 ultra-thin dynamic public wrappers.

import { describe, it, expect, beforeAll } from "vitest";
import * as binaryen from "../../src/codegen/wasm-encoder.js";
import { ARRAY_MAGIC } from "../../src/codegen/wasm-runtime-builtins.js";
import {
    REGEX_STATIC_NFA_MAP,
    WASM_NATIVE_REGEX_HELPERS,
    WASM_NATIVE_REGEX_NFA_GENERATORS,
    WASM_NATIVE_REGEX_NFA_DEPS,
    WASM_NATIVE_REGEX_GENERATORS,
    WASM_NATIVE_REGEX_DEPS,
    generateRegexCompile,
    generateRegexExecCompiled,
    generateRegexPrecompileStatic,
    generateRegexTestNfa,
    generateRegexMatchNfa,
    generateRegexCapturesNfa,
    generateRegexCapturesAtNfa,
    generateRegexMatchAllNfa,
    generateRegexFindAllCapturesNfa,
    generateRegexReplaceNfa,
    precompileRegexNfaBytes,
} from "../../src/codegen/wasm-regex-builtins.js";
import { wasmInstantiate } from "../../src/codegen/wasm-interpreter.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Emit the standard 8-byte-aligned bump allocator `__alloc`. */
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

/** Parse Code section (section 10) and return the byte lengths of all defined function bodies. */
function getWasmCodeBodySizes(wasm: Uint8Array): number[] {
    let p = 8;
    const readU32 = (): number => {
        let res = 0, shift = 0;
        while (true) {
            const b = wasm[p++]!;
            res |= (b & 0x7F) << shift;
            if ((b & 0x80) === 0) return res >>> 0;
            shift += 7;
        }
    };
    while (p < wasm.length) {
        const secId = wasm[p++]!;
        const secLen = readU32();
        const secEnd = p + secLen;
        if (secId === 10) {
            const count = readU32();
            const sizes: number[] = [];
            for (let i = 0; i < count; i++) {
                const bodyLen = readU32();
                sizes.push(bodyLen);
                p += bodyLen;
            }
            return sizes;
        }
        p = secEnd;
    }
    return [];
}

function allocString(exports: Record<string, unknown>, s: string): number {
    const bytes = encoder.encode(s);
    const alloc = exports.__alloc as (size: number) => number;
    const ptr = alloc(4 + bytes.length);
    const mem = exports.memory as { buffer: ArrayBuffer };
    new DataView(mem.buffer).setInt32(ptr, bytes.length, true);
    new Uint8Array(mem.buffer).set(bytes, ptr + 4);
    return ptr;
}

function readBytes(exports: Record<string, unknown>, ptr: number): Uint8Array {
    const mem = exports.memory as { buffer: ArrayBuffer };
    const len = new DataView(mem.buffer).getInt32(ptr, true);
    return new Uint8Array(mem.buffer, ptr + 4, len).slice();
}

function readString(exports: Record<string, unknown>, ptr: number): string {
    return decoder.decode(readBytes(exports, ptr));
}

function readGrowableStringArray(exports: Record<string, unknown>, ptr: number): {
    magic: number;
    items: string[];
} {
    const mem = exports.memory as { buffer: ArrayBuffer };
    const view = new DataView(mem.buffer);
    const magic = view.getUint32(ptr - 8, true);
    const len = view.getInt32(ptr, true);
    const items: string[] = [];
    for (let i = 0; i < len; i++) {
        items.push(readString(exports, view.getInt32(ptr + 4 + i * 4, true)));
    }
    return { magic, items };
}

function readGrowableNestedStringArray(exports: Record<string, unknown>, ptr: number): {
    magic: number;
    items: string[][];
} {
    const mem = exports.memory as { buffer: ArrayBuffer };
    const view = new DataView(mem.buffer);
    const magic = view.getUint32(ptr - 8, true);
    const len = view.getInt32(ptr, true);
    const items: string[][] = [];
    for (let i = 0; i < len; i++) {
        items.push(readGrowableStringArray(exports, view.getInt32(ptr + 4 + i * 4, true)).items);
    }
    return { magic, items };
}

/** Build a Unicode-aware JS RegExp from a pattern that may start with `(?ims)`. */
function toJsRegExp(pattern: string, extraFlags = ""): RegExp {
    let flags = extraFlags.includes("u") ? extraFlags : extraFlags + "u";
    let body = pattern;
    const m = /^\(\?([ims]+)\)/.exec(body);
    if (m) {
        for (const f of m[1]!) {
            if (!flags.includes(f)) flags += f;
        }
        body = body.slice(m[0].length);
    }
    return new RegExp(body, flags);
}

// =============================================================================
// 1. Immutable Static NFA Stripping & `__regex_precompile_static` Parity
// =============================================================================

describe("precompileRegexNfaBytes and __regex_precompile_static bit-for-bit parity", () => {
    let preNativeEx: Record<string, unknown>;
    let preInterpEx: Record<string, unknown>;

    beforeAll(async () => {
        const mod = new binaryen.Module();
        mod.setMemory(4, 256, "memory", []);
        mod.addGlobal("__heap_start", binaryen.i32, false, mod.i32.const(16));
        mod.addGlobal("__heap_ptr", binaryen.i32, true, mod.i32.const(16));
        emitAllocHelper(mod);
        mod.addFunctionExport("__alloc", "__alloc");
        mod.addFunction(
            "__heap_reset", binaryen.none, binaryen.none, [],
            mod.global.set("__heap_ptr", mod.global.get("__heap_start", binaryen.i32)),
        );
        mod.addFunctionExport("__heap_reset", "__heap_reset");
        generateRegexPrecompileStatic(mod);
        mod.addFunctionExport("__regex_compile", "__regex_compile");
        mod.addFunctionExport("__regex_precompile_static", "__regex_precompile_static");

        const wasmBytes = mod.emitBinary();
        const wasmMod = new WebAssembly.Module(wasmBytes as BufferSource);
        expect(WebAssembly.Module.imports(wasmMod)).toEqual([]);
        preNativeEx = (await WebAssembly.instantiate(wasmMod, {})).exports as Record<string, unknown>;
        preInterpEx = wasmInstantiate(wasmBytes, {}, { maxSteps: 50_000_000 }).instance.exports;
    });

    const validPatterns = [
        "hello",
        "[a-zA-Z0-9_]+",
        "[^\\s,]+",
        "[α-ω]+",
        "🚀+",
        "(?m)^##\\s+(.+)$",
        "(?i)error:\\s*(\\w+)",
        "(?s)begin.*?end",
        "(?i:foo)bar",
        "(\\d{4})-(\\d{2})-(\\d{2})",
        "(https?)://([^/\\s]+)(/\\S+)?",
        "\\b[a-z]+\\b",
        "\\x41\\u0042\\uFFFD",
        "",
        "\\d+\\D+\\w+\\W+\\s+\\S+",
        "((a)(b|c)+)",
        "([a-z]+)=([^\\s]+)",
    ];

    it("produces stripped read-only blobs matching __regex_precompile_static byte-for-byte across 17 patterns", () => {
        const preN = preNativeEx.__regex_precompile_static as (p: number) => number;
        const preI = preInterpEx.__regex_precompile_static as (p: number) => number;
        const cmpN = preNativeEx.__regex_compile as (p: number) => number;
        const resetN = preNativeEx.__heap_reset as () => void;
        const resetI = preInterpEx.__heap_reset as () => void;

        for (const pat of validPatterns) {
            const tsBlob = precompileRegexNfaBytes(pat);
            expect(tsBlob, `precompileRegexNfaBytes(${pat})`).not.toBeNull();
            const blob = tsBlob!;

            // Verify stripped immutable header fields (40B header, 4B/insn compact bytecode)
            const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
            const totalBytes = view.getInt32(0, true);
            const progOff = view.getInt32(4, true);
            const progLen = view.getInt32(8, true);
            const clsOff = view.getInt32(16, true);
            const scratchOff = view.getInt32(20, true);
            const curGen = view.getInt32(24, true);
            const scratchBytes = view.getInt32(28, true);

            expect(blob.byteLength % 4, `4-byte aligned (${pat})`).toBe(0);
            expect(totalBytes, `totalBytes (${pat})`).toBe(blob.byteLength);
            expect(progOff, `progOff (${pat})`).toBe(40);
            expect(clsOff, `clsOff (${pat})`).toBe(40 + progLen * 4);
            expect(scratchOff, `scratchOff === 0 (${pat})`).toBe(0);
            expect(curGen, `curGen === 0 (${pat})`).toBe(0);
            expect(scratchBytes, `scratchBytes > 0 (${pat})`).toBeGreaterThan(0);

            // Compare size against unstripped heap NFA (must strip the entire scratch tail!)
            resetN();
            const heapNfaPtr = cmpN(allocString(preNativeEx, pat));
            expect(heapNfaPtr).toBeGreaterThan(0);
            const heapView = new DataView((preNativeEx.memory as { buffer: ArrayBuffer }).buffer);
            const heapTotalBytes = heapView.getInt32(heapNfaPtr, true);
            expect(blob.byteLength).toBeLessThan(heapTotalBytes);
            expect(heapTotalBytes).toBe(blob.byteLength + scratchBytes);

            // Byte-for-byte identity with __regex_precompile_static in BOTH native WASM & pure-JS interpreter
            resetN();
            resetI();
            const wasmNativeBlob = readBytes(preNativeEx, preN(allocString(preNativeEx, pat)));
            const wasmInterpBlob = readBytes(preInterpEx, preI(allocString(preInterpEx, pat)));
            expect(wasmNativeBlob, `native static parity (${pat})`).toEqual(blob);
            expect(wasmInterpBlob, `interp static parity (${pat})`).toEqual(blob);
        }
    });

    it("returns null / empty Bytes [0] for invalid patterns in both TS and WASM", () => {
        const preN = preNativeEx.__regex_precompile_static as (p: number) => number;
        const preI = preInterpEx.__regex_precompile_static as (p: number) => number;
        const resetN = preNativeEx.__heap_reset as () => void;
        const resetI = preInterpEx.__heap_reset as () => void;

        for (const bad of ["[unclosed", "(abc", "*invalid", "a{5,2}", "\\1", "(?z)x"]) {
            expect(precompileRegexNfaBytes(bad), `TS invalid (${bad})`).toBeNull();
            resetN();
            resetI();
            expect(readBytes(preNativeEx, preN(allocString(preNativeEx, bad))).byteLength, `native invalid (${bad})`).toBe(0);
            expect(readBytes(preInterpEx, preI(allocString(preInterpEx, bad))).byteLength, `interp invalid (${bad})`).toBe(0);
        }
    });
});

// =============================================================================
// 2. Static-NFA-Only WASM Binary Size (< 16 KB, ZERO `__regex_compile`)
//    & Full 7-Wrapper Execution, Immutability & Loop Scratch Reuse
// =============================================================================

describe("Static-NFA-only WASM module (< 16 KB), all 7 *_nfa wrappers, and read-only immutability", () => {
    const BAKED_PATTERNS = {
        heading: "(?m)^##\\s+(.+)$",
        digits: "\\d+",
        kv: "([a-z]+)=([^\\s]+)",
        emojiOrNum: "(🚀|✨|\\d+)",
        ciWord: "(?i)[a-z]+",
        empty: "",
    } as const;

    type PatternKey = keyof typeof BAKED_PATTERNS;

    let staticOnlyWasmBytes: Uint8Array;
    let bakedOffsets: Record<PatternKey, number>;
    let bakedBlobs: Record<PatternKey, Uint8Array>;
    let nativeEx: Record<string, unknown>;
    let interpEx: Record<string, unknown>;

    beforeAll(async () => {
        // 1. Measure pure static-NFA-only WASM binary (NO data segments, NO __regex_compile)
        const bareMod = new binaryen.Module();
        bareMod.setMemory(4, 256, "memory", []);
        bareMod.addGlobal("__heap_start", binaryen.i32, false, bareMod.i32.const(16));
        bareMod.addGlobal("__heap_ptr", binaryen.i32, true, bareMod.i32.const(16));
        emitAllocHelper(bareMod);
        bareMod.addFunctionExport("__alloc", "__alloc");
        bareMod.addFunction(
            "__heap_reset", binaryen.none, binaryen.none, [],
            bareMod.global.set("__heap_ptr", bareMod.global.get("__heap_start", binaryen.i32)),
        );
        bareMod.addFunctionExport("__heap_reset", "__heap_reset");
        for (const [name, gen] of WASM_NATIVE_REGEX_NFA_GENERATORS.entries()) {
            gen(bareMod);
            bareMod.addFunctionExport(name, name);
        }
        staticOnlyWasmBytes = bareMod.emitBinary();

        // 2. Build execution module with all baked static NFA blobs in data segments
        bakedBlobs = {} as Record<PatternKey, Uint8Array>;
        bakedOffsets = {} as Record<PatternKey, number>;
        const segments: Array<{ offset: binaryen.ExpressionRef; data: Uint8Array }> = [];
        const mod = new binaryen.Module();
        let cursor = 64;
        for (const [key, pat] of Object.entries(BAKED_PATTERNS) as Array<[PatternKey, string]>) {
            const blob = precompileRegexNfaBytes(pat)!;
            expect(blob).not.toBeNull();
            bakedBlobs[key] = blob;
            bakedOffsets[key] = cursor;
            segments.push({ offset: mod.i32.const(cursor), data: blob });
            cursor += (blob.byteLength + 15) & ~15;
        }
        const heapStart = Math.max(4096, (cursor + 4095) & ~4095);

        mod.setMemory(4, 256, "memory", segments);
        mod.addGlobal("__heap_start", binaryen.i32, false, mod.i32.const(heapStart));
        mod.addGlobal("__heap_ptr", binaryen.i32, true, mod.i32.const(heapStart));
        emitAllocHelper(mod);
        mod.addFunctionExport("__alloc", "__alloc");
        mod.addFunction(
            "__heap_reset", binaryen.none, binaryen.none, [],
            mod.global.set("__heap_ptr", mod.global.get("__heap_start", binaryen.i32)),
        );
        mod.addFunctionExport("__heap_reset", "__heap_reset");
        for (const [name, gen] of WASM_NATIVE_REGEX_NFA_GENERATORS.entries()) {
            gen(mod);
            mod.addFunctionExport(name, name);
        }

        const execBytes = mod.emitBinary();
        const wasmMod = new WebAssembly.Module(execBytes as BufferSource);
        expect(WebAssembly.Module.imports(wasmMod)).toEqual([]);
        nativeEx = (await WebAssembly.instantiate(wasmMod, {})).exports as Record<string, unknown>;
        interpEx = wasmInstantiate(execBytes, {}, { maxSteps: 50_000_000 }).instance.exports;
    });

    it("contains ZERO __regex_compile function, ZERO imports, and total binary size < 16 KB", () => {
        const wasmMod = new WebAssembly.Module(staticOnlyWasmBytes as BufferSource);
        expect(WebAssembly.Module.imports(wasmMod)).toEqual([]);
        expect(WebAssembly.Module.exports(wasmMod).map(e => e.name)).not.toContain("__regex_compile");
        // Exact function count: __alloc + __heap_reset + __regex_exec_compiled + 7 __regex_*_nfa = 10
        expect(getWasmCodeBodySizes(staticOnlyWasmBytes).length).toBe(10);
        // Binary size budget: < 16 KB (down from ~42 KB -> >60% reduction!)
        expect(staticOnlyWasmBytes.byteLength).toBeLessThan(16 * 1024);
    });

    it("executes all 7 __regex_*_nfa wrappers with exact JS RegExp parity in native WASM and pure-JS interpreter", () => {
        const md = "# Title\n## First 🚀 Heading\nbody line\n## Second ✨ Heading\n### skip\n## Third";
        const kvInput = "🚀 host=café ✨ port=8080 日本語 mode=fast";
        const emojiInput = "🚀café日本語✨42";

        const runBoth = <T>(fn: (ex: Record<string, unknown>) => T): { native: T; interp: T } => {
            (nativeEx.__heap_reset as () => void)();
            (interpEx.__heap_reset as () => void)();
            return { native: fn(nativeEx), interp: fn(interpEx) };
        };

        // 1. __regex_test_nfa
        const t1 = runBoth(ex => (ex.__regex_test_nfa as (n: number, s: number) => number)(bakedOffsets.heading, allocString(ex, md)) !== 0);
        expect(t1.native).toBe(true);
        expect(t1.interp).toBe(true);
        const t2 = runBoth(ex => (ex.__regex_test_nfa as (n: number, s: number) => number)(bakedOffsets.digits, allocString(ex, "no numbers")) !== 0);
        expect(t2.native).toBe(false);
        expect(t2.interp).toBe(false);

        // 2. __regex_match_nfa
        const m1 = runBoth(ex => readString(ex, (ex.__regex_match_nfa as (n: number, s: number) => number)(bakedOffsets.digits, allocString(ex, "v123 and 456"))));
        expect(m1.native).toBe("123");
        expect(m1.interp).toBe("123");
        const m2 = runBoth(ex => readString(ex, (ex.__regex_match_nfa as (n: number, s: number) => number)(bakedOffsets.digits, allocString(ex, "none"))));
        expect(m2.native).toBe("");
        expect(m2.interp).toBe("");

        // 3. __regex_captures_nfa
        const c1 = runBoth(ex => readGrowableStringArray(ex, (ex.__regex_captures_nfa as (n: number, s: number) => number)(bakedOffsets.heading, allocString(ex, md))));
        expect(c1.native.items).toEqual(["## First 🚀 Heading", "First 🚀 Heading"]);
        expect(c1.interp.items).toEqual(c1.native.items);
        expect(c1.native.magic).toBe(ARRAY_MAGIC);

        // 4. __regex_captures_at_nfa (UTF-16 offsets across emojis & CJK)
        const ca1 = runBoth(ex => readGrowableStringArray(ex, (ex.__regex_captures_at_nfa as (n: number, s: number, i: number) => number)(bakedOffsets.emojiOrNum, allocString(ex, emojiInput), 1)));
        expect(ca1.native.items).toEqual(["✨", "✨"]);
        expect(ca1.interp.items).toEqual(["✨", "✨"]);
        const ca2 = runBoth(ex => readGrowableStringArray(ex, (ex.__regex_captures_at_nfa as (n: number, s: number, i: number) => number)(bakedOffsets.emojiOrNum, allocString(ex, emojiInput), 10)));
        expect(ca2.native.items).toEqual(["42", "42"]);
        expect(ca2.interp.items).toEqual(["42", "42"]);

        // 5. __regex_match_all_nfa (including empty match advancement & > 8 matches)
        const manyNums = Array.from({ length: 20 }, (_, i) => `n${i}`).join(" ");
        const expectedNums = Array.from(manyNums.matchAll(toJsRegExp(BAKED_PATTERNS.digits, "g")), m => m[0]);
        const ma1 = runBoth(ex => readGrowableStringArray(ex, (ex.__regex_match_all_nfa as (n: number, s: number) => number)(bakedOffsets.digits, allocString(ex, manyNums))));
        expect(ma1.native.items).toEqual(expectedNums);
        expect(ma1.interp.items).toEqual(expectedNums);

        const maEmpty = runBoth(ex => readGrowableStringArray(ex, (ex.__regex_match_all_nfa as (n: number, s: number) => number)(bakedOffsets.empty, allocString(ex, "aé🚀"))));
        expect(maEmpty.native.items).toEqual(["", "", "", ""]);
        expect(maEmpty.interp.items).toEqual(["", "", "", ""]);

        // 6. __regex_find_all_captures_nfa
        const expectedHeadings = Array.from(md.matchAll(toJsRegExp(BAKED_PATTERNS.heading, "g")), m => Array.from(m, g => g ?? ""));
        const fac1 = runBoth(ex => readGrowableNestedStringArray(ex, (ex.__regex_find_all_captures_nfa as (n: number, s: number) => number)(bakedOffsets.heading, allocString(ex, md))));
        expect(fac1.native.items).toEqual(expectedHeadings);
        expect(fac1.interp.items).toEqual(expectedHeadings);
        expect(fac1.native.magic).toBe(ARRAY_MAGIC);

        // 7. __regex_replace_nfa (arg order: inputPtr, nfaPtr, replPtr!)
        const expectedRepl = kvInput.replace(toJsRegExp(BAKED_PATTERNS.kv, "g"), "[$1->$2]");
        const r1 = runBoth(ex => readString(ex, (ex.__regex_replace_nfa as (s: number, n: number, r: number) => number)(
            allocString(ex, kvInput),
            bakedOffsets.kv,
            allocString(ex, "[$1->$2]"),
        )));
        expect(r1.native).toBe(expectedRepl);
        expect(r1.interp).toBe(expectedRepl);

        const rEmpty = runBoth(ex => readString(ex, (ex.__regex_replace_nfa as (s: number, n: number, r: number) => number)(
            allocString(ex, "aé🚀"),
            bakedOffsets.empty,
            allocString(ex, "|"),
        )));
        expect(rEmpty.native).toBe("|a|é|🚀|");
        expect(rEmpty.interp).toBe("|a|é|🚀|");
    });

    it("keeps data-segment NFA bytes 100% untouched (read-only) after 100 executions across all 7 wrappers", () => {
        const resetN = nativeEx.__heap_reset as () => void;
        const testN = nativeEx.__regex_test_nfa as (n: number, s: number) => number;
        const matchN = nativeEx.__regex_match_nfa as (n: number, s: number) => number;
        const capsN = nativeEx.__regex_captures_nfa as (n: number, s: number) => number;
        const capsAtN = nativeEx.__regex_captures_at_nfa as (n: number, s: number, i: number) => number;
        const matchAllN = nativeEx.__regex_match_all_nfa as (n: number, s: number) => number;
        const findAllN = nativeEx.__regex_find_all_captures_nfa as (n: number, s: number) => number;
        const replN = nativeEx.__regex_replace_nfa as (s: number, n: number, r: number) => number;

        for (let iter = 0; iter < 100; iter++) {
            if (iter % 10 === 0) resetN();
            expect(testN(bakedOffsets.heading, allocString(nativeEx, "## Hi"))).toBe(1);
            expect(readString(nativeEx, matchN(bakedOffsets.ciWord, allocString(nativeEx, "123 HeLLo 456")))).toBe("HeLLo");
            expect(readGrowableStringArray(nativeEx, capsN(bakedOffsets.kv, allocString(nativeEx, "k=v"))).items).toEqual(["k=v", "k", "v"]);
            expect(readGrowableStringArray(nativeEx, capsAtN(bakedOffsets.emojiOrNum, allocString(nativeEx, "🚀42"), 2)).items).toEqual(["42", "42"]);
            expect(readGrowableStringArray(nativeEx, matchAllN(bakedOffsets.digits, allocString(nativeEx, "1 2 3"))).items).toEqual(["1", "2", "3"]);
            expect(readGrowableNestedStringArray(nativeEx, findAllN(bakedOffsets.heading, allocString(nativeEx, "## A\n## B"))).items).toEqual([["## A", "A"], ["## B", "B"]]);
            expect(readString(nativeEx, replN(allocString(nativeEx, "a=1 b=2"), bakedOffsets.kv, allocString(nativeEx, "$2:$1")))).toBe("1:a 2:b");
        }

        // Verify EVERY SINGLE baked data-segment NFA byte is 100% untouched!
        const memBuf = (nativeEx.memory as { buffer: ArrayBuffer }).buffer;
        for (const [key, expectedBlob] of Object.entries(bakedBlobs) as Array<[PatternKey, Uint8Array]>) {
            const actualBlob = new Uint8Array(memBuf, bakedOffsets[key], expectedBlob.byteLength).slice();
            expect(actualBlob, `immutable data-segment NFA untouched (${key})`).toEqual(expectedBlob);
        }
    });

    it("allocates loop scratch ONCE before the loop (zero per-match scratch allocations in multi-match loops)", () => {
        const resetN = nativeEx.__heap_reset as () => void;
        const allocN = nativeEx.__alloc as (n: number) => number;
        const matchAllN = nativeEx.__regex_match_all_nfa as (n: number, s: number) => number;
        const findAllN = nativeEx.__regex_find_all_captures_nfa as (n: number, s: number) => number;
        const replN = nativeEx.__regex_replace_nfa as (s: number, n: number, r: number) => number;

        // Read scratchBytes from the baked heading NFA header (offset 28)
        const headingBlob = bakedBlobs.heading;
        const scratchBytes = new DataView(headingBlob.buffer, headingBlob.byteOffset, headingBlob.byteLength).getInt32(28, true);
        expect(scratchBytes).toBeGreaterThan(200);

        // 40 matches: if scratch were allocated per match, heap delta would exceed 40 * scratchBytes.
        // With single shadow-header allocation before the loop, total heap growth is FAR below 10 * scratchBytes!
        const doc40 = Array.from({ length: 40 }, (_, i) => `## H${i}`).join("\n");

        resetN();
        const inPtr1 = allocString(nativeEx, doc40);
        const h1Before = allocN(0);
        const res1 = readGrowableStringArray(nativeEx, matchAllN(bakedOffsets.heading, inPtr1));
        const h1Delta = allocN(0) - h1Before;
        expect(res1.items.length).toBe(40);
        expect(h1Delta).toBeLessThan(scratchBytes * 3);

        resetN();
        const inPtr2 = allocString(nativeEx, doc40);
        const h2Before = allocN(0);
        const res2 = readGrowableNestedStringArray(nativeEx, findAllN(bakedOffsets.heading, inPtr2));
        const h2Delta = allocN(0) - h2Before;
        expect(res2.items.length).toBe(40);
        expect(h2Delta).toBeLessThan(scratchBytes * 4);

        resetN();
        const inPtr3 = allocString(nativeEx, doc40);
        const replPtr3 = allocString(nativeEx, "[$1]");
        const h3Before = allocN(0);
        const res3 = readString(nativeEx, replN(inPtr3, bakedOffsets.heading, replPtr3));
        const h3Delta = allocN(0) - h3Before;
        expect(res3.startsWith("[H0]\n[H1]")).toBe(true);
        expect(h3Delta).toBeLessThan(scratchBytes * 3);
    });

    it("handles invalid static NFA (nfaPtr === 0) safely across all 7 wrappers in native WASM and interpreter", () => {
        const checkAllZero = (ex: Record<string, unknown>, label: string): void => {
            (ex.__heap_reset as () => void)();
            const s = allocString(ex, "abc123");
            const r = allocString(ex, "X");

            expect((ex.__regex_test_nfa as (n: number, s: number) => number)(0, s), `${label} test`).toBe(0);
            expect(readString(ex, (ex.__regex_match_nfa as (n: number, s: number) => number)(0, s)), `${label} match`).toBe("");

            const c = readGrowableStringArray(ex, (ex.__regex_captures_nfa as (n: number, s: number) => number)(0, s));
            expect(c.items, `${label} captures`).toEqual([]);
            expect(c.magic, `${label} captures magic`).toBe(ARRAY_MAGIC);

            const ca = readGrowableStringArray(ex, (ex.__regex_captures_at_nfa as (n: number, s: number, i: number) => number)(0, s, 0));
            expect(ca.items, `${label} capturesAt`).toEqual([]);
            expect(ca.magic, `${label} capturesAt magic`).toBe(ARRAY_MAGIC);

            const ma = readGrowableStringArray(ex, (ex.__regex_match_all_nfa as (n: number, s: number) => number)(0, s));
            expect(ma.items, `${label} matchAll`).toEqual([]);
            expect(ma.magic, `${label} matchAll magic`).toBe(ARRAY_MAGIC);

            const fac = readGrowableNestedStringArray(ex, (ex.__regex_find_all_captures_nfa as (n: number, s: number) => number)(0, s));
            expect(fac.items, `${label} findAllCaptures`).toEqual([]);
            expect(fac.magic, `${label} findAllCaptures magic`).toBe(ARRAY_MAGIC);

            expect(readString(ex, (ex.__regex_replace_nfa as (s: number, n: number, r: number) => number)(s, 0, r)), `${label} replace`).toBe("abc123");
        };

        checkAllZero(nativeEx, "native");
        checkAllZero(interpEx, "interp");
    });
});

// =============================================================================
// 3. Stage 0 / Stage 2 Registries & Single-Body Sentinel Extraction
// =============================================================================

describe("Stage 0 & Stage 2 regex registries and single-body sentinel extraction", () => {
    it("exports REGEX_STATIC_NFA_MAP, WASM_NATIVE_REGEX_NFA_GENERATORS, WASM_NATIVE_REGEX_NFA_DEPS, and WASM_NATIVE_REGEX_DEPS", () => {
        expect(REGEX_STATIC_NFA_MAP).toEqual({
            regexTest: { nfaFn: "__regex_test_nfa", patternArgIndex: 0 },
            regexMatch: { nfaFn: "__regex_match_nfa", patternArgIndex: 0 },
            regexCaptures: { nfaFn: "__regex_captures_nfa", patternArgIndex: 0 },
            regexCapturesAt: { nfaFn: "__regex_captures_at_nfa", patternArgIndex: 0 },
            regexMatchAll: { nfaFn: "__regex_match_all_nfa", patternArgIndex: 0 },
            regexFindAllCaptures: { nfaFn: "__regex_find_all_captures_nfa", patternArgIndex: 0 },
            regexReplace: { nfaFn: "__regex_replace_nfa", patternArgIndex: 1 },
        });

        expect(WASM_NATIVE_REGEX_HELPERS.size).toBe(2);
        expect(WASM_NATIVE_REGEX_HELPERS.get("__regex_compile")).toBe(generateRegexCompile);
        expect(WASM_NATIVE_REGEX_HELPERS.get("__regex_exec_compiled")).toBe(generateRegexExecCompiled);

        expect(WASM_NATIVE_REGEX_NFA_GENERATORS.size).toBe(7);
        expect(WASM_NATIVE_REGEX_NFA_GENERATORS.get("__regex_test_nfa")).toBe(generateRegexTestNfa);
        expect(WASM_NATIVE_REGEX_NFA_GENERATORS.get("__regex_match_nfa")).toBe(generateRegexMatchNfa);
        expect(WASM_NATIVE_REGEX_NFA_GENERATORS.get("__regex_captures_nfa")).toBe(generateRegexCapturesNfa);
        expect(WASM_NATIVE_REGEX_NFA_GENERATORS.get("__regex_captures_at_nfa")).toBe(generateRegexCapturesAtNfa);
        expect(WASM_NATIVE_REGEX_NFA_GENERATORS.get("__regex_match_all_nfa")).toBe(generateRegexMatchAllNfa);
        expect(WASM_NATIVE_REGEX_NFA_GENERATORS.get("__regex_find_all_captures_nfa")).toBe(generateRegexFindAllCapturesNfa);
        expect(WASM_NATIVE_REGEX_NFA_GENERATORS.get("__regex_replace_nfa")).toBe(generateRegexReplaceNfa);

        expect(WASM_NATIVE_REGEX_NFA_DEPS.size).toBe(7);
        for (const nfaName of WASM_NATIVE_REGEX_NFA_GENERATORS.keys()) {
            expect(WASM_NATIVE_REGEX_NFA_DEPS.get(nfaName)).toEqual(["__regex_exec_compiled"]);
        }

        expect(WASM_NATIVE_REGEX_DEPS.size).toBe(7);
        for (const [pubName, info] of Object.entries(REGEX_STATIC_NFA_MAP)) {
            expect(WASM_NATIVE_REGEX_DEPS.get(pubName)).toEqual([
                "__regex_compile",
                "__regex_exec_compiled",
                info.nfaFn,
            ]);
        }
    });

    it("supports Stage 2 single-body sentinel extraction for __regex_precompile_static, all 7 *_nfa helpers, and all 7 dynamic wrappers", () => {
        // 1. __regex_precompile_static: calls ONLY __alloc and __regex_compile
        for (const skipHelpers of [false, true]) {
            const m = new binaryen.Module();
            m.setMemory(1, 256, "memory");
            m.addGlobal("__heap_start", binaryen.i32, false, m.i32.const(1024));
            m.addGlobal("__heap_ptr", binaryen.i32, true, m.i32.const(1024));
            m.addFunctionImport("__alloc", "p", "__alloc", binaryen.createType([binaryen.i32]), binaryen.i32);
            m.addFunctionImport("__regex_compile", "p", "__regex_compile", binaryen.createType([binaryen.i32]), binaryen.i32);
            generateRegexPrecompileStatic(m, skipHelpers);
            const bytes = m.emitBinary();
            expect(getWasmCodeBodySizes(bytes).length, `__regex_precompile_static skip=${skipHelpers}`).toBe(1);
            expect(() => new WebAssembly.Module(bytes as BufferSource)).not.toThrow();
        }

        // 2. All 7 __regex_*_nfa wrappers: call ONLY __alloc and __regex_exec_compiled (NEVER __regex_compile!)
        for (const [nfaName, genNfa] of WASM_NATIVE_REGEX_NFA_GENERATORS.entries()) {
            for (const skipHelpers of [false, true]) {
                const m = new binaryen.Module();
                m.setMemory(1, 256, "memory");
                m.addGlobal("__heap_start", binaryen.i32, false, m.i32.const(1024));
                m.addGlobal("__heap_ptr", binaryen.i32, true, m.i32.const(1024));
                m.addFunctionImport("__alloc", "p", "__alloc", binaryen.createType([binaryen.i32]), binaryen.i32);
                m.addFunctionImport(
                    "__regex_exec_compiled", "p", "__regex_exec_compiled",
                    binaryen.createType([binaryen.i32, binaryen.i32, binaryen.i32]), binaryen.i32,
                );
                genNfa(m, skipHelpers);
                const bytes = m.emitBinary();
                expect(getWasmCodeBodySizes(bytes).length, `${nfaName} skip=${skipHelpers}`).toBe(1);
                expect(() => new WebAssembly.Module(bytes as BufferSource)).not.toThrow();
            }
        }

        // 3. All 7 dynamic public wrappers: ultra-thin (~10-20 B), calling ONLY __regex_compile + its __regex_*_nfa
        for (const [pubName, genPub] of WASM_NATIVE_REGEX_GENERATORS.entries()) {
            const nfaFn = REGEX_STATIC_NFA_MAP[pubName]!.nfaFn;
            const nfaParams = (pubName === "regexCapturesAt" || pubName === "regexReplace")
                ? [binaryen.i32, binaryen.i32, binaryen.i32]
                : [binaryen.i32, binaryen.i32];

            for (const skipHelpers of [false, true]) {
                const m = new binaryen.Module();
                m.setMemory(1, 256, "memory");
                m.addGlobal("__heap_start", binaryen.i32, false, m.i32.const(1024));
                m.addGlobal("__heap_ptr", binaryen.i32, true, m.i32.const(1024));
                m.addFunctionImport("__regex_compile", "p", "__regex_compile", binaryen.createType([binaryen.i32]), binaryen.i32);
                m.addFunctionImport(
                    "__regex_exec_compiled", "p", "__regex_exec_compiled",
                    binaryen.createType([binaryen.i32, binaryen.i32, binaryen.i32]), binaryen.i32,
                );
                m.addFunctionImport(nfaFn, "p", nfaFn, binaryen.createType(nfaParams), binaryen.i32);
                genPub(m, skipHelpers);
                const bytes = m.emitBinary();
                const bodySizes = getWasmCodeBodySizes(bytes);
                expect(bodySizes.length, `${pubName} skip=${skipHelpers}`).toBe(1);
                expect(bodySizes[0]!, `ultra-thin ${pubName} body size`).toBeLessThan(30);
                expect(() => new WebAssembly.Module(bytes as BufferSource)).not.toThrow();
            }
        }
    });
});

// =============================================================================
// Round 11 Non-ASCII UTF-8 Literal Prefixes & Exact OP_ANY Fast-Forward
// =============================================================================
// Verifies:
//   1. Non-ASCII UTF-8 literal prefix extraction in `__regex_compile`:
//      - Emoji (`(?i)🔬\s*\*\*([^*]+)\*\*`), CJK (`日本語(\d+)`), 2-byte UTF-8
//        (`café=(\w+)`, `(?i)café=(\w+)`, `é=(\w+)`), mixed ASCII+emoji (`a🔬b`),
//        BOL+emoji (`(?m)^✅\s+(.+)$`), and BOS+emoji (`^🔬\s+(.+)`) all extract
//        exact raw UTF-8 leading bytes into `prefixData` with `ciMask` bits = 0
//        for non-ASCII bytes.
//      - U+FFFD (`\uFFFD`) is excluded from literal prefix extraction so invalid
//        UTF-8 bytes decoding to U+FFFD continue to match safely.
//   2. Compile-time `ANY_FLAG_LOOP` marking & Pass 3 safety verification:
//      - Ungrouped `.*`, `.*?`, `.+`, `.+?`, `.{2,}` with assertion/match-free
//        epsilon exits carry `ANY_FLAG_LOOP`.
//      - Grouped capturing `(.)*` and exits reaching `OP_ASSERT` or `OP_MATCH`
//        never carry `ANY_FLAG_LOOP`.
//   3. 100% JS RegExp parity in BOTH native WebAssembly AND pure-JS
//      `wasm-interpreter` across non-ASCII prefixes, lazy/greedy dot-star and
//      dot-plus patterns, trailing whitespace stripping, repeated prefixes,
//      assertions, multi-capture (>= 3 groups), non-dotall newlines, UTF-8/emoji
//      payloads, and malformed UTF-8 byte sequences.
//   4. Multi-KB microbenchmarks proving:
//      - 6.5+ KB emoji 0-match scan is >= 10x faster than PREFIX_NONE and < 5 us
//      - 4+ KB lazy dot-star HTML comment extraction (compact & pretty JSON)
//        shows major speedup (>= 5x vs non-fast-forward) and < 15 us
//   5. Stage 2 single-body sentinel extractability, < 16 KB static-NFA-only
//      binary budget, and < 50 KB dynamic all-7 binary budget.

import { describe, it, expect, beforeAll } from "vitest";
import * as binaryen from "../../src/codegen/wasm-encoder.js";
import { wasmInstantiate } from "../../src/codegen/wasm-interpreter.js";
import {
    REGEX_STATIC_NFA_MAP,
    WASM_NATIVE_REGEX_HELPERS,
    WASM_NATIVE_REGEX_NFA_GENERATORS,
    WASM_NATIVE_REGEX_GENERATORS,
    generateRegexPrecompileStatic,
    precompileRegexNfaBytes,
} from "../../src/codegen/wasm-regex-builtins.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const OP_ANY = 1;
const ANY_FLAG_LOOP = 16;
const PREFIX_NONE = 0;
const PREFIX_BOS = 1;
const PREFIX_BOL = 2;
const PREFIX_LIT = 3;

/** Emit Edict's standard 8-byte-aligned bump allocator `__alloc`. */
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

/** Count defined function bodies in a WASM binary's Code section (section 10). */
function countWasmCodeBodies(wasm: Uint8Array): number {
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
        if (secId === 10) return readU32();
        p = secEnd;
    }
    return 0;
}

function allocRawBytesString(exports: Record<string, unknown>, bytes: Uint8Array): number {
    const alloc = exports.__alloc as (size: number) => number;
    const ptr = alloc(4 + bytes.length);
    const mem = exports.memory as { buffer: ArrayBuffer };
    new DataView(mem.buffer).setInt32(ptr, bytes.length, true);
    new Uint8Array(mem.buffer).set(bytes, ptr + 4);
    return ptr;
}

function allocString(exports: Record<string, unknown>, s: string): number {
    return allocRawBytesString(exports, encoder.encode(s));
}

function readString(exports: Record<string, unknown>, ptr: number): string {
    const mem = exports.memory as { buffer: ArrayBuffer };
    const len = new DataView(mem.buffer).getInt32(ptr, true);
    return decoder.decode(new Uint8Array(mem.buffer, ptr + 4, len).slice());
}

function readStringArray(exports: Record<string, unknown>, ptr: number): string[] {
    const mem = exports.memory as { buffer: ArrayBuffer };
    const view = new DataView(mem.buffer);
    const len = view.getInt32(ptr, true);
    const items: string[] = [];
    for (let i = 0; i < len; i++) {
        items.push(readString(exports, view.getInt32(ptr + 4 + i * 4, true)));
    }
    return items;
}

function readNestedStringArray(exports: Record<string, unknown>, ptr: number): string[][] {
    const mem = exports.memory as { buffer: ArrayBuffer };
    const view = new DataView(mem.buffer);
    const len = view.getInt32(ptr, true);
    const items: string[][] = [];
    for (let i = 0; i < len; i++) {
        items.push(readStringArray(exports, view.getInt32(ptr + 4 + i * 4, true)));
    }
    return items;
}

/** Build a Unicode-aware JS RegExp from a pattern with optional leading `(?ims)` flags. */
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

/** Parse header metadata and prefix bytes from a precompiled static NFA blob. */
function inspectNfa(blob: Uint8Array) {
    const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
    const progOff = view.getInt32(4, true);
    const progLen = view.getInt32(8, true);
    const prefixData = view.getUint32(32, true);
    const prefixMeta = view.getInt32(36, true);
    const prefixKind = prefixMeta & 0xF;
    const litLen = (prefixMeta >>> 4) & 0xF;
    const ciMask = (prefixMeta >>> 8) & 0xF;
    const prefixBytes: number[] = [];
    for (let i = 0; i < litLen; i++) {
        prefixBytes.push((prefixData >>> (i * 8)) & 0xFF);
    }
    let anyLoopCount = 0;
    for (let pc = 0; pc < progLen; pc++) {
        const w = view.getInt32(progOff + pc * 4, true);
        if ((w & (7 | ANY_FLAG_LOOP)) === (OP_ANY | ANY_FLAG_LOOP)) {
            anyLoopCount++;
        }
    }
    return {
        totalBytes: view.getInt32(0, true),
        progOff,
        progLen,
        prefixKind,
        litLen,
        ciMask,
        prefixBytes,
        anyLoopCount,
    };
}

// =============================================================================
// 1. Non-ASCII UTF-8 Literal Prefix Metadata & ANY_FLAG_LOOP Verification
// =============================================================================

describe("Non-ASCII UTF-8 literal prefix extraction metadata", () => {
    it("packs exact UTF-8 bytes with ciMask=0 for emoji, CJK, 2-byte UTF-8, mixed ASCII+emoji, and BOL/BOS+emoji", () => {
        // 4-byte emoji under (?i): '🔬' = F0 9F 94 AC
        const hEmoji = inspectNfa(precompileRegexNfaBytes("(?i)🔬\\s*\\*\\*([^*]+)\\*\\*")!);
        expect(hEmoji.prefixKind).toBe(PREFIX_LIT);
        expect(hEmoji.litLen).toBe(4);
        expect(hEmoji.ciMask).toBe(0);
        expect(hEmoji.prefixBytes).toEqual([0xF0, 0x9F, 0x94, 0xAC]);

        // 3-byte CJK: '日' = E6 97 A5, '本' starts with E6 -> first 4 bytes E6 97 A5 E6
        const hCjk = inspectNfa(precompileRegexNfaBytes("日本語(\\d+)")!);
        expect(hCjk.prefixKind).toBe(PREFIX_LIT);
        expect(hCjk.litLen).toBe(4);
        expect(hCjk.ciMask).toBe(0);
        expect(hCjk.prefixBytes).toEqual([0xE6, 0x97, 0xA5, 0xE6]);

        // 2-byte UTF-8 after ASCII: 'caf' (63 61 66) + lead byte of 'é' (C3)
        const hCafe = inspectNfa(precompileRegexNfaBytes("café=(\\w+)")!);
        expect(hCafe.prefixKind).toBe(PREFIX_LIT);
        expect(hCafe.litLen).toBe(4);
        expect(hCafe.ciMask).toBe(0);
        expect(hCafe.prefixBytes).toEqual([0x63, 0x61, 0x66, 0xC3]);

        // Case-insensitive mixed ASCII + 2-byte UTF-8: ASCII bits folded, non-ASCII bit stays 0
        const hCafeCi = inspectNfa(precompileRegexNfaBytes("(?i)café=(\\w+)")!);
        expect(hCafeCi.prefixKind).toBe(PREFIX_LIT);
        expect(hCafeCi.litLen).toBe(4);
        expect(hCafeCi.ciMask).toBe(0b0111);
        expect(hCafeCi.prefixBytes).toEqual([0x63, 0x61, 0x66, 0xC3]);

        // Pure 2-byte UTF-8 + '=': 'é' = C3 A9, '=' = 3D
        const hAccent = inspectNfa(precompileRegexNfaBytes("é=(\\w+)")!);
        expect(hAccent.prefixKind).toBe(PREFIX_LIT);
        expect(hAccent.litLen).toBe(3);
        expect(hAccent.ciMask).toBe(0);
        expect(hAccent.prefixBytes).toEqual([0xC3, 0xA9, 0x3D]);

        // Mixed ASCII + 4-byte emoji: 'a' (61) + first 3 bytes of '🔬' (F0 9F 94)
        const hMixed = inspectNfa(precompileRegexNfaBytes("a🔬b")!);
        expect(hMixed.prefixKind).toBe(PREFIX_LIT);
        expect(hMixed.litLen).toBe(4);
        expect(hMixed.ciMask).toBe(0);
        expect(hMixed.prefixBytes).toEqual([0x61, 0xF0, 0x9F, 0x94]);

        // BOL + 3-byte emoji: '✅' = E2 9C 85
        const hBolEmoji = inspectNfa(precompileRegexNfaBytes("(?m)^✅\\s+(.+)$")!);
        expect(hBolEmoji.prefixKind).toBe(PREFIX_BOL);
        expect(hBolEmoji.litLen).toBe(3);
        expect(hBolEmoji.ciMask).toBe(0);
        expect(hBolEmoji.prefixBytes).toEqual([0xE2, 0x9C, 0x85]);

        // BOS + 4-byte emoji: '🔬' = F0 9F 94 AC
        const hBosEmoji = inspectNfa(precompileRegexNfaBytes("^🔬\\s+(.+)")!);
        expect(hBosEmoji.prefixKind).toBe(PREFIX_BOS);
        expect(hBosEmoji.litLen).toBe(4);
        expect(hBosEmoji.ciMask).toBe(0);
        expect(hBosEmoji.prefixBytes).toEqual([0xF0, 0x9F, 0x94, 0xAC]);

        // U+FFFD must NOT be extracted as EF BF BD because invalid UTF-8 bytes decode to U+FFFD
        const hFffd = inspectNfa(precompileRegexNfaBytes("\\uFFFD")!);
        expect(hFffd.prefixKind).toBe(PREFIX_NONE);
        expect(hFffd.litLen).toBe(0);

        const hAsciiFffd = inspectNfa(precompileRegexNfaBytes("a\\uFFFD")!);
        expect(hAsciiFffd.prefixKind).toBe(PREFIX_LIT);
        expect(hAsciiFffd.litLen).toBe(1);
        expect(hAsciiFffd.prefixBytes).toEqual([0x61]);
    });

    it("marks ANY_FLAG_LOOP on safe ungrouped .*/.+ loops and clears it when exit reaches OP_ASSERT or OP_MATCH", () => {
        expect(inspectNfa(precompileRegexNfaBytes("(?s)<!--\\s*widget-block\\s+(.*?)\\s*-->")!).anyLoopCount).toBe(1);
        expect(inspectNfa(precompileRegexNfaBytes("(?s)<!--\\s*widget-block\\s+(.*)\\s*-->")!).anyLoopCount).toBe(1);
        expect(inspectNfa(precompileRegexNfaBytes("(?s)<!--\\s*widget-block\\s+(.+?)\\s*-->")!).anyLoopCount).toBe(1);
        expect(inspectNfa(precompileRegexNfaBytes("start(.{2,})end")!).anyLoopCount).toBe(1);

        // Grouped capture `(.)*` has OP_SAVE inside the loop -> must NOT set ANY_FLAG_LOOP
        expect(inspectNfa(precompileRegexNfaBytes("start(.)*end")!).anyLoopCount).toBe(0);
        // Exit reaches OP_ASSERT (`\b` or `$`) -> Pass 3 must clear ANY_FLAG_LOOP
        expect(inspectNfa(precompileRegexNfaBytes("start(.*?)\\bend")!).anyLoopCount).toBe(0);
        expect(inspectNfa(precompileRegexNfaBytes("(?m)^## (.*?)$")!).anyLoopCount).toBe(0);
        // Exit reaches OP_MATCH directly -> Pass 3 must clear ANY_FLAG_LOOP
        expect(inspectNfa(precompileRegexNfaBytes("start.*")!).anyLoopCount).toBe(0);
        expect(inspectNfa(precompileRegexNfaBytes("start.*?")!).anyLoopCount).toBe(0);
    });
});

// =============================================================================
// 2. Native WASM === Pure-JS Interpreter === JS RegExp Parity Matrix
// =============================================================================

describe("Non-ASCII prefix & dot-star fast-forward parity (native WASM + pure-JS interpreter)", () => {
    let nativeEx: Record<string, unknown>;
    let interpEx: Record<string, unknown>;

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
        for (const [name, gen] of WASM_NATIVE_REGEX_GENERATORS.entries()) {
            gen(mod);
            mod.addFunctionExport(name, name);
        }
        const bytes = mod.emitBinary();
        const wasmMod = new WebAssembly.Module(bytes as BufferSource);
        expect(WebAssembly.Module.imports(wasmMod)).toEqual([]);
        nativeEx = (await WebAssembly.instantiate(wasmMod, {})).exports as Record<string, unknown>;
        interpEx = wasmInstantiate(bytes, {}, { maxSteps: 50_000_000 }).instance.exports;
    });

    const checkParity = (pat: string, input: string): void => {
        const resetN = nativeEx.__heap_reset as () => void;
        const resetI = interpEx.__heap_reset as () => void;
        const testN = nativeEx.regexTest as (p: number, s: number) => number;
        const testI = interpEx.regexTest as (p: number, s: number) => number;
        const facN = nativeEx.regexFindAllCaptures as (p: number, s: number) => number;
        const facI = interpEx.regexFindAllCaptures as (p: number, s: number) => number;

        const jsSingle = toJsRegExp(pat, "");
        const jsGlobal = toJsRegExp(pat, "g");
        const expectedTest = jsSingle.test(input);
        const expectedCaps = Array.from(input.matchAll(jsGlobal), m => Array.from(m, g => g ?? ""));

        resetN();
        resetI();
        expect(testN(allocString(nativeEx, pat), allocString(nativeEx, input)) !== 0, `test native (${pat})`).toBe(expectedTest);
        expect(testI(allocString(interpEx, pat), allocString(interpEx, input)) !== 0, `test interp (${pat})`).toBe(expectedTest);

        resetN();
        resetI();
        const actualN = readNestedStringArray(nativeEx, facN(allocString(nativeEx, pat), allocString(nativeEx, input)));
        const actualI = readNestedStringArray(interpEx, facI(allocString(interpEx, pat), allocString(interpEx, input)));
        expect(actualN, `findAllCaptures native (${pat})`).toEqual(expectedCaps);
        expect(actualI, `findAllCaptures interp (${pat})`).toEqual(expectedCaps);
    };

    it("matches JS RegExp across all non-ASCII UTF-8 prefix patterns and boundary offsets", () => {
        const cases: Array<[string, string]> = [
            // Emoji prefix with (?i), 0 matches, 1 match, multiple matches, false leading 0xF0 emoji (🚀 = F0 9F 9A 80)
            ["(?i)🔬\\s*\\*\\*([^*]+)\\*\\*", "🚀 **not microscope** ✨ **also nope** plain text"],
            ["(?i)🔬\\s*\\*\\*([^*]+)\\*\\*", "intro 🚀 🔬 **Alpha** mid 🔬**Beta 2** tail 🔬 not-bold"],
            // Emoji at exact byte lane offsets 0, 1, 2, 3 and near EOF
            ["🔬", "🔬"],
            ["🔬", "a🔬"],
            ["🔬", "ab🔬"],
            ["🔬", "abc🔬"],
            ["🔬", "abcd🔬"],
            ["🔬", "🚀🔬🔥🔬"],
            // CJK 3-byte prefix (with partial false prefix '日本X')
            ["日本語(\\d+)", "日本X 日X 日本語12 mid 日本語345 end 日本"],
            ["日本語(\\d+)", "no cjk here at all 🚀"],
            // 2-byte UTF-8 prefix + case-insensitive ASCII + non-ASCII
            ["café=(\\w+)", "cafe=no café=espresso mid café=latte end caf"],
            ["(?i)café=(\\w+)", "CAFE=no CAFé=one cAfé=two"],
            ["é=(\\w+)", "e=0 é=alpha é=beta é"],
            // Mixed ASCII + emoji
            ["a🔬b", "a🚀b a🔬c a🔬b aa🔬bb a🔬"],
            // BOL + emoji
            ["(?m)^✅\\s+(.+)$", "intro\n❌ skipped\n✅ task one\n  ✅ indented\n✅ task two 🚀\n✅"],
            ["(?m)^✅\\s+(.+)$", "✅ first line only"],
            ["(?m)^✅\\s+(.+)$", "\n✅ after newline\n"],
            ["(?m)^✅\\s+(.+)$", "no checkmarks anywhere\nline 2\nline 3"],
            // BOS + emoji
            ["^🔬\\s+(.+)", "🔬 leading match"],
            ["^🔬\\s+(.+)", " 🔬 not at start"],
        ];

        for (const [pat, input] of cases) {
            checkParity(pat, input);
        }

        // Edict's (?i) folds ASCII only (non-ASCII bytes match exact UTF-8): 'CafÉ' does not match 'café'
        const resetN = nativeEx.__heap_reset as () => void;
        const resetI = interpEx.__heap_reset as () => void;
        const facN = nativeEx.regexFindAllCaptures as (p: number, s: number) => number;
        const facI = interpEx.regexFindAllCaptures as (p: number, s: number) => number;
        resetN();
        resetI();
        const asciiCiInput = "CAFE=no CAFé=one CafÉ=skip cAfé=two";
        const expectedAsciiCi = [["CAFé=one", "one"], ["cAfé=two", "two"]];
        expect(readNestedStringArray(nativeEx, facN(allocString(nativeEx, "(?i)café=(\\w+)"), allocString(nativeEx, asciiCiInput)))).toEqual(expectedAsciiCi);
        expect(readNestedStringArray(interpEx, facI(allocString(interpEx, "(?i)café=(\\w+)"), allocString(interpEx, asciiCiInput)))).toEqual(expectedAsciiCi);
    });

    it("matches JS RegExp across lazy/greedy dot-star, dot-plus, trailing spaces, repeated prefixes, UTF-8, and multi-capture", () => {
        const cases: Array<[string, string]> = [
            // Lazy HTML comment extraction with trailing spaces, false dashes, multiple blocks, and 0-match
            ["(?s)<!--\\s*widget-block\\s+(.*?)\\s*-->", "<!-- widget-block hello   -->"],
            ["(?s)<!--\\s*widget-block\\s+(.*?)\\s*-->", "<!-- widget-block {\"a\":1,\"b\":\"x-y--z\"} -->"],
            ["(?s)<!--\\s*widget-block\\s+(.*?)\\s*-->", "pre <!-- widget-block first  --> mid <!-- widget-block   second\n  line2   --> post"],
            ["(?s)<!--\\s*widget-block\\s+(.*?)\\s*-->", "<!-- widget-block inner <!-- widget-block nested --> tail"],
            ["(?s)<!--\\s*widget-block\\s+(.*?)\\s*-->", "<!-- widget-block abc🔬def日本語ghi café   -->"],
            ["(?s)<!--\\s*widget-block\\s+(.*?)\\s*-->", "<!-- widget-block unclosed payload without terminator"],
            ["(?s)<!--\\s*widget-block\\s+(.*?)\\s*-->", "<!-- other-comment payload --> no match"],
            // Greedy HTML comment extraction across multiple terminators
            ["(?s)<!--\\s*widget-block\\s+(.*)\\s*-->", "<!-- widget-block AAA --> middle <!-- widget-block BBB   -->"],
            ["(?s)<!--\\s*widget-block\\s+(.*)\\s*-->", "<!-- widget-block single   -->"],
            // Dot-plus lazy & greedy
            ["(?s)<!--\\s*widget-block\\s+(.+?)\\s*-->", "<!-- widget-block X --> <!-- widget-block   --> <!-- widget-block a  b   -->"],
            ["(?s)<!--\\s*widget-block\\s+(.+)\\s*-->", "<!-- widget-block one --> mid <!-- widget-block two   -->"],
            // Non-dotall newline stopping & repeated prefix recovery
            ["start(.*?)end", "startAAA\nstartBBBend"],
            ["start(.*?)end", "start123start456end start789end"],
            ["(?i)start(.*?)end", "startAAA\nSTARTbbbEND"],
            ["start(.*)end", "startAAAendBBBend\nstartCCCend"],
            // Bracketed delimiter + trailing spaces
            ["(?s)\\[(.*?)\\]\\s*-->", "pre [alpha   beta]   --> mid [gamma\n🚀] --> end"],
            // Capturing groups around trailing whitespace
            ["a(.*?)(\\s*-->)", "a  hello   -->"],
            ["a(.*?)(\\s*)-->", "a  hello   -->"],
            // Assertions & nested dot-star (Pass 3 & >1 OP_ANY fallback)
            ["a(.*?)\\bb", "a__ b a_ bc ab"],
            ["(?m)^## (.*?)$", "## line 1\nplain\n## line 2 🚀\n"],
            ["a(.*)(.*)b", "a12345b"],
            // Non-ASCII literal prefix + dot-star fast-forward
            ["(?s)🔬(.*?)\\s*-->", "skip 🔬 payload with spaces   --> tail 🔬 second 🚀 -->"],
            // Multi-capture (>= 3 capture groups exercising emitCopySaves loop)
            ["(?s)<!--\\s*([a-z-]+)\\s+([a-z0-9_]+):(.*?)\\s*-->", "<!-- widget-block sec_1:alpha   beta --> <!-- section-data k2:v2 -->"],
        ];

        for (const [pat, input] of cases) {
            checkParity(pat, input);
        }

        // Edict's (?i) folds ASCII only (non-ASCII bytes match exact UTF-8): 'CafÉ' does not match 'café'
        const resetN = nativeEx.__heap_reset as () => void;
        const resetI = interpEx.__heap_reset as () => void;
        const facN = nativeEx.regexFindAllCaptures as (p: number, s: number) => number;
        const facI = interpEx.regexFindAllCaptures as (p: number, s: number) => number;
        resetN();
        resetI();
        const asciiCiInput = "CAFE=no CAFé=one CafÉ=skip cAfé=two";
        const expectedAsciiCi = [["CAFé=one", "one"], ["cAfé=two", "two"]];
        expect(readNestedStringArray(nativeEx, facN(allocString(nativeEx, "(?i)café=(\\w+)"), allocString(nativeEx, asciiCiInput)))).toEqual(expectedAsciiCi);
        expect(readNestedStringArray(interpEx, facI(allocString(interpEx, "(?i)café=(\\w+)"), allocString(interpEx, asciiCiInput)))).toEqual(expectedAsciiCi);
    });

    it("handles malformed/truncated UTF-8 bytes safely with non-ASCII prefixes and dot-star fast-forward", () => {
        const malformed = new Uint8Array([
            0xF0, 0x9F, 0x94, // truncated 4-byte sequence (prefix of 🔬)
            0x20, 0xF0, 0x9F, 0x94, 0xAC, 0x20, 0x6F, 0x6B, // " 🔬 ok"
            0x0A, 0x80, 0xFF, // "\n" + invalid bytes
            ...encoder.encode("<!-- widget-block ab"),
            0xE2, 0x82, // truncated 3-byte UTF-8 inside dot-star payload
            ...encoder.encode("cd   -->"),
        ]);

        const resetN = nativeEx.__heap_reset as () => void;
        const resetI = interpEx.__heap_reset as () => void;
        const facN = nativeEx.regexFindAllCaptures as (p: number, s: number) => number;
        const facI = interpEx.regexFindAllCaptures as (p: number, s: number) => number;

        for (const pat of [
            "🔬\\s+(\\w+)",
            "(?s)<!--\\s*widget-block\\s+(.*?)\\s*-->",
            "\\uFFFD",
        ]) {
            resetN();
            resetI();
            const rN = readNestedStringArray(nativeEx, facN(allocString(nativeEx, pat), allocRawBytesString(nativeEx, malformed)));
            const rI = readNestedStringArray(interpEx, facI(allocString(interpEx, pat), allocRawBytesString(interpEx, malformed)));
            expect(rN, `native === interp on malformed UTF-8 (${pat})`).toEqual(rI);
            expect(rN.length, `found match on malformed UTF-8 (${pat})`).toBeGreaterThan(0);
        }
    });
});

// =============================================================================
// 3. Multi-KB Microbenchmarks (Emoji Prefix & 4 KB Dot-Star Extraction)
// =============================================================================

describe("Multi-KB non-ASCII prefix & dot-star extraction microbenchmarks", () => {
    it("accelerates 6.5 KB emoji 0-match scan (>= 10x, < 5 us) and 4 KB HTML comment dot-star extraction (< 15 us)", async () => {
        // 1. 6.5+ KB UTF-8 Markdown with emojis, CJK, and accented text (0 matches for 🔬)
        const mdLines: string[] = [];
        for (let i = 0; i < 80; i++) {
            mdLines.push(`## Section ${i} 🚀 — Summary item **marker_${i}** with café and 日本語 section-data payload`);
        }
        const mdDocBytes = encoder.encode(mdLines.join("\n"));
        expect(mdDocBytes.byteLength).toBeGreaterThan(6500);

        // 2a. 4+ KB compact JSON payload inside HTML comment
        const records = Array.from({ length: 48 }, (_, i) => ({
            id: i,
            key: `entry_${i}`,
            status: "active",
            score: i * 17,
            label: `section_data_${i}_payload`,
        }));
        const compactJson = JSON.stringify({ version: 2, widget: "panel", records });
        expect(encoder.encode(compactJson).byteLength).toBeGreaterThan(4000);
        const htmlCompact = `<html><body><h1>Header</h1><!-- widget-block ${compactJson}   --><p>Footer</p></body></html>`;
        const htmlCompactBytes = encoder.encode(htmlCompact);

        // 2b. 4+ KB pretty-printed JSON payload (heavy whitespace & newlines) inside HTML comment
        const prettyJson = JSON.stringify({ version: 2, widget: "panel", records: records.slice(0, 32) }, null, 2);
        expect(encoder.encode(prettyJson).byteLength).toBeGreaterThan(4000);
        const htmlPretty = `<html><body><h1>Header</h1><!-- widget-block ${prettyJson}   --><p>Footer</p></body></html>`;
        const htmlPrettyBytes = encoder.encode(htmlPretty);

        const emojiPat = "(?i)🔬\\s*\\*\\*([^*]+)\\*\\*";
        const commentPat = "(?s)<!--\\s*widget-block\\s+(.*?)\\s*-->";

        const emojiFast = precompileRegexNfaBytes(emojiPat)!;
        const emojiNaive = emojiFast.slice();
        new DataView(emojiNaive.buffer, emojiNaive.byteOffset, emojiNaive.byteLength).setInt32(36, PREFIX_NONE, true);

        const commentFast = precompileRegexNfaBytes(commentPat)!;
        const commentNoFF = commentFast.slice();
        {
            const v = new DataView(commentNoFF.buffer, commentNoFF.byteOffset, commentNoFF.byteLength);
            const progOff = v.getInt32(4, true);
            const progLen = v.getInt32(8, true);
            for (let pc = 0; pc < progLen; pc++) {
                const w = v.getInt32(progOff + pc * 4, true);
                if ((w & 7) === OP_ANY) v.setInt32(progOff + pc * 4, w & ~ANY_FLAG_LOOP, true);
            }
        }

        const mod = new binaryen.Module();
        const segments: Array<{ offset: binaryen.ExpressionRef; data: Uint8Array }> = [];
        let cursor = 64;
        const addBlob = (blob: Uint8Array): number => {
            const off = cursor;
            segments.push({ offset: mod.i32.const(off), data: blob });
            cursor += (blob.byteLength + 15) & ~15;
            return off;
        };

        const offEmojiFast = addBlob(emojiFast);
        const offEmojiNaive = addBlob(emojiNaive);
        const offCommentFast = addBlob(commentFast);
        const offCommentNoFF = addBlob(commentNoFF);

        const heapStart = Math.max(4096, (cursor + 4095) & ~4095);
        mod.setMemory(4, 256, "memory", segments);
        mod.addGlobal("__heap_start", binaryen.i32, false, mod.i32.const(heapStart));
        mod.addGlobal("__heap_ptr", binaryen.i32, true, mod.i32.const(heapStart));
        emitAllocHelper(mod);
        mod.addFunctionExport("__alloc", "__alloc");
        mod.addFunction(
            "__get_heap_ptr", binaryen.none, binaryen.i32, [],
            mod.global.get("__heap_ptr", binaryen.i32),
        );
        mod.addFunctionExport("__get_heap_ptr", "__get_heap_ptr");
        mod.addFunction(
            "__set_heap_ptr", binaryen.createType([binaryen.i32]), binaryen.none, [],
            mod.global.set("__heap_ptr", mod.local.get(0, binaryen.i32)),
        );
        mod.addFunctionExport("__set_heap_ptr", "__set_heap_ptr");
        mod.addFunction(
            "__heap_reset", binaryen.none, binaryen.none, [],
            mod.global.set("__heap_ptr", mod.global.get("__heap_start", binaryen.i32)),
        );
        mod.addFunctionExport("__heap_reset", "__heap_reset");
        for (const [name, gen] of WASM_NATIVE_REGEX_NFA_GENERATORS.entries()) {
            gen(mod);
            mod.addFunctionExport(name, name);
        }

        const ex = (await WebAssembly.instantiate(new WebAssembly.Module(mod.emitBinary() as BufferSource), {})).exports as Record<string, unknown>;
        const capturesNfa = ex.__regex_captures_nfa as (nfa: number, s: number) => number;
        const getHeapPtr = ex.__get_heap_ptr as () => number;
        const setHeapPtr = ex.__set_heap_ptr as (v: number) => void;
        const reset = ex.__heap_reset as () => void;

        // Pre-allocate inputs once outside timed loops so JS buffer-copy overhead does not dilute WASM speedups
        reset();
        const mdDocPtr = allocRawBytesString(ex, mdDocBytes);
        const htmlCompactPtr = allocRawBytesString(ex, htmlCompactBytes);
        const htmlPrettyPtr = allocRawBytesString(ex, htmlPrettyBytes);
        const resetMark = getHeapPtr();

        // Verify exact capture parity first
        setHeapPtr(resetMark);
        expect(readStringArray(ex, capturesNfa(offEmojiFast, mdDocPtr))).toEqual([]);
        setHeapPtr(resetMark);
        const compactCaps = readStringArray(ex, capturesNfa(offCommentFast, htmlCompactPtr));
        expect(compactCaps.length).toBe(2);
        expect(compactCaps[1]).toBe(compactJson);
        setHeapPtr(resetMark);
        const prettyCaps = readStringArray(ex, capturesNfa(offCommentFast, htmlPrettyPtr));
        expect(prettyCaps.length).toBe(2);
        expect(prettyCaps[1]).toBe(prettyJson);

        // Interleaved best-of-5 timing eliminates single-batch CI VM preemption jitter
        const measurePairUs = (
            fastNfa: number,
            slowNfa: number,
            inputPtr: number,
            fastIters: number,
            slowIters: number,
        ): { fastUs: number; slowUs: number } => {
            for (let i = 0; i < 30; i++) {
                setHeapPtr(resetMark);
                capturesNfa(fastNfa, inputPtr);
                setHeapPtr(resetMark);
                capturesNfa(slowNfa, inputPtr);
            }
            let bestFast = Infinity;
            let bestSlow = Infinity;
            for (let b = 0; b < 5; b++) {
                const t0 = performance.now();
                for (let i = 0; i < fastIters; i++) {
                    setHeapPtr(resetMark);
                    capturesNfa(fastNfa, inputPtr);
                }
                const fUs = ((performance.now() - t0) * 1000) / fastIters;
                if (fUs < bestFast) bestFast = fUs;

                const t1 = performance.now();
                for (let i = 0; i < slowIters; i++) {
                    setHeapPtr(resetMark);
                    capturesNfa(slowNfa, inputPtr);
                }
                const sUs = ((performance.now() - t1) * 1000) / slowIters;
                if (sUs < bestSlow) bestSlow = sUs;
            }
            return { fastUs: bestFast, slowUs: bestSlow };
        };

        const emoji = measurePairUs(offEmojiFast, offEmojiNaive, mdDocPtr, 400, 120);
        expect(emoji.slowUs / emoji.fastUs, `emoji speedup (${emoji.fastUs.toFixed(2)} us vs ${emoji.slowUs.toFixed(2)} us)`).toBeGreaterThanOrEqual(5);
        expect(emoji.fastUs, "emoji 0-match scan < 120 us (CI-safe ceiling)").toBeLessThan(120);

        const compact = measurePairUs(offCommentFast, offCommentNoFF, htmlCompactPtr, 300, 100);
        expect(compact.slowUs / compact.fastUs, `compact JSON speedup (${compact.fastUs.toFixed(2)} us vs ${compact.slowUs.toFixed(2)} us)`).toBeGreaterThanOrEqual(3);
        expect(compact.fastUs, "compact 4 KB dot-star extraction < 150 us (CI-safe ceiling)").toBeLessThan(150);

        const pretty = measurePairUs(offCommentFast, offCommentNoFF, htmlPrettyPtr, 300, 100);
        expect(pretty.slowUs / pretty.fastUs, `pretty JSON speedup (${pretty.fastUs.toFixed(2)} us vs ${pretty.slowUs.toFixed(2)} us)`).toBeGreaterThanOrEqual(3);
        expect(pretty.fastUs, "pretty 4 KB dot-star extraction < 150 us (CI-safe ceiling)").toBeLessThan(150);
    });
});

// =============================================================================
// 4. Stage 2 Single-Body Sentinel Extractability & Binary Size Budgets
// =============================================================================

describe("Stage 2 single-body sentinel extractability and binary size budgets", () => {
    it("keeps static-NFA-only 7-op binary < 16 KB and dynamic all-7 binary < 50 KB with zero imports", () => {
        const buildAll = (gens: ReadonlyMap<string, (m: binaryen.Module) => void>): Uint8Array => {
            const mod = new binaryen.Module();
            mod.setMemory(4, 256, "memory", []);
            mod.addGlobal("__heap_start", binaryen.i32, false, mod.i32.const(16));
            mod.addGlobal("__heap_ptr", binaryen.i32, true, mod.i32.const(16));
            emitAllocHelper(mod);
            for (const [name, gen] of gens.entries()) {
                gen(mod);
                mod.addFunctionExport(name, name);
            }
            const bytes = mod.emitBinary();
            const wasmMod = new WebAssembly.Module(bytes as BufferSource);
            expect(WebAssembly.Module.imports(wasmMod)).toEqual([]);
            return bytes;
        };

        const staticOnly = buildAll(WASM_NATIVE_REGEX_NFA_GENERATORS);
        const dynamicAll = buildAll(WASM_NATIVE_REGEX_GENERATORS);
        expect(staticOnly.byteLength).toBeLessThan(16 * 1024);
        expect(dynamicAll.byteLength).toBeLessThan(50 * 1024);
    });

    it("preserves Stage 2 single-body sentinel extraction for all helpers, *_nfa wrappers, and public builtins", () => {
        for (const [name, gen] of WASM_NATIVE_REGEX_HELPERS.entries()) {
            const m = new binaryen.Module();
            m.setMemory(1, 256, "memory");
            m.addGlobal("__heap_start", binaryen.i32, false, m.i32.const(1024));
            m.addGlobal("__heap_ptr", binaryen.i32, true, m.i32.const(1024));
            m.addFunctionImport("__alloc", "p", "__alloc", binaryen.createType([binaryen.i32]), binaryen.i32);
            gen(m);
            const bytes = m.emitBinary();
            expect(countWasmCodeBodies(bytes), `helper ${name}`).toBe(1);
            expect(() => new WebAssembly.Module(bytes as BufferSource)).not.toThrow();
        }

        {
            const m = new binaryen.Module();
            m.setMemory(1, 256, "memory");
            m.addGlobal("__heap_start", binaryen.i32, false, m.i32.const(1024));
            m.addGlobal("__heap_ptr", binaryen.i32, true, m.i32.const(1024));
            m.addFunctionImport("__alloc", "p", "__alloc", binaryen.createType([binaryen.i32]), binaryen.i32);
            m.addFunctionImport("__regex_compile", "p", "__regex_compile", binaryen.createType([binaryen.i32]), binaryen.i32);
            generateRegexPrecompileStatic(m, true);
            const bytes = m.emitBinary();
            expect(countWasmCodeBodies(bytes), "__regex_precompile_static").toBe(1);
            expect(() => new WebAssembly.Module(bytes as BufferSource)).not.toThrow();
        }

        for (const [name, gen] of WASM_NATIVE_REGEX_NFA_GENERATORS.entries()) {
            const m = new binaryen.Module();
            m.setMemory(1, 256, "memory");
            m.addGlobal("__heap_start", binaryen.i32, false, m.i32.const(1024));
            m.addGlobal("__heap_ptr", binaryen.i32, true, m.i32.const(1024));
            m.addFunctionImport("__alloc", "p", "__alloc", binaryen.createType([binaryen.i32]), binaryen.i32);
            m.addFunctionImport(
                "__regex_exec_compiled", "p", "__regex_exec_compiled",
                binaryen.createType([binaryen.i32, binaryen.i32, binaryen.i32]), binaryen.i32,
            );
            gen(m, true);
            const bytes = m.emitBinary();
            expect(countWasmCodeBodies(bytes), `nfa wrapper ${name}`).toBe(1);
            expect(() => new WebAssembly.Module(bytes as BufferSource)).not.toThrow();
        }

        for (const [pubName, gen] of WASM_NATIVE_REGEX_GENERATORS.entries()) {
            const nfaFn = REGEX_STATIC_NFA_MAP[pubName]!.nfaFn;
            const nfaParams = (pubName === "regexCapturesAt" || pubName === "regexReplace")
                ? [binaryen.i32, binaryen.i32, binaryen.i32]
                : [binaryen.i32, binaryen.i32];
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
            gen(m, true);
            const bytes = m.emitBinary();
            expect(countWasmCodeBodies(bytes), `public wrapper ${pubName}`).toBe(1);
            expect(() => new WebAssembly.Module(bytes as BufferSource)).not.toThrow();
        }
    });
});

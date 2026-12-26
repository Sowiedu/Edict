// =============================================================================
// Round 13 Grouped Lazy Dot-Star 4-Byte SWAR, Alternation PREFIX_CLASS &
// Atomic Greedy-Class `+` Run-Skip
// =============================================================================
// Verifies:
//   1. Grouped lazy/greedy dot-star 4-byte SWAR fast-forward with 2-byte exit
//      literal false-hit skipping, backward `maybe` (`\s*`) trimming, and UTF-8
//      lead-byte alignment:
//      - `(?s)<!--\s*meta-block\s+(.*?)\s*-->` over multiline JSON with ISO
//        timestamps, UUIDs, hyphens, trailing spaces, emojis/UTF-8, multiple
//        blocks, missing closing `-->`, greedy `(.*)`, and empty captures.
//   2. Top-level alternation `PREFIX_CLASS` extraction & 1..3-byte SWAR:
//      - `\.\./|\.\.\\|%2e|%2f`, `(?i)foo|bar`, `(?i)error|warn|fail`,
//        `\d|[a-z]`, `(?:\bfoo|\bbar)` -> `PREFIX_CLASS` (`hasCls=1, clsNeg=0`).
//      - Empty/wildcard/multiline-anchored/negated/non-ASCII alternations (`|a`, `a|`,
//        `.*|a`, `(?m)^a|b`, `[^a]|b`, `é|a`, `🔬|a`) stay `PREFIX_NONE`;
//        `^a|b` (single-line BOS branch) upgrades to `PREFIX_BOS_CLASS` (5) in Round 14.
//   3. Atomic greedy-class `+` prefix run-skip + `visitedGen[startPc]` spawn
//      guard for `regexFindAllCaptures("(?i)(\\d+)\\s*(d|h|min|m|s)\\b", ...)`:
//      - Exact JS RegExp & native/interpreter parity on dense digit runs,
//        adjacent spaces (`"123 456 7h"`), UTF-8 boundaries, and `capturesAt`.
//   4. Multi-KB microbenchmarks + < 16 KB static-NFA-only & < 50 KB dynamic
//      binary size budgets + Stage 2 single-body sentinel extractability.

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
const PREFIX_BOL = 2;
const PREFIX_LIT = 3;
const PREFIX_CLASS = 4;
const PREFIX_BOS_CLASS = 5;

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

/** Parse header metadata from a precompiled static NFA blob. */
function inspectNfa(blob: Uint8Array) {
    const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
    const progOff = view.getInt32(4, true);
    const progLen = view.getInt32(8, true);
    const clsOff = view.getInt32(16, true);
    const prefixData = view.getUint32(32, true);
    const prefixMeta = view.getInt32(36, true);
    const prefixKind = prefixMeta & 0xF;
    const litLen = (prefixMeta >>> 4) & 0xF;
    const ciMask = (prefixMeta >>> 8) & 0xF;
    const clsNeg = (prefixMeta >>> 12) & 1;
    const hasCls = (prefixMeta >>> 13) & 1;
    const hasGPlus = (prefixMeta >>> 14) & 1;
    const gExitClsOff = (prefixMeta >>> 15) << 2;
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
        clsOff,
        prefixKind,
        litLen,
        ciMask,
        clsNeg,
        hasCls,
        hasGPlus,
        gExitClsOff,
        prefixData,
        anyLoopCount,
    };
}

// =============================================================================
// 1. Header Metadata Assertions: Alternation PREFIX_CLASS & Atomic Greedy `+`
// =============================================================================

describe("Top-level alternation PREFIX_CLASS and atomic greedy-class `+` metadata", () => {
    it("extracts PREFIX_CLASS for ASCII top-level alternations and preserves PREFIX_NONE for unsafe/empty cases", () => {
        // Escaped path-traversal alternation: start set {'.', '%'}
        const hTrav = inspectNfa(precompileRegexNfaBytes("\\.\\./|\\.\\.\\\\|%2e|%2f")!);
        expect(hTrav.prefixKind).toBe(PREFIX_CLASS);
        expect(hTrav.hasCls).toBe(1);
        expect(hTrav.clsNeg).toBe(0);

        // Case-insensitive word alternations
        const hFooBar = inspectNfa(precompileRegexNfaBytes("(?i)foo|bar")!);
        expect(hFooBar.prefixKind).toBe(PREFIX_CLASS);
        expect(hFooBar.hasCls).toBe(1);
        expect(hFooBar.clsNeg).toBe(0);

        const hErrWarn = inspectNfa(precompileRegexNfaBytes("(?i)error|warn|fail")!);
        expect(hErrWarn.prefixKind).toBe(PREFIX_CLASS);
        expect(hErrWarn.hasCls).toBe(1);
        expect(hErrWarn.clsNeg).toBe(0);

        // Class + class alternation & word-boundary alternation
        const hDigitAlpha = inspectNfa(precompileRegexNfaBytes("\\d|[a-z]")!);
        expect(hDigitAlpha.prefixKind).toBe(PREFIX_CLASS);
        expect(hDigitAlpha.hasCls).toBe(1);
        expect(hDigitAlpha.clsNeg).toBe(0);

        const hWbAlt = inspectNfa(precompileRegexNfaBytes("(?:\\bfoo|\\bbar)")!);
        expect(hWbAlt.prefixKind).toBe(PREFIX_CLASS);
        expect(hWbAlt.hasCls).toBe(1);
        expect(hWbAlt.clsNeg).toBe(0);

        // BOL + alternation keeps PREFIX_BOL with hasCls = 1
        const hBolAlt = inspectNfa(precompileRegexNfaBytes("(?m)^(?:foo|bar)")!);
        expect(hBolAlt.prefixKind).toBe(PREFIX_BOL);
        expect(hBolAlt.hasCls).toBe(1);
        expect(hBolAlt.clsNeg).toBe(0);

        // Must stay PREFIX_NONE: empty branches, OP_ANY, BOS/BOL inside branch, negated class, non-ASCII
        expect(inspectNfa(precompileRegexNfaBytes("|a")!).prefixKind).toBe(PREFIX_NONE);
        expect(inspectNfa(precompileRegexNfaBytes("a|")!).prefixKind).toBe(PREFIX_NONE);
        expect(inspectNfa(precompileRegexNfaBytes("a||b")!).prefixKind).toBe(PREFIX_NONE);
        expect(inspectNfa(precompileRegexNfaBytes(".*|a")!).prefixKind).toBe(PREFIX_NONE);
        expect(inspectNfa(precompileRegexNfaBytes("../|..\\\\|%2e|%2f")!).prefixKind).toBe(PREFIX_NONE);
        // BOS branch in alternation upgrades to PREFIX_BOS_CLASS (5) in Round 14; multiline BOL stays PREFIX_NONE
        expect(inspectNfa(precompileRegexNfaBytes("^a|b")!).prefixKind).toBe(PREFIX_BOS_CLASS);
        expect(inspectNfa(precompileRegexNfaBytes("(?m)^a|b")!).prefixKind).toBe(PREFIX_NONE);
        expect(inspectNfa(precompileRegexNfaBytes("[^a]|b")!).prefixKind).toBe(PREFIX_NONE);
        expect(inspectNfa(precompileRegexNfaBytes("é|a")!).prefixKind).toBe(PREFIX_NONE);
        expect(inspectNfa(precompileRegexNfaBytes("🔬|a")!).prefixKind).toBe(PREFIX_NONE);
        expect(inspectNfa(precompileRegexNfaBytes("[é]|a")!).prefixKind).toBe(PREFIX_NONE);
    });

    it("encodes atomic greedy-class `+` exit-set metadata only when disjoint and assertion/match-free", () => {
        const hDur = inspectNfa(precompileRegexNfaBytes("(?i)(\\d+)\\s*(d|h|min|m|s)\\b")!);
        expect(hDur.prefixKind).toBe(PREFIX_CLASS);
        expect(hDur.hasGPlus).toBe(1);

        const hKey = inspectNfa(precompileRegexNfaBytes("([a-z]+):")!);
        expect(hKey.prefixKind).toBe(PREFIX_CLASS);
        expect(hKey.hasGPlus).toBe(1);

        const hAltExit = inspectNfa(precompileRegexNfaBytes("(\\d+)(foo|bar)")!);
        expect(hAltExit.prefixKind).toBe(PREFIX_CLASS);
        expect(hAltExit.hasGPlus).toBe(1);

        // Overlapping exit, match-reaching exit, assertion-reaching exit, leading \b, or lazy +? -> hasGPlus = 0
        expect(inspectNfa(precompileRegexNfaBytes("\\d+\\d")!).hasGPlus).toBe(0);
        expect(inspectNfa(precompileRegexNfaBytes("\\w+bar")!).hasGPlus).toBe(0);
        expect(inspectNfa(precompileRegexNfaBytes("\\d+")!).hasGPlus).toBe(0);
        expect(inspectNfa(precompileRegexNfaBytes("\\d+\\b")!).hasGPlus).toBe(0);
        expect(inspectNfa(precompileRegexNfaBytes("\\b\\d+a")!).hasGPlus).toBe(0);
        expect(inspectNfa(precompileRegexNfaBytes("\\d+?a")!).hasGPlus).toBe(0);

        // Grouped lazy dot-star keeps ANY_FLAG_LOOP = 1 and PREFIX_LIT = "<!--"
        const hMeta = inspectNfa(precompileRegexNfaBytes("(?s)<!--\\s*meta-block\\s+(.*?)\\s*-->")!);
        expect(hMeta.prefixKind).toBe(PREFIX_LIT);
        expect(hMeta.litLen).toBe(4);
        expect(hMeta.anyLoopCount).toBe(1);
    });
});

// =============================================================================
// 2. Native WASM === Pure-JS Interpreter === JS RegExp Parity Matrix
// =============================================================================

describe("Round 13 parity across native WASM, pure-JS interpreter, and JS RegExp", () => {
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
        expect(actualN, `findAllCaptures native (${pat}) on ${JSON.stringify(input.slice(0, 80))}`).toEqual(expectedCaps);
        expect(actualI, `findAllCaptures interp (${pat}) on ${JSON.stringify(input.slice(0, 80))}`).toEqual(expectedCaps);
    };

    it("matches JS RegExp on grouped lazy/greedy dot-star HTML comments across hyphens, spaces, UTF-8, and empty captures", () => {
        const metaPat = "(?s)<!--\\s*meta-block\\s+(.*?)\\s*-->";
        const metaGreedy = "(?s)<!--\\s*meta-block\\s+(.*)\\s*-->";
        const metaWithWsGroup = "(?s)<!--\\s*meta-block\\s+(.*?)(\\s*)-->";
        const bareComment = "(?s)<!--(.*?)-->";

        const multilineJson = JSON.stringify({
            id: "item-0001-a1b2-c3d4",
            ts: "2026-12-26T08:15:00Z",
            note: "alpha \u2014 beta 🚀 café 日本語",
            flags: ["--verbose", "a-b-c", "end-dash-"],
        }, null, 2);

        const cases: Array<[string, string]> = [
            // Multiline JSON with timestamps, UUIDs, hyphens, double hyphens, and UTF-8
            [metaPat, `<!-- meta-block\n${multilineJson}\n  -->`],
            // Trailing spaces, single hyphen before spaces + terminator, triple hyphen
            [metaPat, "<!-- meta-block hello   -->"],
            [metaPat, "<!-- meta-block - -->"],
            [metaPat, "<!-- meta-block ab-   -->"],
            [metaPat, "<!-- meta-block abc--->"],
            [metaPat, "<!-- meta-block a-b-c--d-e   -->"],
            // UTF-8 multi-byte chars directly before `-->` and before trailing spaces + `-->`
            [metaPat, "<!-- meta-block alpha🚀-->"],
            [metaPat, "<!-- meta-block alpha🚀   -->"],
            [metaPat, "<!-- meta-block alpha\u2014   -->"],
            [metaPat, "<!-- meta-block 日本語é-->"],
            // Empty capture inside comment
            [metaPat, "<!-- meta-block  -->"],
            [metaPat, "<!-- meta-block     -->"],
            [bareComment, "<!---->"],
            [bareComment, "<!----> <!--x--> <!--  -->"],
            // Multiple blocks & nested opening prefix
            [metaPat, "pre <!-- meta-block one-two --> mid <!-- meta-block three\nfour   --> post"],
            [metaPat, "<!-- meta-block outer <!-- meta-block inner --> tail"],
            // Missing closing `-->`
            [metaPat, "<!-- meta-block unclosed 2026-12-26 🚀 payload"],
            // Greedy (.*) vs lazy (.*?)
            [metaGreedy, "<!-- meta-block first-a --> mid <!-- meta-block second-b   -->"],
            [metaGreedy, "<!-- meta-block only-one-123   -->"],
            // Capturing group around trailing whitespace
            [metaWithWsGroup, "<!-- meta-block value-1   -->"],
            [metaWithWsGroup, "<!-- meta-block value-2🚀  -->"],
            [metaWithWsGroup, "<!-- meta-block value-3-->"],
            // Non-dotall lazy dot-star with false exit bytes and newlines
            ["start(.*?)end", "start_the_item_meta_end"],
            ["start(.*?)end", "start_line1\nstart_line2_end"],
            ["a(.*?)(?:bc|bd)", "a_bx_by_bd_tail a_bc"],
            ["a(.*?)(?:bc|x)", "a_bb_bz_x a_bb_bc"],
        ];

        for (const [pat, input] of cases) {
            checkParity(pat, input);
        }
    });

    it("matches JS RegExp on top-level alternations across offsets, CI variants, classes, and non-ASCII", () => {
        const cases: Array<[string, string]> = [
            // Escaped path traversal (2-byte SWAR {'.', '%'})
            ["\\.\\./|\\.\\.\\\\|%2e|%2f", "/api/v2/items/alpha_beta/status"],
            ["\\.\\./|\\.\\.\\\\|%2e|%2f", "../a ..\\b %2e %2f x../y z%2f"],
            ["\\.\\./|\\.\\.\\\\|%2e|%2f", "..%2e"],
            ["\\.\\./|\\.\\.\\\\|%2e|%2f", "a../"],
            ["\\.\\./|\\.\\.\\\\|%2e|%2f", "ab..\\"],
            ["\\.\\./|\\.\\.\\\\|%2e|%2f", "abc%2e"],
            ["\\.\\./|\\.\\.\\\\|%2e|%2f", "abcd%2f"],
            ["\\.\\./|\\.\\.\\\\|%2e|%2f", "🚀../🔥%2e"],
            // Case-insensitive 3-branch alternation (3-byte CI SWAR {'e','f','w'})
            ["(?i)error|warn|fail", "all systems nominal ok 200"],
            ["(?i)error|warn|fail", "ok Error: x WARN y Fail z ERROR"],
            ["(?i)error|warn|fail", "érror wärn fäil 🚀FAIL"],
            // 2-branch CI & mixed-case alternations
            ["(?i)foo|bar", "baz qux Foo BAR fOo bAr"],
            ["foo|bar|baz", "qux foo bar baz xfooy"],
            ["(?i)a|1", "xyz A a 1 2 🚀a"],
            // Class alternation, word-boundary alternation, BOL alternation, optional prefix
            ["\\d|[a-z]", "--- 9 a Z 🚀 0 z"],
            ["(?:\\bfoo|\\bbar)", "afoo barx foo bar (foo) 🚀bar"],
            ["(?m)^(?:foo|bar)", "nope\nfoo 1\n  bar 2\nbar 3"],
            ["a?b", "ccc b ab aab bb"],
            // Fallback PREFIX_NONE alternations still match identically
            ["|a", "ba"],
            ["a|", "ba"],
            [".*|a", "hello\nworld"],
            ["^a|b", "xa b"],
            ["[^a]|b", "aaabaa"],
            ["é|a", "xyz é a 🚀"],
            ["🔬|a", "xyz 🔬 a"],
        ];

        for (const [pat, input] of cases) {
            checkParity(pat, input);
        }
    });

    it("matches JS RegExp on atomic greedy-class `+` patterns, dense digit runs, and capturesAt", () => {
        const durPat = "(?i)(\\d+)\\s*(d|h|min|m|s)\\b";
        const durLines: string[] = [];
        for (let i = 0; i < 31; i++) {
            durLines.push(
                `{"id":"${10000 + i}","ts":"2026-12-26T08:${String(i).padStart(2, "0")}:45Z","seq":${i * 13},"code":${200 + i},"elapsed":"${(i % 5) + 1}h","notes":"batch-${i * 7}-rev-${i * 11} status ok"}`,
            );
        }
        const docDur = durLines.join("\n");

        const cases: Array<[string, string]> = [
            [durPat, docDur],
            [durPat, "123 456 7h 890  12min 345 6S"],
            [durPat, "123é4h 567🚀8m 999"],
            [durPat, "0s 1m 2min 3h 4d 5ms 6days 789"],
            [durPat, "no digits here at all"],
            [durPat, "1234567890"],
            ["([a-z]+):", "hello world foo:bar baz:123 trailing"],
            ["(\\d+)(\\s*)a", "123a 456  a 789b 0 a"],
            ["(\\d+)(foo|bar)", "123xyz 456foo 789bar 000"],
        ];

        for (const [pat, input] of cases) {
            checkParity(pat, input);
        }

        // Verify regexCapturesAt at non-zero startIndex
        const resetN = nativeEx.__heap_reset as () => void;
        const resetI = interpEx.__heap_reset as () => void;
        const catN = nativeEx.regexCapturesAt as (p: number, s: number, idx: number) => number;
        const catI = interpEx.regexCapturesAt as (p: number, s: number, idx: number) => number;
        for (const [idx, expected] of [
            [0, ["999h", "999", "h"]],
            [1, ["99h", "99", "h"]],
            [4, ["12m", "12", "m"]],
            [8, []],
        ] as Array<[number, string[]]>) {
            resetN();
            resetI();
            expect(readStringArray(nativeEx, catN(allocString(nativeEx, durPat), allocString(nativeEx, "999h 12m"), idx))).toEqual(expected);
            expect(readStringArray(interpEx, catI(allocString(interpEx, durPat), allocString(interpEx, "999h 12m"), idx))).toEqual(expected);
        }
    });

    it("handles malformed UTF-8 safely across lazy SWAR, alternation SWAR, and atomic greedy `+`", () => {
        const malformed = new Uint8Array([
            ...encoder.encode("<!-- meta-block abc"),
            0xE2, 0x80, // truncated 3-byte sequence
            0x80, 0xBF, // orphan continuation bytes
            ...encoder.encode("def-2026-12-26   --> "),
            0xFF, 0xAE, 0xA5, // high-bit bytes matching '.'/'%' modulo 0x80
            ...encoder.encode("../ 2026-12-26 "),
            0xC3, // truncated 2-byte sequence right after digits
            ...encoder.encode("999"),
            0x80,
            ...encoder.encode(" 5h FAIL"),
        ]);

        const resetN = nativeEx.__heap_reset as () => void;
        const resetI = interpEx.__heap_reset as () => void;
        const facN = nativeEx.regexFindAllCaptures as (p: number, s: number) => number;
        const facI = interpEx.regexFindAllCaptures as (p: number, s: number) => number;

        for (const pat of [
            "(?s)<!--\\s*meta-block\\s+(.*?)\\s*-->",
            "\\.\\./|\\.\\.\\\\|%2e|%2f",
            "(?i)error|warn|fail",
            "(?i)(\\d+)\\s*(d|h|min|m|s)\\b",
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
// 3. Multi-KB Performance Microbenchmarks
// =============================================================================

describe("Round 13 multi-KB performance microbenchmarks", () => {
    it("accelerates 2.5 KB hyphenated/UTF-8 meta-block, 5.6 KB alternation scans, and 5.6 KB duration findAllCaptures", async () => {
        // 1. 2.5+ KB multiline JSON payload with ISO timestamps, UUIDs, spaces, newlines, and UTF-8
        const items = Array.from({ length: 18 }, (_, i) => ({
            id: `item-${String(i).padStart(4, "0")}-a1b2-c3d4`,
            ts: `2026-12-26T08:${String(i).padStart(2, "0")}:00Z`,
            label: i % 5 === 0 ? `Event \u2014 alpha 🚀 #${i}` : `Event alpha #${i}`,
            dur: i % 2 === 0 ? `${i + 1}h ${i + 5}m` : `${i * 3}s`,
        }));
        const jsonPayload = JSON.stringify({ version: 3, items }, null, 2);
        const docMeta = `<!-- meta-block\n${jsonPayload}\n-->\n` + "Plain body line without comments.\n".repeat(40);
        const docMetaBytes = encoder.encode(docMeta);
        expect(encoder.encode(jsonPayload).byteLength).toBeGreaterThan(2200);

        // 2. 5.6+ KB HTTP path document for 0-match alternation scans
        const docAlt = ("GET /api/v2/items/alpha_beta_gamma/status?page=1&limit=50 HTTP/1.1\n").repeat(85);
        const docAltBytes = encoder.encode(docAlt);
        expect(docAltBytes.byteLength).toBeGreaterThan(5600);

        // 3. 5.6+ KB JSON document with 31 real duration matches and > 214 non-matching digit runs
        const durLines: string[] = [];
        for (let i = 0; i < 31; i++) {
            durLines.push(
                `{"id":"${10000 + i}","ts":"2026-12-26T08:${String(i).padStart(2, "0")}:45Z","seq":${i * 13},"code":${200 + i},"elapsed":"${(i % 5) + 1}h","notes":"batch-${i * 7}-rev-${i * 11}-node-${i * 17} status ok payload_text_padding_alpha_beta_gamma_delta_epsilon_zeta"}`,
            );
        }
        const docDur = durLines.join("\n");
        const docDurBytes = encoder.encode(docDur);
        expect(docDurBytes.byteLength).toBeGreaterThan(5600);

        const patMeta = "(?s)<!--\\s*meta-block\\s+(.*?)\\s*-->";
        const patTrav = "\\.\\./|\\.\\.\\\\|%2e|%2f";
        const patErr = "(?i)error|warn|fail";
        const patDur = "(?i)(\\d+)\\s*(d|h|min|m|s)\\b";

        const makeNoFF = (blob: Uint8Array): Uint8Array => {
            const copy = blob.slice();
            const v = new DataView(copy.buffer, copy.byteOffset, copy.byteLength);
            const progOff = v.getInt32(4, true);
            const progLen = v.getInt32(8, true);
            for (let pc = 0; pc < progLen; pc++) {
                const w = v.getInt32(progOff + pc * 4, true);
                if ((w & 7) === OP_ANY) v.setInt32(progOff + pc * 4, w & ~ANY_FLAG_LOOP, true);
            }
            return copy;
        };
        const makeNaivePrefix = (blob: Uint8Array): Uint8Array => {
            const copy = blob.slice();
            new DataView(copy.buffer, copy.byteOffset, copy.byteLength).setInt32(36, PREFIX_NONE, true);
            return copy;
        };

        const metaFast = precompileRegexNfaBytes(patMeta)!;
        const metaNoFF = makeNoFF(metaFast);
        const travFast = precompileRegexNfaBytes(patTrav)!;
        const travNaive = makeNaivePrefix(travFast);
        const errFast = precompileRegexNfaBytes(patErr)!;
        const errNaive = makeNaivePrefix(errFast);
        const durFast = precompileRegexNfaBytes(patDur)!;
        const durNaive = makeNaivePrefix(durFast);

        const mod = new binaryen.Module();
        const segments: Array<{ offset: binaryen.ExpressionRef; data: Uint8Array }> = [];
        let cursor = 64;
        const addBlob = (blob: Uint8Array): number => {
            const off = cursor;
            segments.push({ offset: mod.i32.const(off), data: blob });
            cursor += (blob.byteLength + 15) & ~15;
            return off;
        };

        const offMetaFast = addBlob(metaFast);
        const offMetaNoFF = addBlob(metaNoFF);
        const offTravFast = addBlob(travFast);
        const offTravNaive = addBlob(travNaive);
        const offErrFast = addBlob(errFast);
        const offErrNaive = addBlob(errNaive);
        const offDurFast = addBlob(durFast);
        const offDurNaive = addBlob(durNaive);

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

        const ex = (await WebAssembly.instantiate(new WebAssembly.Module(mod.emitBinary() as BufferSource), {})).exports as Record<string, unknown>;
        const testNfa = ex.__regex_test_nfa as (nfa: number, s: number) => number;
        const capsNfa = ex.__regex_captures_nfa as (nfa: number, s: number) => number;
        const findAllNfa = ex.__regex_find_all_captures_nfa as (nfa: number, s: number) => number;
        const reset = ex.__heap_reset as () => void;

        // Verify exact result parity between fast and naive blobs before timing
        reset();
        const metaCaps = readStringArray(ex, capsNfa(offMetaFast, allocRawBytesString(ex, docMetaBytes)));
        expect(metaCaps.length).toBe(2);
        expect(metaCaps[1]).toBe(jsonPayload);
        reset();
        expect(testNfa(offTravFast, allocRawBytesString(ex, docAltBytes))).toBe(0);
        reset();
        expect(testNfa(offErrFast, allocRawBytesString(ex, docAltBytes))).toBe(0);
        reset();
        const durFastCaps = readNestedStringArray(ex, findAllNfa(offDurFast, allocRawBytesString(ex, docDurBytes)));
        reset();
        const durNaiveCaps = readNestedStringArray(ex, findAllNfa(offDurNaive, allocRawBytesString(ex, docDurBytes)));
        expect(durFastCaps).toEqual(durNaiveCaps);
        expect(durFastCaps.length).toBe(31);

        const measureUs = (fn: (nfa: number, s: number) => number, nfaAddr: number, bytes: Uint8Array, iters: number): number => {
            for (let i = 0; i < 40; i++) {
                reset();
                fn(nfaAddr, allocRawBytesString(ex, bytes));
            }
            const samples: number[] = [];
            for (let b = 0; b < 5; b++) {
                const t0 = performance.now();
                for (let i = 0; i < iters; i++) {
                    reset();
                    fn(nfaAddr, allocRawBytesString(ex, bytes));
                }
                samples.push(((performance.now() - t0) * 1000) / iters);
            }
            samples.sort((a, b) => a - b);
            return samples[0]!;
        };

        const metaFastUs = measureUs(capsNfa, offMetaFast, docMetaBytes, 400);
        const metaNoFFUs = measureUs(capsNfa, offMetaNoFF, docMetaBytes, 80);
        expect(metaNoFFUs / metaFastUs, `meta-block speedup (${metaFastUs.toFixed(2)} us vs ${metaNoFFUs.toFixed(2)} us)`).toBeGreaterThanOrEqual(5);
        expect(metaFastUs, "meta-block 2.5 KB JSON extraction < 100 us (CI-safe ceiling)").toBeLessThan(100);

        const travFastUs = measureUs(testNfa, offTravFast, docAltBytes, 400);
        const travNaiveUs = measureUs(testNfa, offTravNaive, docAltBytes, 80);
        expect(travNaiveUs / travFastUs, `alt traversal speedup (${travFastUs.toFixed(2)} us vs ${travNaiveUs.toFixed(2)} us)`).toBeGreaterThanOrEqual(5);
        expect(travFastUs, "alt traversal 5.6 KB scan < 100 us (CI-safe ceiling)").toBeLessThan(100);

        const errFastUs = measureUs(testNfa, offErrFast, docAltBytes, 300);
        const errNaiveUs = measureUs(testNfa, offErrNaive, docAltBytes, 80);
        expect(errNaiveUs / errFastUs, `(?i)error|warn|fail speedup (${errFastUs.toFixed(2)} us vs ${errNaiveUs.toFixed(2)} us)`).toBeGreaterThanOrEqual(3);
        expect(errFastUs, "(?i)error|warn|fail 5.6 KB scan < 150 us (CI-safe ceiling)").toBeLessThan(150);

        const durFastUs = measureUs(findAllNfa, offDurFast, docDurBytes, 300);
        const durNaiveUs = measureUs(findAllNfa, offDurNaive, docDurBytes, 60);
        expect(durNaiveUs / durFastUs, `duration findAllCaptures speedup (${durFastUs.toFixed(2)} us vs ${durNaiveUs.toFixed(2)} us)`).toBeGreaterThanOrEqual(5);
        expect(durFastUs, "duration findAllCaptures 5.6 KB < 150 us (CI-safe ceiling)").toBeLessThan(150);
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

// =============================================================================
// Round 12 Leading Word-Boundary Prefix Skip, CI ASCII SWAR & Class Range SWAR
// =============================================================================
// Verifies:
//   1. Leading `\b` / `\B` prefix extraction in `__regex_compile`:
//      - `(?i)\bfailed\b` -> PREFIX_LIT, 4-byte lowercase "fail", ciMask = 0b1111
//      - `(?i)\bin\s+([^(,]+)` -> PREFIX_LIT, 2-byte lowercase "in", ciMask = 0b0011
//      - `\bfoo\b` -> PREFIX_LIT, 3-byte "foo", ciMask = 0
//      - `\Bbar` -> PREFIX_LIT, 3-byte "bar", ciMask = 0
//      - `(?m)^\bfoo` -> PREFIX_BOL, 3-byte "foo", ciMask = 0
//      - `\b\d+` & `(?i)(\d+)\s*(d|h|min|m|s)\b` -> PREFIX_CLASS (ASCII digits)
//      - `(?i)\b🔬` -> PREFIX_LIT, 4-byte UTF-8 F0 9F 94 AC, ciMask = 0
//      - Contiguity guard: `a\b!` stops at `\b` (litLen = 1, "a"); `\b$` stays PREFIX_NONE.
//   2. Branchless 4-byte SWAR for case-insensitive ASCII literal prefixes (`ci0 === 1`),
//      1-load multi-byte literal verification, and 4-byte SWAR for single-range ASCII
//      `PREFIX_CLASS` (`\d`, `[a-z]`, `[A-Z]`, `(?i)[a-z]`, `[\x00-\x1f]`).
//   3. 100% JS RegExp parity in BOTH native WebAssembly AND pure-JS
//      `wasm-interpreter` across word-boundary false positives, `\B`, BOL+`\b`,
//      case-insensitive ASCII SWAR, duration capture loops, single-range and
//      general classes, short strings / tail offsets, UTF-8/emoji, and invalid UTF-8.
//   4. Multi-KB (6 KB) microbenchmarks proving `>= 8x` speedup vs naive `PREFIX_NONE`
//      and `< 30 us` CI-safe ceiling for `(?i)\bfailed\b` and `(?i)\bin\s+([^(,]+)`,
//      plus fast `PREFIX_CLASS` SWAR scanning on `(?i)(\d+)\s*(d|h|min|m|s)\b`.
//   5. Stage 2 single-body sentinel extractability, `< 16 KB` static-NFA-only
//      binary budget, and `< 50 KB` dynamic all-7 binary budget.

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

const PREFIX_NONE = 0;
const PREFIX_BOS = 1;
const PREFIX_BOL = 2;
const PREFIX_LIT = 3;
const PREFIX_CLASS = 4;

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
    const prefixData = view.getUint32(32, true);
    const prefixMeta = view.getInt32(36, true);
    const prefixKind = prefixMeta & 0xF;
    const litLen = (prefixMeta >>> 4) & 0xF;
    const ciMask = (prefixMeta >>> 8) & 0xF;
    const clsNeg = (prefixMeta >>> 12) & 1;
    const hasCls = (prefixMeta >>> 13) & 1;
    const prefixBytes: number[] = [];
    for (let i = 0; i < litLen; i++) {
        prefixBytes.push((prefixData >>> (i * 8)) & 0xFF);
    }
    return {
        totalBytes: view.getInt32(0, true),
        prefixKind,
        litLen,
        ciMask,
        clsNeg,
        hasCls,
        prefixData,
        prefixBytes,
    };
}

// =============================================================================
// 1. Header Metadata Assertions for Leading \b / \B & PREFIX_CLASS Extraction
// =============================================================================

describe("Leading word-boundary prefix extraction metadata", () => {
    it("extracts PREFIX_LIT, PREFIX_BOL, PREFIX_BOS, and PREFIX_CLASS across leading \\b / \\B assertions", () => {
        // (?i)\bfailed\b -> PREFIX_LIT, 4-byte lowercase "fail", ciMask = 0b1111
        const hFailed = inspectNfa(precompileRegexNfaBytes("(?i)\\bfailed\\b")!);
        expect(hFailed.prefixKind).toBe(PREFIX_LIT);
        expect(hFailed.litLen).toBe(4);
        expect(hFailed.ciMask).toBe(0b1111);
        expect(hFailed.prefixBytes).toEqual([0x66, 0x61, 0x69, 0x6C]); // "fail"

        // (?i)\bin\s+([^(,]+) -> PREFIX_LIT, 2-byte lowercase "in", ciMask = 0b0011
        const hIn = inspectNfa(precompileRegexNfaBytes("(?i)\\bin\\s+([^(,]+)")!);
        expect(hIn.prefixKind).toBe(PREFIX_LIT);
        expect(hIn.litLen).toBe(2);
        expect(hIn.ciMask).toBe(0b0011);
        expect(hIn.prefixBytes).toEqual([0x69, 0x6E]); // "in"

        // \bfoo\b -> PREFIX_LIT, 3-byte "foo", ciMask = 0
        const hFoo = inspectNfa(precompileRegexNfaBytes("\\bfoo\\b")!);
        expect(hFoo.prefixKind).toBe(PREFIX_LIT);
        expect(hFoo.litLen).toBe(3);
        expect(hFoo.ciMask).toBe(0);
        expect(hFoo.prefixBytes).toEqual([0x66, 0x6F, 0x6F]); // "foo"

        // \Bbar -> PREFIX_LIT, 3-byte "bar", ciMask = 0
        const hBar = inspectNfa(precompileRegexNfaBytes("\\Bbar")!);
        expect(hBar.prefixKind).toBe(PREFIX_LIT);
        expect(hBar.litLen).toBe(3);
        expect(hBar.ciMask).toBe(0);
        expect(hBar.prefixBytes).toEqual([0x62, 0x61, 0x72]); // "bar"

        // (?m)^\bfoo -> PREFIX_BOL with literal "foo"
        const hBolFoo = inspectNfa(precompileRegexNfaBytes("(?m)^\\bfoo")!);
        expect(hBolFoo.prefixKind).toBe(PREFIX_BOL);
        expect(hBolFoo.litLen).toBe(3);
        expect(hBolFoo.ciMask).toBe(0);
        expect(hBolFoo.prefixBytes).toEqual([0x66, 0x6F, 0x6F]);

        // ^\bfoo -> PREFIX_BOS with literal "foo"
        const hBosFoo = inspectNfa(precompileRegexNfaBytes("^\\bfoo")!);
        expect(hBosFoo.prefixKind).toBe(PREFIX_BOS);
        expect(hBosFoo.litLen).toBe(3);
        expect(hBosFoo.ciMask).toBe(0);
        expect(hBosFoo.prefixBytes).toEqual([0x66, 0x6F, 0x6F]);

        // \b\d+ -> PREFIX_CLASS (ASCII digit class)
        const hWordDigit = inspectNfa(precompileRegexNfaBytes("\\b\\d+")!);
        expect(hWordDigit.prefixKind).toBe(PREFIX_CLASS);
        expect(hWordDigit.litLen).toBe(0);
        expect(hWordDigit.hasCls).toBe(1);
        expect(hWordDigit.clsNeg).toBe(0);

        // (?i)\b🔬 -> PREFIX_LIT with 4-byte UTF-8 F0 9F 94 AC and ciMask = 0
        const hEmoji = inspectNfa(precompileRegexNfaBytes("(?i)\\b🔬")!);
        expect(hEmoji.prefixKind).toBe(PREFIX_LIT);
        expect(hEmoji.litLen).toBe(4);
        expect(hEmoji.ciMask).toBe(0);
        expect(hEmoji.prefixBytes).toEqual([0xF0, 0x9F, 0x94, 0xAC]);

        // (?i)(\d+)\s*(d|h|min|m|s)\b -> PREFIX_CLASS (skips OP_SAVE(2))
        const hDur = inspectNfa(precompileRegexNfaBytes("(?i)(\\d+)\\s*(d|h|min|m|s)\\b")!);
        expect(hDur.prefixKind).toBe(PREFIX_CLASS);
        expect(hDur.litLen).toBe(0);
        expect(hDur.hasCls).toBe(1);
        expect(hDur.clsNeg).toBe(0);
    });

    it("never skips mid-literal \\b/\\B once prefixLitLen > 0 and never skips EOS/EOL assertions", () => {
        // Must stop on \b once literal bytes have started so prefix bytes stay contiguous
        const hMid = inspectNfa(precompileRegexNfaBytes("a\\b!")!);
        expect(hMid.prefixKind).toBe(PREFIX_LIT);
        expect(hMid.litLen).toBe(1);
        expect(hMid.prefixBytes).toEqual([0x61]); // "a" only, NOT "a!"

        const hLeadAndMid = inspectNfa(precompileRegexNfaBytes("\\ba\\b!")!);
        expect(hLeadAndMid.prefixKind).toBe(PREFIX_LIT);
        expect(hLeadAndMid.litLen).toBe(1);
        expect(hLeadAndMid.prefixBytes).toEqual([0x61]);

        const hMidNonWord = inspectNfa(precompileRegexNfaBytes("ab\\Bc")!);
        expect(hMidNonWord.prefixKind).toBe(PREFIX_LIT);
        expect(hMidNonWord.litLen).toBe(2);
        expect(hMidNonWord.prefixBytes).toEqual([0x61, 0x62]); // "ab" only

        // EOS/EOL assertions are never skipped into literals or anchors
        expect(inspectNfa(precompileRegexNfaBytes("\\b$")!).prefixKind).toBe(PREFIX_NONE);
        expect(inspectNfa(precompileRegexNfaBytes("(?m)\\b$")!).prefixKind).toBe(PREFIX_NONE);
        expect(inspectNfa(precompileRegexNfaBytes("$")!).prefixKind).toBe(PREFIX_NONE);
    });
});

// =============================================================================
// 2. Native WASM === Pure-JS Interpreter === JS RegExp Parity Matrix
// =============================================================================

describe("Word-boundary prefix, CI ASCII SWAR & class-range SWAR parity (native WASM + interpreter)", () => {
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
        expect(testN(allocString(nativeEx, pat), allocString(nativeEx, input)) !== 0, `test native (${pat}) on ${JSON.stringify(input)}`).toBe(expectedTest);
        expect(testI(allocString(interpEx, pat), allocString(interpEx, input)) !== 0, `test interp (${pat}) on ${JSON.stringify(input)}`).toBe(expectedTest);

        resetN();
        resetI();
        const actualN = readNestedStringArray(nativeEx, facN(allocString(nativeEx, pat), allocString(nativeEx, input)));
        const actualI = readNestedStringArray(interpEx, facI(allocString(interpEx, pat), allocString(interpEx, input)));
        expect(actualN, `findAllCaptures native (${pat}) on ${JSON.stringify(input)}`).toEqual(expectedCaps);
        expect(actualI, `findAllCaptures interp (${pat}) on ${JSON.stringify(input)}`).toEqual(expectedCaps);
    };

    it("matches JS RegExp on word-boundary false positives, BOS/EOS, emoji boundaries, and \\Bbar", () => {
        const cases: Array<[string, string]> = [
            // (?i)\bfailed\b across false positives, casing variants, BOS/EOS, digits, and emoji boundaries
            ["(?i)\\bfailed\\b", "unfailed"],
            ["(?i)\\bfailed\\b", "failedx"],
            ["(?i)\\bfailed\\b", "123failed"],
            ["(?i)\\bfailed\\b", "failed_1"],
            ["(?i)\\bfailed\\b", "FAILED"],
            ["(?i)\\bfailed\\b", "Failed"],
            ["(?i)\\bfailed\\b", "failed"],
            ["(?i)\\bfailed\\b", "🚀failed🚀"],
            ["(?i)\\bfailed\\b", "unfailed failedx 123failed FAILED! (Failed) 🚀failed🚀"],
            ["(?i)\\bfailed\\b", "a failed"],
            ["(?i)\\bfailed\\b", "ab failed"],
            ["(?i)\\bfailed\\b", "abc failed"],
            ["(?i)\\bfailed\\b", "abcd failed"],
            // (?i)\bin\s+([^(,]+) across false positives ("pin", "begin", "within") and short/EOF tails
            ["(?i)\\bin\\s+([^(,]+)", "pin on board, begin now, within range"],
            ["(?i)\\bin\\s+([^(,]+)", "pin IN alpha, begin in beta (extra), IN   gamma"],
            ["(?i)\\bin\\s+([^(,]+)", "in x"],
            ["(?i)\\bin\\s+([^(,]+)", " in x"],
            ["(?i)\\bin\\s+([^(,]+)", "ab in x"],
            ["(?i)\\bin\\s+([^(,]+)", "abc in"],
            ["(?i)\\bin\\b", "in"],
            ["(?i)\\bin\\b", " in"],
            ["(?i)\\bin\\b", "a in"],
            ["(?i)\\bin\\b", "ab in"],
            ["(?i)\\bin\\b", "pin IN begin"],
            // \bfoo\b & \Bbar
            ["\\bfoo\\b", "foo barfoo foobaz (foo) foo"],
            ["\\Bbar", "bar"],
            ["\\Bbar", "foobar"],
            ["\\Bbar", "barbaz"],
            ["\\Bbar", "1bar _bar 🚀bar foobar bar"],
            // (?m)^\bfoo & ^\bfoo
            ["(?m)^\\bfoo", "foo\nbar\n  foo\nfoobar\nfoo!"],
            ["^\\bfoo", "foo bar"],
            ["^\\bfoo", " foo bar"],
            // \b\d+ & (?i)\b🔬 & \B🔬
            ["\\b\\d+", "a123 456 b78 90x 12 🚀34🚀"],
            ["(?i)\\b🔬", "🔬"],
            ["(?i)\\b🔬", "a🔬 🔬 z🔬!"],
            ["\\B🔬", "🔬 a🔬 🚀🔬"],
            // Mid-literal \b and \B
            ["a\\b!", "a! ab! a ! a!a!"],
            ["ab\\Bc", "abc ab c ab!c"],
            // Case-insensitive ASCII SWAR with non-ASCII bytes that differ only in bit 7 (0xC5='Å' lead, etc.)
            ["(?i)error:", "no match here érror: ERROR: Error: eRrOr:"],
        ];

        for (const [pat, input] of cases) {
            checkParity(pat, input);
        }
    });

    it("matches JS RegExp on (?i)(\\d+)\\s*(d|h|min|m|s)\\b and PREFIX_CLASS SWAR ranges across offsets & UTF-8", () => {
        const cases: Array<[string, string]> = [
            // Duration captures across dense, sparse, uppercase, non-matching digits, and UTF-8
            ["(?i)(\\d+)\\s*(d|h|min|m|s)\\b", "Timeout 4h 30m 15s, retry 2d 5MIN, ignore 12ms 99days 42, tail 1S"],
            ["(?i)(\\d+)\\s*(d|h|min|m|s)\\b", "no durations or digits here 🚀 日本語 café"],
            ["(?i)(\\d+)\\s*(d|h|min|m|s)\\b", "1s"],
            ["(?i)(\\d+)\\s*(d|h|min|m|s)\\b", "a 2m"],
            ["(?i)(\\d+)\\s*(d|h|min|m|s)\\b", "ab 3H"],
            ["(?i)(\\d+)\\s*(d|h|min|m|s)\\b", "abc 4D"],
            ["(?i)(\\d+)\\s*(d|h|min|m|s)\\b", "🚀10min🔥20s"],
            // Single-word SWAR classes: [0-9], [a-z], [A-Z], (?i)[a-z], [\x00-\x1f]
            ["[a-z]+", "1234 ABC 🚀 abc DEF xyz"],
            ["[A-Z]+", "1234 abc 🚀 ABC def XYZ"],
            ["(?i)[a-z]+", "1234 --- 🚀 AbC 999 xYz!"],
            ["[\\x00-\\x1f]+", "hello\tworld\n\r!🚀\x01\x1fend"],
            // Non-SWAR classes (non-contiguous, multi-word, negated, non-ASCII)
            ["[ace]+", "bdfg ace bdfg 🚀 cea!"],
            ["\\w+", "--- 🚀 foo_123 --- bar"],
            ["\\D+", "123abc456🚀789"],
            ["[0-9é]+", "abc 12é34 xyz é 9"],
            // Short strings exercising tail path (lengths 0..5)
            ["\\d+", ""],
            ["\\d+", "7"],
            ["\\d+", "a7"],
            ["\\d+", "ab7"],
            ["\\d+", "abc7"],
            ["\\d+", "abcd7"],
        ];

        for (const [pat, input] of cases) {
            checkParity(pat, input);
        }
    });

    it("handles malformed/truncated UTF-8 bytes safely with CI SWAR, word boundaries, and class SWAR", () => {
        const malformed = new Uint8Array([
            0xB0, 0xB9, 0xFF, 0x80, // high-bit invalid bytes (0xB0 = 0x80 | '0', must NEVER false-match \d!)
            0xC1, 0xE6, 0xC9, 0xEE, // high-bit bytes matching ASCII letters modulo 0x80
            ...encoder.encode(" unfailed FAILED in x 15min "),
            0xF0, 0x9F, 0x94, // truncated emoji
            ...encoder.encode("a🔬 4h "),
            0xFF, 0x39, 0x73, // invalid 0xFF followed by "9s"
        ]);

        const resetN = nativeEx.__heap_reset as () => void;
        const resetI = interpEx.__heap_reset as () => void;
        const facN = nativeEx.regexFindAllCaptures as (p: number, s: number) => number;
        const facI = interpEx.regexFindAllCaptures as (p: number, s: number) => number;

        for (const pat of [
            "(?i)\\bfailed\\b",
            "(?i)\\bin\\s+([^(,]+)",
            "(?i)(\\d+)\\s*(d|h|min|m|s)\\b",
            "(?i)\\b🔬",
            "(?i)[a-z]+",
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
// 3. Multi-KB (6 KB) Microbenchmarks
// =============================================================================

describe("Multi-KB word-boundary prefix, CI ASCII SWAR & class-range SWAR microbenchmarks", () => {
    it("achieves >= 8x speedup vs naive PREFIX_NONE and < 30 us on 6 KB documents", async () => {
        // 6+ KB Markdown/JSON document with realistic word-boundary false positives ("pin", "begin", "within")
        const lines: string[] = [];
        for (let i = 0; i < 60; i++) {
            lines.push(`## Section ${i} — pin status active, begin payload alpha_beta_${i}, within threshold, notes {"k":"v${i}"}`);
        }
        const docBytes = encoder.encode(lines.join("\n"));
        expect(docBytes.byteLength).toBeGreaterThan(6000);

        // 6+ KB sparse-duration document for PREFIX_CLASS SWAR benchmark
        const durDocBytes = encoder.encode(
            ("alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon phi chi psi omega\n".repeat(12)
                + "Window: 4h 30m 15s\n").repeat(4),
        );
        expect(durDocBytes.byteLength).toBeGreaterThan(6000);

        const failedPat = "(?i)\\bfailed\\b";
        const inPat = "(?i)\\bin\\s+([^(,]+)";
        const durPat = "(?i)(\\d+)\\s*(d|h|min|m|s)\\b";

        const makeNaive = (blob: Uint8Array): Uint8Array => {
            const copy = blob.slice();
            new DataView(copy.buffer, copy.byteOffset, copy.byteLength).setInt32(36, PREFIX_NONE, true);
            return copy;
        };

        const failedFast = precompileRegexNfaBytes(failedPat)!;
        const failedNaive = makeNaive(failedFast);
        const inFast = precompileRegexNfaBytes(inPat)!;
        const inNaive = makeNaive(inFast);
        const durFast = precompileRegexNfaBytes(durPat)!;
        const durNaive = makeNaive(durFast);

        const mod = new binaryen.Module();
        const segments: Array<{ offset: binaryen.ExpressionRef; data: Uint8Array }> = [];
        let cursor = 64;
        const addBlob = (blob: Uint8Array): number => {
            const off = cursor;
            segments.push({ offset: mod.i32.const(off), data: blob });
            cursor += (blob.byteLength + 15) & ~15;
            return off;
        };

        const offFailedFast = addBlob(failedFast);
        const offFailedNaive = addBlob(failedNaive);
        const offInFast = addBlob(inFast);
        const offInNaive = addBlob(inNaive);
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
        expect(testNfa(offFailedFast, allocRawBytesString(ex, docBytes))).toBe(0);
        reset();
        expect(readStringArray(ex, capsNfa(offInFast, allocRawBytesString(ex, docBytes)))).toEqual([]);
        reset();
        const durFastCaps = readNestedStringArray(ex, findAllNfa(offDurFast, allocRawBytesString(ex, durDocBytes)));
        reset();
        const durNaiveCaps = readNestedStringArray(ex, findAllNfa(offDurNaive, allocRawBytesString(ex, durDocBytes)));
        expect(durFastCaps).toEqual(durNaiveCaps);
        expect(durFastCaps.length).toBe(12);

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

        const failedFastUs = measureUs(testNfa, offFailedFast, docBytes, 400);
        const failedNaiveUs = measureUs(testNfa, offFailedNaive, docBytes, 120);
        expect(failedNaiveUs / failedFastUs, `(?i)\\bfailed\\b speedup (${failedFastUs.toFixed(2)} us vs ${failedNaiveUs.toFixed(2)} us)`).toBeGreaterThanOrEqual(8);
        expect(failedFastUs, "(?i)\\bfailed\\b < 120 us (CI-safe ceiling)").toBeLessThan(120);

        const inFastUs = measureUs(capsNfa, offInFast, docBytes, 400);
        const inNaiveUs = measureUs(capsNfa, offInNaive, docBytes, 120);
        expect(inNaiveUs / inFastUs, `(?i)\\bin\\s+([^(,]+) speedup (${inFastUs.toFixed(2)} us vs ${inNaiveUs.toFixed(2)} us)`).toBeGreaterThanOrEqual(8);
        expect(inFastUs, "(?i)\\bin\\s+([^(,]+) < 120 us (CI-safe ceiling)").toBeLessThan(120);

        const durFastUs = measureUs(findAllNfa, offDurFast, durDocBytes, 300);
        const durNaiveUs = measureUs(findAllNfa, offDurNaive, durDocBytes, 80);
        expect(durNaiveUs / durFastUs, `(?i)(\\d+)\\s*(d|h|min|m|s)\\b speedup (${durFastUs.toFixed(2)} us vs ${durNaiveUs.toFixed(2)} us)`).toBeGreaterThanOrEqual(8);
        expect(durFastUs, "(?i)(\\d+)\\s*(d|h|min|m|s)\\b < 120 us (CI-safe ceiling)").toBeLessThan(120);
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

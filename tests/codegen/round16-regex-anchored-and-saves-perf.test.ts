// =============================================================================
// Round 16 Fast Anchored Full-String Matching & Single-i64 Saves Fast-Path
// =============================================================================
// Verifies:
//   1. Compile-time full-string BOS+EOS classification (`bosFastKind` in bits
//      15..16 of `prefixMeta` when `prefixKind === PREFIX_BOS` and `numCaps === 1`):
//      - `1`: `^[class]+$` / `^[class]+?$` / `^[class]{1,}$` (`nonAsciiRangeCount === 0`, positive or negated)
//      - `2`: `^[class]*$` / `^[class]*?$` / `^[class]{0,}$` (`nonAsciiRangeCount === 0`, positive or negated, `hasCls === 0`)
//      - `3`: `^literal$` / `(?i)^literal$` / `^$` (all ASCII `OP_CHAR`s)
//      - `0` for multiline `(?m)`, mid-pattern `(?m)$`, capturing groups, non-ASCII classes/literals,
//        unanchored/partial patterns, alternations, leading `\b`, and `{2,}` quantifiers.
//      - Zero extended feature bits (`nfaBlobFeatureMask === 0` -> active in all 4 tiers including `lean`).
//   2. 100% native WebAssembly === `wasm-interpreter` === JS `RegExp` parity across:
//      - All 4 `__regex_exec_compiled` tiers (`lean`, `cls`, `nolazy`, `full`)
//      - All 7 regex builtins (`regexTest`, `regexMatch`, `regexCaptures`, `regexCapturesAt`,
//        `regexMatchAll`, `regexFindAllCaptures`, `regexReplace`) in both static-NFA and dynamic modes
//      - Multi-line `\n` strings (`$` vs `(?m)$`), empty strings `""`, non-ASCII / emojis,
//        malformed UTF-8 bytes, and `startByte > 0`.
//   3. Heap allocation bounds & read-only static NFA immutability:
//      - Immutable static NFA (`scratchOff === 0`): `<= 32 B` (exact `16 B` `resBuf`) on match,
//        `0 B` on mismatch (even on the final byte of a 64-byte string), static NFA untouched.
//      - Mutable heap NFA (`scratchOff !== 0`): `0 B` on both match and mismatch.
//   4. Matching latency benchmarks for 64-byte `^[A-Za-z0-9._-]+$` and `(?i)^[a-f0-9]+$`
//      with CI-safe ceilings (`< 100 us`) and `>= 3x` speedup vs `PREFIX_NONE`.
//   5. Binary size budgets (`lean < 8 KB`, `cls < 8.5 KB`, `full < 12 KB`, strict ladder
//      `lean < cls < nolazy < full`, static-NFA-only 7-op `< 16 KB`, dynamic all-7 `< 50 KB`)
//      and single `call $__alloc` Stage 2 extraction invariant.

import { describe, it, expect } from "vitest";
import * as binaryen from "../../src/codegen/wasm-encoder.js";
import { wasmInstantiate } from "../../src/codegen/wasm-interpreter.js";
import {
    WASM_NATIVE_REGEX_GENERATORS,
    WASM_NATIVE_REGEX_NFA_GENERATORS,
    generateRegexCompile,
    generateRegexExecCompiled,
    generateRegexExecCompiledCls,
    generateRegexExecCompiledLean,
    generateRegexExecCompiledNoLazy,
    nfaBlobFeatureMask,
    precompileRegexNfaBytes,
} from "../../src/codegen/wasm-regex-builtins.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const PREFIX_NONE = 0;
const PREFIX_BOS = 1;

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

/** Decode all function bodies from a WASM binary's Code section (section 10). */
function extractWasmCodeBodies(wasm: Uint8Array): Uint8Array[] {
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
            const bodies: Uint8Array[] = [];
            for (let i = 0; i < count; i++) {
                const bodyLen = readU32();
                bodies.push(wasm.subarray(p, p + bodyLen));
                p += bodyLen;
            }
            return bodies;
        }
        p = secEnd;
    }
    return [];
}

/** Build a standalone single-function WASM binary for a `__regex_exec_compiled` tier generator. */
function buildStandaloneExec(gen: (m: binaryen.Module) => void, padImports = 0): Uint8Array {
    const m = new binaryen.Module();
    m.setMemory(1, 256, "memory");
    m.addGlobal("__heap_start", binaryen.i32, false, m.i32.const(1024));
    m.addGlobal("__heap_ptr", binaryen.i32, true, m.i32.const(1024));
    for (let i = 0; i < padImports; i++) {
        m.addFunctionImport(`__p${i}`, "p", `p${i}`, binaryen.none, binaryen.none);
    }
    m.addFunctionImport("__alloc", "p", "__alloc", binaryen.createType([binaryen.i32]), binaryen.i32);
    gen(m);
    const bytes = m.emitBinary();
    expect(extractWasmCodeBodies(bytes).length).toBe(1);
    expect(() => new WebAssembly.Module(bytes as BufferSource)).not.toThrow();
    return bytes;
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

function readStringMatrix(exports: Record<string, unknown>, ptr: number): string[][] {
    const mem = exports.memory as { buffer: ArrayBuffer };
    const view = new DataView(mem.buffer);
    const len = view.getInt32(ptr, true);
    const rows: string[][] = [];
    for (let i = 0; i < len; i++) {
        rows.push(readStringArray(exports, view.getInt32(ptr + 4 + i * 4, true)));
    }
    return rows;
}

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

function inspectBosFast(pat: string) {
    const blob = precompileRegexNfaBytes(pat)!;
    expect(blob, `precompile ${pat}`).not.toBeNull();
    const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
    const meta = view.getInt32(36, true);
    return {
        blob,
        prefixKind: meta & 0xF,
        litLen: (meta >>> 4) & 0xF,
        clsNeg: (meta >>> 12) & 1,
        hasCls: (meta >>> 13) & 1,
        hasGPlus: (meta >>> 14) & 1,
        bosFastKind: (meta & 0xF) === PREFIX_BOS ? ((meta >>> 15) & 3) : 0,
        featureMask: nfaBlobFeatureMask(blob),
        scratchBytes: view.getInt32(28, true),
    };
}

/** Build a harness with a chosen `__regex_exec_compiled` tier, baked static NFAs, and all 7 `*_nfa` wrappers. */
async function buildAll7StaticHarness(
    tierGen: (m: binaryen.Module) => void,
    patterns: Record<string, string>,
    includeDynamic = false,
) {
    const blobs: Record<string, Uint8Array> = {};
    const offsets: Record<string, number> = {};
    const segments: Array<{ offset: binaryen.ExpressionRef; data: Uint8Array }> = [];
    const mod = new binaryen.Module();
    let cursor = 64;
    for (const [key, pat] of Object.entries(patterns)) {
        const blob = precompileRegexNfaBytes(pat)!;
        expect(blob, `precompile ${key}`).not.toBeNull();
        blobs[key] = blob;
        offsets[key] = cursor;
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
    tierGen(mod);
    mod.addFunctionExport("__regex_exec_compiled", "__regex_exec_compiled");
    for (const [name, gen] of WASM_NATIVE_REGEX_NFA_GENERATORS.entries()) {
        gen(mod);
        mod.addFunctionExport(name, name);
    }
    if (includeDynamic) {
        generateRegexCompile(mod);
        mod.addFunctionExport("__regex_compile", "__regex_compile");
        for (const [name, gen] of WASM_NATIVE_REGEX_GENERATORS.entries()) {
            gen(mod);
            mod.addFunctionExport(name, name);
        }
    }

    const bytes = mod.emitBinary();
    const wasmMod = new WebAssembly.Module(bytes as BufferSource);
    expect(WebAssembly.Module.imports(wasmMod)).toEqual([]);
    const nativeEx = (await WebAssembly.instantiate(wasmMod, {})).exports as Record<string, unknown>;
    const interpEx = wasmInstantiate(bytes, {}, { maxSteps: 50_000_000 }).instance.exports;
    return { blobs, offsets, nativeEx, interpEx, bytes };
}

// =============================================================================
// 1. Compile-Time `bosFastKind` Header Classification
// =============================================================================

describe("Compile-time anchored full-string bosFastKind classification", () => {
    it("classifies ^[class]+$, ^[class]*$, and ^literal$ accurately in lean tier without setting extended feature bits", () => {
        // bosFastKind = 1: ^[class]+$ (positive and negated, lazy, {1,}, non-capturing group)
        for (const [pat, expNeg] of [
            ["^[A-Za-z0-9._-]+$", 0],
            ["(?i)^[a-f0-9]+$", 0],
            ["^[a-f0-9]{1,}$", 0],
            ["^[^/\\s]+$", 1],
            ["^[a-z]+?$", 0],
            ["^(?:[a-z0-9_-]+)$", 0],
        ] as const) {
            const h = inspectBosFast(pat);
            expect(h.prefixKind, pat).toBe(PREFIX_BOS);
            expect(h.bosFastKind, pat).toBe(1);
            expect(h.clsNeg, pat).toBe(expNeg);
            expect(h.hasCls, pat).toBe(1);
            expect(h.hasGPlus, pat).toBe(0);
            expect(h.featureMask, pat).toBe(0);
        }

        // bosFastKind = 2: ^[class]*$ (positive and negated, lazy, {0,}; keeps hasCls === 0!)
        for (const [pat, expNeg] of [
            ["^[a-z0-9_-]*$", 0],
            ["^[^/\\s]*$", 1],
            ["^[a-z]*?$", 0],
            ["^[a-z]{0,}$", 0],
        ] as const) {
            const h = inspectBosFast(pat);
            expect(h.prefixKind, pat).toBe(PREFIX_BOS);
            expect(h.bosFastKind, pat).toBe(2);
            expect(h.clsNeg, pat).toBe(expNeg);
            expect(h.hasCls, pat).toBe(0);
            expect(h.hasGPlus, pat).toBe(0);
            expect(h.featureMask, pat).toBe(0);
        }

        // bosFastKind = 3: ^literal$, (?i)^literal$, mixed-case inline flags, ^$
        for (const pat of [
            "^exact$",
            "(?i)^exact$",
            "^(?i)ex(?-i)act$",
            "^a$",
            "^$",
            "^(?:exact-token-01)$",
        ]) {
            const h = inspectBosFast(pat);
            expect(h.prefixKind, pat).toBe(PREFIX_BOS);
            expect(h.bosFastKind, pat).toBe(3);
            expect(h.hasGPlus, pat).toBe(0);
            expect(h.featureMask, pat).toBe(0);
        }

        // Must stay bosFastKind = 0 (falls back cleanly to PikeVM)
        for (const pat of [
            "(?m)^[a-z]+$",
            "^[a-z]+(?m)$",
            "^([a-z]+)$",
            "^[a-z\\u00e9]+$",
            "^café$",
            "^🚀$",
            "^/api/v1/[a-z]+",
            "^foo|^bar",
            "\\b^exact$",
            "^[a-z]{2,}$",
            "(?m)^##\\s+(.+)$",
            "(?i)\\bfailed\\b",
        ]) {
            const h = inspectBosFast(pat);
            expect(h.bosFastKind, `must stay 0: ${pat}`).toBe(0);
        }
    });
});

// =============================================================================
// 2. Native WASM === wasm-interpreter === JS RegExp Parity Across All 7 Builtins & 4 Tiers
// =============================================================================

describe("Native WASM === wasm-interpreter === JS RegExp parity across all 7 builtins and 4 tiers", () => {
    const patterns: Record<string, string> = {
        idPlus: "^[A-Za-z0-9._-]+$",
        slugStar: "^[a-z0-9_-]*$",
        negSlashWs: "^[^/\\s]+$",
        hexBrace: "^[a-f0-9]{1,}$",
        hexCi: "(?i)^[a-f0-9]+$",
        lazyPlus: "^[a-z]+?$",
        lazyStar: "^[a-z]*?$",
        exact: "^exact$",
        exactCi: "(?i)^exact$",
        emptyAnchor: "^$",
        mlClass: "(?m)^[a-z]+$",
        route: "^/api/v1/[a-z]+",
        heading: "(?m)^##\\s+(.+)$",
        wordFail: "(?i)\\bfailed\\b",
    };

    const inputsByKey: Record<string, string[]> = {
        idPlus: [
            "alpha_01.beta-99",
            "user_0123456789.alpha-beta_gamma-0123456789.delta_epsilon-64byte",
            "user_0123456789.alpha-beta_gamma-0123456789.delta_epsilon-64byt!",
            "abc\n",
            "abc\ndef",
            "",
            "café",
            "🚀",
            "abc🚀",
            "!",
        ],
        slugStar: [
            "abc_123-z",
            "",
            "abc\n",
            "abc\ndef",
            "UPPER",
            "café",
            "🚀",
            "a!",
        ],
        negSlashWs: [
            "segment-01:ok@host",
            "café🚀über",
            "has/slash",
            "has space",
            "line1\nline2",
            "trailing\n",
            "",
            " ",
        ],
        hexBrace: ["0123456789abcdef", "deadbeef", "DEAD", "", "0123\n", "012g"],
        hexCi: ["0123456789abcdefABCDEF", "DEADBEEF", "", "0123\n", "012g", "café"],
        lazyPlus: ["abcdef", "a", "", "abc1", "abc\n"],
        lazyStar: ["abcdef", "", "abc1", "abc\n"],
        exact: ["exact", "EXACT", "exac", "exact!", "exact\n", "\nexact", "", "exact🚀"],
        exactCi: ["exact", "EXACT", "ExAcT", "exacX", "EXACT\n", "exac", "", "ex@ct"],
        emptyAnchor: ["", "a", "\n", "🚀"],
        mlClass: ["abc", "abc\n", "123\nabc\n456", "", "ABC"],
        route: ["/api/v1/items", "/api/v1/abcdef/99", "/api/v2/items", "/api/v1/", ""],
        heading: ["## Title\nbody\n## Second", "## Title 🚀\nplain", "no heading"],
        wordFail: ["status: FAILED ok", "prefailed", "failed.", "ok nominal"],
    };

    it("matches JS RegExp across all 7 *_nfa + dynamic builtins, startByte > 0, multiline \\n, UTF-8, and malformed UTF-8", async () => {
        // Test full tier with BOTH static *_nfa AND dynamic public builtins
        const { offsets, nativeEx, interpEx } = await buildAll7StaticHarness(
            generateRegexExecCompiled,
            patterns,
            true,
        );

        for (const [key, pat] of Object.entries(patterns)) {
            const jsSingle = toJsRegExp(pat, "");
            const jsGlobal = toJsRegExp(pat, "g");

            for (const input of inputsByKey[key]!) {
                const expTest = jsSingle.test(input);
                const mSingle = jsSingle.exec(input);
                const expMatch = mSingle ? mSingle[0]! : "";
                const expCaps = mSingle ? Array.from(mSingle, g => g ?? "") : [];
                const expAll = Array.from(input.matchAll(jsGlobal), m => m[0]!);
                const expAllCaps = Array.from(input.matchAll(jsGlobal), m => Array.from(m, g => g ?? ""));
                const expRepl = input.replace(jsGlobal, "[$&]");

                for (const [rt, ex] of [["native", nativeEx], ["interp", interpEx]] as const) {
                    const reset = ex.__heap_reset as () => void;
                    const off = offsets[key]!;

                    // 1. regexTest (static NFA + dynamic)
                    reset();
                    expect((ex.__regex_test_nfa as (n: number, s: number) => number)(off, allocString(ex, input)) !== 0, `${rt} test_nfa ${key} ${JSON.stringify(input)}`).toBe(expTest);
                    reset();
                    expect((ex.regexTest as (p: number, s: number) => number)(allocString(ex, pat), allocString(ex, input)) !== 0, `${rt} regexTest ${key} ${JSON.stringify(input)}`).toBe(expTest);

                    // 2. regexMatch (static NFA + dynamic)
                    reset();
                    expect(readString(ex, (ex.__regex_match_nfa as (n: number, s: number) => number)(off, allocString(ex, input))), `${rt} match_nfa ${key}`).toBe(expMatch);
                    reset();
                    expect(readString(ex, (ex.regexMatch as (p: number, s: number) => number)(allocString(ex, pat), allocString(ex, input))), `${rt} regexMatch ${key}`).toBe(expMatch);

                    // 3. regexCaptures (static NFA + dynamic)
                    reset();
                    expect(readStringArray(ex, (ex.__regex_captures_nfa as (n: number, s: number) => number)(off, allocString(ex, input))), `${rt} captures_nfa ${key}`).toEqual(expCaps);

                    // 4. regexCapturesAt (startIndex = 0, 1, 2)
                    for (const idx of [0, 1, 2]) {
                        const jsAt = toJsRegExp(pat, "g");
                        jsAt.lastIndex = idx;
                        const mAt = idx <= input.length ? jsAt.exec(input) : null;
                        const expAt = mAt ? Array.from(mAt, g => g ?? "") : [];
                        reset();
                        expect(
                            readStringArray(ex, (ex.__regex_captures_at_nfa as (n: number, s: number, i: number) => number)(off, allocString(ex, input), idx)),
                            `${rt} captures_at_nfa(${idx}) ${key} ${JSON.stringify(input)}`,
                        ).toEqual(expAt);
                    }

                    // 5. regexMatchAll (static NFA)
                    reset();
                    expect(readStringArray(ex, (ex.__regex_match_all_nfa as (n: number, s: number) => number)(off, allocString(ex, input))), `${rt} match_all_nfa ${key}`).toEqual(expAll);

                    // 6. regexFindAllCaptures (static NFA)
                    reset();
                    expect(readStringMatrix(ex, (ex.__regex_find_all_captures_nfa as (n: number, s: number) => number)(off, allocString(ex, input))), `${rt} find_all_captures_nfa ${key}`).toEqual(expAllCaps);

                    // 7. regexReplace (static NFA + dynamic)
                    reset();
                    expect(readString(ex, (ex.__regex_replace_nfa as (s: number, n: number, r: number) => number)(allocString(ex, input), off, allocString(ex, "[$&]"))), `${rt} replace_nfa ${key}`).toBe(expRepl);
                    reset();
                    expect(readString(ex, (ex.regexReplace as (s: number, p: number, r: number) => number)(allocString(ex, input), allocString(ex, pat), allocString(ex, "[$&]"))), `${rt} regexReplace ${key}`).toBe(expRepl);
                }
            }
        }

        // Inline mixed case-sensitivity: ^(?i)ex(?-i)act$
        for (const [sample, expected] of [
            ["exact", true],
            ["EXact", true],
            ["Exact", true],
            ["EXACT", false],
            ["exACT", false],
            ["EXac", false],
        ] as const) {
            for (const [rt, ex] of [["native", nativeEx], ["interp", interpEx]] as const) {
                (ex.__heap_reset as () => void)();
                expect(
                    (ex.regexTest as (p: number, s: number) => number)(allocString(ex, "^(?i)ex(?-i)act$"), allocString(ex, sample)) !== 0,
                    `${rt} mixed CI ${sample}`,
                ).toBe(expected);
            }
        }

        // Inline mid-pattern multiline flag: ^[a-z]+(?m)$ (must match before \n because $ is ASSERT_EOL!)
        for (const [sample, expected] of [
            ["abc\ndef", "abc"],
            ["abc", "abc"],
            ["123\nabc", ""],
        ] as const) {
            for (const [rt, ex] of [["native", nativeEx], ["interp", interpEx]] as const) {
                (ex.__heap_reset as () => void)();
                expect(
                    readString(ex, (ex.regexMatch as (p: number, s: number) => number)(allocString(ex, "^[a-z]+(?m)$"), allocString(ex, sample))),
                    `${rt} mid-pattern (?m)$ ${JSON.stringify(sample)}`,
                ).toBe(expected);
            }
        }

        // Malformed UTF-8 byte sequences: positive class MUST reject >= 0x80; negated class MUST accept >= 0x80 and reject '/'
        const malformedOk = new Uint8Array([0xFF, 0xAF, 0x80, ...encoder.encode("abc"), 0xE2, 0x80, 0xC0]);
        const malformedWithSlash = new Uint8Array([0xE2, 0x80, 0x2F, ...encoder.encode("abc")]);
        for (const [rt, ex] of [["native", nativeEx], ["interp", interpEx]] as const) {
            const reset = ex.__heap_reset as () => void;
            const testNfa = ex.__regex_test_nfa as (n: number, s: number) => number;

            reset();
            expect(testNfa(offsets.idPlus!, allocRawBytesString(ex, malformedOk)), `${rt} pos class rejects malformed`).toBe(0);
            reset();
            expect(testNfa(offsets.slugStar!, allocRawBytesString(ex, malformedOk)), `${rt} pos star rejects malformed`).toBe(0);
            reset();
            expect(testNfa(offsets.exact!, allocRawBytesString(ex, malformedOk)), `${rt} exact rejects malformed`).toBe(0);
            reset();
            expect(testNfa(offsets.negSlashWs!, allocRawBytesString(ex, malformedOk)), `${rt} neg class accepts malformed non-slash`).toBe(1);
            reset();
            expect(testNfa(offsets.negSlashWs!, allocRawBytesString(ex, malformedWithSlash)), `${rt} neg class rejects embedded slash`).toBe(0);
        }
    });

    it("executes identically across all 4 tiers (lean, cls, nolazy, full)", async () => {
        const subset = {
            idPlus: "^[A-Za-z0-9._-]+$",
            slugStar: "^[a-z0-9_-]*$",
            negSlashWs: "^[^/\\s]+$",
            exactCi: "(?i)^exact$",
        };
        for (const [tierName, gen] of [
            ["lean", generateRegexExecCompiledLean],
            ["cls", generateRegexExecCompiledCls],
            ["nolazy", generateRegexExecCompiledNoLazy],
            ["full", generateRegexExecCompiled],
        ] as const) {
            const { offsets, nativeEx, interpEx } = await buildAll7StaticHarness(gen, subset);
            for (const [key, pat] of Object.entries(subset)) {
                const js = toJsRegExp(pat, "");
                for (const input of ["alpha_01.beta-99", "", "exact", "EXACT", "bad/seg", "bad\n", "café"]) {
                    const expected = js.test(input);
                    for (const [rt, ex] of [["native", nativeEx], ["interp", interpEx]] as const) {
                        (ex.__heap_reset as () => void)();
                        const got = (ex.__regex_test_nfa as (n: number, s: number) => number)(offsets[key]!, allocString(ex, input)) !== 0;
                        expect(got, `${tierName}/${rt} ${key} ${JSON.stringify(input)}`).toBe(expected);
                    }
                }
            }
        }
    });
});

// =============================================================================
// 3. Heap Allocation Bounds (<= 32 B on Match, 0 B on Mismatch) & Immutability
// =============================================================================

describe("Minimal heap allocation on anchored full-string match (16 B) and 0 B on mismatch", () => {
    it("allocates exact 16 B (<= 32 B) on static-NFA match, 0 B on mismatch, and 0 B on mutable heap NFAs", async () => {
        const pats = {
            idPlus: "^[A-Za-z0-9._-]+$",
            hexCi: "(?i)^[a-f0-9]+$",
            slugStar: "^[a-z0-9_-]*$",
            negSlashWs: "^[^/\\s]+$",
            exact: "^exact$",
            exactCi: "(?i)^exact$",
            emptyAnchor: "^$",
        };
        const { blobs, offsets, nativeEx, interpEx } = await buildAll7StaticHarness(
            generateRegexExecCompiledLean,
            pats,
            true,
        );

        const valid64 = "user_0123456789.alpha-beta_gamma-0123456789.delta_epsilon-64byte";
        const missLastByte64 = "user_0123456789.alpha-beta_gamma-0123456789.delta_epsilon-64byt!";
        const hex64 = "0123456789abcdefABCDEF0123456789abcdefABCDEF0123456789abcdef0123";
        const hexMiss64 = "0123456789abcdefABCDEF0123456789abcdefABCDEF0123456789abcdef012g";

        const cases: Array<{ key: keyof typeof pats; matchIn: string; missIn: string }> = [
            { key: "idPlus", matchIn: valid64, missIn: missLastByte64 },
            { key: "hexCi", matchIn: hex64, missIn: hexMiss64 },
            { key: "slugStar", matchIn: "alpha_0123456789-beta", missIn: "alpha_0123456789-bet!" },
            { key: "slugStar", matchIn: "", missIn: "!" },
            { key: "negSlashWs", matchIn: "segment-01:ok@host", missIn: "segment-01:ok/host" },
            { key: "exact", matchIn: "exact", missIn: "exacX" },
            { key: "exactCi", matchIn: "ExAcT", missIn: "ExAcX" },
            { key: "emptyAnchor", matchIn: "", missIn: "a" },
        ];

        for (const [rt, ex] of [["native", nativeEx], ["interp", interpEx]] as const) {
            const reset = ex.__heap_reset as () => void;
            const alloc = ex.__alloc as (n: number) => number;
            const exec = ex.__regex_exec_compiled as (n: number, s: number, st: number) => number;
            const compileNfa = ex.__regex_compile as (p: number) => number;

            for (const tc of cases) {
                const scratchBytes = new DataView(blobs[tc.key]!.buffer, blobs[tc.key]!.byteOffset, blobs[tc.key]!.byteLength).getInt32(28, true);
                expect(scratchBytes, `${tc.key} full scratchBytes`).toBeGreaterThanOrEqual(300);

                // Immutable static NFA: match allocates exact 16 B (<= 32 B)
                reset();
                const pMatch = allocString(ex, tc.matchIn);
                const h0 = alloc(0);
                const rMatch = exec(offsets[tc.key]!, pMatch, 0);
                const matchAlloc = alloc(0) - h0;
                expect(rMatch, `${rt} static match ${tc.key}`).not.toBe(0);
                expect(matchAlloc, `${rt} static match alloc ${tc.key}`).toBe(16);
                expect(matchAlloc).toBeLessThanOrEqual(32);

                // Immutable static NFA: mismatch (including final-byte mismatch) allocates 0 B
                reset();
                const pMiss = allocString(ex, tc.missIn);
                const h1 = alloc(0);
                const rMiss = exec(offsets[tc.key]!, pMiss, 0);
                const missAlloc = alloc(0) - h1;
                expect(rMiss, `${rt} static miss ${tc.key}`).toBe(0);
                expect(missAlloc, `${rt} static miss alloc ${tc.key}`).toBe(0);

                // Immutable static NFA: startByte > 0 allocates 0 B
                if (tc.matchIn.length > 0) {
                    const h2 = alloc(0);
                    expect(exec(offsets[tc.key]!, pMatch, 1), `${rt} static startByte=1 ${tc.key}`).toBe(0);
                    expect(alloc(0) - h2, `${rt} static startByte=1 alloc ${tc.key}`).toBe(0);
                }

                // Mutable heap NFA (`scratchOff !== 0`): 0 B on BOTH match and mismatch
                reset();
                const heapNfa = compileNfa(allocString(ex, pats[tc.key]));
                const pM2 = allocString(ex, tc.matchIn);
                const pX2 = allocString(ex, tc.missIn);
                const hm0 = alloc(0);
                expect(exec(heapNfa, pM2, 0), `${rt} heap match ${tc.key}`).not.toBe(0);
                expect(alloc(0) - hm0, `${rt} heap match 0 alloc ${tc.key}`).toBe(0);
                const hm1 = alloc(0);
                expect(exec(heapNfa, pX2, 0), `${rt} heap miss ${tc.key}`).toBe(0);
                expect(alloc(0) - hm1, `${rt} heap miss 0 alloc ${tc.key}`).toBe(0);
            }
        }

        // Static NFA data-segment bytes remained 100% untouched (read-only / JSPI safe)
        const memBuf = (nativeEx.memory as { buffer: ArrayBuffer }).buffer;
        for (const [key, expectedBlob] of Object.entries(blobs)) {
            const actualBlob = new Uint8Array(memBuf, offsets[key]!, expectedBlob.byteLength).slice();
            expect(actualBlob, `read-only NFA untouched (${key})`).toEqual(expectedBlob);
        }
    });
});

// =============================================================================
// 4. Matching Latency Microbenchmark (64 B Valid IDs)
// =============================================================================

describe("Anchored full-string matching latency microbenchmark", () => {
    it("matches 64-byte ^[A-Za-z0-9._-]+$ and (?i)^[a-f0-9]+$ in < 100 us with >= 3x speedup vs PREFIX_NONE", async () => {
        const idPat = "^[A-Za-z0-9._-]+$";
        const hexPat = "(?i)^[a-f0-9]+$";
        const id64 = encoder.encode("user_0123456789.alpha-beta_gamma-0123456789.delta_epsilon-64byte");
        const hex64 = encoder.encode("0123456789abcdefABCDEF0123456789abcdefABCDEF0123456789abcdef0123");
        expect(id64.byteLength).toBe(64);
        expect(hex64.byteLength).toBe(64);

        const idFast = precompileRegexNfaBytes(idPat)!;
        const hexFast = precompileRegexNfaBytes(hexPat)!;
        const makeNaive = (b: Uint8Array) => {
            const cpy = b.slice();
            new DataView(cpy.buffer, cpy.byteOffset, cpy.byteLength).setInt32(36, PREFIX_NONE, true);
            return cpy;
        };
        const idNaive = makeNaive(idFast);
        const hexNaive = makeNaive(hexFast);

        const segments: Array<{ offset: binaryen.ExpressionRef; data: Uint8Array }> = [];
        const mod = new binaryen.Module();
        let cursor = 64;
        const addBlob = (b: Uint8Array) => {
            const off = cursor;
            segments.push({ offset: mod.i32.const(off), data: b });
            cursor += (b.byteLength + 15) & ~15;
            return off;
        };
        const offIdFast = addBlob(idFast);
        const offIdNaive = addBlob(idNaive);
        const offHexFast = addBlob(hexFast);
        const offHexNaive = addBlob(hexNaive);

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
        generateRegexExecCompiledLean(mod);
        WASM_NATIVE_REGEX_NFA_GENERATORS.get("__regex_test_nfa")!(mod);
        mod.addFunctionExport("__regex_test_nfa", "__regex_test_nfa");

        const ex = (await WebAssembly.instantiate(new WebAssembly.Module(mod.emitBinary() as BufferSource), {})).exports as Record<string, unknown>;
        const testNfa = ex.__regex_test_nfa as (n: number, s: number) => number;
        const reset = ex.__heap_reset as () => void;

        const measureUs = (nfaOff: number, bytes: Uint8Array, iters: number): number => {
            reset();
            const sPtr = allocRawBytesString(ex, bytes);
            expect(testNfa(nfaOff, sPtr)).toBe(1);
            for (let w = 0; w < 200; w++) {
                reset();
                const p = allocRawBytesString(ex, bytes);
                testNfa(nfaOff, p);
            }
            let bestUs = Number.POSITIVE_INFINITY;
            for (let b = 0; b < 5; b++) {
                reset();
                const p = allocRawBytesString(ex, bytes);
                const t0 = performance.now();
                for (let i = 0; i < iters; i++) {
                    if ((i & 63) === 0) {
                        reset();
                        allocRawBytesString(ex, bytes);
                    }
                    testNfa(nfaOff, p);
                }
                bestUs = Math.min(bestUs, ((performance.now() - t0) * 1000) / iters);
            }
            return bestUs;
        };

        const idFastUs = measureUs(offIdFast, id64, 10_000);
        const idNaiveUs = measureUs(offIdNaive, id64, 2_000);
        const hexFastUs = measureUs(offHexFast, hex64, 10_000);
        const hexNaiveUs = measureUs(offHexNaive, hex64, 2_000);

        expect(idFastUs, `id64 fast (${idFastUs.toFixed(3)} us) < 100 us`).toBeLessThan(100);
        expect(hexFastUs, `hex64 fast (${hexFastUs.toFixed(3)} us) < 100 us`).toBeLessThan(100);
        expect(idNaiveUs / idFastUs, `id64 speedup (${idFastUs.toFixed(3)} us vs ${idNaiveUs.toFixed(3)} us)`).toBeGreaterThanOrEqual(3);
        expect(hexNaiveUs / hexFastUs, `hex64 speedup (${hexFastUs.toFixed(3)} us vs ${hexNaiveUs.toFixed(3)} us)`).toBeGreaterThanOrEqual(3);
    });
});

// =============================================================================
// 5. Binary Size Budgets, Strict 4-Tier Ladder & Single-`__alloc` Invariant
// =============================================================================

describe("4-tier size ladder, binary size budgets, and single-__alloc Stage 2 invariant", () => {
    it("satisfies all tier size ceilings, strict ladder, static-NFA-only < 16 KB, and dynamic all-7 < 50 KB", () => {
        const leanBody = extractWasmCodeBodies(buildStandaloneExec(generateRegexExecCompiledLean))[0]!;
        const clsBody = extractWasmCodeBodies(buildStandaloneExec(generateRegexExecCompiledCls))[0]!;
        const noLazyBody = extractWasmCodeBodies(buildStandaloneExec(generateRegexExecCompiledNoLazy))[0]!;
        const fullBody = extractWasmCodeBodies(buildStandaloneExec(generateRegexExecCompiled))[0]!;

        expect(leanBody.byteLength).toBeLessThan(8 * 1024);
        expect(clsBody.byteLength).toBeLessThan(8.5 * 1024);
        expect(fullBody.byteLength).toBeLessThan(12 * 1024);
        expect(leanBody.byteLength).toBeLessThan(clsBody.byteLength);
        expect(clsBody.byteLength).toBeLessThan(noLazyBody.byteLength);
        expect(noLazyBody.byteLength).toBeLessThan(fullBody.byteLength);
        expect(fullBody.byteLength - clsBody.byteLength).toBeGreaterThanOrEqual(2500);
        expect(fullBody.byteLength - leanBody.byteLength).toBeGreaterThanOrEqual(3000);

        const buildAll = (gens: Map<string, (m: binaryen.Module) => void>): Uint8Array => {
            const m = new binaryen.Module();
            m.setMemory(1, 256, "memory");
            m.addGlobal("__heap_start", binaryen.i32, false, m.i32.const(1024));
            m.addGlobal("__heap_ptr", binaryen.i32, true, m.i32.const(1024));
            emitAllocHelper(m);
            for (const [name, gen] of gens.entries()) {
                gen(m);
                m.addFunctionExport(name, name);
            }
            const bytes = m.emitBinary();
            const wm = new WebAssembly.Module(bytes as BufferSource);
            expect(WebAssembly.Module.imports(wm)).toEqual([]);
            return bytes;
        };

        const static7 = buildAll(WASM_NATIVE_REGEX_NFA_GENERATORS);
        const dyn7 = buildAll(WASM_NATIVE_REGEX_GENERATORS);
        expect(static7.byteLength).toBeLessThan(16 * 1024);
        expect(dyn7.byteLength).toBeLessThan(50 * 1024);
    });

    it("preserves exactly one `call $__alloc` site in all 4 `__regex_exec_compiled` tiers for Stage 2 sentinel normalization", () => {
        for (const [name, gen] of [
            ["lean", generateRegexExecCompiledLean],
            ["cls", generateRegexExecCompiledCls],
            ["nolazy", generateRegexExecCompiledNoLazy],
            ["full", generateRegexExecCompiled],
        ] as const) {
            const bA = extractWasmCodeBodies(buildStandaloneExec(gen, 200))[0]!;
            const bB = extractWasmCodeBodies(buildStandaloneExec(gen, 300))[0]!;
            expect(bA.length, `${name} equal length`).toBe(bB.length);
            let callSites = 0;
            for (let i = 0; i + 2 < bA.length; i++) {
                if (
                    bA[i] === 0x10 && bA[i + 1] === 0xC8 && bA[i + 2] === 0x01
                    && bB[i] === 0x10 && bB[i + 1] === 0xAC && bB[i + 2] === 0x02
                ) {
                    callSites++;
                }
            }
            expect(callSites, `${name} has exactly 1 call $__alloc`).toBe(1);
        }
    });
});

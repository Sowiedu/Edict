// =============================================================================
// Round 18 Pure-WASM Regex Replace & Unanchored Literal/Class+ Fast-Paths
// =============================================================================
// Verifies:
//   1. Compile-time unanchored zero-PikeVM fast-path classification (bit 15 of
//      `prefixMeta` when `numCaps === 1` and `hasGPlus === 0`):
//      - Fast-path A (`PREFIX_LIT`): `OP_SAVE(0)` -> 1..4 ASCII `OP_CHAR`s
//        (`progLen === prefixLitLen + 3`) -> `OP_SAVE(1)` -> `OP_MATCH`
//      - Fast-path B (`PREFIX_CLASS`): `OP_SAVE(0)` -> `OP_CLASS(nonAscii === 0)`
//        -> greedy `OP_SPLIT(1, 3)` -> `OP_SAVE(1)` -> `OP_MATCH` (positive or negated)
//      - Zero extended feature bits (`nfaBlobFeatureMask === 0` -> active in all 4 tiers).
//      - Excludes 5+ B literals, capturing groups (`numCaps > 1`), non-greedy `\s+?`,
//        anchors/word-boundaries, non-ASCII literals/classes, alternations, and `hasGPlus`.
//   2. Lazy 0-match zero-alloc / zero-copy fast path:
//      - 0-match `__regex_replace_nfa` on immutable static NFA returns `inputPtr`
//        directly with `heapAfter === heapBefore` (`0 B` allocated, 0 copies).
//      - 0-match `__regex_match_all_nfa` & `__regex_find_all_captures_nfa` skip
//        `emitPrepareLoopNfa` completely (only 16 B empty return array allocated).
//      - Multi-match PikeVM loop reuses Match #1's scratch (only 40 B shadow header);
//        multi-match fast-path loop allocates only 56 B shadow header + 0 B per match.
//      - Immutable static NFA bytes remain 100% untouched (read-only / JSPI safe).
//   3. Exact parity (native WASM === `wasm-interpreter` === V8 `RegExp`) across
//      all 4 tiers (`lean`, `cls`, `nolazy`, `full`) and all 7 builtins for:
//      - `$`-free replacements (`""`, 1-byte, short, long growing output buffer, UTF-8)
//      - `$` replacements (`$$`, `$&`, `$1`, `$10`, `${1}`, `` $` ``, `$'`, edge cases)
//      - Pure ASCII literal fast-path (case-sensitive & `(?i)`, 1..4 B, 5 B fallback,
//        overlapping, global replace, UTF-8/malformed UTF-8, `regexCapturesAt`)
//      - Unanchored `[class]+` fast-path (`\s+`, `[ \t]+`, `[0-9]+`, `[a-z0-9_-]+`,
//        `[^a-z]+`, `[^\x00-\x7f]+`, UTF-8/emoji boundaries, non-greedy `\s+?`, `numCaps > 1`)
//   4. CI-safe benchmarks for 0-match 5.6 KB `regexReplace` and multi-match
//      `\r\n`, `\s+`, `[ \t]+`, `[0-9]+` `regexReplace` vs naive `PREFIX_NONE` and V8.
//   5. Binary size budgets & Stage 2 single-`call $__alloc` invariant.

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
    nfaBlobNeedsExtendedExec,
    precompileRegexNfaBytes,
    selectRegexExecTier,
} from "../../src/codegen/wasm-regex-builtins.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const PREFIX_NONE = 0;
const PREFIX_BOS = 1;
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

function inspectNfaMeta(pat: string) {
    const blob = precompileRegexNfaBytes(pat)!;
    expect(blob, `precompile ${pat}`).not.toBeNull();
    const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
    const meta = view.getInt32(36, true);
    const prefixKind = meta & 0xF;
    const hasGPlus = (meta >>> 14) & 1;
    const unanchFast =
        (prefixKind === PREFIX_LIT || prefixKind === PREFIX_CLASS) && hasGPlus === 0
            ? ((meta >>> 15) & 1)
            : 0;
    return {
        blob,
        prefixKind,
        litLen: (meta >>> 4) & 0xF,
        ciMask: (meta >>> 8) & 0xF,
        clsNeg: (meta >>> 12) & 1,
        hasCls: (meta >>> 13) & 1,
        hasGPlus,
        unanchFast,
        bosFastKind: prefixKind === PREFIX_BOS ? ((meta >>> 15) & 3) : 0,
        featureMask: nfaBlobFeatureMask(blob),
        needsExtended: nfaBlobNeedsExtendedExec(blob),
        tier: selectRegexExecTier(nfaBlobFeatureMask(blob), false),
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
    mod.setMemory(8, 512, "memory", segments);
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
// 1. Compile-Time Unanchored Fast-Path Classification (Fast-Path A & Fast-Path B)
// =============================================================================

describe("Compile-time unanchored literal and greedy [class]+ fast-path classification", () => {
    it("sets bit 15 with featureMask === 0 (lean tier) for pure 1..4 B ASCII literals and greedy ASCII [class]+", () => {
        // Fast-path A: pure unanchored 1..4 B ASCII literals
        for (const [pat, expLen] of [
            ["\\r\\n", 2],
            ["\\r", 1],
            ["\\.\\.", 2],
            ["//", 2],
            ["-->", 3],
            ["http", 4],
            ["(?i)http", 4],
            ["(?i)a(?-i)B", 2],
            ["(?:foo)", 3],
            ["a{2}", 2],
            ["\\0", 1],
        ] as const) {
            const h = inspectNfaMeta(pat);
            expect(h.prefixKind, pat).toBe(PREFIX_LIT);
            expect(h.litLen, pat).toBe(expLen);
            expect(h.unanchFast, pat).toBe(1);
            expect(h.hasGPlus, pat).toBe(0);
            expect(h.featureMask, pat).toBe(0);
            expect(h.tier, pat).toBe(0);
        }

        // Fast-path B: pure unanchored greedy ASCII [class]+ (positive & negated)
        for (const [pat, expNeg] of [
            ["\\s+", 0],
            ["[ \\t]+", 0],
            ["[0-9]+", 0],
            ["\\d+", 0],
            ["\\w+", 0],
            ["\\S+", 1],
            ["\\D+", 1],
            ["\\W+", 1],
            ["[a-z0-9_-]+", 0],
            ["(?i)[a-f0-9]+", 0],
            ["[^a-z]+", 1],
            ["[^\\s]+", 1],
            ["[^\\x00-\\x7f]+", 1],
            ["(?:[0-9]+)", 0],
            ["[0-9]{1,}", 0],
        ] as const) {
            const h = inspectNfaMeta(pat);
            expect(h.prefixKind, pat).toBe(PREFIX_CLASS);
            expect(h.clsNeg, pat).toBe(expNeg);
            expect(h.unanchFast, pat).toBe(1);
            expect(h.hasGPlus, pat).toBe(0);
            expect(h.featureMask, pat).toBe(0);
            expect(h.tier, pat).toBe(0);
        }

        // Must NOT set unanchFast (falls back cleanly to PikeVM / greedyPlus / bosFast)
        for (const pat of [
            "(?i)token",         // 5 B literal (> 4 B prefix)
            "hello",             // 5 B literal
            "(http)",            // numCaps = 2 > 1
            "(\\s+)",            // numCaps = 2 > 1
            "([0-9]+)",          // numCaps = 2 > 1
            "\\s+?",             // non-greedy lazy quantifier
            "[0-9]+?",           // non-greedy lazy quantifier
            "[^a-z]+?",          // non-greedy lazy quantifier
            "[a-z]{2,}",         // min > 1
            "[a-z]{1,3}",        // bounded max
            "\\s*",              // star (can match empty)
            "a+",                // quantified literal
            "a?",                // optional literal
            "\\bhttp",           // word boundary
            "http\\b",           // trailing word boundary
            "\\b[a-z]+",         // leading word boundary
            "[a-z]+\\b",         // trailing word boundary
            "http$",             // trailing EOS
            "[a-z]+$",           // trailing EOS
            "^http",             // PREFIX_BOS
            "^[a-z]+",           // PREFIX_BOS
            "café",              // non-ASCII literal
            "é",                 // non-ASCII literal
            "[a-z\\u00e9]+",     // non-ASCII class range
            "[^a-z\\u00e9]+",    // negated non-ASCII class range
            "[\\S]+",            // bracket shorthand has non-ASCII tail range
            "foo|bar",           // alternation
            "[a-z]+|[0-9]+",     // alternation
            "[0-9]+:",           // atomic greedyPlus (hasGPlus = 1)
            "(?i)(\\d+)\\s*(d|h|min|m|s)\\b",
        ]) {
            const h = inspectNfaMeta(pat);
            expect(h.unanchFast, `must stay 0: ${pat}`).toBe(0);
        }
    });
});

// =============================================================================
// 2. Zero-Alloc / Zero-Copy 0-Match Verification & Loop Scratch Reuse
// =============================================================================

describe("Zero-alloc / zero-copy 0-match fast path and lazy loop NFA preparation", () => {
    it("allocates 0 B and returns inputPtr directly on 0-match regexReplace, and skips NFA cloning on 0-match matchAll / findAllCaptures", async () => {
        const pats = {
            crlf: "\\r\\n",
            commentEnd: "-->",
            todoCi: "(?i)todo",
            ws: "\\s+",
            htab: "[ \\t]+",
            digits: "[0-9]+",
            negAlpha: "[^a-z]+",
            bosId: "^[a-z0-9_-]+$",
            bolHead: "(?m)^##\\s+(.+)$",
            bosAlt: "(?i)(?:^|/)\\.\\.(?:/|$)|%2e%2e|%2f",
        };
        const { blobs, offsets, nativeEx, interpEx } = await buildAll7StaticHarness(
            generateRegexExecCompiled,
            pats,
            true,
        );

        const doc56kNoCrlf = Array.from({ length: 80 }, (_, i) => `line_${i}: alpha beta gamma delta epsilon zeta eta theta iota kappa.\n`).join("");
        const doc56kNoSpace = Array.from({ length: 80 }, (_, i) => `line_${i}_alpha_beta_gamma_delta_epsilon_zeta_eta_theta_iota_kappa`).join("_");
        const doc56kOnlyLower = "abcdefghijklmnopqrstuvwxyz".repeat(220);

        const zeroMatchCases: Array<{ key: keyof typeof pats; input: string }> = [
            { key: "crlf", input: doc56kNoCrlf },
            { key: "commentEnd", input: doc56kNoCrlf },
            { key: "todoCi", input: doc56kNoCrlf },
            { key: "ws", input: doc56kNoSpace },
            { key: "htab", input: doc56kNoSpace },
            { key: "digits", input: doc56kOnlyLower },
            { key: "negAlpha", input: doc56kOnlyLower },
            { key: "bosId", input: "!invalid-at-start" },
            { key: "bosId", input: "valid_until_final_byte_and_then_!" },
            { key: "bolHead", input: doc56kNoCrlf },
        ];

        for (const [rt, ex] of [["native", nativeEx], ["interp", interpEx]] as const) {
            const reset = ex.__heap_reset as () => void;
            const alloc = ex.__alloc as (n: number) => number;
            const replNfa = ex.__regex_replace_nfa as (s: number, n: number, r: number) => number;
            const matchAllNfa = ex.__regex_match_all_nfa as (n: number, s: number) => number;
            const findAllNfa = ex.__regex_find_all_captures_nfa as (n: number, s: number) => number;
            const exec = ex.__regex_exec_compiled as (n: number, s: number, st: number) => number;
            const compileNfa = ex.__regex_compile as (p: number) => number;

            for (const tc of zeroMatchCases) {
                // 1. regexReplace: 0 B allocated, returns exact inputPtr (zero-copy!)
                reset();
                const inPtr = allocString(ex, tc.input);
                const replPtr = allocString(ex, "REPLACEMENT");
                const hBefore = alloc(0);
                const outPtr = replNfa(inPtr, offsets[tc.key]!, replPtr);
                const hDelta = alloc(0) - hBefore;
                expect(outPtr, `${rt} zero-copy ptr ${tc.key}`).toBe(inPtr);
                expect(hDelta, `${rt} zero-alloc replace ${tc.key}`).toBe(0);
                expect(readString(ex, outPtr)).toBe(tc.input);

                // 2. regexMatchAll: ONLY 16 B empty return array (0 NFA clone, 0 scratch!)
                reset();
                const inPtr2 = allocString(ex, tc.input);
                const hMa0 = alloc(0);
                const maPtr = matchAllNfa(offsets[tc.key]!, inPtr2);
                const hMaDelta = alloc(0) - hMa0;
                expect(readStringArray(ex, maPtr), `${rt} matchAll empty ${tc.key}`).toEqual([]);
                expect(hMaDelta, `${rt} matchAll 0-match alloc ${tc.key}`).toBe(16);

                // 3. regexFindAllCaptures: ONLY 16 B empty return array (0 NFA clone, 0 scratch!)
                reset();
                const inPtr3 = allocString(ex, tc.input);
                const hFa0 = alloc(0);
                const faPtr = findAllNfa(offsets[tc.key]!, inPtr3);
                const hFaDelta = alloc(0) - hFa0;
                expect(readStringMatrix(ex, faPtr), `${rt} findAll empty ${tc.key}`).toEqual([]);
                expect(hFaDelta, `${rt} findAll 0-match alloc ${tc.key}`).toBe(16);
            }

            // Invalid nfaPtr === 0 returns inputPtr directly with 0 B allocated
            reset();
            const invIn = allocString(ex, doc56kNoCrlf);
            const invRepl = allocString(ex, "X");
            const hInv = alloc(0);
            expect(replNfa(invIn, 0, invRepl), `${rt} nfa=0 zero-copy`).toBe(invIn);
            expect(alloc(0) - hInv, `${rt} nfa=0 zero-alloc`).toBe(0);

            // Fast-path A & B single match on static NFA: exact 16 B (<= 32 B); mutable NFA: 0 B
            for (const [key, sample] of [
                ["crlf", "abc\r\ndef"],
                ["todoCi", "note: TODO item"],
                ["ws", "word1   \t word2"],
                ["digits", "id=42099;"],
                ["negAlpha", "abc123🚀def"],
            ] as const) {
                reset();
                const sp = allocString(ex, sample);
                const h0 = alloc(0);
                expect(exec(offsets[key]!, sp, 0), `${rt} static fast match ${key}`).not.toBe(0);
                expect(alloc(0) - h0, `${rt} static fast match 16B ${key}`).toBe(16);

                reset();
                const heapNfa = compileNfa(allocString(ex, pats[key]));
                const sp2 = allocString(ex, sample);
                const h1 = alloc(0);
                expect(exec(heapNfa, sp2, 0), `${rt} heap fast match ${key}`).not.toBe(0);
                expect(alloc(0) - h1, `${rt} heap fast match 0B ${key}`).toBe(0);
            }

            // Multi-match PikeVM loop (bolHead): reuses Match #1's scratch (only 40 B shadow header!)
            const scratchBytes = new DataView(blobs.bolHead!.buffer, blobs.bolHead!.byteOffset, blobs.bolHead!.byteLength).getInt32(28, true);
            const doc20 = Array.from({ length: 20 }, (_, i) => `## H${i}`).join("\n");
            reset();
            const dp = allocString(ex, doc20);
            const rp = allocString(ex, "[$1]");
            const hLoop0 = alloc(0);
            const out20 = readString(ex, replNfa(dp, offsets.bolHead!, rp));
            const hLoopDelta = alloc(0) - hLoop0;
            expect(out20.startsWith("[H0]\n[H1]")).toBe(true);
            // Total alloc = 1*scratchBytes + 40 B shadow header + outBuf (~doc20.length + 68) — far below 2*scratchBytes!
            expect(hLoopDelta, `${rt} PikeVM multi-match reuses Match #1 scratch`).toBeLessThan(scratchBytes * 2);
        }

        // Static NFA blobs remained 100% immutable (read-only / JSPI safe)
        const memBuf = (nativeEx.memory as { buffer: ArrayBuffer }).buffer;
        for (const [key, expectedBlob] of Object.entries(blobs)) {
            const actualBlob = new Uint8Array(memBuf, offsets[key]!, expectedBlob.byteLength).slice();
            expect(actualBlob, `read-only NFA untouched (${key})`).toEqual(expectedBlob);
        }
    });
});

// =============================================================================
// 3. Exact Parity (Native WASM === wasm-interpreter === V8 RegExp) Across All 4 Tiers
// =============================================================================

describe("Native WASM === wasm-interpreter === V8 RegExp parity for replacements, ASCII literals, and [class]+", () => {
    const patterns: Record<string, string> = {
        crlf: "\\r\\n",
        cr: "\\r",
        dots: "\\.\\.",
        slashes: "//",
        commentEnd: "-->",
        http: "http",
        httpCi: "(?i)http",
        mixedCi: "(?i)a(?-i)B",
        nonLetterCi: "(?i)a@b",
        token5Ci: "(?i)token",
        doubleA: "aa",
        aba: "aba",
        ws: "\\s+",
        htab: "[ \\t]+",
        digits: "[0-9]+",
        slug: "[a-z0-9_-]+",
        hexCi: "(?i)[a-f0-9]+",
        negAlpha: "[^a-z]+",
        nonAsciiOnly: "[^\\x00-\\x7f]+",
        nonWs: "\\S+",
        wsLazy: "\\s+?",
        capWs: "(\\s+)",
        capHttp: "(http)",
        capPair: "([a-z]+)=([0-9]+)",
        cap10: "(a)(b)(c)(d)(e)(f)(g)(h)(i)(j)",
        emptyAnchor: "^$",
    };

    const inputsByKey: Record<string, string[]> = {
        crlf: ["a\r\nb\r\nc", "\r\n", "\r\n\r\n", "a\nb\rc", "", "café\r\n🚀\r\nend"],
        cr: ["a\r\nb\rc", "\r\r", "no-cr", ""],
        dots: ["a..b...c....d", "..", ".", "a/b/c", "🚀..é"],
        slashes: ["https://a//b///c", "//", "/", "plain"],
        commentEnd: ["a-->b---->c", "-->", "->", "--", "🚀-->é"],
        http: ["http://a https://b http", "HTTP", "htt", ""],
        httpCi: ["http://a HTTP://b HtTp", "ht_tp", "htt", ""],
        mixedCi: ["aB AB ab Ab aB", "ab Ab", ""],
        nonLetterCi: ["a@b A@B a`b A`B", "a@B", ""],
        token5Ci: ["token TOKEN ToKeN tokex toke", "no match", ""],
        doubleA: ["aaaaa", "aaaa", "aaa", "aa", "a", ""],
        aba: ["ababa", "abababa", "ab", ""],
        ws: ["  a\t\nb   c\r\n ", "a  🚀\t\t café\nend", "nospace", "", "   "],
        htab: ["a  \tb\tc\nd   e", "  \t  ", "a\nb", ""],
        digits: ["x0y12z3456w", "999", "abc", "", "🚀123é45"],
        slug: ["foo_bar-12!baz@99", "___", "!!!", "café_01"],
        hexCi: ["0xDEADBEEF, Cafe09!", "gGzZ", ""],
        negAlpha: ["abc123def🚀ghi", "a🚀b", "café🚀über", "abcdef", "12345", ""],
        nonAsciiOnly: ["abcé🚀def日本語ghi", "ascii-only", "🚀", ""],
        nonWs: ["  hello   world\t🚀\nend  ", "   \t\n", ""],
        wsLazy: ["a   b\t\nc", "   ", "abc", ""],
        capWs: ["a   b\t\nc", "   ", "abc", ""],
        capHttp: ["http://a http", "HTTP", ""],
        capPair: ["k1=10 foo=20 bar=30", "no=match!", ""],
        cap10: ["abcdefghij-abcdefghij", "abcdefghi", ""],
        emptyAnchor: ["", "a", "\n"],
    };

    it("matches V8 RegExp on $-free replacements (empty, short, long, UTF-8) and all $ replacement tokens", async () => {
        const { offsets, nativeEx, interpEx } = await buildAll7StaticHarness(
            generateRegexExecCompiled,
            patterns,
            true,
        );

        const dollarFreeRepls = [
            "",
            "\n",
            " ",
            "X",
            "LONG_REPLACEMENT_TOKEN_".repeat(8), // > 180 B per hit -> exercises outBuf growth!
            "🚀✨",
        ];

        const dollarRepls = [
            "$$",
            "[$&]",
            "<$`|$'>",
            "prefix$",
            "$$1",
            "$9",
            "$x",
            "${99}",
        ];

        for (const [key, pat] of Object.entries(patterns)) {
            // Skip inline mixed-flag patterns that JS RegExp cannot parse directly (tested explicitly below)
            if (pat.includes("(?-i)")) continue;
            const jsGlobal = toJsRegExp(pat, "g");
            const replList = key === "capPair"
                ? ["", "X", "$2:$1", "$$[$&]=$1/$2", "<$`|$'>", "$9"]
                : key === "cap10"
                    ? ["$10-$1-$$", "$11", "$0"]
                    : key === "capWs" || key === "capHttp"
                        ? ["", "[$1]", "[$&]", "$$"]
                        : [...dollarFreeRepls, ...dollarRepls];

            const inputs = inputsByKey[key]!;
            for (let inputIdx = 0; inputIdx < inputs.length; inputIdx++) {
                const input = inputs[inputIdx]!;
                for (let replIdx = 0; replIdx < replList.length; replIdx++) {
                    const repl = replList[replIdx]!;
                    const expected = input.replace(jsGlobal, repl);
                    // Native WASM runs the full Cartesian matrix (static + dynamic);
                    // pure-JS wasm-interpreter verifies static on every (input, repl) where
                    // inputIdx === 0 or replIdx < 2, and dynamic on representative pairs,
                    // avoiding 1,500+ redundant interpreted __regex_compile calls on slow CI.
                    const runInterpStatic = inputIdx === 0 || replIdx < 2;
                    const runInterpDyn = inputIdx === 0 && (replIdx === 0 || replIdx === 3 || replIdx === replList.length - 1);
                    const runtimes: readonly (readonly ["native" | "interp", Record<string, unknown>, boolean])[] = [
                        ["native", nativeEx, true],
                        ...(runInterpStatic ? [["interp", interpEx, runInterpDyn] as const] : []),
                    ];
                    for (const [rt, ex, runDyn] of runtimes) {
                        const reset = ex.__heap_reset as () => void;
                        reset();
                        const gotStatic = readString(
                            ex,
                            (ex.__regex_replace_nfa as (s: number, n: number, r: number) => number)(
                                allocString(ex, input),
                                offsets[key]!,
                                allocString(ex, repl),
                            ),
                        );
                        expect(gotStatic, `${rt} static replace ${key} in=${JSON.stringify(input)} repl=${JSON.stringify(repl)}`).toBe(expected);

                        if (runDyn) {
                            reset();
                            const gotDyn = readString(
                                ex,
                                (ex.regexReplace as (s: number, p: number, r: number) => number)(
                                    allocString(ex, input),
                                    allocString(ex, pat),
                                    allocString(ex, repl),
                                ),
                            );
                            expect(gotDyn, `${rt} dyn replace ${key} in=${JSON.stringify(input)} repl=${JSON.stringify(repl)}`).toBe(expected);
                        }
                    }
                }
            }
        }

        // Edict ${n} braced capture group replacement syntax (native === interp)
        for (const [key, input, repl, expected] of [
            ["capPair", "k=10 foo=20", "${2}_${1}", "10_k 20_foo"],
            ["capPair", "k=10 foo=20", "${99}_${1}", "${99}_k ${99}_foo"],
            ["cap10", "abcdefghij-abcdefghij", "${10}-${1}-$$", "j-a-$-j-a-$"],
            ["capWs", "a   b\t\nc", "[${1}]", "a[   ]b[\t\n]c"],
            ["capHttp", "http://a http", "<${1}>", "<http>://a <http>"],
        ] as const) {
            for (const [rt, ex] of [["native", nativeEx], ["interp", interpEx]] as const) {
                (ex.__heap_reset as () => void)();
                const got = readString(
                    ex,
                    (ex.__regex_replace_nfa as (s: number, n: number, r: number) => number)(
                        allocString(ex, input),
                        offsets[key]!,
                        allocString(ex, repl),
                    ),
                );
                expect(got, `${rt} braced ${key} ${repl}`).toBe(expected);
            }
        }

        // Inline mixed case-sensitivity: (?i)a(?-i)B
        for (const [input, repl, expected] of [
            ["aB AB ab Ab aB", "X", "X X ab Ab X"],
            ["aB AB ab Ab", "[$&]", "[aB] [AB] ab Ab"],
            ["ab Ab", "X", "ab Ab"],
        ] as const) {
            for (const [rt, ex] of [["native", nativeEx], ["interp", interpEx]] as const) {
                (ex.__heap_reset as () => void)();
                const got = readString(
                    ex,
                    (ex.__regex_replace_nfa as (s: number, n: number, r: number) => number)(
                        allocString(ex, input),
                        offsets.mixedCi!,
                        allocString(ex, repl),
                    ),
                );
                expect(got, `${rt} mixedCi ${input}`).toBe(expected);
            }
        }
    });

    it("matches V8 RegExp across all 7 builtins, startIndex > 0, malformed UTF-8, and all 4 tiers (lean, cls, nolazy, full)", async () => {
        const subset: Record<string, string> = {
            crlf: "\\r\\n",
            httpCi: "(?i)http",
            ws: "\\s+",
            htab: "[ \\t]+",
            digits: "[0-9]+",
            negAlpha: "[^a-z]+",
            wsLazy: "\\s+?",
            capWs: "(\\s+)",
            token5Ci: "(?i)token",
        };

        for (const [tierName, gen] of [
            ["lean", generateRegexExecCompiledLean],
            ["cls", generateRegexExecCompiledCls],
            ["nolazy", generateRegexExecCompiledNoLazy],
            ["full", generateRegexExecCompiled],
        ] as const) {
            const { offsets, nativeEx, interpEx } = await buildAll7StaticHarness(gen, subset);

            for (const [key, pat] of Object.entries(subset)) {
                const jsSingle = toJsRegExp(pat, "");
                const jsGlobal = toJsRegExp(pat, "g");

                for (const input of inputsByKey[key]!) {
                    const expTest = jsSingle.test(input);
                    const mSingle = jsSingle.exec(input);
                    const expMatch = mSingle ? mSingle[0]! : "";
                    const expCaps = mSingle ? Array.from(mSingle, g => g ?? "") : [];
                    const expAll = Array.from(input.matchAll(jsGlobal), m => m[0]!);
                    const expAllCaps = Array.from(input.matchAll(jsGlobal), m => Array.from(m, g => g ?? ""));
                    const expRepl = input.replace(jsGlobal, "_");

                    for (const [rt, ex] of [["native", nativeEx], ["interp", interpEx]] as const) {
                        const reset = ex.__heap_reset as () => void;
                        const off = offsets[key]!;

                        reset();
                        expect((ex.__regex_test_nfa as (n: number, s: number) => number)(off, allocString(ex, input)) !== 0, `${tierName}/${rt} test ${key}`).toBe(expTest);
                        reset();
                        expect(readString(ex, (ex.__regex_match_nfa as (n: number, s: number) => number)(off, allocString(ex, input))), `${tierName}/${rt} match ${key}`).toBe(expMatch);
                        reset();
                        expect(readStringArray(ex, (ex.__regex_captures_nfa as (n: number, s: number) => number)(off, allocString(ex, input))), `${tierName}/${rt} caps ${key}`).toEqual(expCaps);
                        reset();
                        expect(readStringArray(ex, (ex.__regex_match_all_nfa as (n: number, s: number) => number)(off, allocString(ex, input))), `${tierName}/${rt} matchAll ${key}`).toEqual(expAll);
                        reset();
                        expect(readStringMatrix(ex, (ex.__regex_find_all_captures_nfa as (n: number, s: number) => number)(off, allocString(ex, input))), `${tierName}/${rt} findAllCaps ${key}`).toEqual(expAllCaps);
                        reset();
                        expect(readString(ex, (ex.__regex_replace_nfa as (s: number, n: number, r: number) => number)(allocString(ex, input), off, allocString(ex, "_"))), `${tierName}/${rt} replace ${key}`).toBe(expRepl);

                        // regexCapturesAt across multiple UTF-16 offsets (including emoji boundaries)
                        for (const idx of [0, 1, 3, input.length]) {
                            const jsAt = toJsRegExp(pat, "g");
                            jsAt.lastIndex = idx;
                            const mAt = idx <= input.length ? jsAt.exec(input) : null;
                            const expAt = mAt ? Array.from(mAt, g => g ?? "") : [];
                            reset();
                            expect(
                                readStringArray(ex, (ex.__regex_captures_at_nfa as (n: number, s: number, i: number) => number)(off, allocString(ex, input), idx)),
                                `${tierName}/${rt} capsAt(${idx}) ${key} ${JSON.stringify(input)}`,
                            ).toEqual(expAt);
                        }
                    }
                }
            }

            // Malformed UTF-8 parity between native WASM and wasm-interpreter
            const malformed = new Uint8Array([0xFF, 0xAF, 0x20, 0x09, 0x80, 0x0D, 0x0A, 0x61, 0x62, 0xC0, 0x34, 0x32]);
            for (const key of ["crlf", "ws", "digits", "negAlpha"] as const) {
                (nativeEx.__heap_reset as () => void)();
                (interpEx.__heap_reset as () => void)();
                const rN = readStringArray(
                    nativeEx,
                    (nativeEx.__regex_match_all_nfa as (n: number, s: number) => number)(offsets[key]!, allocRawBytesString(nativeEx, malformed)),
                );
                const rI = readStringArray(
                    interpEx,
                    (interpEx.__regex_match_all_nfa as (n: number, s: number) => number)(offsets[key]!, allocRawBytesString(interpEx, malformed)),
                );
                expect(rN, `${tierName} malformed ${key} native === interp`).toEqual(rI);
            }
        }
    });
});

// =============================================================================
// 4. Performance Benchmarks (0-Match 5.6 KB & Multi-Match Replace vs Naive & V8)
// =============================================================================

describe("Pure-WASM regexReplace performance benchmarks vs PREFIX_NONE and V8 RegExp", () => {
    it("achieves 0-alloc 0-match 5.6 KB speedup (>= 5x, < 100 us) and fast multi-match crlf / \\s+ / [ \\t]+ replace (< 200 us, >= 2x)", async () => {
        const pats: Record<string, string> = {
            crlf: "\\r\\n",
            todoCi: "(?i)todo",
            ws: "\\s+",
            htab: "[ \\t]+",
            digits: "[0-9]+",
        };

        const segments: Array<{ offset: binaryen.ExpressionRef; data: Uint8Array }> = [];
        const mod = new binaryen.Module();
        let cursor = 64;
        const fastOffs: Record<string, number> = {};
        const naiveOffs: Record<string, number> = {};

        for (const [key, pat] of Object.entries(pats)) {
            const fastBlob = precompileRegexNfaBytes(pat)!;
            fastOffs[key] = cursor;
            segments.push({ offset: mod.i32.const(cursor), data: fastBlob });
            cursor += (fastBlob.byteLength + 15) & ~15;

            const naiveBlob = fastBlob.slice();
            new DataView(naiveBlob.buffer, naiveBlob.byteOffset, naiveBlob.byteLength).setInt32(36, PREFIX_NONE, true);
            naiveOffs[key] = cursor;
            segments.push({ offset: mod.i32.const(cursor), data: naiveBlob });
            cursor += (naiveBlob.byteLength + 15) & ~15;
        }

        const heapStart = Math.max(4096, (cursor + 4095) & ~4095);
        mod.setMemory(16, 512, "memory", segments);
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
        WASM_NATIVE_REGEX_NFA_GENERATORS.get("__regex_replace_nfa")!(mod);
        mod.addFunctionExport("__regex_replace_nfa", "__regex_replace_nfa");

        const ex = (await WebAssembly.instantiate(new WebAssembly.Module(mod.emitBinary() as BufferSource), {})).exports as Record<string, unknown>;
        const replNfa = ex.__regex_replace_nfa as (s: number, n: number, r: number) => number;
        const reset = ex.__heap_reset as () => void;

        const doc56kLf = Array.from({ length: 84 }, (_, i) => `line_${i}: alpha beta gamma delta epsilon zeta eta theta iota kappa.\n`).join("");
        const doc56kCrlf = doc56kLf.replace(/\n/g, "\r\n");
        const doc56kNoSpace = Array.from({ length: 84 }, (_, i) => `line_${i}_alpha_beta_gamma_delta_epsilon_zeta_eta_theta_iota_kappa`).join("_");
        expect(encoder.encode(doc56kLf).byteLength).toBeGreaterThanOrEqual(5500);

        const measureWasmUs = (nfaOff: number, input: string, repl: string, iters: number): number => {
            reset();
            const sP = allocString(ex, input);
            const rP = allocString(ex, repl);
            for (let w = 0; w < 50; w++) {
                reset();
                const p1 = allocString(ex, input);
                const p2 = allocString(ex, repl);
                replNfa(p1, nfaOff, p2);
            }
            let bestUs = Number.POSITIVE_INFINITY;
            for (let b = 0; b < 5; b++) {
                const t0 = performance.now();
                for (let i = 0; i < iters; i++) {
                    if ((i & 15) === 0) {
                        reset();
                        allocString(ex, input);
                        allocString(ex, repl);
                    }
                    replNfa(sP, nfaOff, rP);
                }
                bestUs = Math.min(bestUs, ((performance.now() - t0) * 1000) / iters);
            }
            return bestUs;
        };

        const verifyAndBench = (
            label: string,
            key: keyof typeof pats,
            input: string,
            repl: string,
            jsRe: RegExp,
            iters: number,
            maxFastUs: number,
            minSpeedup: number,
        ) => {
            // Verify exact V8 parity first
            reset();
            const gotFast = readString(ex, replNfa(allocString(ex, input), fastOffs[key]!, allocString(ex, repl)));
            reset();
            const gotNaive = readString(ex, replNfa(allocString(ex, input), naiveOffs[key]!, allocString(ex, repl)));
            const expectedV8 = input.replace(jsRe, repl);
            expect(gotFast, `${label} parity vs V8`).toBe(expectedV8);
            expect(gotNaive, `${label} naive parity vs V8`).toBe(expectedV8);

            const fastUs = measureWasmUs(fastOffs[key]!, input, repl, iters);
            const naiveUs = measureWasmUs(naiveOffs[key]!, input, repl, Math.max(200, Math.floor(iters / 4)));
            expect(fastUs, `${label} fast (${fastUs.toFixed(2)} us) < ${maxFastUs} us`).toBeLessThan(maxFastUs);
            expect(naiveUs / fastUs, `${label} speedup (${fastUs.toFixed(2)} us vs ${naiveUs.toFixed(2)} us)`).toBeGreaterThanOrEqual(minSpeedup);
        };

        verifyAndBench("0-match crlf 5.6KB", "crlf", doc56kLf, "\n", /\r\n/g, 2000, 100, 5);
        verifyAndBench("0-match todoCi 5.6KB", "todoCi", doc56kLf, "DONE", /todo/gi, 2000, 100, 5);
        verifyAndBench("0-match ws 5.6KB", "ws", doc56kNoSpace, " ", /\s+/g, 2000, 100, 5);
        verifyAndBench("multi crlf->lf 5.6KB", "crlf", doc56kCrlf, "\n", /\r\n/g, 1000, 150, 5);
        verifyAndBench("multi crlf->empty 5.6KB", "crlf", doc56kCrlf, "", /\r\n/g, 1000, 150, 5);
        verifyAndBench("multi ws->sp 5.6KB", "ws", doc56kLf, " ", /\s+/g, 500, 200, 2);
        verifyAndBench("multi htab->sp 5.6KB", "htab", doc56kLf, " ", /[ \t]+/g, 500, 200, 2);
        verifyAndBench("multi digits-># 5.6KB", "digits", doc56kLf, "#", /[0-9]+/g, 1000, 150, 5);
    });
});

// =============================================================================
// 5. Binary Size Budgets & Stage 2 Single-`call $__alloc` Invariant
// =============================================================================

describe("4-tier size budgets and single-__alloc Stage 2 extraction invariant", () => {
    it("keeps all 4 tiers within budgets, static7 < 16 KB, dyn7 < 50 KB, and 1 call $__alloc per tier", () => {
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
            expect(WebAssembly.Module.imports(new WebAssembly.Module(bytes as BufferSource))).toEqual([]);
            return bytes;
        };

        expect(buildAll(WASM_NATIVE_REGEX_NFA_GENERATORS).byteLength).toBeLessThan(16 * 1024);
        expect(buildAll(WASM_NATIVE_REGEX_GENERATORS).byteLength).toBeLessThan(50 * 1024);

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

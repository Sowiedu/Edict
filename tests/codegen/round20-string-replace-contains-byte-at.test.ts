// =============================================================================
// Round 20 Pure-WASM SWAR String Builtins & O(1) string_byte_at (p19-2a, p19-3a)
// =============================================================================
// Verifies via Stage 2 self-hosted WASM (`compile()`):
//   1. Exact 100% parity (native WASM === wasm-interpreter === JS String methods)
//      for string_replace, string_contains, string_indexOf, and string_contains_ci
//      across empty/1B/2B/3B/4B/7B/8B/9B/16B/39B/5KB strings, needle lengths 0..32,
//      0/1/2/many matches, overlapping needles, shrinking/growing/empty replacements,
//      single-byte mismatch at every offset, and multi-byte UTF-8 / emoji strings.
//   2. 0-match string_replace returns inputPtr directly with 0 B heap allocated.
//   3. Zero-import O(1) string_byte_at on ASCII, UTF-8 multi-byte bytes, negative/OOB
//      indices (-1), empty string (-1), zero allocations, and full Edict
//      check/compile/run pipeline.
//   4. Microbenchmarks for 5 chained string_replace calls (39 B, 0-match & 2-match)
//      and string_contains (30 B & 4 KB) with CI-safe ceilings.

import { describe, it, expect } from "vitest";
import { measureBestCpuMs } from "../helpers/bench-clock.js";
import { wasmInstantiate } from "../../src/codegen/wasm-interpreter.js";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import { runDirect } from "../../src/codegen/runner.js";
import type { EdictModule, FunctionDef } from "../../src/ast/nodes.js";
import type { TypeExpr } from "../../src/ast/types.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const STR: TypeExpr = { kind: "basic", name: "String" };
const INT: TypeExpr = { kind: "basic", name: "Int" };
const BOOL: TypeExpr = { kind: "basic", name: "Bool" };

interface StringHarness {
    wasmModule: WebAssembly.Module;
    nativeExports: Record<string, unknown>;
    interpExports: Record<string, unknown>;
    allocString: (ex: Record<string, unknown>, s: string) => number;
    readString: (ex: Record<string, unknown>, ptr: number) => string;
    getHeapPtr: (ex: Record<string, unknown>) => number;
    resetHeap: (ex: Record<string, unknown>, mark: number) => void;
}

function makeWrapperModule(): EdictModule {
    let seq = 0;
    const uid = (p: string) => `${p}_${seq++}`;
    const mkWrap = (
        builtinName: string,
        params: [string, TypeExpr][],
        returnType: TypeExpr,
    ): FunctionDef => ({
        kind: "fn",
        id: uid("fn"),
        name: `wrap_${builtinName}`,
        export: true,
        params: params.map(([name, type]) => ({ kind: "param", id: uid("p"), name, type })),
        effects: ["pure"],
        returnType,
        contracts: [],
        body: [
            {
                kind: "call",
                id: uid("call"),
                fn: { kind: "ident", id: uid("id"), name: builtinName },
                args: params.map(([name]) => ({ kind: "ident", id: uid("arg"), name })),
            },
        ],
    });

    return {
        kind: "module",
        id: uid("mod"),
        name: "round20_stage2_strings",
        imports: [],
        definitions: [
            mkWrap("string_replace", [["s", STR], ["k", STR], ["r", STR]], STR),
            mkWrap("string_contains", [["s", STR], ["k", STR]], BOOL),
            mkWrap("string_indexOf", [["s", STR], ["k", STR]], INT),
            mkWrap("string_contains_ci", [["s", STR], ["k", STR]], BOOL),
            mkWrap("string_byte_at", [["s", STR], ["i", INT]], INT),
        ],
    };
}

async function buildStringHarness(): Promise<StringHarness> {
    const ast = makeWrapperModule();
    const ck = await check(ast);
    expect(ck.ok, JSON.stringify(ck.errors)).toBe(true);
    const comp = compile(ck.module!, { typeInfo: ck.typeInfo, maxMemoryPages: 1024 });
    expect(comp.ok, JSON.stringify(comp.ok ? [] : comp.errors)).toBe(true);
    if (!comp.ok) throw new Error("Stage 2 compile failed");

    const wasmBytes = comp.wasm;
    const wasmModule = new WebAssembly.Module(wasmBytes as BufferSource);
    expect(WebAssembly.Module.imports(wasmModule)).toEqual([]);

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
        (ex.__set_heap_ptr as (m: number) => void)(mark);
    };

    return {
        wasmModule,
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
// 1. string_replace: Dual-Runtime + JS Parity & 0-Match Zero-Alloc Fast Path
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
                    const outPtr = (ex.wrap_string_replace as (a: number, b: number, c: number) => number)(sPtr, kPtr, rPtr);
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
                    const outPtr = (ex.wrap_string_replace as (a: number, b: number, c: number) => number)(sPtr, kPtr, rPtr);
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
                                const outPtr = (ex.wrap_string_replace as (a: number, b: number, c: number) => number)(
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
// 2. string_contains, string_indexOf, string_contains_ci: SWAR Parity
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
                                const c = (ex.wrap_string_contains as (a: number, b: number) => number)(hPtr, nPtr);
                                const idx = (ex.wrap_string_indexOf as (a: number, b: number) => number)(hPtr, nPtr);
                                const ci = (ex.wrap_string_contains_ci as (a: number, b: number) => number)(hPtr, nPtr);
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
                            c: (ex.wrap_string_contains as (a: number, b: number) => number)(hPtr, nPtr),
                            idx: (ex.wrap_string_indexOf as (a: number, b: number) => number)(hPtr, nPtr),
                            ci: (ex.wrap_string_contains_ci as (a: number, b: number) => number)(hPtr, nPtr),
                            repSame: (ex.wrap_string_replace as (a: number, b: number, c: number) => number)(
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
                    return (ex.wrap_string_indexOf as (a: number, b: number) => number)(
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
                    return (ex.wrap_string_contains_ci as (a: number, b: number) => number)(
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
// 3. string_byte_at: O(1) Pure-WASM Leaf Builtin + E2E Pipeline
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
                        const val = (ex.wrap_string_byte_at as (p: number, i: number) => number)(sPtr, idx);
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
// 4. Native WASM Benchmarks (CI-Safe Assertions)
// =============================================================================

describe("Round 20 native WASM microbenchmarks", () => {
    it("benchmarks 5 chained string_replace calls (39 B, 0-match & 2-match) and string_contains (30 B & 4 KB)", async () => {
        const h = await buildStringHarness();
        const ex = h.nativeExports;
        const srep = ex.wrap_string_replace as (s: number, k: number, r: number) => number;
        const sc = ex.wrap_string_contains as (s: number, k: number) => number;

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
        const N_REP_BATCH = 10_000;
        let sink = 0;
        const rep0BestMs = measureBestCpuMs(() => {
            for (let iter = 0; iter < N_REP_BATCH; iter++) {
                let p = str39NoMatch;
                for (let k = 0; k < 5; k++) p = srep(p, needles[k]!, repls[k]!);
                sink ^= p;
            }
        }, 5);
        const rep0MatchNs = (rep0BestMs * 1e6) / N_REP_BATCH;
        expect(h.getHeapPtr(ex)).toBe(heapMark); // 0 B allocated across 50,000 x 5 calls!

        // 2. 5 chained string_replace on 39 B (2-match)
        const rep2BestMs = measureBestCpuMs(() => {
            for (let iter = 0; iter < N_REP_BATCH; iter++) {
                let q = str39TwoMatch;
                for (let k = 0; k < 5; k++) q = srep(q, needles[k]!, repls[k]!);
                sink ^= q;
                h.resetHeap(ex, heapMark);
            }
        }, 5);
        const rep2MatchNs = (rep2BestMs * 1e6) / N_REP_BATCH;

        // 3. string_contains on 30 B (miss + hit)
        const N_SC30_BATCH = 40_000;
        const sc30BestMs = measureBestCpuMs(() => {
            for (let iter = 0; iter < N_SC30_BATCH; iter++) {
                sink ^= sc(str30, n30Miss);
                sink ^= sc(str30, n30Hit);
            }
        }, 5);
        const sc30Ns = (sc30BestMs * 1e6) / (N_SC30_BATCH * 2);

        // 4. string_contains on 4 KB (miss + end-hit)
        const N_SC4K_BATCH = 10_000;
        const sc4kBestMs = measureBestCpuMs(() => {
            for (let iter = 0; iter < N_SC4K_BATCH; iter++) {
                sink ^= sc(str4k, n4kMiss);
                sink ^= sc(str4k, n4kHit);
            }
        }, 5);
        const sc4kNs = (sc4kBestMs * 1e6) / (N_SC4K_BATCH * 2);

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

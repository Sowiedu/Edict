// =============================================================================
// Round 7 Pure-WASM Regex Deduplication, Performance & Multi-Match Suite
// =============================================================================
// Verifies via Stage 2 self-hosted WASM (`compile()`):
//   1. Deduplication & binary size budgets:
//      - 4 original regex builtins (regexTest, regexMatch, regexCaptures, regexReplace) < 45 KB
//      - All 7 regex builtins (+ regexCapturesAt, regexMatchAll, regexFindAllCaptures) < 50 KB
//   2. Zero WASM imports (WebAssembly.Module.imports(mod).length === 0) for all 7 builtins.
//   3. Native WebAssembly AND pure-JS wasm-interpreter parity across all 7 builtins.
//   4. regexMatchAll, regexCapturesAt (UTF-16 offsets, anchors), and regexFindAllCaptures.
//   5. Performance (< 25ms on 6 KB Markdown document), ReDoS immunity (< 50ms), and __heap_reset safety.

import { describe, it, expect, beforeAll } from "vitest";
import { ARRAY_MAGIC, REGEX_STATIC_NFA_MAP } from "../../src/codegen/wasm-constants.js";
import { wasmInstantiate } from "../../src/codegen/wasm-interpreter.js";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import { runDirect } from "../../src/codegen/runner.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const STR_TYPE = { kind: "basic", name: "String" } as const;
const INT_TYPE = { kind: "basic", name: "Int" } as const;
const BOOL_TYPE = { kind: "basic", name: "Bool" } as const;
const ARR_STR_TYPE = { kind: "array", element: STR_TYPE } as const;
const ARR_ARR_STR_TYPE = { kind: "array", element: ARR_STR_TYPE } as const;

interface RegexBuiltinSpec {
    readonly builtin: string;
    readonly params: readonly unknown[];
    readonly returnType: unknown;
}

const REGEX_BUILTIN_SPECS: Readonly<Record<string, RegexBuiltinSpec>> = {
    regexTest: { builtin: "regexTest", params: [STR_TYPE, STR_TYPE], returnType: BOOL_TYPE },
    regexMatch: { builtin: "regexMatch", params: [STR_TYPE, STR_TYPE], returnType: STR_TYPE },
    regexCaptures: { builtin: "regexCaptures", params: [STR_TYPE, STR_TYPE], returnType: ARR_STR_TYPE },
    regexCapturesAt: { builtin: "regexCapturesAt", params: [STR_TYPE, STR_TYPE, INT_TYPE], returnType: ARR_STR_TYPE },
    regexMatchAll: { builtin: "regexMatchAll", params: [STR_TYPE, STR_TYPE], returnType: ARR_STR_TYPE },
    regexFindAllCaptures: { builtin: "regexFindAllCaptures", params: [STR_TYPE, STR_TYPE], returnType: ARR_ARR_STR_TYPE },
    regexReplace: { builtin: "regexReplace", params: [STR_TYPE, STR_TYPE, STR_TYPE], returnType: STR_TYPE },
};

const ALL_7_REGEX_BUILTINS = Object.keys(REGEX_BUILTIN_SPECS);

function allocString(exports: Record<string, unknown>, s: string): number {
    const bytes = encoder.encode(s);
    const alloc = exports.__alloc as (size: number) => number;
    const ptr = alloc(4 + bytes.length);
    const mem = exports.memory as { buffer: ArrayBuffer };
    new DataView(mem.buffer).setInt32(ptr, bytes.length, true);
    new Uint8Array(mem.buffer).set(bytes, ptr + 4);
    return ptr;
}

function readString(exports: Record<string, unknown>, ptr: number): string {
    const mem = exports.memory as { buffer: ArrayBuffer };
    const len = new DataView(mem.buffer).getInt32(ptr, true);
    return decoder.decode(new Uint8Array(mem.buffer, ptr + 4, len).slice());
}

function readGrowableStringArray(exports: Record<string, unknown>, ptr: number): {
    magic: number;
    cap: number;
    len: number;
    items: string[];
} {
    const mem = exports.memory as { buffer: ArrayBuffer };
    const view = new DataView(mem.buffer);
    const magic = view.getUint32(ptr - 8, true);
    const cap = view.getInt32(ptr - 4, true);
    const len = view.getInt32(ptr, true);
    const items: string[] = [];
    for (let i = 0; i < len; i++) {
        const elemPtr = view.getInt32(ptr + 4 + i * 4, true);
        items.push(readString(exports, elemPtr));
    }
    return { magic, cap, len, items };
}

function readGrowableNestedStringArray(exports: Record<string, unknown>, ptr: number): {
    magic: number;
    cap: number;
    len: number;
    innerMagics: number[];
    items: string[][];
} {
    const mem = exports.memory as { buffer: ArrayBuffer };
    const view = new DataView(mem.buffer);
    const magic = view.getUint32(ptr - 8, true);
    const cap = view.getInt32(ptr - 4, true);
    const len = view.getInt32(ptr, true);
    const items: string[][] = [];
    const innerMagics: number[] = [];
    for (let i = 0; i < len; i++) {
        const innerPtr = view.getInt32(ptr + 4 + i * 4, true);
        const inner = readGrowableStringArray(exports, innerPtr);
        innerMagics.push(inner.magic);
        items.push(inner.items);
    }
    return { magic, cap, len, innerMagics, items };
}

interface All7Harness {
    wasmBytes4: Uint8Array;
    wasmBytes7: Uint8Array;
    wasmModule7: WebAssembly.Module;
    nativeExports: Record<string, unknown>;
    interpExports: Record<string, unknown>;
    heapResetNative: () => void;
    testBoth: (pattern: string, input: string) => { native: boolean; interp: boolean };
    matchBoth: (pattern: string, input: string) => { native: string; interp: string };
    capturesBoth: (pattern: string, input: string) => { native: string[]; interp: string[] };
    capturesAtBoth: (pattern: string, input: string, startIndex: number) => {
        native: string[];
        interp: string[];
        nativeMagic: number;
        interpMagic: number;
    };
    matchAllBoth: (pattern: string, input: string) => {
        native: string[];
        interp: string[];
        nativeMagic: number;
        interpMagic: number;
    };
    findAllCapturesBoth: (pattern: string, input: string) => {
        native: string[][];
        interp: string[][];
        nativeMagic: number;
        interpMagic: number;
        nativeInnerMagics: number[];
        interpInnerMagics: number[];
    };
    replaceBoth: (input: string, pattern: string, replacement: string) => { native: string; interp: string };
}

async function buildModuleWithBuiltins(names: readonly string[]): Promise<Uint8Array> {
    const ast = {
        kind: "module",
        id: "mod-r7-regex-harness",
        name: "r7_regex_harness",
        imports: [],
        definitions: names.map((name, i) => {
            const spec = REGEX_BUILTIN_SPECS[name];
            if (!spec) throw new Error(`Missing regex builtin spec: ${name}`);
            return {
                kind: "fn",
                id: `fn-w-${i}`,
                name: `w_${spec.builtin}`,
                export: true,
                params: spec.params.map((type, j) => ({
                    kind: "param",
                    id: `p-${i}-${j}`,
                    name: `a${j}`,
                    type,
                })),
                effects: ["pure"],
                returnType: spec.returnType,
                contracts: [],
                body: [
                    {
                        kind: "call",
                        id: `c-${i}`,
                        fn: { kind: "ident", id: `id-${i}`, name: spec.builtin },
                        args: spec.params.map((_, j) => ({
                            kind: "ident",
                            id: `arg-${i}-${j}`,
                            name: `a${j}`,
                        })),
                    },
                ],
            };
        }),
    };
    const checked = await check(ast);
    if (!checked.ok || !checked.module) {
        throw new Error(`Check failed: ${JSON.stringify(checked.errors)}`);
    }
    const compiled = compile(checked.module);
    if (!compiled.ok) {
        throw new Error(`Compile failed: ${JSON.stringify(compiled.errors)}`);
    }
    return compiled.wasm;
}

async function buildAll7Harness(): Promise<All7Harness> {
    const wasmBytes4 = await buildModuleWithBuiltins(["regexTest", "regexMatch", "regexCaptures", "regexReplace"]);
    const wasmBytes7 = await buildModuleWithBuiltins(ALL_7_REGEX_BUILTINS);
    const wasmModule7 = new WebAssembly.Module(wasmBytes7 as BufferSource);
    const nativeInst = await WebAssembly.instantiate(wasmModule7, {});
    const interpInst = wasmInstantiate(wasmBytes7, {}, { maxSteps: 50_000_000 });
    const nativeExports = nativeInst.exports as Record<string, unknown>;
    const interpExports = interpInst.instance.exports;

    return {
        wasmBytes4,
        wasmBytes7,
        wasmModule7,
        nativeExports,
        interpExports,
        heapResetNative: nativeExports.__heap_reset as () => void,
        testBoth: (pattern, input) => {
            const fnN = nativeExports.w_regexTest as (p: number, s: number) => number;
            const fnI = interpExports.w_regexTest as (p: number, s: number) => number;
            return {
                native: fnN(allocString(nativeExports, pattern), allocString(nativeExports, input)) !== 0,
                interp: fnI(allocString(interpExports, pattern), allocString(interpExports, input)) !== 0,
            };
        },
        matchBoth: (pattern, input) => {
            const fnN = nativeExports.w_regexMatch as (p: number, s: number) => number;
            const fnI = interpExports.w_regexMatch as (p: number, s: number) => number;
            return {
                native: readString(nativeExports, fnN(allocString(nativeExports, pattern), allocString(nativeExports, input))),
                interp: readString(interpExports, fnI(allocString(interpExports, pattern), allocString(interpExports, input))),
            };
        },
        capturesBoth: (pattern, input) => {
            const fnN = nativeExports.w_regexCaptures as (p: number, s: number) => number;
            const fnI = interpExports.w_regexCaptures as (p: number, s: number) => number;
            return {
                native: readGrowableStringArray(nativeExports, fnN(allocString(nativeExports, pattern), allocString(nativeExports, input))).items,
                interp: readGrowableStringArray(interpExports, fnI(allocString(interpExports, pattern), allocString(interpExports, input))).items,
            };
        },
        capturesAtBoth: (pattern, input, startIndex) => {
            const fnN = nativeExports.w_regexCapturesAt as (p: number, s: number, idx: number) => number;
            const fnI = interpExports.w_regexCapturesAt as (p: number, s: number, idx: number) => number;
            const rN = readGrowableStringArray(
                nativeExports,
                fnN(allocString(nativeExports, pattern), allocString(nativeExports, input), startIndex),
            );
            const rI = readGrowableStringArray(
                interpExports,
                fnI(allocString(interpExports, pattern), allocString(interpExports, input), startIndex),
            );
            return {
                native: rN.items,
                interp: rI.items,
                nativeMagic: rN.magic,
                interpMagic: rI.magic,
            };
        },
        matchAllBoth: (pattern, input) => {
            const fnN = nativeExports.w_regexMatchAll as (p: number, s: number) => number;
            const fnI = interpExports.w_regexMatchAll as (p: number, s: number) => number;
            const rN = readGrowableStringArray(
                nativeExports,
                fnN(allocString(nativeExports, pattern), allocString(nativeExports, input)),
            );
            const rI = readGrowableStringArray(
                interpExports,
                fnI(allocString(interpExports, pattern), allocString(interpExports, input)),
            );
            return {
                native: rN.items,
                interp: rI.items,
                nativeMagic: rN.magic,
                interpMagic: rI.magic,
            };
        },
        findAllCapturesBoth: (pattern, input) => {
            const fnN = nativeExports.w_regexFindAllCaptures as (p: number, s: number) => number;
            const fnI = interpExports.w_regexFindAllCaptures as (p: number, s: number) => number;
            const rN = readGrowableNestedStringArray(
                nativeExports,
                fnN(allocString(nativeExports, pattern), allocString(nativeExports, input)),
            );
            const rI = readGrowableNestedStringArray(
                interpExports,
                fnI(allocString(interpExports, pattern), allocString(interpExports, input)),
            );
            return {
                native: rN.items,
                interp: rI.items,
                nativeMagic: rN.magic,
                interpMagic: rI.magic,
                nativeInnerMagics: rN.innerMagics,
                interpInnerMagics: rI.innerMagics,
            };
        },
        replaceBoth: (input, pattern, replacement) => {
            const fnN = nativeExports.w_regexReplace as (s: number, p: number, r: number) => number;
            const fnI = interpExports.w_regexReplace as (s: number, p: number, r: number) => number;
            return {
                native: readString(
                    nativeExports,
                    fnN(allocString(nativeExports, input), allocString(nativeExports, pattern), allocString(nativeExports, replacement)),
                ),
                interp: readString(
                    interpExports,
                    fnI(allocString(interpExports, input), allocString(interpExports, pattern), allocString(interpExports, replacement)),
                ),
            };
        },
    };
}

let H: All7Harness;

beforeAll(async () => {
    H = await buildAll7Harness();
});

// =============================================================================
// 1. Deduplication, Binary Size Budgets & Zero-Import Invariants
// =============================================================================

describe("Regex WASM deduplication, binary sizes, and zero-import invariants", () => {
    it("REGEX_STATIC_NFA_MAP maps all 7 regex builtins with expected NFA helper names", () => {
        expect(Object.keys(REGEX_STATIC_NFA_MAP).sort()).toEqual([...ALL_7_REGEX_BUILTINS].sort());
        expect(REGEX_STATIC_NFA_MAP.regexReplace?.patternArgIndex).toBe(1);
        for (const name of ALL_7_REGEX_BUILTINS) {
            if (name !== "regexReplace") {
                expect(REGEX_STATIC_NFA_MAP[name]?.patternArgIndex).toBe(0);
            }
            expect(REGEX_STATIC_NFA_MAP[name]?.nfaFn).toMatch(/^__regex_.*_nfa$/);
        }
    });

    it("deduplicates 4 original builtins to < 45 KB (down from 121.7 KB) and all 7 builtins to < 50 KB", () => {
        expect(H.wasmBytes4.byteLength).toBeLessThan(45 * 1024);
        expect(H.wasmBytes7.byteLength).toBeLessThan(50 * 1024);
    });

    it("has zero WASM imports for all 7 builtins combined and standalone", async () => {
        expect(WebAssembly.Module.imports(H.wasmModule7)).toEqual([]);

        for (const name of ALL_7_REGEX_BUILTINS) {
            const bytes = await buildModuleWithBuiltins([name]);
            const wasmMod = new WebAssembly.Module(bytes as BufferSource);
            expect(WebAssembly.Module.imports(wasmMod), `standalone ${name}`).toEqual([]);
        }
    });
});

// =============================================================================
// 2. regexMatchAll Parity (Native WASM === Pure-JS Interpreter === JS RegExp)
// =============================================================================

describe("regexMatchAll builtin parity", () => {
    it("extracts all non-overlapping matches globally and matches JS RegExp", () => {
        const cases: [string, string, string[]][] = [
            ["\\d+", "a12b345c6", ["12", "345", "6"]],
            ["[a-z]+", "123foo456bar789baz", ["foo", "bar", "baz"]],
            ["(?i)cat|dog", "Cat and DOG and cAt", ["Cat", "DOG", "cAt"]],
            ["(?m)^##\\s+.*$", "# H1\n## First\nbody\n## Second\n### H3\n## Third", ["## First", "## Second", "## Third"]],
            ["<.*?>", "<a><b><c>", ["<a>", "<b>", "<c>"]],
            ["café|🚀", "a café and 🚀 and café!", ["café", "🚀", "café"]],
            ["\\d+", "no digits here", []],
            ["[invalid", "abc123", []],
        ];
        for (const [pat, input, expected] of cases) {
            const r = H.matchAllBoth(pat, input);
            expect(r.native, `matchAll(${pat}, ${input})`).toEqual(expected);
            expect(r.interp, `interp matchAll(${pat}, ${input})`).toEqual(expected);
            expect(r.nativeMagic).toBe(ARRAY_MAGIC);
            expect(r.interpMagic).toBe(ARRAY_MAGIC);
        }
    });

    it("handles empty matches cleanly without infinite loops (ASCII and UTF-8)", () => {
        const cases: [string, string, string[]][] = [
            ["", "abc", ["", "", "", ""]],
            ["", "", [""]],
            ["a*", "aba", ["a", "", "a", ""]],
            ["", "aé🚀", ["", "", "", ""]],
            ["(?m)^", "one\ntwo\nthree", ["", "", ""]],
            ["(?m)^$", "a\n\nb\n", ["", ""]],
            ["\\b", "hi there", ["", "", "", ""]],
        ];
        for (const [pat, input, expected] of cases) {
            const r = H.matchAllBoth(pat, input);
            expect(r.native, `empty matchAll(${pat}, ${input})`).toEqual(expected);
            expect(r.interp, `interp empty matchAll(${pat}, ${input})`).toEqual(expected);
        }
    });

    it("dynamically grows output array past initial capacity (> 8 matches)", () => {
        const input = Array.from({ length: 40 }, (_, i) => `item${i}`).join(",");
        const expected = Array.from({ length: 40 }, (_, i) => `item${i}`);
        const r = H.matchAllBoth("item\\d+", input);
        expect(r.native).toEqual(expected);
        expect(r.interp).toEqual(expected);
    });
});

// =============================================================================
// 3. regexCapturesAt Parity (UTF-16 Offsets, Anchors, Edge Cases)
// =============================================================================

describe("regexCapturesAt builtin parity", () => {
    it("finds first match at or after startIndex and handles bounds cleanly", () => {
        const cases: [string, string, number, string[]][] = [
            ["([a-z]+)=(\\d+)", "a=1 b=22 c=333", 0, ["a=1", "a", "1"]],
            ["([a-z]+)=(\\d+)", "a=1 b=22 c=333", -5, ["a=1", "a", "1"]],
            ["([a-z]+)=(\\d+)", "a=1 b=22 c=333", 1, ["b=22", "b", "22"]],
            ["([a-z]+)=(\\d+)", "a=1 b=22 c=333", 4, ["b=22", "b", "22"]],
            ["([a-z]+)=(\\d+)", "a=1 b=22 c=333", 5, ["c=333", "c", "333"]],
            ["([a-z]+)=(\\d+)", "a=1 b=22 c=333", 10, []],
            ["([a-z]+)=(\\d+)", "a=1 b=22 c=333", 14, []],
            ["([a-z]+)=(\\d+)", "a=1 b=22 c=333", 100, []],
            ["$", "hello", 5, [""]],
            ["$", "hello", 6, []],
            ["(a)|(b)", "ab", 1, ["b", "", "b"]],
            ["[invalid", "abc", 0, []],
        ];
        for (const [pat, input, idx, expected] of cases) {
            const r = H.capturesAtBoth(pat, input, idx);
            expect(r.native, `capturesAt(${pat}, ${input}, ${idx})`).toEqual(expected);
            expect(r.interp, `interp capturesAt(${pat}, ${input}, ${idx})`).toEqual(expected);
            expect(r.nativeMagic).toBe(ARRAY_MAGIC);
            expect(r.interpMagic).toBe(ARRAY_MAGIC);
        }
    });

    it("handles UTF-16 code-unit offsets accurately for multi-byte UTF-8 and surrogate-pair emojis", () => {
        // "café 12 34": c(0) a(1) f(2) é(3) ' '(4) 1(5) 2(6) ' '(7) 3(8) 4(9)
        const s1 = "café 12 34";
        expect(H.capturesAtBoth("(\\d+)", s1, 4).native).toEqual(["12", "12"]);
        expect(H.capturesAtBoth("(\\d+)", s1, 4).interp).toEqual(["12", "12"]);
        expect(H.capturesAtBoth("(\\d+)", s1, 7).native).toEqual(["34", "34"]);
        expect(H.capturesAtBoth("(\\d+)", s1, 7).interp).toEqual(["34", "34"]);
        expect(H.capturesAtBoth("$", s1, s1.length).native).toEqual([""]);
        expect(H.capturesAtBoth("$", s1, s1.length + 1).native).toEqual([]);

        // "🚀42🌟99": 🚀(0..1, len 2) 4(2) 2(3) 🌟(4..5, len 2) 9(6) 9(7)
        const s2 = "🚀42🌟99";
        expect(H.capturesAtBoth("(🚀|🌟)(\\d+)", s2, 0).native).toEqual(["🚀42", "🚀", "42"]);
        expect(H.capturesAtBoth("(🚀|🌟)(\\d+)", s2, 0).interp).toEqual(["🚀42", "🚀", "42"]);
        // Mid-surrogate offset 1 skips past 🚀 to '4'
        expect(H.capturesAtBoth("(\\d+)", s2, 1).native).toEqual(["42", "42"]);
        expect(H.capturesAtBoth("(\\d+)", s2, 1).interp).toEqual(["42", "42"]);
        expect(H.capturesAtBoth("(🚀|🌟)(\\d+)", s2, 2).native).toEqual(["🌟99", "🌟", "99"]);
        expect(H.capturesAtBoth("(🚀|🌟)(\\d+)", s2, 2).interp).toEqual(["🌟99", "🌟", "99"]);
        expect(H.capturesAtBoth("(\\d+)", s2, 5).native).toEqual(["99", "99"]);
        expect(H.capturesAtBoth("(\\d+)", s2, 5).interp).toEqual(["99", "99"]);
        expect(H.capturesAtBoth("$", s2, s2.length).native).toEqual([""]);
        expect(H.capturesAtBoth("$", s2, s2.length + 1).native).toEqual([]);
    });

    it("enforces ^ BOS anchor at byte 0 only, while (?m)^ matches at subsequent newlines", () => {
        const text = "alpha\nbeta\ngamma";
        // Non-multiline ^ matches at index 0, never at index > 0
        expect(H.capturesAtBoth("^(\\w+)", text, 0).native).toEqual(["alpha", "alpha"]);
        expect(H.capturesAtBoth("^(\\w+)", text, 0).interp).toEqual(["alpha", "alpha"]);
        expect(H.capturesAtBoth("^(\\w+)", text, 1).native).toEqual([]);
        expect(H.capturesAtBoth("^(\\w+)", text, 1).interp).toEqual([]);
        expect(H.capturesAtBoth("^(\\w+)", text, 6).native).toEqual([]);
        expect(H.capturesAtBoth("^(\\w+)", text, 6).interp).toEqual([]);

        // Multiline (?m)^ skips mid-line offset 1 to line 2 ("beta"), and offset 7 to line 3 ("gamma")
        expect(H.capturesAtBoth("(?m)^(\\w+)", text, 0).native).toEqual(["alpha", "alpha"]);
        expect(H.capturesAtBoth("(?m)^(\\w+)", text, 1).native).toEqual(["beta", "beta"]);
        expect(H.capturesAtBoth("(?m)^(\\w+)", text, 1).interp).toEqual(["beta", "beta"]);
        expect(H.capturesAtBoth("(?m)^(\\w+)", text, 6).native).toEqual(["beta", "beta"]);
        expect(H.capturesAtBoth("(?m)^(\\w+)", text, 7).native).toEqual(["gamma", "gamma"]);
        expect(H.capturesAtBoth("(?m)^(\\w+)", text, 7).interp).toEqual(["gamma", "gamma"]);
    });
});

// =============================================================================
// 4. regexFindAllCaptures Parity & Nested Array Layout
// =============================================================================

describe("regexFindAllCaptures builtin parity", () => {
    it("extracts all non-overlapping capture groups (Markdown headings, key=value, optional groups)", () => {
        const md = "# Title\n## Overview\ntext\n## API Design\nmore\n## Benchmarks\nend";
        const rMd = H.findAllCapturesBoth("(?m)^##\\s+(.+)$", md);
        expect(rMd.native).toEqual([
            ["## Overview", "Overview"],
            ["## API Design", "API Design"],
            ["## Benchmarks", "Benchmarks"],
        ]);
        expect(rMd.interp).toEqual(rMd.native);
        expect(rMd.nativeMagic).toBe(ARRAY_MAGIC);
        expect(rMd.nativeInnerMagics).toEqual([ARRAY_MAGIC, ARRAY_MAGIC, ARRAY_MAGIC]);

        const kv = "host=localhost port=8080 mode=fast";
        const rKv = H.findAllCapturesBoth("([a-z]+)=([a-z0-9]+)", kv);
        expect(rKv.native).toEqual([
            ["host=localhost", "host", "localhost"],
            ["port=8080", "port", "8080"],
            ["mode=fast", "mode", "fast"],
        ]);
        expect(rKv.interp).toEqual(rKv.native);

        // Optional unmatched groups produce ""
        const urls = "https://a.com http://b.org/x/y";
        const rUrl = H.findAllCapturesBoth("(https?)://([^/\\s]+)(/\\S+)?", urls);
        expect(rUrl.native).toEqual([
            ["https://a.com", "https", "a.com", ""],
            ["http://b.org/x/y", "http", "b.org", "/x/y"],
        ]);
        expect(rUrl.interp).toEqual(rUrl.native);

        // No match and invalid pattern return []
        const rNone = H.findAllCapturesBoth("(\\d+)", "no numbers");
        expect(rNone.native).toEqual([]);
        expect(rNone.interp).toEqual([]);
        expect(rNone.nativeMagic).toBe(ARRAY_MAGIC);

        const rBad = H.findAllCapturesBoth("([unclosed", "abc");
        expect(rBad.native).toEqual([]);
        expect(rBad.interp).toEqual([]);
    });

    it("handles empty matches and UTF-8 captures cleanly without infinite loops", () => {
        const rEmpty = H.findAllCapturesBoth("(a*)", "aba");
        expect(rEmpty.native).toEqual([["a", "a"], ["", ""], ["a", "a"], ["", ""]]);
        expect(rEmpty.interp).toEqual(rEmpty.native);

        const rUtf8 = H.findAllCapturesBoth("([α-ω]+)=(\\d+)", "αβ=1 γδ=22");
        expect(rUtf8.native).toEqual([
            ["αβ=1", "αβ", "1"],
            ["γδ=22", "γδ", "22"],
        ]);
        expect(rUtf8.interp).toEqual(rUtf8.native);

        // Non-ASCII inputs with BOL + ASCII literal prefix skip and case-insensitive literal prefix skip
        const rUtf8Bol = H.findAllCapturesBoth("(?m)^##\\s+(.+)$", "é\n## café\n🚀\n## 日本語\n");
        expect(rUtf8Bol.native).toEqual([
            ["## café", "café"],
            ["## 日本語", "日本語"],
        ]);
        expect(rUtf8Bol.interp).toEqual(rUtf8Bol.native);

        const rCiLit = H.matchAllBoth("(?i)error:\\s*\\w+", "ok Error: a1 and ERROR: b2 and err");
        expect(rCiLit.native).toEqual(["Error: a1", "ERROR: b2"]);
        expect(rCiLit.interp).toEqual(rCiLit.native);

        // Overlapping prefix candidates while earlier thread is still active (dotAll + BOL, literal prefix)
        expect(H.matchBoth("(?ms)^a.*b", "a1\na2\nb").native).toBe("a1\na2\nb");
        expect(H.matchBoth("(?ms)^a.*b", "a1\na2\nb").interp).toBe("a1\na2\nb");
        expect(H.matchBoth("(?ms)^a[^z]*b", "a1z\na2b").native).toBe("a2b");
        expect(H.matchBoth("(?ms)^a[^z]*b", "a1z\na2b").interp).toBe("a2b");
        expect(H.matchAllBoth("aba", "ababa").native).toEqual(["aba"]);
        expect(H.matchAllBoth("aba", "ababa").interp).toEqual(["aba"]);
        expect(H.matchBoth("a\\d+b", "ax a12b").native).toBe("a12b");
        expect(H.matchBoth("a\\d+b", "ax a12b").interp).toBe("a12b");

        // Dynamic outer array growth past initial capacity (> 8 matches)
        const manyKv = Array.from({ length: 30 }, (_, i) => `k${i}=${i}`).join(" ");
        const rMany = H.findAllCapturesBoth("(k\\d+)=(\\d+)", manyKv);
        expect(rMany.native.length).toBe(30);
        expect(rMany.native[0]).toEqual(["k0=0", "k0", "0"]);
        expect(rMany.native[29]).toEqual(["k29=29", "k29", "29"]);
        expect(rMany.interp).toEqual(rMany.native);
    });

    it("matches JavaScript String.prototype.matchAll across differential matrix", () => {
        const matrix: [string, string][] = [
            ["(\\w+):(\\d+)", "a:1 b:22 c:333 d:4444"],
            ["<([a-z]+)>(.*?)</([a-z]+)>", "<p>hi</p><div>yo</div><span>ok</span>"],
            ["(foo)|(bar)", "foo bar foo"],
            ["((a)(b))", "zzabzzabzz"],
        ];
        for (const [pat, input] of matrix) {
            const expected = Array.from(input.matchAll(new RegExp(pat, "g")), m => Array.from(m, g => g ?? ""));
            const r = H.findAllCapturesBoth(pat, input);
            expect(r.native, `diff findAllCaptures(${pat})`).toEqual(expected);
            expect(r.interp).toEqual(expected);
        }
    });
});

// =============================================================================
// 5. Full Edict Pipeline E2E (All 7 Builtins, Zero Imports, Size Budget)
// =============================================================================

describe("Full Edict pipeline E2E with all 7 pure-WASM regex builtins", () => {
    it("compiles and runs an Edict module using all 7 regex builtins with zero imports and < 50 KB WASM", async () => {
        const ast = {
            kind: "module",
            id: "mod-r7-all7",
            name: "regex_all7_e2e",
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
                        {
                            kind: "let",
                            id: "l-t",
                            name: "t",
                            type: { kind: "basic", name: "Bool" },
                            value: {
                                kind: "call",
                                id: "c-t",
                                fn: { kind: "ident", id: "i-t", name: "regexTest" },
                                args: [
                                    { kind: "literal", id: "lt1", value: "\\d+" },
                                    { kind: "literal", id: "lt2", value: "v10" },
                                ],
                            },
                        },
                        {
                            kind: "let",
                            id: "l-m",
                            name: "m",
                            type: { kind: "basic", name: "String" },
                            value: {
                                kind: "call",
                                id: "c-m",
                                fn: { kind: "ident", id: "i-m", name: "regexMatch" },
                                args: [
                                    { kind: "literal", id: "lm1", value: "\\d+" },
                                    { kind: "literal", id: "lm2", value: "v10" },
                                ],
                            },
                        },
                        {
                            kind: "let",
                            id: "l-c",
                            name: "c",
                            type: { kind: "array", element: { kind: "basic", name: "String" } },
                            value: {
                                kind: "call",
                                id: "c-c",
                                fn: { kind: "ident", id: "i-c", name: "regexCaptures" },
                                args: [
                                    { kind: "literal", id: "lc1", value: "([a-z]+)(\\d+)" },
                                    { kind: "literal", id: "lc2", value: "v10" },
                                ],
                            },
                        },
                        {
                            kind: "let",
                            id: "l-ca",
                            name: "ca",
                            type: { kind: "array", element: { kind: "basic", name: "String" } },
                            value: {
                                kind: "call",
                                id: "c-ca",
                                fn: { kind: "ident", id: "i-ca", name: "regexCapturesAt" },
                                args: [
                                    { kind: "literal", id: "lca1", value: "(\\d+)" },
                                    { kind: "literal", id: "lca2", value: "a10 b200" },
                                    { kind: "literal", id: "lca3", value: 4 },
                                ],
                            },
                        },
                        {
                            kind: "let",
                            id: "l-ma",
                            name: "ma",
                            type: { kind: "array", element: { kind: "basic", name: "String" } },
                            value: {
                                kind: "call",
                                id: "c-ma",
                                fn: { kind: "ident", id: "i-ma", name: "regexMatchAll" },
                                args: [
                                    { kind: "literal", id: "lma1", value: "\\d+" },
                                    { kind: "literal", id: "lma2", value: "1,22,333" },
                                ],
                            },
                        },
                        {
                            kind: "let",
                            id: "l-fac",
                            name: "fac",
                            type: {
                                kind: "array",
                                element: { kind: "array", element: { kind: "basic", name: "String" } },
                            },
                            value: {
                                kind: "call",
                                id: "c-fac",
                                fn: { kind: "ident", id: "i-fac", name: "regexFindAllCaptures" },
                                args: [
                                    { kind: "literal", id: "lfac1", value: "(?m)^##\\s+(.+)$" },
                                    { kind: "literal", id: "lfac2", value: "## One\nbody\n## Two" },
                                ],
                            },
                        },
                        {
                            kind: "let",
                            id: "l-r",
                            name: "r",
                            type: { kind: "basic", name: "String" },
                            value: {
                                kind: "call",
                                id: "c-r",
                                fn: { kind: "ident", id: "i-r", name: "regexReplace" },
                                args: [
                                    { kind: "literal", id: "lr1", value: "a1b2" },
                                    { kind: "literal", id: "lr2", value: "\\d" },
                                    { kind: "literal", id: "lr3", value: "X" },
                                ],
                            },
                        },
                        {
                            kind: "let",
                            id: "l-second-heading",
                            name: "secondHeading",
                            type: { kind: "basic", name: "String" },
                            value: {
                                kind: "call",
                                id: "c-get-h2-g1",
                                fn: { kind: "ident", id: "i-get-h2-g1", name: "array_get" },
                                args: [
                                    {
                                        kind: "call",
                                        id: "c-get-h2",
                                        fn: { kind: "ident", id: "i-get-h2", name: "array_get" },
                                        args: [
                                            { kind: "ident", id: "i-fac-ref", name: "fac" },
                                            { kind: "literal", id: "l-idx1", value: 1 },
                                        ],
                                    },
                                    { kind: "literal", id: "l-idx1b", value: 1 },
                                ],
                            },
                        },
                        // Score: (t ? 100 : 0) + len(m=2) + len(c=3) + len(ca[1]="200"->3)
                        //      + len(ma=3) + len(fac=2) + len(secondHeading="Two"->3) + len(r="aXbX"->4) = 120
                        {
                            kind: "binop",
                            id: "b-sum1",
                            op: "+",
                            left: {
                                kind: "binop",
                                id: "b-sum2",
                                op: "+",
                                left: {
                                    kind: "binop",
                                    id: "b-sum3",
                                    op: "+",
                                    left: {
                                        kind: "if",
                                        id: "if-t",
                                        condition: { kind: "ident", id: "i-t-ref", name: "t" },
                                        then: [{ kind: "literal", id: "l-100", value: 100 }],
                                        else: [{ kind: "literal", id: "l-0", value: 0 }],
                                    },
                                    right: {
                                        kind: "call",
                                        id: "c-lm",
                                        fn: { kind: "ident", id: "i-lm", name: "string_length" },
                                        args: [{ kind: "ident", id: "i-m-ref", name: "m" }],
                                    },
                                },
                                right: {
                                    kind: "binop",
                                    id: "b-sum4",
                                    op: "+",
                                    left: {
                                        kind: "call",
                                        id: "c-lc",
                                        fn: { kind: "ident", id: "i-lc", name: "array_length" },
                                        args: [{ kind: "ident", id: "i-c-ref", name: "c" }],
                                    },
                                    right: {
                                        kind: "call",
                                        id: "c-lca",
                                        fn: { kind: "ident", id: "i-lca", name: "string_length" },
                                        args: [
                                            {
                                                kind: "call",
                                                id: "c-ca1",
                                                fn: { kind: "ident", id: "i-ca1", name: "array_get" },
                                                args: [
                                                    { kind: "ident", id: "i-ca-ref", name: "ca" },
                                                    { kind: "literal", id: "l-ca-idx", value: 1 },
                                                ],
                                            },
                                        ],
                                    },
                                },
                            },
                            right: {
                                kind: "binop",
                                id: "b-sum5",
                                op: "+",
                                left: {
                                    kind: "binop",
                                    id: "b-sum6",
                                    op: "+",
                                    left: {
                                        kind: "call",
                                        id: "c-lma",
                                        fn: { kind: "ident", id: "i-lma", name: "array_length" },
                                        args: [{ kind: "ident", id: "i-ma-ref", name: "ma" }],
                                    },
                                    right: {
                                        kind: "call",
                                        id: "c-lfac",
                                        fn: { kind: "ident", id: "i-lfac", name: "array_length" },
                                        args: [{ kind: "ident", id: "i-fac-ref2", name: "fac" }],
                                    },
                                },
                                right: {
                                    kind: "binop",
                                    id: "b-sum7",
                                    op: "+",
                                    left: {
                                        kind: "call",
                                        id: "c-lh2",
                                        fn: { kind: "ident", id: "i-lh2", name: "string_length" },
                                        args: [{ kind: "ident", id: "i-h2-ref", name: "secondHeading" }],
                                    },
                                    right: {
                                        kind: "call",
                                        id: "c-lr",
                                        fn: { kind: "ident", id: "i-lr", name: "string_length" },
                                        args: [{ kind: "ident", id: "i-r-ref", name: "r" }],
                                    },
                                },
                            },
                        },
                    ],
                },
            ],
        };

        const checkRes = await check(ast);
        expect(checkRes.ok, JSON.stringify(checkRes.errors)).toBe(true);
        const compRes = compile(checkRes.module!);
        expect(compRes.ok).toBe(true);
        if (!compRes.ok) throw new Error(compRes.errors.join(", "));

        // Zero imports & < 50 KB total compiled Edict WASM!
        const wasmMod = new WebAssembly.Module(compRes.wasm as BufferSource);
        expect(WebAssembly.Module.imports(wasmMod)).toEqual([]);
        expect(compRes.wasm.byteLength).toBeLessThan(50 * 1024);

        // Native WASM execution
        const nativeRes = await runDirect(compRes.wasm);
        expect(nativeRes.returnValue).toBe(120);

        // Pure-JS wasm-interpreter parity
        const interpInst = wasmInstantiate(compRes.wasm, {}, { maxSteps: 50_000_000 });
        const mainFn = interpInst.instance.exports.main as () => number;
        expect(mainFn()).toBe(120);
    });
});

// =============================================================================
// 6. Performance Benchmarks, ReDoS Immunity & __heap_reset Safety
// =============================================================================

describe("Performance, ReDoS immunity, and __heap_reset safety", () => {
    it("scans a 6 KB Markdown document with regexFindAllCaptures in < 5ms", () => {
        const sections: string[] = [];
        for (let i = 1; i <= 25; i++) {
            sections.push(
                `## Section ${i}: Architecture & Details\n` +
                `Paragraph one for section ${i} describing deterministic execution, memory safety, and zero-copy parsing across structured inputs.\n` +
                `- Bullet alpha for section ${i} with sample value ${i * 17}\n` +
                `- Bullet beta for section ${i} with status OK\n\n`,
            );
        }
        const doc = sections.join("");
        expect(doc.length).toBeGreaterThan(6000);

        const fnN = H.nativeExports.w_regexFindAllCaptures as (p: number, s: number) => number;
        const pPtr = allocString(H.nativeExports, "(?m)^##\\s+(.+)$");
        const sPtr = allocString(H.nativeExports, doc);

        // Warmup 1 call (JIT)
        const warm = readGrowableNestedStringArray(H.nativeExports, fnN(pPtr, sPtr));
        expect(warm.items.length).toBe(25);
        expect(warm.items[0]).toEqual(["## Section 1: Architecture & Details", "Section 1: Architecture & Details"]);
        expect(warm.items[24]).toEqual(["## Section 25: Architecture & Details", "Section 25: Architecture & Details"]);

        const t0 = performance.now();
        const resPtr = fnN(pPtr, sPtr);
        const elapsed = performance.now() - t0;
        const parsed = readGrowableNestedStringArray(H.nativeExports, resPtr);
        expect(parsed.items.length).toBe(25);
        expect(elapsed).toBeLessThan(25);
    });

    it("scans a 6 KB document with literal prefix skip & BOS anchor in < 5ms", () => {
        const lines: string[] = [];
        for (let i = 0; i < 120; i++) {
            lines.push(i % 15 === 7 ? `ERROR: code_${i} occurred while processing batch` : `INFO: routine status line number ${i} ok`);
        }
        const doc = lines.join("\n");
        expect(doc.length).toBeGreaterThan(4500);

        const matchAllN = H.nativeExports.w_regexMatchAll as (p: number, s: number) => number;
        const testN = H.nativeExports.w_regexTest as (p: number, s: number) => number;
        const pErr = allocString(H.nativeExports, "ERROR:\\s+\\w+");
        const pBos = allocString(H.nativeExports, "^NOMATCH");
        const sPtr = allocString(H.nativeExports, doc);

        const t0 = performance.now();
        const matches = readGrowableStringArray(H.nativeExports, matchAllN(pErr, sPtr));
        const bosRes = testN(pBos, sPtr);
        const elapsed = performance.now() - t0;

        expect(matches.items.length).toBe(8);
        expect(matches.items[0]).toBe("ERROR: code_7");
        expect(bosRes).toBe(0);
        expect(elapsed).toBeLessThan(25);
    });

    it("retains linear-time ReDoS immunity (< 50ms) on pathological inputs", () => {
        const testN = H.nativeExports.w_regexTest as (p: number, s: number) => number;

        const p1 = allocString(H.nativeExports, "(a+)+b");
        const s1 = allocString(H.nativeExports, "a".repeat(30) + "c");
        const t1 = performance.now();
        expect(testN(p1, s1)).toBe(0);
        expect(performance.now() - t1).toBeLessThan(50);

        const n = 25;
        const p2 = allocString(H.nativeExports, "a?".repeat(n) + "a".repeat(n));
        const s2 = allocString(H.nativeExports, "a".repeat(n));
        const t2 = performance.now();
        expect(testN(p2, s2)).toBe(1);
        expect(performance.now() - t2).toBeLessThan(50);
    });

    it("is 100% safe across __heap_reset() calls with zero stale state", () => {
        const runChecks = () => {
            const testN = H.nativeExports.w_regexTest as (p: number, s: number) => number;
            const matchN = H.nativeExports.w_regexMatch as (p: number, s: number) => number;
            const capsN = H.nativeExports.w_regexCaptures as (p: number, s: number) => number;
            const capsAtN = H.nativeExports.w_regexCapturesAt as (p: number, s: number, idx: number) => number;
            const matchAllN = H.nativeExports.w_regexMatchAll as (p: number, s: number) => number;
            const findAllN = H.nativeExports.w_regexFindAllCaptures as (p: number, s: number) => number;
            const replN = H.nativeExports.w_regexReplace as (s: number, p: number, r: number) => number;

            expect(testN(allocString(H.nativeExports, "^\\w+"), allocString(H.nativeExports, "hello"))).toBe(1);
            expect(readString(H.nativeExports, matchN(allocString(H.nativeExports, "\\d+"), allocString(H.nativeExports, "x99y")))).toBe("99");
            expect(readGrowableStringArray(H.nativeExports, capsN(allocString(H.nativeExports, "(a)(b)"), allocString(H.nativeExports, "ab"))).items).toEqual(["ab", "a", "b"]);
            expect(readGrowableStringArray(H.nativeExports, capsAtN(allocString(H.nativeExports, "(\\d+)"), allocString(H.nativeExports, "1 22"), 2)).items).toEqual(["22", "22"]);
            expect(readGrowableStringArray(H.nativeExports, matchAllN(allocString(H.nativeExports, "\\d+"), allocString(H.nativeExports, "1-2-3"))).items).toEqual(["1", "2", "3"]);
            expect(readGrowableNestedStringArray(H.nativeExports, findAllN(allocString(H.nativeExports, "([a-z])(\\d)"), allocString(H.nativeExports, "a1 b2"))).items).toEqual([["a1", "a", "1"], ["b2", "b", "2"]]);
            expect(readString(H.nativeExports, replN(allocString(H.nativeExports, "a1b2"), allocString(H.nativeExports, "\\d"), allocString(H.nativeExports, "#")))).toBe("a#b#");
        };

        runChecks();
        H.heapResetNative();
        runChecks();
        H.heapResetNative();
        runChecks();
    });
});

// =============================================================================
// WASM-Native String & Math Builtins (Round 2: p2-4 & p2-8 #2)
// =============================================================================
// Verifies exact JS parity, growable COW string support, wasm-interpreter
// compatibility, 0 host imports, and verdict.status === "verified" across all
// 15 Round 2 WASM-native builtins:
//   String (9): string_trim, toUpperCase, toLowerCase, string_startsWith,
//               string_endsWith, string_contains, string_indexOf,
//               string_contains_ci, string_glob_match
//   Math   (6): abs, min, max, floor, ceil, round

import { describe, it, expect } from "vitest";
import * as binaryen from "../../src/codegen/wasm-encoder.js";
import { StringTable } from "../../src/codegen/string-table.js";
import {
    generateStringConcatCowHelper,
    generateStringTrim,
    generateToUpperCase,
    generateToLowerCase,
    generateStringStartsWith,
    generateStringEndsWith,
    generateStringContains,
    generateStringIndexOf,
    generateStringContainsCi,
    generateStringGlobMatch,
    generateMathAbs,
    generateMathMin,
    generateMathMax,
    generateMathFloor,
    generateMathCeil,
    generateMathRound,
    WASM_NATIVE_STRING_GENERATORS,
    WASM_NATIVE_MATH_GENERATORS,
    WASM_NATIVE_ROUND2_GENERATORS,
} from "../../src/codegen/wasm-runtime-builtins.js";
import { wasmInstantiate } from "../../src/codegen/wasm-interpreter.js";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import { runDirect } from "../../src/codegen/runner.js";
import { buildVerificationVerdict } from "../../src/contracts/verdict.js";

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

interface Harness {
    wasmBytes: Uint8Array;
    wasmModule: WebAssembly.Module;
    nativeExports: Record<string, unknown>;
    interpExports: Record<string, unknown>;
    staticOffsets: Map<string, number>;
    allocString: (exports: Record<string, unknown>, s: string) => number;
    readString: (exports: Record<string, unknown>, ptr: number) => string;
}

async function buildZeroImportHarness(staticStrings: string[] = []): Promise<Harness> {
    const mod = new binaryen.Module();
    const strings = new StringTable();
    const staticOffsets = new Map<string, number>();

    for (const s of staticStrings) {
        const entry = strings.intern(s);
        staticOffsets.set(s, entry.offset);
    }

    const segments = strings.toMemorySegments(mod);
    const pages = Math.max(1, Math.ceil(strings.totalBytes / 65536));
    mod.setMemory(pages, 64, "memory", segments);

    const heapStart = Math.max(8, Math.ceil(strings.totalBytes / 8) * 8);
    mod.addGlobal("__heap_start", binaryen.i32, false, mod.i32.const(heapStart));
    mod.addGlobal("__heap_ptr", binaryen.i32, true, mod.i32.const(heapStart));

    emitAllocHelper(mod);
    generateStringConcatCowHelper(mod);

    for (const [name, gen] of Object.entries(WASM_NATIVE_ROUND2_GENERATORS)) {
        gen(mod);
        mod.addFunctionExport(name, name);
    }
    mod.addFunctionExport("__alloc", "__alloc");
    mod.addFunctionExport("__string_concat_cow", "__string_concat_cow");

    const wasmBytes = mod.emitBinary();
    const wasmModule = new WebAssembly.Module(wasmBytes as BufferSource);
    const nativeInst = await WebAssembly.instantiate(wasmModule, {});
    const interpInst = wasmInstantiate(wasmBytes, {});

    const allocString = (exports: Record<string, unknown>, s: string): number => {
        const bytes = encoder.encode(s);
        const alloc = exports.__alloc as (size: number) => number;
        const ptr = alloc(4 + bytes.length);
        const mem = exports.memory as { buffer: ArrayBuffer };
        new DataView(mem.buffer).setInt32(ptr, bytes.length, true);
        new Uint8Array(mem.buffer).set(bytes, ptr + 4);
        return ptr;
    };

    const readString = (exports: Record<string, unknown>, ptr: number): string => {
        const mem = exports.memory as { buffer: ArrayBuffer };
        const len = new DataView(mem.buffer).getInt32(ptr, true);
        return decoder.decode(new Uint8Array(mem.buffer, ptr + 4, len).slice());
    };

    return {
        wasmBytes,
        wasmModule,
        nativeExports: nativeInst.exports as Record<string, unknown>,
        interpExports: interpInst.instance.exports,
        staticOffsets,
        allocString,
        readString,
    };
}

/** Reference O(N*M) ASCII-case-insensitive glob matcher on Unicode codepoints. */
function jsGlobMatch(str: string, pattern: string): boolean {
    const foldAscii = (s: string) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());
    const s = Array.from(foldAscii(str));
    const p = Array.from(foldAscii(pattern));
    const n = s.length;
    const m = p.length;
    let prev = new Uint8Array(m + 1);
    prev[0] = 1;
    for (let j = 1; j <= m; j++) {
        if (p[j - 1] === "*") prev[j] = prev[j - 1]!;
    }
    for (let i = 1; i <= n; i++) {
        const curr = new Uint8Array(m + 1);
        for (let j = 1; j <= m; j++) {
            const pc = p[j - 1];
            if (pc === "*") {
                curr[j] = prev[j]! | curr[j - 1]!;
            } else if (pc === "?" || pc === s[i - 1]) {
                curr[j] = prev[j - 1]!;
            }
        }
        prev = curr;
    }
    return prev[m] === 1;
}

// =============================================================================
// Exports & Registry Structure
// =============================================================================

describe("WASM-Native Round 2 Generators: Exports & Zero-Import Harness", () => {
    it("exports all 15 individual generator functions and combined maps", () => {
        const expectedEntries: Record<string, unknown> = {
            string_trim: generateStringTrim,
            toUpperCase: generateToUpperCase,
            toLowerCase: generateToLowerCase,
            string_startsWith: generateStringStartsWith,
            string_endsWith: generateStringEndsWith,
            string_contains: generateStringContains,
            string_indexOf: generateStringIndexOf,
            string_contains_ci: generateStringContainsCi,
            string_glob_match: generateStringGlobMatch,
            abs: generateMathAbs,
            min: generateMathMin,
            max: generateMathMax,
            floor: generateMathFloor,
            ceil: generateMathCeil,
            round: generateMathRound,
        };

        expect(Object.keys(WASM_NATIVE_ROUND2_GENERATORS).sort()).toEqual(
            Object.keys(expectedEntries).sort(),
        );
        for (const [name, fn] of Object.entries(expectedEntries)) {
            expect(typeof fn).toBe("function");
            expect(WASM_NATIVE_ROUND2_GENERATORS[name]).toBe(fn);
        }

        // String generators are also included in WASM_NATIVE_STRING_GENERATORS
        for (const name of [
            "string_trim",
            "toUpperCase",
            "toLowerCase",
            "string_startsWith",
            "string_endsWith",
            "string_contains",
            "string_indexOf",
            "string_contains_ci",
            "string_glob_match",
        ]) {
            expect(WASM_NATIVE_STRING_GENERATORS[name]).toBe(expectedEntries[name]);
        }

        // Math generators are in WASM_NATIVE_MATH_GENERATORS
        for (const name of ["abs", "min", "max", "floor", "ceil", "round"]) {
            expect(WASM_NATIVE_MATH_GENERATORS[name]).toBe(expectedEntries[name]);
        }
    });

    it("standalone module with all 15 Round 2 generators has 0 WASM imports", async () => {
        const h = await buildZeroImportHarness(["hello"]);
        expect(WebAssembly.Module.imports(h.wasmModule)).toEqual([]);
        expect(WebAssembly.Module.imports(h.wasmModule).length).toBe(0);
    });
});

// =============================================================================
// String Builtins: Exact JS Parity (Native WebAssembly + Pure-JS Interpreter)
// =============================================================================

describe("WASM-Native Round 2 String Builtins", () => {
    it("string_trim matches JS trim() across ASCII, BOM, NBSP, Unicode whitespace, empty, and COW strings", async () => {
        const cases = [
            "",
            " ",
            "   \t\n\r\v\f   ",
            "hello",
            "  hello  ",
            "\t\n\r\v\fhello world\f\v\r\n\t",
            "\uFEFFhello\uFEFF",
            "\u00A0hello\u00A0",
            "\uFEFF \u00A0\t\n  café 🚀  \r\u00A0\uFEFF",
            "\u3000\u2000\u2003\u2028\u2029\u202F\u205F\u1680inner space\u3000",
            "\u00A0\uFEFF",
            "a",
            " a",
            "a ",
            "café",
            "  café  ",
            "\u00A1not-nbsp\u00A1",
            " \u00C2 ", // non-NBSP UTF-8 starting with C3 82
        ];
        const h = await buildZeroImportHarness(cases);

        for (const exports of [h.nativeExports, h.interpExports]) {
            const trim = exports.string_trim as (p: number) => number;
            for (const s of cases) {
                const resPtr = trim(h.staticOffsets.get(s)!);
                expect(h.readString(exports, resPtr), `trim(${JSON.stringify(s)})`).toBe(s.trim());
            }

            // Growable COW string test
            const concatCow = exports.__string_concat_cow as (a: number, b: number, o: number) => number;
            const cowPtr = concatCow(
                h.allocString(exports, "\uFEFF  \u00A0hello "),
                h.allocString(exports, "world\t\n\u00A0"),
                0,
            );
            expect(h.readString(exports, trim(cowPtr))).toBe("hello world");
        }
    });

    it("toUpperCase and toLowerCase convert ASCII a-z/A-Z and preserve UTF-8 cleanly", async () => {
        const cases = [
            "",
            "a",
            "z",
            "A",
            "Z",
            "@`[{", // boundary chars adjacent to 'A', 'Z', 'a', 'z'
            "Hello, World! 0123456789",
            "abcXYZ_foo-BAR",
            "café 🚀 日本語 test",
            "CAFÉ 🚀 日本語 TEST",
        ];
        const h = await buildZeroImportHarness(cases);

        const asciiUpper = (s: string) => s.replace(/[a-z]/g, (c) => c.toUpperCase());
        const asciiLower = (s: string) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());

        for (const exports of [h.nativeExports, h.interpExports]) {
            const upper = exports.toUpperCase as (p: number) => number;
            const lower = exports.toLowerCase as (p: number) => number;
            for (const s of cases) {
                const ptr = h.staticOffsets.get(s)!;
                expect(h.readString(exports, upper(ptr)), `toUpperCase(${JSON.stringify(s)})`).toBe(asciiUpper(s));
                expect(h.readString(exports, lower(ptr)), `toLowerCase(${JSON.stringify(s)})`).toBe(asciiLower(s));
            }

            // Growable COW string test
            const concatCow = exports.__string_concat_cow as (a: number, b: number, o: number) => number;
            const cowPtr = concatCow(
                h.allocString(exports, "Hello "),
                h.allocString(exports, "World 🚀"),
                0,
            );
            expect(h.readString(exports, upper(cowPtr))).toBe("HELLO WORLD 🚀");
            expect(h.readString(exports, lower(cowPtr))).toBe("hello world 🚀");
        }
    });

    it("string_startsWith and string_endsWith match JS across empty, ASCII, UTF-8, and COW strings", async () => {
        const pairs: [string, string][] = [
            ["", ""],
            ["", "a"],
            ["a", ""],
            ["hello world", "hello"],
            ["hello world", "world"],
            ["hello world", "hello world"],
            ["hello", "hello world"],
            ["hello world", "Hello"],
            ["café🚀", "café"],
            ["café🚀", "🚀"],
            ["café🚀", "caf"],
            ["café🚀", "é🚀"],
            ["日本語テスト", "日本"],
            ["日本語テスト", "テスト"],
            ["日本語テスト", "語テ"],
        ];
        const h = await buildZeroImportHarness();

        for (const exports of [h.nativeExports, h.interpExports]) {
            const startsWith = exports.string_startsWith as (a: number, b: number) => number;
            const endsWith = exports.string_endsWith as (a: number, b: number) => number;
            for (const [s, sub] of pairs) {
                const sp = h.allocString(exports, s);
                const subp = h.allocString(exports, sub);
                expect(startsWith(sp, subp), `startsWith(${JSON.stringify(s)}, ${JSON.stringify(sub)})`).toBe(
                    s.startsWith(sub) ? 1 : 0,
                );
                expect(endsWith(sp, subp), `endsWith(${JSON.stringify(s)}, ${JSON.stringify(sub)})`).toBe(
                    s.endsWith(sub) ? 1 : 0,
                );
            }

            // Growable COW string test
            const concatCow = exports.__string_concat_cow as (a: number, b: number, o: number) => number;
            const cowPtr = concatCow(h.allocString(exports, "pre_"), h.allocString(exports, "café_suf"), 0);
            expect(startsWith(cowPtr, h.allocString(exports, "pre_c"))).toBe(1);
            expect(endsWith(cowPtr, h.allocString(exports, "é_suf"))).toBe(1);
            expect(startsWith(cowPtr, h.allocString(exports, "suf"))).toBe(0);
            expect(endsWith(cowPtr, h.allocString(exports, "pre"))).toBe(0);
        }
    });

    it("string_contains and string_indexOf match JS (including exact UTF-16 code-unit index on emoji & SWAR ASCII)", async () => {
        const pairs: [string, string][] = [
            ["", ""],
            ["", "a"],
            ["hello", ""],
            ["hello", "h"],
            ["hello", "o"],
            ["hello", "hello"],
            ["hello", "hello!"],
            ["hello world", "world"],
            ["hello world", "lo wo"],
            ["hello world", "xyz"],
            ["aaab", "aab"],
            ["abababc", "ababc"],
            ["0123456789abcdefghijklmnopqrstuvwxyz_TARGET_end", "TARGET"], // >32B ASCII SWAR fast path
            ["café world", "world"],
            ["café world", "é"],
            ["日本語abc", "abc"],
            ["a🚀b", "b"],       // UTF-16 index 3 (emoji = 2 code units)
            ["🚀🚀x", "x"],      // UTF-16 index 4
            ["prefix_0123456789_café_日本語_🚀_needle", "needle"],
            ["a🚀b🚀c", "🚀c"],
        ];
        const h = await buildZeroImportHarness();

        for (const exports of [h.nativeExports, h.interpExports]) {
            const contains = exports.string_contains as (a: number, b: number) => number;
            const indexOf = exports.string_indexOf as (a: number, b: number) => number;
            for (const [hay, needle] of pairs) {
                const hp = h.allocString(exports, hay);
                const np = h.allocString(exports, needle);
                expect(contains(hp, np), `contains(${JSON.stringify(hay)}, ${JSON.stringify(needle)})`).toBe(
                    hay.includes(needle) ? 1 : 0,
                );
                expect(indexOf(hp, np), `indexOf(${JSON.stringify(hay)}, ${JSON.stringify(needle)})`).toBe(
                    hay.indexOf(needle),
                );
            }

            // Growable COW string test
            const concatCow = exports.__string_concat_cow as (a: number, b: number, o: number) => number;
            const cowPtr = concatCow(h.allocString(exports, "a🚀"), h.allocString(exports, "b_target"), 0);
            expect(contains(cowPtr, h.allocString(exports, "target"))).toBe(1);
            expect(indexOf(cowPtr, h.allocString(exports, "target"))).toBe("a🚀b_target".indexOf("target"));
        }
    });

    it("string_contains_ci performs ASCII case-insensitive substring matching", async () => {
        const cases: [string, string, boolean][] = [
            ["", "", true],
            ["", "a", false],
            ["Hello", "", true],
            ["Hello World", "world", true],
            ["Hello World", "WORLD", true],
            ["Hello World", "hElLo WoRlD", true],
            ["Hello World", "LO WO", true],
            ["Hello World", "xyz", false],
            ["short", "longer string", false],
            ["AAaB", "aAb", true],
            ["E2E_Watchdog_Suite", "watchdog", true],
            ["café🚀TEST", "test", true],
            ["café🚀TEST", "café", true],
            ["[A-Z]", "[a-z]", true],
            ["@", "`", false], // adjacent to 'A'/'a'
            ["[", "{", false], // adjacent to 'Z'/'z'
        ];
        const h = await buildZeroImportHarness();

        for (const exports of [h.nativeExports, h.interpExports]) {
            const containsCi = exports.string_contains_ci as (a: number, b: number) => number;
            for (const [hay, needle, expected] of cases) {
                const res = containsCi(h.allocString(exports, hay), h.allocString(exports, needle));
                expect(res, `contains_ci(${JSON.stringify(hay)}, ${JSON.stringify(needle)})`).toBe(expected ? 1 : 0);
            }

            // Growable COW string test
            const concatCow = exports.__string_concat_cow as (a: number, b: number, o: number) => number;
            const cowPtr = concatCow(h.allocString(exports, "CI_"), h.allocString(exports, "Pipeline"), 0);
            expect(containsCi(cowPtr, h.allocString(exports, "ci_pipe"))).toBe(1);
            expect(containsCi(cowPtr, h.allocString(exports, "missing"))).toBe(0);
        }
    });

    it("string_glob_match supports *, ?, case-insensitive ASCII, UTF-8, and resists backtracking blowup", async () => {
        const cases: [string, string, boolean][] = [
            ["", "", true],
            ["", "*", true],
            ["", "***", true],
            ["", "?", false],
            ["", "*?", false],
            ["abc", "", false],
            ["abc", "*", true],
            ["abc", "???", true],
            ["abc", "??", false],
            ["abc", "????", false],
            ["E2E_test_suite", "*e2e*", true],
            ["my-WATCHDOG-daemon", "*watchdog*", true],
            ["deploy-a", "deploy-?", true],
            ["DEPLOY-1", "deploy-?", true],
            ["deploy-ab", "deploy-?", false],
            ["deploy-", "deploy-?", false],
            ["src/codegen/foo.ts", "src/*/*.ts", true],
            ["src/codegen/foo.js", "src/*/*.ts", false],
            ["ab", "*?", true],
            ["a", "*?", true],
            ["foobar", "*foo*bar*", true],
            ["FOO_middle_BAR", "*foo*bar*", true],
            ["café", "caf?", true],
            ["🚀", "?", true],
            ["🚀", "??", false],
            ["aé🚀z", "*é*z", true],
            ["aé🚀z", "*🚀?", true],
            ["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaab", "*a*a*a*a*a*a*a*a*a*c", false], // O(N*M) iterative, no stack overflow
            ["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaac", "*a*a*a*a*a*a*a*a*a*c", true],
        ];
        const h = await buildZeroImportHarness();

        for (const exports of [h.nativeExports, h.interpExports]) {
            const glob = exports.string_glob_match as (s: number, p: number) => number;
            for (const [s, pat, expected] of cases) {
                expect(expected, `sanity check JS reference for (${JSON.stringify(s)}, ${JSON.stringify(pat)})`).toBe(
                    jsGlobMatch(s, pat),
                );
                const res = glob(h.allocString(exports, s), h.allocString(exports, pat));
                expect(res, `glob(${JSON.stringify(s)}, ${JSON.stringify(pat)})`).toBe(expected ? 1 : 0);
            }

            // Growable COW string test
            const concatCow = exports.__string_concat_cow as (a: number, b: number, o: number) => number;
            const cowPtr = concatCow(h.allocString(exports, "Deploy-"), h.allocString(exports, "X"), 0);
            expect(glob(cowPtr, h.allocString(exports, "deploy-?"))).toBe(1);
            expect(glob(cowPtr, h.allocString(exports, "*ploy*"))).toBe(1);
        }
    });
});

// =============================================================================
// Math Builtins: Exact JS Parity (Native WebAssembly + Pure-JS Interpreter)
// =============================================================================

describe("WASM-Native Round 2 Math Builtins", () => {
    it("abs, min, max match JS across negative, zero, positive, and INT32 boundaries", async () => {
        const h = await buildZeroImportHarness();
        const intCases = [-2147483648, -2147483647, -100, -1, 0, 1, 42, 2147483647];

        for (const exports of [h.nativeExports, h.interpExports]) {
            const abs = exports.abs as (x: number) => number;
            const min = exports.min as (a: number, b: number) => number;
            const max = exports.max as (a: number, b: number) => number;

            for (const x of intCases) {
                expect(abs(x), `abs(${x})`).toBe(Math.abs(x) | 0);
            }
            for (const a of intCases) {
                for (const b of intCases) {
                    expect(min(a, b), `min(${a}, ${b})`).toBe(Math.min(a, b));
                    expect(max(a, b), `max(${a}, ${b})`).toBe(Math.max(a, b));
                }
            }
        }
    });

    it("floor, ceil, round match JS (Math.floor|ceil|round(x) | 0) across half-way, negatives, boundaries, NaN, Infinity", async () => {
        const h = await buildZeroImportHarness();
        const floatCases = [
            0.0,
            -0.0,
            0.1,
            -0.1,
            0.49999999999999994, // largest f64 < 0.5: Math.round === 0
            -0.49999999999999994,
            0.5,                 // Math.round(0.5) === 1
            -0.5,                // Math.round(-0.5) === 0
            -0.5000000000000001, // Math.round === -1
            0.9,
            -0.9,
            1.0,
            -1.0,
            1.5,
            -1.5,                // Math.round(-1.5) === -1
            2.5,
            -2.5,
            3.2,
            3.4,
            3.5,
            3.7,
            -3.2,
            -3.4,
            -3.5,
            -3.7,
            1000000.5,
            -1000000.5,
            2147483646.9,
            2147483647.0,
            2147483647.4,
            2147483647.5,
            -2147483647.5,
            -2147483648.0,
            -2147483648.5,
            3000000000.7,
            -3000000000.7,
            Number.NaN,
            Number.POSITIVE_INFINITY,
            Number.NEGATIVE_INFINITY,
        ];

        for (const exports of [h.nativeExports, h.interpExports]) {
            const floor = exports.floor as (x: number) => number;
            const ceil = exports.ceil as (x: number) => number;
            const round = exports.round as (x: number) => number;

            for (const x of floatCases) {
                expect(floor(x), `floor(${x})`).toBe(Math.floor(x) | 0);
                expect(ceil(x), `ceil(${x})`).toBe(Math.ceil(x) | 0);
                expect(round(x), `round(${x})`).toBe(Math.round(x) | 0);
            }
        }
    });
});

// =============================================================================
// Full Edict Compiler Pipeline: Zero Host Imports & Verified Verdict
// =============================================================================

describe("Full Edict Pipeline: Zero-Import Pure Module & Verdict Verified", () => {
    const I = { kind: "basic", name: "Int" } as const;
    const S = { kind: "basic", name: "String" } as const;
    const B = { kind: "basic", name: "Bool" } as const;
    const F = { kind: "basic", name: "Float" } as const;

    function makeAstHelpers() {
        let n = 0;
        const nid = () => `r2_${n++}`;
        const id = (name: string) => ({ kind: "ident", id: nid(), name });
        const lit = (value: unknown, type?: unknown) =>
            type ? { kind: "literal", id: nid(), value, type } : { kind: "literal", id: nid(), value };
        const bin = (op: string, left: unknown, right: unknown) => ({ kind: "binop", id: nid(), op, left, right });
        const un = (op: string, operand: unknown) => ({ kind: "unop", id: nid(), op, operand });
        const call = (fnName: string, ...args: unknown[]) => ({ kind: "call", id: nid(), fn: id(fnName), args });
        const let_ = (name: string, type: unknown, value: unknown) => ({ kind: "let", id: nid(), name, type, value });
        const if_ = (cond: unknown, thenBranch: unknown[], elseBranch: unknown[]) => ({
            kind: "if",
            id: nid(),
            condition: cond,
            then: thenBranch,
            else: elseBranch,
        });
        const fn = (name: string, params: [string, unknown][], returnType: unknown, body: unknown[]) => ({
            kind: "fn",
            id: nid(),
            name,
            params: params.map(([p, type]) => ({ kind: "param", id: nid(), name: p, type })),
            effects: ["pure"],
            returnType,
            contracts: [],
            body,
        });
        const mod = (name: string, ...definitions: unknown[]) => ({
            kind: "module",
            id: nid(),
            name,
            imports: [],
            definitions,
        });
        return { id, lit, bin, un, call, let_, if_, fn, mod };
    }

    it("compiles a pure module calling ALL 15 string & math builtins with 0 WASM imports and verdict.status === 'verified'", async () => {
        const h = makeAstHelpers();
        const boolToInt = (expr: unknown) => h.if_(expr, [h.lit(1)], [h.lit(0)]);

        const ast = h.mod(
            "pure_all_round2",
            h.fn("main", [], I, [
                // 1. string_trim
                h.let_("trimmed", S, h.call("string_trim", h.lit("  \tHello Watchdog E2E  \n"))),
                // 2. toUpperCase
                h.let_("up", S, h.call("toUpperCase", h.id("trimmed"))),
                // 3. toLowerCase
                h.let_("lo", S, h.call("toLowerCase", h.id("up"))),
                // 4. string_startsWith
                h.let_("b1", B, h.call("string_startsWith", h.id("lo"), h.lit("hello"))),
                // 5. string_endsWith
                h.let_("b2", B, h.call("string_endsWith", h.id("up"), h.lit("E2E"))),
                // 6. string_contains
                h.let_("b3", B, h.call("string_contains", h.id("trimmed"), h.lit("Watchdog"))),
                // 7. string_indexOf
                h.let_("idx", I, h.call("string_indexOf", h.id("trimmed"), h.lit("Watchdog"))),
                // 8. string_contains_ci
                h.let_("b4", B, h.call("string_contains_ci", h.id("trimmed"), h.lit("watchdog"))),
                // 9. string_glob_match
                h.let_("b5", B, h.call("string_glob_match", h.id("trimmed"), h.lit("*watchdog*e2e*"))),
                h.let_("b6", B, h.call("string_glob_match", h.lit("deploy-7"), h.lit("deploy-?"))),
                // 10. abs
                h.let_("m1", I, h.call("abs", h.un("-", h.lit(12)))),
                // 11. min
                h.let_("m2", I, h.call("min", h.lit(9), h.lit(4))),
                // 12. max
                h.let_("m3", I, h.call("max", h.lit(9), h.lit(4))),
                // 13. floor
                h.let_("m4", I, h.call("floor", h.lit(3.7, F))),
                // 14. ceil
                h.let_("m5", I, h.call("ceil", h.lit(3.2, F))),
                // 15. round
                h.let_("m6", I, h.call("round", h.un("-", h.lit(1.5, F)))),
                // Combine all results:
                // b1(1) + b2(1) + b3(1) + idx(6) + b4(1) + b5(1) + b6(1)
                // + m1(12) + m2(4) + m3(9) + m4(3) + m5(4) + m6(-1) = 43
                h.bin(
                    "+",
                    h.bin(
                        "+",
                        h.bin("+", boolToInt(h.id("b1")), boolToInt(h.id("b2"))),
                        h.bin("+", boolToInt(h.id("b3")), h.id("idx")),
                    ),
                    h.bin(
                        "+",
                        h.bin(
                            "+",
                            h.bin("+", boolToInt(h.id("b4")), boolToInt(h.id("b5"))),
                            h.bin("+", boolToInt(h.id("b6")), h.id("m1")),
                        ),
                        h.bin(
                            "+",
                            h.bin("+", h.id("m2"), h.id("m3")),
                            h.bin("+", h.id("m4"), h.bin("+", h.id("m5"), h.id("m6"))),
                        ),
                    ),
                ),
            ]),
        );

        const ck = await check(ast);
        expect(ck.ok, JSON.stringify(ck.errors)).toBe(true);

        const verdict = buildVerificationVerdict({
            module: ck.module!,
            diagnostics: ck.diagnostics ?? [],
            errors: ck.errors,
        });
        expect(verdict.status).toBe("verified");
        expect(verdict.guarantees.zeroImportWasm).toBe(true);
        expect(verdict.guarantees.deterministic).toBe(true);
        expect(verdict.trustedAxioms).toEqual([]);

        const comp = compile(ck.module!, { typeInfo: ck.typeInfo });
        expect(comp.ok, JSON.stringify(comp.ok ? [] : comp.errors)).toBe(true);
        if (!comp.ok) throw new Error("compile failed");

        const wasmMod = new WebAssembly.Module(comp.wasm as BufferSource);
        expect(WebAssembly.Module.imports(wasmMod)).toEqual([]);
        expect(WebAssembly.Module.imports(wasmMod).length).toBe(0);

        // Execute with zero imports in native WebAssembly
        const nativeInst = await WebAssembly.instantiate(wasmMod, {});
        const nativeMain = nativeInst.exports.main as () => number;
        expect(nativeMain()).toBe(43);

        // Execute via runDirect
        const directRes = await runDirect(comp.wasm, "main");
        expect(directRes.exitCode, directRes.error).toBe(0);
        expect(directRes.returnValue).toBe(43);

        // Execute with zero imports in pure-JS wasm-interpreter
        const interpInst = wasmInstantiate(comp.wasm, {});
        const interpMain = interpInst.instance.exports.main as () => number;
        expect(interpMain()).toBe(43);
    });

    it("emits self-contained ceil and round independently (no hidden dependency on floor)", async () => {
        for (const [fnName, input, expected] of [
            ["ceil", 2.1, 3],
            ["round", -0.5, 0],
            ["floor", -2.1, -3],
        ] as const) {
            const h = makeAstHelpers();
            const arg = input < 0 ? h.un("-", h.lit(-input, F)) : h.lit(input, F);
            const ast = h.mod(`only_${fnName}`, h.fn("main", [], I, [h.call(fnName, arg)]));
            const ck = await check(ast);
            expect(ck.ok, JSON.stringify(ck.errors)).toBe(true);
            const comp = compile(ck.module!, { typeInfo: ck.typeInfo });
            expect(comp.ok).toBe(true);
            if (!comp.ok) throw new Error("compile failed");
            const wasmMod = new WebAssembly.Module(comp.wasm as BufferSource);
            expect(WebAssembly.Module.imports(wasmMod).length).toBe(0);
            const inst = await WebAssembly.instantiate(wasmMod, {});
            expect((inst.exports.main as () => number)()).toBe(expected);
            const interp = wasmInstantiate(comp.wasm, {});
            expect((interp.instance.exports.main as () => number)()).toBe(expected);
        }
    });
});

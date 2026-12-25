// =============================================================================
// Round 6 Pure-WASM PikeVM/Thompson NFA Regex Builtins - Parity & Security Suite
// =============================================================================
// Verifies:
//   1. Zero WASM imports (WebAssembly.Module.imports(mod).length === 0) for all
//      4 regex builtins (regexTest, regexMatch, regexCaptures, regexReplace) both
//      in isolation and compiled through the full Edict pipeline.
//   2. Stage 2 bytecode-extraction invariant: every generator emits one
//      self-contained WASM function calling only `__alloc`.
//   3. Native WebAssembly AND pure-JS wasm-interpreter parity across syntax,
//      captures, replacement tokens, inline flags, UTF-8, and invalid patterns.
//   4. Linear-time O(n * m) ReDoS immunity on pathological backtracking inputs.

import { describe, it, expect, beforeAll } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import * as binaryen from "../../src/codegen/wasm-encoder.js";
import { ARRAY_MAGIC } from "../../src/codegen/wasm-runtime-builtins.js";
import {
    WASM_NATIVE_REGEX_GENERATORS,
    generateRegexTest,
    generateRegexMatch,
    generateRegexCaptures,
    generateRegexReplace,
} from "../../src/codegen/wasm-regex-builtins.js";
import { wasmInstantiate } from "../../src/codegen/wasm-interpreter.js";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import { runDirect } from "../../src/codegen/runner.js";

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

interface RegexHarness {
    wasmBytes: Uint8Array;
    wasmModule: WebAssembly.Module;
    nativeExports: Record<string, unknown>;
    interpExports: Record<string, unknown>;
    testBoth: (pattern: string, input: string) => { native: boolean; interp: boolean };
    matchBoth: (pattern: string, input: string) => { native: string; interp: string };
    capturesBoth: (pattern: string, input: string) => {
        native: string[];
        interp: string[];
        nativeHeader: { magic: number; cap: number; len: number };
        interpHeader: { magic: number; cap: number; len: number };
    };
    replaceBoth: (input: string, pattern: string, replacement: string) => { native: string; interp: string };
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

async function buildRegexHarness(): Promise<RegexHarness> {
    const mod = new binaryen.Module();
    mod.setMemory(4, 256, "memory", []);
    mod.addGlobal("__heap_start", binaryen.i32, false, mod.i32.const(16));
    mod.addGlobal("__heap_ptr", binaryen.i32, true, mod.i32.const(16));

    emitAllocHelper(mod);
    mod.addFunctionExport("__alloc", "__alloc");

    for (const [name, gen] of WASM_NATIVE_REGEX_GENERATORS.entries()) {
        gen(mod);
        mod.addFunctionExport(name, name);
    }

    const wasmBytes = mod.emitBinary();
    const wasmModule = new WebAssembly.Module(wasmBytes as BufferSource);
    const nativeInst = await WebAssembly.instantiate(wasmModule, {});
    const interpInst = wasmInstantiate(wasmBytes, {}, { maxSteps: 50_000_000 });
    const nativeExports = nativeInst.exports as Record<string, unknown>;
    const interpExports = interpInst.instance.exports;

    const testBoth = (pattern: string, input: string) => {
        const fnN = nativeExports.regexTest as (p: number, s: number) => number;
        const fnI = interpExports.regexTest as (p: number, s: number) => number;
        const native = fnN(allocString(nativeExports, pattern), allocString(nativeExports, input)) !== 0;
        const interp = fnI(allocString(interpExports, pattern), allocString(interpExports, input)) !== 0;
        return { native, interp };
    };

    const matchBoth = (pattern: string, input: string) => {
        const fnN = nativeExports.regexMatch as (p: number, s: number) => number;
        const fnI = interpExports.regexMatch as (p: number, s: number) => number;
        const native = readString(nativeExports, fnN(allocString(nativeExports, pattern), allocString(nativeExports, input)));
        const interp = readString(interpExports, fnI(allocString(interpExports, pattern), allocString(interpExports, input)));
        return { native, interp };
    };

    const capturesBoth = (pattern: string, input: string) => {
        const fnN = nativeExports.regexCaptures as (p: number, s: number) => number;
        const fnI = interpExports.regexCaptures as (p: number, s: number) => number;
        const resN = readGrowableStringArray(nativeExports, fnN(allocString(nativeExports, pattern), allocString(nativeExports, input)));
        const resI = readGrowableStringArray(interpExports, fnI(allocString(interpExports, pattern), allocString(interpExports, input)));
        return {
            native: resN.items,
            interp: resI.items,
            nativeHeader: { magic: resN.magic, cap: resN.cap, len: resN.len },
            interpHeader: { magic: resI.magic, cap: resI.cap, len: resI.len },
        };
    };

    const replaceBoth = (input: string, pattern: string, replacement: string) => {
        const fnN = nativeExports.regexReplace as (s: number, p: number, r: number) => number;
        const fnI = interpExports.regexReplace as (s: number, p: number, r: number) => number;
        const native = readString(
            nativeExports,
            fnN(allocString(nativeExports, input), allocString(nativeExports, pattern), allocString(nativeExports, replacement)),
        );
        const interp = readString(
            interpExports,
            fnI(allocString(interpExports, input), allocString(interpExports, pattern), allocString(interpExports, replacement)),
        );
        return { native, interp };
    };

    return {
        wasmBytes,
        wasmModule,
        nativeExports,
        interpExports,
        testBoth,
        matchBoth,
        capturesBoth,
        replaceBoth,
    };
}

let H: RegexHarness;

beforeAll(async () => {
    H = await buildRegexHarness();
});

// =============================================================================
// 1. Zero Imports & Stage 2 Self-Contained Extraction Invariants
// =============================================================================

describe("Zero-import and Stage 2 single-function extraction invariants", () => {
    it("exports all 7 generators in WASM_NATIVE_REGEX_GENERATORS map", () => {
        expect(WASM_NATIVE_REGEX_GENERATORS.size).toBe(7);
        expect(WASM_NATIVE_REGEX_GENERATORS.get("regexTest")).toBe(generateRegexTest);
        expect(WASM_NATIVE_REGEX_GENERATORS.get("regexMatch")).toBe(generateRegexMatch);
        expect(WASM_NATIVE_REGEX_GENERATORS.get("regexCaptures")).toBe(generateRegexCaptures);
        expect(WASM_NATIVE_REGEX_GENERATORS.get("regexReplace")).toBe(generateRegexReplace);
    });

    it("combined regex WASM module has zero imports", () => {
        expect(WebAssembly.Module.imports(H.wasmModule)).toEqual([]);
    });

    it("each generator compiles standalone with ONLY __alloc and zero imports", async () => {
        for (const [name, gen] of WASM_NATIVE_REGEX_GENERATORS.entries()) {
            const mod = new binaryen.Module();
            mod.setMemory(2, 64, "memory", []);
            mod.addGlobal("__heap_start", binaryen.i32, false, mod.i32.const(16));
            mod.addGlobal("__heap_ptr", binaryen.i32, true, mod.i32.const(16));
            emitAllocHelper(mod);
            gen(mod);
            mod.addFunctionExport(name, name);
            const bytes = mod.emitBinary();
            const compiled = new WebAssembly.Module(bytes as BufferSource);
            expect(WebAssembly.Module.imports(compiled)).toEqual([]);
            const inst = await WebAssembly.instantiate(compiled, {});
            expect(typeof inst.exports[name]).toBe("function");
        }
    });

    it("full Edict program using all 4 pure regex builtins compiles with zero WASM imports", async () => {
        const ast = {
            kind: "module",
            id: "mod-re-001",
            name: "pure_regex",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    id: "fn-main-001",
                    name: "main",
                    params: [],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        {
                            kind: "let",
                            id: "let-1",
                            name: "ok",
                            type: { kind: "basic", name: "Bool" },
                            value: {
                                kind: "call",
                                id: "call-1",
                                fn: { kind: "ident", id: "id-1", name: "regexTest" },
                                args: [
                                    { kind: "literal", id: "lit-1", value: "^[a-z]+\\d+$" },
                                    { kind: "literal", id: "lit-2", value: "abc42" },
                                ],
                            },
                        },
                        {
                            kind: "let",
                            id: "let-2",
                            name: "m",
                            type: { kind: "basic", name: "String" },
                            value: {
                                kind: "call",
                                id: "call-2",
                                fn: { kind: "ident", id: "id-2", name: "regexMatch" },
                                args: [
                                    { kind: "literal", id: "lit-3", value: "\\d+" },
                                    { kind: "literal", id: "lit-4", value: "abc42def" },
                                ],
                            },
                        },
                        {
                            kind: "let",
                            id: "let-3",
                            name: "caps",
                            type: { kind: "array", element: { kind: "basic", name: "String" } },
                            value: {
                                kind: "call",
                                id: "call-3",
                                fn: { kind: "ident", id: "id-3", name: "regexCaptures" },
                                args: [
                                    { kind: "literal", id: "lit-5", value: "([a-z]+)(\\d+)" },
                                    { kind: "literal", id: "lit-6", value: "abc42" },
                                ],
                            },
                        },
                        {
                            kind: "let",
                            id: "let-4",
                            name: "rep",
                            type: { kind: "basic", name: "String" },
                            value: {
                                kind: "call",
                                id: "call-4",
                                fn: { kind: "ident", id: "id-4", name: "regexReplace" },
                                args: [
                                    { kind: "literal", id: "lit-7", value: "abc42" },
                                    { kind: "literal", id: "lit-8", value: "([a-z]+)(\\d+)" },
                                    { kind: "literal", id: "lit-9", value: "$2-$1" },
                                ],
                            },
                        },
                        {
                            kind: "binop",
                            id: "bin-1",
                            op: "+",
                            left: {
                                kind: "binop",
                                id: "bin-2",
                                op: "+",
                                left: {
                                    kind: "if",
                                    id: "if-1",
                                    condition: { kind: "ident", id: "id-ok", name: "ok" },
                                    then: [{ kind: "literal", id: "lit-10", value: 100 }],
                                    else: [{ kind: "literal", id: "lit-11", value: 0 }],
                                },
                                right: {
                                    kind: "call",
                                    id: "call-len-m",
                                    fn: { kind: "ident", id: "id-len-m", name: "string_length" },
                                    args: [{ kind: "ident", id: "id-m", name: "m" }],
                                },
                            },
                            right: {
                                kind: "binop",
                                id: "bin-3",
                                op: "+",
                                left: {
                                    kind: "call",
                                    id: "call-len-c",
                                    fn: { kind: "ident", id: "id-len-c", name: "array_length" },
                                    args: [{ kind: "ident", id: "id-caps", name: "caps" }],
                                },
                                right: {
                                    kind: "call",
                                    id: "call-len-r",
                                    fn: { kind: "ident", id: "id-len-r", name: "string_length" },
                                    args: [{ kind: "ident", id: "id-rep", name: "rep" }],
                                },
                            },
                        },
                    ],
                },
            ],
        };

        const checkRes = await check(ast);
        expect(checkRes.ok).toBe(true);
        const compRes = compile(checkRes.module!);
        expect(compRes.ok).toBe(true);
        if (!compRes.ok) throw new Error(compRes.errors.join(", "));

        // Verify ZERO WASM imports!
        const wasmMod = new WebAssembly.Module(compRes.wasm as BufferSource);
        expect(WebAssembly.Module.imports(wasmMod)).toEqual([]);

        // Run both native and interpreter
        const nativeRes = await runDirect(compRes.wasm);
        // 100 (ok) + 2 ("42") + 3 (["abc42", "abc", "42"]) + 6 ("42-abc") = 111
        expect(nativeRes.returnValue).toBe(111);

        const interpInst = wasmInstantiate(compRes.wasm, {}, { maxSteps: 50_000_000 });
        const mainFn = interpInst.instance.exports.main as () => number;
        expect(mainFn()).toBe(111);
    });

    it("regexCaptures integrates with Edict array_get and string builtins end-to-end", async () => {
        const ast = {
            kind: "module",
            id: "mod-re-002",
            name: "caps_e2e",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    id: "fn-main-001",
                    name: "main",
                    params: [],
                    effects: ["io"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        {
                            kind: "let",
                            id: "let-caps",
                            name: "caps",
                            type: { kind: "array", element: { kind: "basic", name: "String" } },
                            value: {
                                kind: "call",
                                id: "call-caps",
                                fn: { kind: "ident", id: "id-caps", name: "regexCaptures" },
                                args: [
                                    { kind: "literal", id: "lit-p", value: "(?m)^##\\s+(.+)$" },
                                    { kind: "literal", id: "lit-s", value: "# Top\n## Alpha Beta\nbody" },
                                ],
                            },
                        },
                        {
                            kind: "call",
                            id: "call-p1",
                            fn: { kind: "ident", id: "id-p1", name: "print" },
                            args: [
                                {
                                    kind: "call",
                                    id: "call-g1",
                                    fn: { kind: "ident", id: "id-g1", name: "array_get" },
                                    args: [
                                        { kind: "ident", id: "id-c1", name: "caps" },
                                        { kind: "literal", id: "lit-idx1", value: 1 },
                                    ],
                                },
                            ],
                        },
                        {
                            kind: "call",
                            id: "call-len",
                            fn: { kind: "ident", id: "id-len", name: "array_length" },
                            args: [{ kind: "ident", id: "id-c2", name: "caps" }],
                        },
                    ],
                },
            ],
        };

        const checkRes = await check(ast);
        expect(checkRes.ok).toBe(true);
        const compRes = compile(checkRes.module!);
        expect(compRes.ok).toBe(true);
        if (!compRes.ok) throw new Error(compRes.errors.join(", "));
        const res = await runDirect(compRes.wasm);
        expect(res.output).toBe("Alpha Beta");
        expect(res.returnValue).toBe(2);
    });

    it("examples/regex.edict.json compiles and runs cleanly", async () => {
        const examplePath = resolve(process.cwd(), "examples/regex.edict.json");
        const ast = JSON.parse(readFileSync(examplePath, "utf8"));
        const checkRes = await check(ast);
        expect(checkRes.ok).toBe(true);
        const compRes = compile(checkRes.module!);
        expect(compRes.ok).toBe(true);
        if (!compRes.ok) throw new Error(compRes.errors.join(", "));
        const res = await runDirect(compRes.wasm);
        expect(res.returnValue).toBe(0);
        expect(res.output).toBe("Valid emailSSN: ***-**-****");
    });
});

// =============================================================================
// 2. regexTest & regexMatch Parity (Native WASM === Pure-JS Interpreter)
// =============================================================================

describe("regexTest & regexMatch syntax and semantics parity", () => {
    it("literals, escapes, and hex escapes", () => {
        const cases: [string, string, boolean, string][] = [
            ["hello", "say hello world", true, "hello"],
            ["hello", "say hi world", false, ""],
            ["a\\.b\\+c\\*d\\?e\\(f\\)\\[g\\]\\{h\\}\\|i\\^j\\$k\\-l\\\\m\\/n", "a.b+c*d?e(f)[g]{h}|i^j$k-l\\m/n", true, "a.b+c*d?e(f)[g]{h}|i^j$k-l\\m/n"],
            ["a\\tb\\nc\\rd\\fe\\vf", "a\tb\nc\rd\fe\vf", true, "a\tb\nc\rd\fe\vf"],
            ["\\x41\\x42\\x63", "zzABczz", true, "ABc"],
            ["a\\0b", "a\0b", true, "a\0b"],
            ["", "abc", true, ""],
            ["", "", true, ""],
        ];
        for (const [pat, input, expectedTest, expectedMatch] of cases) {
            const t = H.testBoth(pat, input);
            expect(t.native, `test(${pat}, ${input})`).toBe(expectedTest);
            expect(t.interp, `interp test(${pat}, ${input})`).toBe(expectedTest);
            const m = H.matchBoth(pat, input);
            expect(m.native, `match(${pat}, ${input})`).toBe(expectedMatch);
            expect(m.interp, `interp match(${pat}, ${input})`).toBe(expectedMatch);
        }
    });

    it("shorthand classes \\d \\D \\w \\W \\s \\S", () => {
        const cases: [string, string, string][] = [
            ["\\d+", "abc12345def", "12345"],
            ["\\D+", "123abc!456", "abc!"],
            ["\\w+", "---hello_42---", "hello_42"],
            ["\\W+", "abc !@# def", " !@# "],
            ["\\s+", "foo \t\r\n\f\v bar", " \t\r\n\f\v "],
            ["\\S+", "   token123   ", "token123"],
        ];
        for (const [pat, input, expected] of cases) {
            const m = H.matchBoth(pat, input);
            expect(m.native).toBe(expected);
            expect(m.interp).toBe(expected);
        }
    });

    it("character classes [...], negated [^...], ranges, literal - and ], escapes inside [...]", () => {
        const cases: [string, string, boolean, string][] = [
            ["[a-z]+", "123hello456", true, "hello"],
            ["[^0-9]+", "123abc456", true, "abc"],
            ["[-a]+", "x--aa-y", true, "--aa-"],
            ["[a-]+", "xaa--a-y", true, "aa--a-"],
            ["[]a]+", "x]a]ay", true, "]a]a"],
            ["[^]a]+", "]abcz", true, "bcz"],
            ["[\\d\\s]+", "xx 12\t34 yy", true, " 12\t34 "],
            ["[\\w\\-]+", "foo-bar_1!", true, "foo-bar_1"],
            ["[\\]\\\\]+", "a]\\]b", true, "]\\]"],
            ["[\\n\\t]+", "a\n\t\nb", true, "\n\t\n"],
            ["[\\x41-\\x43]+", "zABCz", true, "ABC"],
            ["[\\s\\S]+", "a\nb\nc", true, "a\nb\nc"],
        ];
        for (const [pat, input, expT, expM] of cases) {
            const t = H.testBoth(pat, input);
            expect(t.native, `test(${pat})`).toBe(expT);
            expect(t.interp, `interp test(${pat})`).toBe(expT);
            const m = H.matchBoth(pat, input);
            expect(m.native, `match(${pat})`).toBe(expM);
            expect(m.interp, `interp match(${pat})`).toBe(expM);
        }
    });

    it("greedy vs lazy quantifiers (*, +, ?, *?, +?, ??, {n}, {n,}, {n,m}, {n,m}?)", () => {
        const cases: [string, string, string][] = [
            ["<.*>", "<b>hi</b><i>yo</i>", "<b>hi</b><i>yo</i>"],
            ["<.*?>", "<b>hi</b><i>yo</i>", "<b>"],
            ["a+", "baaaac", "aaaa"],
            ["a+?", "baaaac", "a"],
            ["a?", "aaa", "a"],
            ["a??", "aaa", ""],
            ["a{3}", "baaaac", "aaa"],
            ["a{3}", "baac", ""],
            ["a{2,}", "baaaac", "aaaa"],
            ["a{2,}?", "baaaac", "aa"],
            ["a{2,4}", "baaaaaac", "aaaa"],
            ["a{2,4}?", "baaaaaac", "aa"],
            ["a{0,2}", "aaa", "aa"],
            ["a{0,2}?", "aaa", ""],
            ["a{0}b", "b", "b"],
            ["(ab){2,3}", "xabababy", "ababab"],
            ["(ab){2,3}?", "xabababy", "abab"],
        ];
        for (const [pat, input, expected] of cases) {
            const m = H.matchBoth(pat, input);
            expect(m.native, `match(${pat}, ${input})`).toBe(expected);
            expect(m.interp, `interp match(${pat}, ${input})`).toBe(expected);
        }
    });

    it("anchors ^, $, word boundaries \\b, \\B, and alternation including empty alternatives", () => {
        const cases: [string, string, boolean, string][] = [
            ["^hello", "hello world", true, "hello"],
            ["^hello", "say hello", false, ""],
            ["world$", "hello world", true, "world"],
            ["world$", "world peace", false, ""],
            ["\\bcat\\b", "the cat sat", true, "cat"],
            ["\\bcat\\b", "concatenate", false, ""],
            ["\\Bcat\\B", "concatenate", true, "cat"],
            ["\\Bcat\\B", "the cat sat", false, ""],
            ["\\b", "", false, ""],
            ["\\B", "", true, ""],
            ["cat|dog|bird", "I have a dog and cat", true, "dog"],
            ["a|ab", "ab", true, "a"], // leftmost-first priority
            ["(a|ab)c", "abc", true, "abc"],
            ["a|", "bbb", true, ""],
            ["|b", "bbb", true, ""],
            ["(?:|foo)bar", "foobar", true, "foobar"],
            ["(?:|foo)bar", "bar", true, "bar"],
        ];
        for (const [pat, input, expT, expM] of cases) {
            const t = H.testBoth(pat, input);
            expect(t.native, `test(${pat}, ${input})`).toBe(expT);
            expect(t.interp).toBe(expT);
            const m = H.matchBoth(pat, input);
            expect(m.native, `match(${pat}, ${input})`).toBe(expM);
            expect(m.interp).toBe(expM);
        }
    });

    it("inline mode flags (?i), (?m), (?s), (?ims), and scoped (?i:...)", () => {
        const cases: [string, string, boolean, string][] = [
            ["(?i)hello", "HeLLo WoRLd", true, "HeLLo"],
            ["(?i)[a-f]+", "zzDeFaBc12", true, "DeFaBc"],
            ["(?i)[^a]+", "aAbBc", true, "bBc"],
            ["(?i:foo)bar", "FOObar", true, "FOObar"],
            ["(?i:foo)bar", "FOOBAR", false, ""],
            ["(?i)foo(?-i)bar", "FOObar", true, "FOObar"],
            ["(?i)foo(?-i)bar", "FOOBAR", false, ""],
            ["^two$", "one\ntwo\nthree", false, ""],
            ["(?m)^two$", "one\ntwo\nthree", true, "two"],
            ["a.b", "a\nb", false, ""],
            ["(?s)a.b", "a\nb", true, "a\nb"],
            ["(?ims)^hello.+world$", "x\nHeLLo\nBIG\nWoRLd\ny", true, "HeLLo\nBIG\nWoRLd"],
        ];
        for (const [pat, input, expT, expM] of cases) {
            const t = H.testBoth(pat, input);
            expect(t.native, `test(${pat})`).toBe(expT);
            expect(t.interp).toBe(expT);
            const m = H.matchBoth(pat, input);
            expect(m.native, `match(${pat})`).toBe(expM);
            expect(m.interp).toBe(expM);
        }
    });

    it("UTF-8 multi-byte literals, dot, and negated classes never split codepoints", () => {
        const cases: [string, string, string][] = [
            ["café", "a café au lait", "café"],
            ["é+", "aéééb", "ééé"],
            ["🚀.", "hi 🚀🌟!", "🚀🌟"],
            ["日本語", "hello 日本語 world", "日本語"],
            ["[^a-z]+", "abcé€🚀def", "é€🚀"],
            ["[α-ω]+", "123αβγ456", "αβγ"],
        ];
        for (const [pat, input, expected] of cases) {
            const m = H.matchBoth(pat, input);
            expect(m.native).toBe(expected);
            expect(m.interp).toBe(expected);
        }
    });
});

// =============================================================================
// 3. regexCaptures Parity & Growable Array Layout
// =============================================================================

describe("regexCaptures parity and growable array layout", () => {
    it("extracts full match + capture groups with valid ARRAY_MAGIC header", () => {
        const r = H.capturesBoth("(\\d{4})-(\\d{2})-(\\d{2})", "date: 2026-12-25!");
        expect(r.native).toEqual(["2026-12-25", "2026", "12", "25"]);
        expect(r.interp).toEqual(r.native);
        expect(r.nativeHeader.magic).toBe(ARRAY_MAGIC);
        expect(r.nativeHeader.len).toBe(4);
        expect(r.nativeHeader.cap).toBeGreaterThanOrEqual(4);
        expect(r.interpHeader).toEqual(r.nativeHeader);
    });

    it("handles nested groups, non-capturing groups, and unmatched optional groups as empty string", () => {
        const cases: [string, string, string[]][] = [
            ["((a)(b))", "zzabzz", ["ab", "ab", "a", "b"]],
            ["(?:https?)://([^/]+)(/.*)?", "https://example.com", ["https://example.com", "example.com", ""]],
            ["(?:https?)://([^/]+)(/.*)?", "http://example.com/a/b", ["http://example.com/a/b", "example.com", "/a/b"]],
            ["(cat)|(dog)", "my dog", ["dog", "", "dog"]],
            ["(a|ab)c", "abc", ["abc", "ab"]],
            ["(?m)^##\\s+(.+)$", "# Title\n## First Heading\nbody\n## Second Heading", ["## First Heading", "First Heading"]],
            ["(é)(🚀)", "xé🚀y", ["é🚀", "é", "🚀"]],
            ["\\d+", "no digits", []],
            ["[invalid", "anything", []],
        ];
        for (const [pat, input, expected] of cases) {
            const r = H.capturesBoth(pat, input);
            expect(r.native, `captures(${pat}, ${input})`).toEqual(expected);
            expect(r.interp, `interp captures(${pat}, ${input})`).toEqual(expected);
            expect(r.nativeHeader.magic).toBe(ARRAY_MAGIC);
            expect(r.nativeHeader.len).toBe(expected.length);
        }
    });

    it("supports 10+ capture groups cleanly", () => {
        const pat = "(a)(b)(c)(d)(e)(f)(g)(h)(i)(j)(k)";
        const r = H.capturesBoth(pat, "abcdefghijk");
        expect(r.native).toEqual(["abcdefghijk", "a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k"]);
        expect(r.interp).toEqual(r.native);
    });
});

// =============================================================================
// 4. regexReplace Parity (Global Replace, Tokens, Empty Matches, Multiline)
// =============================================================================

describe("regexReplace global replacement and token parity", () => {
    it("supports $&, $$, $`, $', $1..$9, $10..$11, and ${1} tokens", () => {
        const cases: [string, string, string, string][] = [
            ["John Smith", "(\\w+) (\\w+)", "$2, $1", "Smith, John"],
            ["a1b2c3", "\\d", "[$&]", "a[1]b[2]c[3]"],
            ["price: 50", "\\d+", "$$$&", "price: $50"],
            ["ab-cd", "-", "($`|$')", "ab(ab|cd)cd"],
            ["a1 b2", "([a-z])(\\d)", "${2}${1}", "1a 2b"],
            ["abcdefghijk", "(a)(b)(c)(d)(e)(f)(g)(h)(i)(j)(k)", "$11-$10-${1}-$99-$0-$01-${99}", "k-j-a-i9-$0-a-${99}"],
            ["foo", "(foo)", "$10", "foo0"], // $10 falls back to $1 + literal '0' when < 10 groups
            ["hello", "(a)|(h)", "[$1][$2]", "[][h]ello"],
            ["a1b2", "\\d", "", "ab"],
        ];
        for (const [input, pat, repl, expected] of cases) {
            const r = H.replaceBoth(input, pat, repl);
            expect(r.native, `replace(${input}, ${pat}, ${repl})`).toBe(expected);
            expect(r.interp, `interp replace(${input}, ${pat}, ${repl})`).toBe(expected);
        }
    });

    it("grows output buffer, NFA program buffer, and char-class range buffer dynamically", () => {
        // Output buffer growth: 20x50 = 1000 bytes from 20-byte input
        const expanded = H.replaceBoth("a".repeat(20), "a", "0123456789".repeat(5));
        expect(expanded.native).toBe("0123456789".repeat(100));
        expect(expanded.interp).toBe(expanded.native);

        // NFA program buffer growth (> 64 instructions): a{80} + large alternation
        const longQuant = H.matchBoth("a{80}", "b" + "a".repeat(85) + "c");
        expect(longQuant.native).toBe("a".repeat(80));
        expect(longQuant.interp).toBe(longQuant.native);

        const bigAlt = H.matchBoth("(aa|bb|cc|dd|ee|ff|gg|hh|ii|jj|kk|ll|mm|nn|oo|pp|qq|rr|ss|tt|uu|vv|ww|xx|yy|zz){3}", "11kkzzbb22");
        expect(bigAlt.native).toBe("kkzzbb");
        expect(bigAlt.interp).toBe("kkzzbb");

        // Character class range buffer growth (> 16 ranges)
        const manyRanges = "[a-bc-de-fg-hi-jk-lm-no-pq-rs-tu-vw-xy-z0-12-34-56-78-9]+";
        const clsRes = H.matchBoth(manyRanges, "!!!hello987world!!!");
        expect(clsRes.native).toBe("hello987world");
        expect(clsRes.interp).toBe("hello987world");
    });

    it("handles empty-matching loops without hanging", () => {
        for (const pat of ["(?:)*", "(?:)+", "(?:){3}", "(a*)*", "(|a)+", "()*", "(a?)*"]) {
            const m = H.matchBoth(pat, "aaa");
            expect(m.interp).toBe(m.native);
        }
        expect(H.matchBoth("(a?)*", "aaa").native).toBe("aaa");
        expect(H.matchBoth("(a?)*?", "aaa").native).toBe("");
    });

    it("matches JavaScript RegExp semantics across a differential test matrix", () => {
        const matrix: [string, string, string][] = [
            ["^([a-z0-9_.-]+)@([a-z0-9.-]+)\\.([a-z]{2,})$", "user.name+1@sub.domain.org", "$1@$2"],
            ["^([a-z0-9_.-]+)@([a-z0-9.-]+)\\.([a-z]{2,})$", "user.name@sub.domain.org", "$1 at $2 ($3)"],
            ["\\b(\\w+)\\s+(\\w+)\\b", "one two three four", "$2-$1"],
            ["([a-z]+)=([0-9]+)", "x=10, y=20, z=30", "$1:[$2]"],
            ["<([a-z]+)>(.*?)</([a-z]+)>", "<a>1</a><b>2</b>", "$1=$2/$3"],
            ["(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})", "host 192.168.1.42 ok", "$4.$3.$2.$1"],
            ["foo|foobar", "foobar", "X"],
            ["foobar|foo", "foobar", "X"],
            ["(a|b|c){2,3}", "zzabcbzz", "[$&:$1]"],
            ["[^,]+", "alpha,beta,gamma", "<$&>"],
        ];
        for (const [pat, input, repl] of matrix) {
            const jsTest = new RegExp(pat).test(input);
            const jsMatchObj = input.match(new RegExp(pat));
            const jsMatch = jsMatchObj ? jsMatchObj[0]! : "";
            const jsCaps = jsMatchObj ? Array.from(jsMatchObj, (g) => g ?? "") : [];
            const jsRepl = input.replace(new RegExp(pat, "g"), repl);

            const t = H.testBoth(pat, input);
            expect(t.native, `diff test ${pat}`).toBe(jsTest);
            expect(t.interp).toBe(jsTest);

            const m = H.matchBoth(pat, input);
            expect(m.native, `diff match ${pat}`).toBe(jsMatch);
            expect(m.interp).toBe(jsMatch);

            const c = H.capturesBoth(pat, input);
            expect(c.native, `diff caps ${pat}`).toEqual(jsCaps);
            expect(c.interp).toEqual(jsCaps);

            const r = H.replaceBoth(input, pat, repl);
            expect(r.native, `diff repl ${pat}`).toBe(jsRepl);
            expect(r.interp).toBe(jsRepl);
        }
    });

    it("advances cleanly on zero-length matches without infinite loops (including UTF-8)", () => {
        const cases: [string, string, string, string][] = [
            ["abc", "", "-", "-a-b-c-"],
            ["", "", "-", "-"],
            ["abc", "a*", "X", "XXbXcX"],
            ["aé🚀", "", "-", "-a-é-🚀-"],
            ["line1\nline2", "(?m)^", "> ", "> line1\n> line2"],
            ["foo bar", "\\b", "|", "|foo| |bar|"],
        ];
        for (const [input, pat, repl, expected] of cases) {
            const r = H.replaceBoth(input, pat, repl);
            expect(r.native, `replace(${input}, ${pat}, ${repl})`).toBe(expected);
            expect(r.interp, `interp replace(${input}, ${pat}, ${repl})`).toBe(expected);
        }
    });

    it("transforms multiline Markdown headings and list items", () => {
        const doc = "# Doc\n## Intro\n- item one\n- item two\n## Summary\nEnd";
        const h2 = H.replaceBoth(doc, "(?m)^##\\s+(.+)$", "<h2>$1</h2>");
        expect(h2.native).toBe("# Doc\n<h2>Intro</h2>\n- item one\n- item two\n<h2>Summary</h2>\nEnd");
        expect(h2.interp).toBe(h2.native);

        const list = H.replaceBoth(doc, "(?m)^-\\s+(.+)$", "<li>$1</li>");
        expect(list.native).toBe("# Doc\n## Intro\n<li>item one</li>\n<li>item two</li>\n## Summary\nEnd");
        expect(list.interp).toBe(list.native);
    });
});

// =============================================================================
// 5. ReDoS Immunity (Linear-Time Guarantee)
// =============================================================================

describe("ReDoS immunity (O(n * m) linear time)", () => {
    it("rejects pathological (a+)+b against 'a'.repeat(30) + 'c' in < 50ms", () => {
        const input = "a".repeat(30) + "c";
        const fnN = H.nativeExports.regexTest as (p: number, s: number) => number;
        const pPtr = allocString(H.nativeExports, "(a+)+b");
        const sPtr = allocString(H.nativeExports, input);
        const start = performance.now();
        const res = fnN(pPtr, sPtr);
        const elapsed = performance.now() - start;
        expect(res).toBe(0);
        expect(elapsed).toBeLessThan(50);

        // Also confirm pure-JS interpreter finishes cleanly without hitting step limit
        const both = H.testBoth("(a+)+b", input);
        expect(both.native).toBe(false);
        expect(both.interp).toBe(false);
    });

    it("matches classic Thompson NFA benchmark a?^25 a^25 against a^25 in < 50ms", () => {
        const n = 25;
        const pat = "a?".repeat(n) + "a".repeat(n);
        const input = "a".repeat(n);
        const fnN = H.nativeExports.regexTest as (p: number, s: number) => number;
        const pPtr = allocString(H.nativeExports, pat);
        const sPtr = allocString(H.nativeExports, input);
        const start = performance.now();
        const res = fnN(pPtr, sPtr);
        const elapsed = performance.now() - start;
        expect(res).toBe(1);
        expect(elapsed).toBeLessThan(50);
    });
});

// =============================================================================
// 6. Invalid Pattern Safe Failure (Zero Traps)
// =============================================================================

describe("Invalid patterns fail safely without trapping", () => {
    const invalidPatterns = [
        "[unclosed",
        "[^unclosed",
        "[]",
        "(unclosed",
        "unmatched)",
        "a)b",
        "*abc",
        "+abc",
        "?abc",
        "{2}abc",
        "a**",
        "a++",
        "a+*",
        "a{5,2}",
        "a{10000}",
        "abc\\",
        "\\x1",
        "\\xGG",
        "\\u123",
        "\\1",
        "[z-a]",
        "[a-\\d]",
        "(?z)abc",
        "(?)",
        "(?",
        "^*",
    ];

    it("returns false / '' / [] / unchanged input for every malformed pattern", () => {
        for (const pat of invalidPatterns) {
            const t = H.testBoth(pat, "abc");
            expect(t.native, `invalid test(${pat})`).toBe(false);
            expect(t.interp, `invalid interp test(${pat})`).toBe(false);

            const m = H.matchBoth(pat, "abc");
            expect(m.native, `invalid match(${pat})`).toBe("");
            expect(m.interp, `invalid interp match(${pat})`).toBe("");

            const c = H.capturesBoth(pat, "abc");
            expect(c.native, `invalid captures(${pat})`).toEqual([]);
            expect(c.interp, `invalid interp captures(${pat})`).toEqual([]);

            const r = H.replaceBoth("abc", pat, "X");
            expect(r.native, `invalid replace(${pat})`).toBe("abc");
            expect(r.interp, `invalid interp replace(${pat})`).toBe("abc");
        }
    });
});

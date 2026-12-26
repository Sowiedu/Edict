// =============================================================================
// Stage 2 Self-Contained Compiler Tests:
//   (a) Native Compact AST Expansion & Collision-Free Auto-ID Assignment
//   (b) Native Schema Version Migration (v1.0 -> v1.1, unsupported rejection)
//   (c) Native Pure-WASM Static Regex NFA Precompilation (Zero TS Bridge)
// =============================================================================
// Every test instantiates `dist/compiler.wasm` DIRECTLY via WebAssembly.Instance
// with ZERO `self-hosted-compiler.ts` wrapper, ZERO `expandCompact()`, ZERO
// `migrateToLatest()`, and ZERO `__staticNfas` injection.

import { describe, it, expect, beforeAll } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createHostImports } from "../../src/builtins/registry.js";
import type { EdictHostAdapter } from "../../src/codegen/host-adapter.js";
import type { RuntimeState } from "../../src/builtins/host-helpers.js";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import { compileWithSelfHosted } from "../../src/codegen/self-hosted-compiler.js";
import { runDirect } from "../../src/codegen/runner.js";
import {
    nfaBlobFeatureMask,
    precompileRegexNfaBytes,
    selectRegexExecTier,
} from "../../src/codegen/wasm-regex-builtins.js";
import type { EdictModule } from "../../src/ast/nodes.js";

const COMPILER_WASM_PATH = resolve(process.cwd(), "dist/compiler.wasm");

interface DirectCompileResult {
    ok: boolean;
    wasm?: Uint8Array;
    errorJson?: Record<string, unknown>;
    rawOutput: string;
}

/**
 * Invoke `dist/compiler.wasm` directly with raw JSON text - ZERO TypeScript
 * preprocessing (`expandCompact`, `migrateToLatest`, or `__staticNfas`).
 */
function compileDirectlyWithStage2(
    compilerMod: WebAssembly.Module,
    rawAstJson: string,
    exportName: "main" | "compile_checked" = "main",
): DirectCompileResult {
    const state: RuntimeState = {
        outputParts: [],
        instance: null,
        rawBytesOut: true,
    };
    const adapter = {
        readFile: () => ({ ok: true as const, data: rawAstJson }),
    } as unknown as EdictHostAdapter;
    const imports = createHostImports(state, adapter);
    const instance = new WebAssembly.Instance(compilerMod, imports);
    state.instance = instance;

    const entry = instance.exports[exportName] as () => number;
    const rc = entry();
    if (rc === 0 && state.outputBytes) {
        return { ok: true, wasm: state.outputBytes, rawOutput: "" };
    }
    const rawOutput = state.outputParts.join("");
    try {
        return {
            ok: false,
            errorJson: JSON.parse(rawOutput) as Record<string, unknown>,
            rawOutput,
        };
    } catch {
        return { ok: false, rawOutput };
    }
}

/** Check whether `haystack` contains the exact byte sequence `needle`. */
function containsSubarray(haystack: Uint8Array, needle: Uint8Array): boolean {
    if (needle.length === 0) return true;
    outer: for (let i = 0; i <= haystack.length - needle.length; i++) {
        for (let j = 0; j < needle.length; j++) {
            if (haystack[i + j] !== needle[j]) continue outer;
        }
        return true;
    }
    return false;
}

/** Parse WASM function count + code section size for binary verification. */
function inspectWasmBinary(wasm: Uint8Array): {
    importCount: number;
    definedFnCount: number;
    codeSectionSize: number;
} {
    const mod = new WebAssembly.Module(wasm);
    const importCount = WebAssembly.Module.imports(mod).length;

    let pos = 8;
    let definedFnCount = 0;
    let codeSectionSize = 0;
    const readU32 = (): number => {
        let res = 0;
        let shift = 0;
        while (pos < wasm.length) {
            const b = wasm[pos++]!;
            res |= (b & 0x7F) << shift;
            if ((b & 0x80) === 0) break;
            shift += 7;
        }
        return res >>> 0;
    };

    while (pos < wasm.length) {
        const secId = wasm[pos++]!;
        const secLen = readU32();
        const secEnd = pos + secLen;
        if (secId === 3) {
            definedFnCount = readU32();
        } else if (secId === 10) {
            codeSectionSize = secLen;
        }
        pos = secEnd;
    }

    return { importCount, definedFnCount, codeSectionSize };
}

describe("Stage 2 Native Compact Expansion, Schema Migration & Static Regex Precompilation", () => {
    let compilerMod: WebAssembly.Module;

    beforeAll(() => {
        const bytes = readFileSync(COMPILER_WASM_PATH);
        compilerMod = new WebAssembly.Module(bytes);
    });

    // =========================================================================
    // (a) Native Compact AST Expansion & Collision-Free Auto-ID Assignment
    // =========================================================================

    describe("Native Compact AST Expansion (zero TS expandCompact)", () => {
        it("compiles raw compact JSON ASTs (k, n, ps, t, ty, v, ds, fx, rt, missing IDs, bare children, synonyms) via both main and compile_checked", async () => {
            const rawCompactAst = {
                k: "mod",
                n: "compact_native_demo",
                // Intentionally omit `im` (imports) and `id`
                ds: [
                    // Kind synonym `struct` + bare field children + `t` and `ty` aliases
                    {
                        k: "struct",
                        n: "Pair",
                        fs: [
                            { n: "a", t: { k: "b", n: "Int" } },
                            { n: "b", ty: { k: "b", n: "Int" } },
                        ],
                    },
                    // Kind synonym `enumeration` + unit variant (omitted fields) + payload variant
                    {
                        k: "enumeration",
                        n: "Choice",
                        vs: [
                            { n: "Empty" },
                            { n: "Val", fs: [{ n: "x", t: { k: "b", n: "Int" } }] },
                        ],
                    },
                    // Compact `fn` with omitted `ct` (contracts), bare param, explicit `auto_0` ID to test collision avoidance
                    {
                        k: "function",
                        i: "auto_0",
                        n: "sumPair",
                        ps: [{ n: "p", ty: { k: "n", n: "Pair" } }],
                        fx: ["pure"],
                        // Intentionally omit `rt` (defaults to Int)
                        b: [
                            {
                                k: "bin",
                                op: "+",
                                l: { k: "acc", tg: { k: "id", n: "p" }, fd: "a" },
                                r: { k: "acc", tg: { k: "id", n: "p" }, fd: "b" },
                            },
                        ],
                    },
                    {
                        k: "fn",
                        n: "main",
                        // Intentionally omit `ps` (params) and `ct` (contracts)
                        fx: ["pure"],
                        rt: { k: "b", n: "Int" },
                        b: [
                            {
                                k: "let",
                                n: "p",
                                t: { k: "n", n: "Pair" },
                                v: {
                                    k: "rexp",
                                    n: "Pair",
                                    fs: [
                                        { n: "a", v: { k: "lit", v: 19 } },
                                        { n: "b", v: { k: "lit", v: 23 } },
                                    ],
                                },
                            },
                            {
                                k: "let",
                                n: "c",
                                ty: { k: "n", n: "Choice" },
                                v: {
                                    k: "ec",
                                    en: "Choice",
                                    vr: "Val",
                                    fs: [{ n: "x", v: { k: "c", fn: { k: "id", n: "sumPair" }, as: [{ k: "id", n: "p" }] } }],
                                },
                            },
                            {
                                k: "m",
                                tg: { k: "id", n: "c" },
                                am: [
                                    {
                                        pt: { k: "ct", n: "Val", fs: [{ k: "bd", n: "val" }] },
                                        b: [{ k: "id", n: "val" }],
                                    },
                                    // Bare catch-all arm (omitted `pt` -> defaults to wildcard)
                                    {
                                        b: [{ k: "lit", v: 0 }],
                                    },
                                ],
                            },
                        ],
                    },
                ],
            };

            const rawJson = JSON.stringify(rawCompactAst);
            for (const entry of ["main", "compile_checked"] as const) {
                const res = compileDirectlyWithStage2(compilerMod, rawJson, entry);
                expect(res.ok, `${entry} failed: ${res.rawOutput}`).toBe(true);
                expect(res.wasm).toBeDefined();
                await expect(WebAssembly.compile(res.wasm!)).resolves.toBeDefined();

                const run = await runDirect(res.wasm!, "main");
                expect(run.exitCode).toBe(0);
                expect(run.returnValue).toBe(42);
            }
        });

        it("compiles a raw multi-module compact JSON array directly in dist/compiler.wasm", async () => {
            const rawMultiCompact = [
                {
                    k: "mod",
                    n: "math_lib",
                    ds: [
                        {
                            k: "fn",
                            n: "triple",
                            ps: [{ n: "x", t: { k: "b", n: "Int" } }],
                            fx: ["pure"],
                            rt: { k: "b", n: "Int" },
                            b: [{ k: "bin", op: "*", l: { k: "id", n: "x" }, r: { k: "lit", v: 3 } }],
                        },
                    ],
                },
                {
                    k: "mod",
                    n: "app_mod",
                    ds: [
                        {
                            k: "fn",
                            n: "main",
                            fx: ["pure"],
                            rt: { k: "b", n: "Int" },
                            b: [{ k: "c", fn: { k: "id", n: "triple" }, as: [{ k: "lit", v: 14 }] }],
                        },
                    ],
                },
            ];

            const res = compileDirectlyWithStage2(compilerMod, JSON.stringify(rawMultiCompact), "main");
            expect(res.ok, res.rawOutput).toBe(true);
            const run = await runDirect(res.wasm!, "main");
            expect(run.exitCode).toBe(0);
            expect(run.returnValue).toBe(42);
        });
    });

    // =========================================================================
    // (b) Native Schema Version Migration (v1.0 -> v1.1, unsupported rejection)
    // =========================================================================

    describe("Native Schema Migration (zero TS migrateToLatest)", () => {
        it("migrates raw v1.0 schemaVersion single-module and multi-module ASTs natively", async () => {
            const v1Single = {
                kind: "module",
                id: "mod-v1-single",
                name: "v1_single",
                schemaVersion: "1.0",
                imports: [],
                definitions: [
                    {
                        kind: "fn",
                        id: "fn-v1-main",
                        name: "main",
                        params: [],
                        effects: ["pure"],
                        returnType: { kind: "basic", name: "Int" },
                        contracts: [],
                        body: [{ kind: "literal", id: "lit-v1", value: 101 }],
                    },
                ],
            };

            for (const entry of ["main", "compile_checked"] as const) {
                const res = compileDirectlyWithStage2(compilerMod, JSON.stringify(v1Single), entry);
                expect(res.ok, `${entry}: ${res.rawOutput}`).toBe(true);
                const run = await runDirect(res.wasm!, "main");
                expect(run.exitCode).toBe(0);
                expect(run.returnValue).toBe(101);
            }

            const v1Multi = [
                {
                    kind: "module",
                    id: "mod-v1-a",
                    name: "v1_a",
                    schemaVersion: "1.0",
                    imports: [],
                    definitions: [
                        {
                            kind: "fn",
                            id: "fn-v1-a",
                            name: "getVal",
                            params: [],
                            effects: ["pure"],
                            returnType: { kind: "basic", name: "Int" },
                            contracts: [],
                            body: [{ kind: "literal", id: "lit-v1-a", value: 77 }],
                        },
                    ],
                },
                {
                    kind: "module",
                    id: "mod-v1-b",
                    name: "v1_b",
                    schemaVersion: "1.0",
                    imports: [],
                    definitions: [
                        {
                            kind: "fn",
                            id: "fn-v1-b",
                            name: "main",
                            params: [],
                            effects: ["pure"],
                            returnType: { kind: "basic", name: "Int" },
                            contracts: [],
                            body: [{ kind: "call", id: "call-v1-b", fn: { kind: "ident", id: "id-v1-b", name: "getVal" }, args: [] }],
                        },
                    ],
                },
            ];

            const multiRes = compileDirectlyWithStage2(compilerMod, JSON.stringify(v1Multi), "main");
            expect(multiRes.ok, multiRes.rawOutput).toBe(true);
            const multiRun = await runDirect(multiRes.wasm!, "main");
            expect(multiRun.exitCode).toBe(0);
            expect(multiRun.returnValue).toBe(77);
        });

        it("rejects unsupported schemaVersion directly in dist/compiler.wasm with structured error", () => {
            const futureMod = {
                kind: "module",
                id: "mod-future",
                name: "future_mod",
                schemaVersion: "99.0",
                imports: [],
                definitions: [
                    {
                        kind: "fn",
                        id: "fn-future-main",
                        name: "main",
                        params: [],
                        effects: ["pure"],
                        returnType: { kind: "basic", name: "Int" },
                        contracts: [],
                        body: [{ kind: "literal", id: "lit-future", value: 1 }],
                    },
                ],
            };

            const res = compileDirectlyWithStage2(compilerMod, JSON.stringify(futureMod), "main");
            expect(res.ok).toBe(false);
            expect(res.errorJson).toMatchObject({
                error: "unsupported_schema_version",
                version: "99.0",
                supportedRange: { min: "1.0", max: "1.1" },
            });
        });
    });

    // =========================================================================
    // (c) Native Pure-WASM Static Regex NFA Precompilation (Zero __staticNfas)
    // =========================================================================

    describe("Native Pure-WASM Static Regex NFA Precompilation (zero __staticNfas)", () => {
        function makeRegexTestModule(pattern: string, input: string): EdictModule {
            return {
                kind: "module",
                id: "mod-re-test",
                name: "re_test_mod",
                schemaVersion: "1.1",
                imports: [],
                definitions: [
                    {
                        kind: "fn",
                        id: "fn-re-main",
                        name: "main",
                        params: [],
                        effects: ["pure"],
                        returnType: { kind: "basic", name: "Int" },
                        contracts: [],
                        body: [
                            {
                                kind: "if",
                                id: "if-re",
                                condition: {
                                    kind: "call",
                                    id: "call-re",
                                    fn: { kind: "ident", id: "id-re", name: "regexTest" },
                                    args: [
                                        { kind: "literal", id: "lit-pat", value: pattern },
                                        { kind: "literal", id: "lit-in", value: input },
                                    ],
                                },
                                then: [{ kind: "literal", id: "lit-1", value: 1 }],
                                else: [{ kind: "literal", id: "lit-0", value: 0 }],
                            },
                        ],
                    },
                ],
            };
        }

        it("embeds byte-for-byte identical static NFA blobs with 0 imports and strict 4-tier pruning (lean < cls < noLazy < full) with ZERO __staticNfas", async () => {
            const tierCases = [
                { tier: 0, label: "lean", pattern: "^[a-z]+$", matchInput: "abcdef", missInput: "ABC123" },
                { tier: 1, label: "cls", pattern: "(?i)(?:^|/)\\.\\.(?:/|$)|%2e%2e|%2f|%5c|%00|\\\\", matchInput: "a/../b", missInput: "safe/path/file.txt" },
                { tier: 2, label: "noLazy", pattern: "(?i)(\\d+)\\s*(d|h|min|m|s)\\b", matchInput: "45 min", missInput: "no duration" },
                { tier: 3, label: "full", pattern: "a.*?b", matchInput: "xx a123b yy", missInput: "xx a123 yy" },
                { tier: 0, label: "emoji-prefix", pattern: "🚀[0-9]+", matchInput: "launch 🚀42 done", missInput: "launch 42 done" },
            ];

            const tierSizes: Record<string, number> = {};

            for (const tc of tierCases) {
                const expectedBlob = precompileRegexNfaBytes(tc.pattern);
                expect(expectedBlob, `expected valid NFA for ${tc.label}`).not.toBeNull();
                expect(selectRegexExecTier(nfaBlobFeatureMask(expectedBlob!), false), tc.label).toBe(tc.tier);

                // Match case - feed raw JSON with ZERO __staticNfas directly into dist/compiler.wasm!
                const astMatch = makeRegexTestModule(tc.pattern, tc.matchInput);
                const rawJson = JSON.stringify(astMatch);
                expect(rawJson).not.toContain("__staticNfas");

                const res2 = compileDirectlyWithStage2(compilerMod, rawJson, "main");
                expect(res2.ok, `${tc.label}: ${res2.rawOutput}`).toBe(true);
                const wasm2 = res2.wasm!;

                // 1. Zero host imports
                const info2 = inspectWasmBinary(wasm2);
                expect(info2.importCount, `${tc.label} imports`).toBe(0);

                // 2. Zero __regex_compile in output binary (static-NFA binary stays compact, < 18 KB)
                expect(wasm2.length, `${tc.label} binary size without __regex_compile`).toBeLessThan(18_000);

                // 3. Exact byte-for-byte NFA blob embedded in Stage 2's output data segment!
                expect(containsSubarray(wasm2, expectedBlob!), `${tc.label} NFA blob parity`).toBe(true);

                // 4. Runtime parity against Stage 0 TypeScript compiler (both match and miss!)
                const ckMatch = await check(astMatch);
                expect(ckMatch.ok, tc.label).toBe(true);
                const s0Match = compile(ckMatch.module!, { typeInfo: ckMatch.typeInfo, backend: "typescript" });
                expect(s0Match.ok, tc.label).toBe(true);
                if (!s0Match.ok) continue;

                const r2Match = await runDirect(wasm2, "main");
                const r0Match = await runDirect(s0Match.wasm, "main");
                expect(r2Match.returnValue, `${tc.label} match`).toBe(1);
                expect(r2Match.returnValue).toBe(r0Match.returnValue);

                const astMiss = makeRegexTestModule(tc.pattern, tc.missInput);
                const res2Miss = compileDirectlyWithStage2(compilerMod, JSON.stringify(astMiss), "main");
                expect(res2Miss.ok, `${tc.label} miss`).toBe(true);
                const r2Miss = await runDirect(res2Miss.wasm!, "main");
                expect(r2Miss.returnValue, `${tc.label} miss`).toBe(0);

                tierSizes[tc.label] = info2.codeSectionSize;
            }

            // Strict 4-tier pruning size ordering: lean < cls < noLazy < full
            expect(tierSizes.lean!).toBeLessThan(tierSizes.cls!);
            expect(tierSizes.cls!).toBeLessThan(tierSizes.noLazy!);
            expect(tierSizes.noLazy!).toBeLessThan(tierSizes.full!);
        });

        it("compiles all 7 regex builtins + invalid regex literal with ZERO __staticNfas and matches Stage 0", async () => {
            const all7Mod: EdictModule = {
                kind: "module",
                id: "mod-all7-regex",
                name: "all7_regex",
                schemaVersion: "1.1",
                imports: [],
                definitions: [
                    {
                        kind: "fn",
                        id: "fn-all7-main",
                        name: "main",
                        params: [],
                        effects: ["io"],
                        returnType: { kind: "basic", name: "Int" },
                        contracts: [],
                        body: [
                            // 1. regexTest (anchored)
                            {
                                kind: "let", id: "l-t1", name: "t1", type: { kind: "basic", name: "Bool" },
                                value: {
                                    kind: "call", id: "c-t1", fn: { kind: "ident", id: "i-t1", name: "regexTest" },
                                    args: [{ kind: "literal", id: "p-t1", value: "^[a-z]+$" }, { kind: "literal", id: "s-t1", value: "hello" }],
                                },
                            },
                            // 2. regexMatch (emoji prefix)
                            {
                                kind: "let", id: "l-m1", name: "m1", type: { kind: "basic", name: "String" },
                                value: {
                                    kind: "call", id: "c-m1", fn: { kind: "ident", id: "i-m1", name: "regexMatch" },
                                    args: [{ kind: "literal", id: "p-m1", value: "🚀[0-9]+" }, { kind: "literal", id: "s-m1", value: "go 🚀99!" }],
                                },
                            },
                            // 3. regexMatchAll
                            {
                                kind: "let", id: "l-ma", name: "ma", type: { kind: "array", element: { kind: "basic", name: "String" } },
                                value: {
                                    kind: "call", id: "c-ma", fn: { kind: "ident", id: "i-ma", name: "regexMatchAll" },
                                    args: [{ kind: "literal", id: "p-ma", value: "[0-9]+" }, { kind: "literal", id: "s-ma", value: "a1 b22 c333" }],
                                },
                            },
                            // 4. regexCaptures (lazy dot-star)
                            {
                                kind: "let", id: "l-cap", name: "cap", type: { kind: "array", element: { kind: "basic", name: "String" } },
                                value: {
                                    kind: "call", id: "c-cap", fn: { kind: "ident", id: "i-cap", name: "regexCaptures" },
                                    args: [{ kind: "literal", id: "p-cap", value: "a(.*?)b" }, { kind: "literal", id: "s-cap", value: "a12b a34b" }],
                                },
                            },
                            // 5. regexCapturesAt
                            {
                                kind: "let", id: "l-cat", name: "cat", type: { kind: "array", element: { kind: "basic", name: "String" } },
                                value: {
                                    kind: "call", id: "c-cat", fn: { kind: "ident", id: "i-cat", name: "regexCapturesAt" },
                                    args: [
                                        { kind: "literal", id: "p-cat", value: "([a-z]+)=([0-9]+)" },
                                        { kind: "literal", id: "s-cat", value: "x=1 y=22" },
                                        { kind: "literal", id: "o-cat", value: 4 },
                                    ],
                                },
                            },
                            // 6. regexFindAllCaptures
                            {
                                kind: "let", id: "l-fac", name: "fac",
                                type: { kind: "array", element: { kind: "array", element: { kind: "basic", name: "String" } } },
                                value: {
                                    kind: "call", id: "c-fac", fn: { kind: "ident", id: "i-fac", name: "regexFindAllCaptures" },
                                    args: [{ kind: "literal", id: "p-fac", value: "([a-z])([0-9])" }, { kind: "literal", id: "s-fac", value: "a1 b2" }],
                                },
                            },
                            // 7. regexReplace (pattern at arg index 1!)
                            {
                                kind: "let", id: "l-rep", name: "rep", type: { kind: "basic", name: "String" },
                                value: {
                                    kind: "call", id: "c-rep", fn: { kind: "ident", id: "i-rep", name: "regexReplace" },
                                    args: [
                                        { kind: "literal", id: "s-rep", value: "foo-12 bar-34" },
                                        { kind: "literal", id: "p-rep", value: "([a-z]+)-([0-9]+)" },
                                        { kind: "literal", id: "r-rep", value: "$2:$1" },
                                    ],
                                },
                            },
                            // 8. Invalid regex literal -> fails safely to false
                            {
                                kind: "let", id: "l-inv", name: "inv", type: { kind: "basic", name: "Bool" },
                                value: {
                                    kind: "call", id: "c-inv", fn: { kind: "ident", id: "i-inv", name: "regexTest" },
                                    args: [{ kind: "literal", id: "p-inv", value: "[unclosed" }, { kind: "literal", id: "s-inv", value: "abc" }],
                                },
                            },
                            {
                                kind: "call", id: "c-pr", fn: { kind: "ident", id: "i-pr", name: "print" },
                                args: [{
                                    kind: "string_interp", id: "si-out",
                                    parts: [
                                        { kind: "ident", id: "ip-t1", name: "t1" },
                                        { kind: "literal", id: "ip-s1", value: "|" },
                                        { kind: "ident", id: "ip-m1", name: "m1" },
                                        { kind: "literal", id: "ip-s2", value: "|" },
                                        { kind: "call", id: "ip-ma", fn: { kind: "ident", id: "i-al1", name: "array_length" }, args: [{ kind: "ident", id: "ip-ma2", name: "ma" }] },
                                        { kind: "literal", id: "ip-s3", value: "|" },
                                        { kind: "call", id: "ip-c1", fn: { kind: "ident", id: "i-ag1", name: "array_get" }, args: [{ kind: "ident", id: "ip-c2", name: "cap" }, { kind: "literal", id: "ip-c3", value: 1 }] },
                                        { kind: "literal", id: "ip-s4", value: "|" },
                                        { kind: "call", id: "ip-ca1", fn: { kind: "ident", id: "i-ag2", name: "array_get" }, args: [{ kind: "ident", id: "ip-ca2", name: "cat" }, { kind: "literal", id: "ip-ca3", value: 2 }] },
                                        { kind: "literal", id: "ip-s5", value: "|" },
                                        { kind: "call", id: "ip-f1", fn: { kind: "ident", id: "i-al2", name: "array_length" }, args: [{ kind: "ident", id: "ip-f2", name: "fac" }] },
                                        { kind: "literal", id: "ip-s6", value: "|" },
                                        { kind: "ident", id: "ip-rep", name: "rep" },
                                        { kind: "literal", id: "ip-s7", value: "|" },
                                        { kind: "ident", id: "ip-inv", name: "inv" },
                                    ],
                                }],
                            },
                            { kind: "literal", id: "lit-ret", value: 0 },
                        ],
                    },
                ],
            };

            const res2 = compileDirectlyWithStage2(compilerMod, JSON.stringify(all7Mod), "main");
            expect(res2.ok, res2.rawOutput).toBe(true);
            const wasm2 = res2.wasm!;

            // Verify every valid pattern's exact static NFA blob is embedded in Stage 2's output!
            for (const pat of ["^[a-z]+$", "🚀[0-9]+", "[0-9]+", "a(.*?)b", "([a-z]+)=([0-9]+)", "([a-z])([0-9])", "([a-z]+)-([0-9]+)"]) {
                const blob = precompileRegexNfaBytes(pat)!;
                expect(containsSubarray(wasm2, blob), `missing exact NFA blob for ${pat}`).toBe(true);
            }

            // Stage 0 parity check
            const ck0 = await check(all7Mod);
            expect(ck0.ok).toBe(true);
            const s0 = compile(ck0.module!, { typeInfo: ck0.typeInfo, backend: "typescript" });
            expect(s0.ok).toBe(true);
            if (!s0.ok) return;

            const r2 = await runDirect(wasm2, "main");
            const r0 = await runDirect(s0.wasm, "main");
            expect(r2.exitCode).toBe(0);
            expect(r2.output).toBe("true|🚀99|3|12|22|2|12:foo 34:bar|false");
            expect(r2.output).toBe(r0.output);
        });

        it("handles combined compact JSON + v1.0 schemaVersion + static regex literals in one direct dist/compiler.wasm call and via compileWithSelfHosted()", async () => {
            const combinedRaw = {
                k: "mod",
                n: "combined_native",
                schemaVersion: "1.0",
                ds: [
                    {
                        k: "fn",
                        n: "main",
                        fx: ["pure"],
                        rt: { k: "b", n: "Int" },
                        b: [
                            {
                                k: "if",
                                cd: {
                                    k: "c",
                                    fn: { k: "id", n: "regexTest" },
                                    as: [
                                        { k: "lit", v: "^[a-z]+-[0-9]+$" },
                                        { k: "lit", v: "item-42" },
                                    ],
                                },
                                th: [{ k: "lit", v: 123 }],
                                el: [{ k: "lit", v: 0 }],
                            },
                        ],
                    },
                ],
            };

            // 1. Direct dist/compiler.wasm invocation (zero TS wrapper)
            const directRes = compileDirectlyWithStage2(compilerMod, JSON.stringify(combinedRaw), "main");
            expect(directRes.ok, directRes.rawOutput).toBe(true);
            expect(inspectWasmBinary(directRes.wasm!).importCount).toBe(0);
            expect(containsSubarray(directRes.wasm!, precompileRegexNfaBytes("^[a-z]+-[0-9]+$")!)).toBe(true);
            const directRun = await runDirect(directRes.wasm!, "main");
            expect(directRun.returnValue).toBe(123);

            // 2. compileWithSelfHosted() direct path (no TS expandCompact, no TS precompileRegexNfaBytes)
            const driverRes = compileWithSelfHosted(combinedRaw as unknown as EdictModule);
            expect(driverRes).not.toBeNull();
            expect(driverRes!.ok).toBe(true);
            if (driverRes && driverRes.ok) {
                const driverRun = await runDirect(driverRes.wasm, "main");
                expect(driverRun.returnValue).toBe(123);
            }
        });
    });
});

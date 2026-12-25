// =============================================================================
// WASM-Native Round 5 Builtins (p5-3 & p5-7) — DateTime ISO, String & Crypto
// =============================================================================
// Verifies 0-import WASM compilation, Stage 2 standalone extraction compatibility,
// native WebAssembly + pure-JS wasm-interpreter parity, and full edge-case/RFC
// vector coverage for all 6 Round 5 WASM-native generators:
//   - datetime_parse_iso (RFC 3339 / ISO-8601 -> Option<Int64>)
//   - string_split       (delimiter & UTF-8 code-point split -> Array<String>)
//   - uri_encode         (RFC 3986 percent-encoding -> String)
//   - sha256             (FIPS 180-4 SHA-256 -> String)
//   - md5                (RFC 1321 MD5 -> String)
//   - hmac               (RFC 2104 HMAC-SHA256 / HMAC-MD5 -> String)

import { describe, it, expect } from "vitest";
import { createHash, createHmac } from "node:crypto";
import * as binaryen from "../../src/codegen/wasm-encoder.js";
import {
    ARRAY_MAGIC,
    WASM_NATIVE_ROUND5_GENERATORS,
    WASM_NATIVE_STRING_GENERATORS,
    generateDatetimeParseIso,
    generateStringSplit,
    generateUriEncode,
    generateSha256,
    generateMd5,
    generateHmac,
} from "../../src/codegen/wasm-runtime-builtins.js";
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

interface Round5Harness {
    wasmBytes: Uint8Array;
    wasmModule: WebAssembly.Module;
    nativeExports: Record<string, unknown>;
    interpExports: Record<string, unknown>;
    allocString: (exports: Record<string, unknown>, s: string) => number;
    readString: (exports: Record<string, unknown>, ptr: number) => string;
    readStringArray: (exports: Record<string, unknown>, ptr: number) => { magic: number; cap: number; items: string[] };
    readOptionInt64: (exports: Record<string, unknown>, ptr: number) => { some: true; value: bigint } | { some: false };
}

async function buildRound5Harness(): Promise<Round5Harness> {
    const mod = new binaryen.Module();
    mod.setMemory(4, 128, "memory", []);
    mod.addGlobal("__heap_start", binaryen.i32, false, mod.i32.const(16));
    mod.addGlobal("__heap_ptr", binaryen.i32, true, mod.i32.const(16));

    emitAllocHelper(mod);
    mod.addFunctionExport("__alloc", "__alloc");

    for (const [name, gen] of Object.entries(WASM_NATIVE_ROUND5_GENERATORS)) {
        gen(mod);
        mod.addFunctionExport(name, name);
    }

    const wasmBytes = mod.emitBinary();
    const wasmModule = new WebAssembly.Module(wasmBytes as BufferSource);
    const nativeInst = await WebAssembly.instantiate(wasmModule, {});
    const interpInst = wasmInstantiate(wasmBytes, {}, { maxSteps: 50_000_000 });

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
        return decoder.decode(new Uint8Array(mem.buffer, ptr + 4, len));
    };

    const readStringArray = (exports: Record<string, unknown>, ptr: number) => {
        const mem = exports.memory as { buffer: ArrayBuffer };
        const dv = new DataView(mem.buffer);
        const magic = dv.getInt32(ptr - 8, true);
        const cap = dv.getInt32(ptr - 4, true);
        const len = dv.getInt32(ptr, true);
        const items: string[] = [];
        for (let i = 0; i < len; i++) {
            const elemPtr = dv.getInt32(ptr + 4 + i * 4, true);
            items.push(readString(exports, elemPtr));
        }
        return { magic, cap, items };
    };

    const readOptionInt64 = (exports: Record<string, unknown>, ptr: number) => {
        const mem = exports.memory as { buffer: ArrayBuffer };
        const dv = new DataView(mem.buffer);
        const tag = dv.getInt32(ptr, true);
        if (tag === 0) return { some: false as const };
        expect(tag).toBe(1);
        return { some: true as const, value: dv.getBigInt64(ptr + 8, true) };
    };

    return {
        wasmBytes,
        wasmModule,
        nativeExports: nativeInst.exports as Record<string, unknown>,
        interpExports: interpInst.instance.exports,
        allocString,
        readString,
        readStringArray,
        readOptionInt64,
    };
}

// =============================================================================
// 1. Registry Exports, Zero Imports, and Stage 2 Standalone Extractability
// =============================================================================

describe("Round 5 WASM-native registry, zero imports, and Stage 2 extractability", () => {
    it("exports all 6 generators individually and in WASM_NATIVE_ROUND5_GENERATORS", () => {
        expect(Object.keys(WASM_NATIVE_ROUND5_GENERATORS).sort()).toEqual([
            "datetime_parse_iso",
            "hmac",
            "md5",
            "sha256",
            "string_split",
            "uri_encode",
        ]);
        expect(WASM_NATIVE_ROUND5_GENERATORS.datetime_parse_iso).toBe(generateDatetimeParseIso);
        expect(WASM_NATIVE_ROUND5_GENERATORS.string_split).toBe(generateStringSplit);
        expect(WASM_NATIVE_ROUND5_GENERATORS.uri_encode).toBe(generateUriEncode);
        expect(WASM_NATIVE_ROUND5_GENERATORS.sha256).toBe(generateSha256);
        expect(WASM_NATIVE_ROUND5_GENERATORS.md5).toBe(generateMd5);
        expect(WASM_NATIVE_ROUND5_GENERATORS.hmac).toBe(generateHmac);

        expect(WASM_NATIVE_STRING_GENERATORS.string_split).toBe(generateStringSplit);
        expect(WASM_NATIVE_STRING_GENERATORS.uri_encode).toBe(generateUriEncode);
    });

    it("standalone harness containing all 6 Round 5 generators has 0 WASM imports", async () => {
        const h = await buildRound5Harness();
        expect(WebAssembly.Module.imports(h.wasmModule)).toEqual([]);
        expect(WebAssembly.Module.imports(h.wasmModule).length).toBe(0);
    });

    it("compiled Edict module calling all 6 builtins has 0 WASM imports", async () => {
        const ast = {
            kind: "module",
            id: "mod-r5-zero",
            name: "r5_zero_imports",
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
                            id: "let-ts",
                            name: "ts",
                            value: {
                                kind: "call",
                                id: "c-iso",
                                fn: { kind: "ident", id: "i-iso", name: "datetime_parse_iso" },
                                args: [{ kind: "literal", id: "l-iso", value: "2024-02-29T12:30:45.123Z" }],
                            },
                        },
                        {
                            kind: "let",
                            id: "let-parts",
                            name: "parts",
                            value: {
                                kind: "call",
                                id: "c-split",
                                fn: { kind: "ident", id: "i-split", name: "string_split" },
                                args: [
                                    { kind: "literal", id: "l-s", value: "a,b,c" },
                                    { kind: "literal", id: "l-d", value: "," },
                                ],
                            },
                        },
                        {
                            kind: "let",
                            id: "let-enc",
                            name: "enc",
                            value: {
                                kind: "call",
                                id: "c-uri",
                                fn: { kind: "ident", id: "i-uri", name: "uri_encode" },
                                args: [{ kind: "literal", id: "l-u", value: "hello world/a?b=1" }],
                            },
                        },
                        {
                            kind: "let",
                            id: "let-h1",
                            name: "h1",
                            value: {
                                kind: "call",
                                id: "c-sha",
                                fn: { kind: "ident", id: "i-sha", name: "sha256" },
                                args: [{ kind: "ident", id: "i-enc1", name: "enc" }],
                            },
                        },
                        {
                            kind: "let",
                            id: "let-h2",
                            name: "h2",
                            value: {
                                kind: "call",
                                id: "c-md5",
                                fn: { kind: "ident", id: "i-md5", name: "md5" },
                                args: [{ kind: "ident", id: "i-h1", name: "h1" }],
                            },
                        },
                        {
                            kind: "let",
                            id: "let-mac",
                            name: "mac",
                            value: {
                                kind: "call",
                                id: "c-hmac",
                                fn: { kind: "ident", id: "i-hmac", name: "hmac" },
                                args: [
                                    { kind: "literal", id: "l-alg", value: "sha256" },
                                    { kind: "literal", id: "l-key", value: "secret" },
                                    { kind: "ident", id: "i-h2", name: "h2" },
                                ],
                            },
                        },
                        {
                            kind: "binop",
                            id: "b-add1",
                            op: "+",
                            left: {
                                kind: "binop",
                                id: "b-add2",
                                op: "+",
                                left: {
                                    kind: "call",
                                    id: "c-alen",
                                    fn: { kind: "ident", id: "i-alen", name: "array_length" },
                                    args: [{ kind: "ident", id: "i-parts", name: "parts" }],
                                },
                                right: {
                                    kind: "call",
                                    id: "c-slen",
                                    fn: { kind: "ident", id: "i-slen", name: "string_length" },
                                    args: [{ kind: "ident", id: "i-mac", name: "mac" }],
                                },
                            },
                            right: {
                                kind: "match",
                                id: "m-ts",
                                target: { kind: "ident", id: "i-ts", name: "ts" },
                                arms: [
                                    {
                                        kind: "arm",
                                        id: "arm-some",
                                        pattern: {
                                            kind: "constructor",
                                            name: "Some",
                                            fields: [{ kind: "binding", name: "v" }],
                                        },
                                        body: [{ kind: "literal", id: "l-1", value: 1 }],
                                    },
                                    {
                                        kind: "arm",
                                        id: "arm-none",
                                        pattern: { kind: "constructor", name: "None", fields: [] },
                                        body: [{ kind: "literal", id: "l-0", value: 0 }],
                                    },
                                ],
                            },
                        },
                    ],
                },
            ],
        };

        const checked = await check(ast);
        expect(checked.ok, JSON.stringify(checked.errors)).toBe(true);
        const compiled = compile(checked.module!);
        expect(compiled.ok).toBe(true);
        if (!compiled.ok) throw new Error(compiled.errors.join(", "));

        const wasmMod = new WebAssembly.Module(compiled.wasm as BufferSource);
        expect(WebAssembly.Module.imports(wasmMod)).toEqual([]);
        expect(WebAssembly.Module.imports(wasmMod).length).toBe(0);

        const res = await runDirect(compiled.wasm);
        expect(res.exitCode).toBe(0);
        // 3 parts + 64 hex chars + 1 (isSome) = 68
        expect(res.returnValue).toBe(68);
    });

    it("every Round 5 generator compiles standalone with only __alloc (Stage 2 extraction contract)", () => {
        for (const [name, gen] of Object.entries(WASM_NATIVE_ROUND5_GENERATORS)) {
            const m = new binaryen.Module();
            m.setMemory(1, 256, "memory");
            m.addGlobal("__heap_start", binaryen.i32, false, m.i32.const(1024));
            m.addGlobal("__heap_ptr", binaryen.i32, true, m.i32.const(1024));
            m.addFunctionImport("__alloc", "p", "__alloc", binaryen.createType([binaryen.i32]), binaryen.i32);
            gen(m);
            const bytes = m.emitBinary();
            const compiled = new WebAssembly.Module(bytes as BufferSource);
            const imports = WebAssembly.Module.imports(compiled);
            expect(imports, `Stage 2 __alloc-only check for ${name}`).toEqual([
                { module: "p", name: "__alloc", kind: "function" },
            ]);
        }
    });
});

// =============================================================================
// 2. datetime_parse_iso — Native + Interpreter Parity & Date.parse() Parity
// =============================================================================

describe("datetime_parse_iso (native + wasm-interpreter parity)", () => {
    it("matches Date.parse() on UTC, leap years, fractional ms, offsets, date-only, and pre-1970 dates", async () => {
        const h = await buildRound5Harness();
        const cases: [string, bigint][] = [
            ["1970-01-01", 0n],
            ["1970-01-01T00:00:00Z", 0n],
            ["1970-01-01t00:00:00z", 0n],
            ["1970-01-01 00:00:00Z", 0n],
            ["  2024-02-29  ", BigInt(Date.parse("2024-02-29T00:00:00Z"))],
            ["2024-02-29T23:59:59Z", BigInt(Date.parse("2024-02-29T23:59:59Z"))],
            ["2000-02-29T00:00:00Z", BigInt(Date.parse("2000-02-29T00:00:00Z"))],
            ["1900-02-28T00:00:00Z", BigInt(Date.parse("1900-02-28T00:00:00Z"))],
            // Fractional seconds
            ["2024-06-15T10:20:30.5Z", BigInt(Date.parse("2024-06-15T10:20:30.500Z"))],
            ["2024-06-15T10:20:30.05Z", BigInt(Date.parse("2024-06-15T10:20:30.050Z"))],
            ["2024-06-15T10:20:30.123Z", BigInt(Date.parse("2024-06-15T10:20:30.123Z"))],
            ["2024-06-15T10:20:30.123456Z", BigInt(Date.parse("2024-06-15T10:20:30.123Z"))],
            ["2024-06-15T10:20:30.987654321Z", BigInt(Date.parse("2024-06-15T10:20:30.987Z"))],
            // Positive & negative timezone offsets (+HH:MM, -HH:MM, +HHMM, -HHMM)
            ["2024-06-15T12:00:00+02:00", BigInt(Date.parse("2024-06-15T10:00:00Z"))],
            ["2024-06-15T12:00:00-05:30", BigInt(Date.parse("2024-06-15T17:30:00Z"))],
            ["2024-06-15T12:00:00+0200", BigInt(Date.parse("2024-06-15T10:00:00Z"))],
            ["2024-06-15T12:00:00-0530", BigInt(Date.parse("2024-06-15T17:30:00Z"))],
            ["2024-06-15 12:00:00.25+00:00", BigInt(Date.parse("2024-06-15T12:00:00.250Z"))],
            // Omitted TZ defaults to UTC
            ["2024-06-15T12:34:56", BigInt(Date.parse("2024-06-15T12:34:56Z"))],
            ["\t2024-06-15 12:34:56.789\r\n", BigInt(Date.parse("2024-06-15T12:34:56.789Z"))],
            // Pre-1970 dates
            ["1969-12-31T23:59:59.999Z", -1n],
            ["1969-12-31", -86400000n],
            ["1960-07-04T12:00:00Z", BigInt(Date.parse("1960-07-04T12:00:00Z"))],
            ["0001-01-01T00:00:00Z", BigInt(Date.parse("0001-01-01T00:00:00Z"))],
            ["9999-12-31T23:59:59.999Z", BigInt(Date.parse("9999-12-31T23:59:59.999Z"))],
        ];

        const nFn = h.nativeExports.datetime_parse_iso as (p: number) => number;
        const iFn = h.interpExports.datetime_parse_iso as (p: number) => number;

        for (const [input, expected] of cases) {
            const nRes = h.readOptionInt64(h.nativeExports, nFn(h.allocString(h.nativeExports, input)));
            const iRes = h.readOptionInt64(h.interpExports, iFn(h.allocString(h.interpExports, input)));
            expect(nRes, `native datetime_parse_iso(${JSON.stringify(input)})`).toEqual({ some: true, value: expected });
            expect(iRes, `interp datetime_parse_iso(${JSON.stringify(input)})`).toEqual({ some: true, value: expected });
        }
    });

    it("returns None on invalid dates, non-leap Feb 29, out-of-range fields, and trailing garbage", async () => {
        const h = await buildRound5Harness();
        const invalidCases = [
            "",
            "   ",
            "not-a-date",
            "2024-1-01",
            "2024-01-1",
            "2024/01/01",
            "2025-02-29",
            "2025-02-29T00:00:00Z",
            "1900-02-29",
            "2100-02-29",
            "2024-00-10",
            "2024-13-10",
            "2024-01-00",
            "2024-01-32",
            "2024-04-31",
            "2024-06-31",
            "2024-09-31",
            "2024-11-31",
            "2024-01-01T24:00:00Z",
            "2024-01-01T00:60:00Z",
            "2024-01-01T00:00:60Z",
            "2024-01-01T12:34:",
            "2024-01-01T12:34:56.",
            "2024-01-01T12:34:56.Z",
            "2024-01-01T12:34:56.12aZ",
            "2024-01-01T12:34:56+24:00",
            "2024-01-01T12:34:56+02:60",
            "2024-01-01T12:34:56+02:0",
            "2024-01-01T12:34:56+02",
            "2024-01-01T12:34:56Zextra",
            "2024-01-01X00:00:00Z",
            "2024-01-01 garbage",
        ];

        const nFn = h.nativeExports.datetime_parse_iso as (p: number) => number;
        const iFn = h.interpExports.datetime_parse_iso as (p: number) => number;

        for (const input of invalidCases) {
            const nRes = h.readOptionInt64(h.nativeExports, nFn(h.allocString(h.nativeExports, input)));
            const iRes = h.readOptionInt64(h.interpExports, iFn(h.allocString(h.interpExports, input)));
            expect(nRes, `native invalid datetime_parse_iso(${JSON.stringify(input)})`).toEqual({ some: false });
            expect(iRes, `interp invalid datetime_parse_iso(${JSON.stringify(input)})`).toEqual({ some: false });
        }
    });
});

// =============================================================================
// 3. string_split — Native + Interpreter Parity
// =============================================================================

describe("string_split (native + wasm-interpreter parity)", () => {
    it("matches JS split semantics on non-empty, multi-char, UTF-8, and empty delimiters", async () => {
        const h = await buildRound5Harness();
        const cases: [string, string, string[]][] = [
            ["", ",", [""]],
            ["hello", ",", ["hello"]],
            ["a,b,c", ",", ["a", "b", "c"]],
            ["a,,b", ",", ["a", "", "b"]],
            [",a,", ",", ["", "a", ""]],
            [",", ",", ["", ""]],
            [",,", ",", ["", "", ""]],
            ["a::b::c", "::", ["a", "b", "c"]],
            ["aaa", "aa", ["", "a"]],
            ["aaaa", "aa", ["", "", ""]],
            ["a", "abc", ["a"]],
            ["a—b—c", "—", ["a", "b", "c"]],
            ["café/naïve/🚀", "/", ["café", "naïve", "🚀"]],
            // Empty delimiter -> UTF-8 code points ('' -> [])
            ["", "", []],
            ["a", "", ["a"]],
            ["abc", "", ["a", "b", "c"]],
            ["aé€😀", "", ["a", "é", "€", "😀"]],
        ];

        const nFn = h.nativeExports.string_split as (s: number, d: number) => number;
        const iFn = h.interpExports.string_split as (s: number, d: number) => number;

        for (const [s, delim, expected] of cases) {
            const nArr = h.readStringArray(
                h.nativeExports,
                nFn(h.allocString(h.nativeExports, s), h.allocString(h.nativeExports, delim)),
            );
            const iArr = h.readStringArray(
                h.interpExports,
                iFn(h.allocString(h.interpExports, s), h.allocString(h.interpExports, delim)),
            );
            expect(nArr.magic).toBe(ARRAY_MAGIC);
            expect(nArr.cap).toBe(expected.length);
            expect(nArr.items, `native string_split(${JSON.stringify(s)}, ${JSON.stringify(delim)})`).toEqual(expected);
            expect(iArr.magic).toBe(ARRAY_MAGIC);
            expect(iArr.cap).toBe(expected.length);
            expect(iArr.items, `interp string_split(${JSON.stringify(s)}, ${JSON.stringify(delim)})`).toEqual(expected);
        }
    });
});

// =============================================================================
// 4. uri_encode — Native + Interpreter Parity (RFC 3986)
// =============================================================================

describe("uri_encode (native + wasm-interpreter parity)", () => {
    it("preserves RFC 3986 unreserved characters and percent-encodes all others in uppercase hex", async () => {
        const h = await buildRound5Harness();
        const unreserved = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.~";
        const cases: [string, string][] = [
            ["", ""],
            [unreserved, unreserved],
            ["hello world", "hello%20world"],
            ["a/b/c?x=1&y=2+3", "a%2Fb%2Fc%3Fx%3D1%26y%3D2%2B3"],
            ["100%", "100%25"],
            ["!'()*", "%21%27%28%29%2A"],
            ["a:b@c#d[e]", "a%3Ab%40c%23d%5Be%5D"],
            ["\t\r\n", "%09%0D%0A"],
            ["café", "caf%C3%A9"],
            ["€", "%E2%82%AC"],
            ["🚀", "%F0%9F%9A%80"],
        ];

        const nFn = h.nativeExports.uri_encode as (s: number) => number;
        const iFn = h.interpExports.uri_encode as (s: number) => number;

        for (const [input, expected] of cases) {
            const nOut = h.readString(h.nativeExports, nFn(h.allocString(h.nativeExports, input)));
            const iOut = h.readString(h.interpExports, iFn(h.allocString(h.interpExports, input)));
            expect(nOut, `native uri_encode(${JSON.stringify(input)})`).toBe(expected);
            expect(iOut, `interp uri_encode(${JSON.stringify(input)})`).toBe(expected);
        }
    });
});

// =============================================================================
// 5. sha256 — NIST / FIPS 180-4 Vectors & Native + Interpreter Parity
// =============================================================================

describe("sha256 (native + wasm-interpreter parity)", () => {
    it("matches FIPS 180-4 / Node crypto vectors across single-block, boundary, multi-block, and UTF-8 inputs", async () => {
        const h = await buildRound5Harness();
        const inputs: [string, string][] = [
            ["", "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"],
            ["abc", "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"],
            ["hello", "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"],
            // NIST 448-bit (56-byte) two-block vector
            [
                "abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq",
                "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1",
            ],
            // Exact padding boundaries: 55B, 56B, 63B, 64B, 65B, 100B, 119B, 120B, 128B, 300B
            ["a".repeat(55), createHash("sha256").update("a".repeat(55)).digest("hex")],
            ["a".repeat(56), createHash("sha256").update("a".repeat(56)).digest("hex")],
            ["a".repeat(63), createHash("sha256").update("a".repeat(63)).digest("hex")],
            ["a".repeat(64), createHash("sha256").update("a".repeat(64)).digest("hex")],
            ["a".repeat(65), createHash("sha256").update("a".repeat(65)).digest("hex")],
            ["0123456789".repeat(10), createHash("sha256").update("0123456789".repeat(10)).digest("hex")],
            ["b".repeat(119), createHash("sha256").update("b".repeat(119)).digest("hex")],
            ["b".repeat(120), createHash("sha256").update("b".repeat(120)).digest("hex")],
            ["b".repeat(128), createHash("sha256").update("b".repeat(128)).digest("hex")],
            ["The quick brown fox jumps over the lazy dog. ".repeat(7), createHash("sha256").update("The quick brown fox jumps over the lazy dog. ".repeat(7)).digest("hex")],
            // UTF-8 multi-byte
            ["café € 🚀 日本語", createHash("sha256").update("café € 🚀 日本語", "utf8").digest("hex")],
        ];

        const nFn = h.nativeExports.sha256 as (s: number) => number;
        const iFn = h.interpExports.sha256 as (s: number) => number;

        for (const [input, expected] of inputs) {
            const nOut = h.readString(h.nativeExports, nFn(h.allocString(h.nativeExports, input)));
            const iOut = h.readString(h.interpExports, iFn(h.allocString(h.interpExports, input)));
            expect(nOut, `native sha256(len=${input.length})`).toBe(expected);
            expect(iOut, `interp sha256(len=${input.length})`).toBe(expected);
        }
    });
});

// =============================================================================
// 6. md5 — RFC 1321 Vectors & Native + Interpreter Parity
// =============================================================================

describe("md5 (native + wasm-interpreter parity)", () => {
    it("matches RFC 1321 / Node crypto vectors across empty, single-block, boundary, multi-block, and UTF-8 inputs", async () => {
        const h = await buildRound5Harness();
        const inputs: [string, string][] = [
            ["", "d41d8cd98f00b204e9800998ecf8427e"],
            ["a", "0cc175b9c0f1b6a831c399e269772661"],
            ["abc", "900150983cd24fb0d6963f7d28e17f72"],
            ["message digest", "f96b697d7cb7938d525a2f31aaf161d0"],
            ["abcdefghijklmnopqrstuvwxyz", "c3fcd3d76192e4007dfb496cca67e13b"],
            ["ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789", "d174ab98d277d9f5a5611c2c9f419d9f"],
            ["1234567890".repeat(8), "57edf4a22be3c955ac49da2e2107b67a"],
            ["a".repeat(55), createHash("md5").update("a".repeat(55)).digest("hex")],
            ["a".repeat(56), createHash("md5").update("a".repeat(56)).digest("hex")],
            ["a".repeat(64), createHash("md5").update("a".repeat(64)).digest("hex")],
            ["a".repeat(128), createHash("md5").update("a".repeat(128)).digest("hex")],
            ["café € 🚀 日本語", createHash("md5").update("café € 🚀 日本語", "utf8").digest("hex")],
        ];

        const nFn = h.nativeExports.md5 as (s: number) => number;
        const iFn = h.interpExports.md5 as (s: number) => number;

        for (const [input, expected] of inputs) {
            const nOut = h.readString(h.nativeExports, nFn(h.allocString(h.nativeExports, input)));
            const iOut = h.readString(h.interpExports, iFn(h.allocString(h.interpExports, input)));
            expect(nOut, `native md5(len=${input.length})`).toBe(expected);
            expect(iOut, `interp md5(len=${input.length})`).toBe(expected);
        }
    });
});

// =============================================================================
// 7. hmac — RFC 4231 Vectors, >64B Keys, SigV4 Chaining, & Native/Interp Parity
// =============================================================================

describe("hmac (native + wasm-interpreter parity)", () => {
    it("matches RFC 4231 test cases 1..4 & >64-byte keys, HMAC-MD5, algorithm aliases, and unsupported algos", async () => {
        const h = await buildRound5Harness();

        // RFC 4231 Test Case 1: 20 bytes of 0x0b, "Hi There"
        const rfcCase1Key = "\x0b".repeat(20);
        const rfcCase1Data = "Hi There";
        const rfcCase1Expected = "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7";

        // RFC 4231 Test Case 2: "Jefe", "what do ya want for nothing?"
        const rfcCase2Key = "Jefe";
        const rfcCase2Data = "what do ya want for nothing?";
        const rfcCase2Expected = "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843";

        // RFC 4231-style Test Case 3 & 4 (ASCII/UTF-8 payloads + 25-byte keys verified against Node crypto)
        const case3Key = "A".repeat(20);
        const case3Data = "D".repeat(50);
        const case4Key = "\x01\x02\x03\x04\x05\x06\x07\x08\x09\x0a\x0b\x0c\x0d\x0e\x0f\x10\x11\x12\x13\x14\x15\x16\x17\x18\x19";
        const case4Data = "M".repeat(50);

        // Long keys (> 64 bytes — triggers RFC 2104 key pre-hashing!)
        const key64 = "k".repeat(64);
        const key65 = "k".repeat(65);
        const key131 = "K".repeat(131);
        const longData = "Test Using Larger Than Block-Size Key - Hash Key First";
        const veryLongData = "This is a test using a larger than block-size key and a larger than block-size data. The key needs to be hashed before being used by the HMAC algorithm.";

        const cases: [string, string, string, string][] = [
            ["sha256", rfcCase1Key, rfcCase1Data, rfcCase1Expected],
            ["sha256", rfcCase2Key, rfcCase2Data, rfcCase2Expected],
            ["SHA256", case3Key, case3Data, createHmac("sha256", case3Key).update(case3Data).digest("hex")],
            ["sha-256", case4Key, case4Data, createHmac("sha256", case4Key).update(case4Data).digest("hex")],
            ["SHA-256", "", "", createHmac("sha256", "").update("").digest("hex")],
            ["sha256", key64, longData, createHmac("sha256", key64).update(longData).digest("hex")],
            ["sha256", key65, longData, createHmac("sha256", key65).update(longData).digest("hex")],
            ["sha256", key131, longData, createHmac("sha256", key131).update(longData).digest("hex")],
            ["sha256", key131, veryLongData, createHmac("sha256", key131).update(veryLongData).digest("hex")],
            ["sha256", "🔑secret", "café 🚀", createHmac("sha256", "🔑secret").update("café 🚀").digest("hex")],
            // HMAC-MD5 (RFC 2202 cases + >64-byte key)
            ["md5", "Jefe", "what do ya want for nothing?", "750c783e6ab0b503eaa86e310a5db738"],
            ["MD5", "\x0b".repeat(16), rfcCase1Data, "9294727a3638bb1c13f48ef8158bfc9d"],
            ["md5", "key", "data", "9d5c73ef85594d34ec4438b7c97e51d8"],
            ["md5", key131, longData, createHmac("md5", key131).update(longData).digest("hex")],
            ["md5", "", "", createHmac("md5", "").update("").digest("hex")],
            // Unsupported algorithms -> ""
            ["sha1", "key", "data", ""],
            ["sha512", "key", "data", ""],
            ["", "key", "data", ""],
            ["notahashalgorithm", "key", "data", ""],
        ];

        const nFn = h.nativeExports.hmac as (a: number, k: number, d: number) => number;
        const iFn = h.interpExports.hmac as (a: number, k: number, d: number) => number;

        for (const [algo, key, data, expected] of cases) {
            const nOut = h.readString(
                h.nativeExports,
                nFn(
                    h.allocString(h.nativeExports, algo),
                    h.allocString(h.nativeExports, key),
                    h.allocString(h.nativeExports, data),
                ),
            );
            const iOut = h.readString(
                h.interpExports,
                iFn(
                    h.allocString(h.interpExports, algo),
                    h.allocString(h.interpExports, key),
                    h.allocString(h.interpExports, data),
                ),
            );
            expect(nOut, `native hmac(${algo}, keyLen=${key.length}, dataLen=${data.length})`).toBe(expected);
            expect(iOut, `interp hmac(${algo}, keyLen=${key.length}, dataLen=${data.length})`).toBe(expected);
        }
    });

    it("supports chained HMAC-SHA256 derivation (SigV4-style key derivation) with full Edict pipeline", async () => {
        const secret = "AWS4wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY";
        const dateStamp = "20150830";
        const region = "us-east-1";
        const service = "iam";
        const stringToSign = "AWS4-HMAC-SHA256\n20150830T123600Z\n20150830/us-east-1/iam/aws4_request\nf536975d06c0309214f805bb90ccff089219ecd68b2577efef23edd43b7e1a59";

        // Hex-chained HMAC derivation using string-typed hmac(algo, key, data)
        const expectedDate = createHmac("sha256", secret).update(dateStamp).digest("hex");
        const expectedRegion = createHmac("sha256", expectedDate).update(region).digest("hex");
        const expectedService = createHmac("sha256", expectedRegion).update(service).digest("hex");
        const expectedSig = createHmac("sha256", expectedService).update(stringToSign).digest("hex");

        const ast = {
            kind: "module",
            id: "mod-sigv4",
            name: "sigv4_chain",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    id: "fn-main",
                    name: "main",
                    params: [],
                    effects: ["io"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        {
                            kind: "let",
                            id: "l-k1",
                            name: "k1",
                            value: {
                                kind: "call",
                                id: "c-1",
                                fn: { kind: "ident", id: "i-1", name: "hmac" },
                                args: [
                                    { kind: "literal", id: "a-1", value: "sha256" },
                                    { kind: "literal", id: "k-1", value: secret },
                                    { kind: "literal", id: "d-1", value: dateStamp },
                                ],
                            },
                        },
                        {
                            kind: "let",
                            id: "l-k2",
                            name: "k2",
                            value: {
                                kind: "call",
                                id: "c-2",
                                fn: { kind: "ident", id: "i-2", name: "hmac" },
                                args: [
                                    { kind: "literal", id: "a-2", value: "sha256" },
                                    { kind: "ident", id: "k-2", name: "k1" },
                                    { kind: "literal", id: "d-2", value: region },
                                ],
                            },
                        },
                        {
                            kind: "let",
                            id: "l-k3",
                            name: "k3",
                            value: {
                                kind: "call",
                                id: "c-3",
                                fn: { kind: "ident", id: "i-3", name: "hmac" },
                                args: [
                                    { kind: "literal", id: "a-3", value: "sha256" },
                                    { kind: "ident", id: "k-3", name: "k2" },
                                    { kind: "literal", id: "d-3", value: service },
                                ],
                            },
                        },
                        {
                            kind: "call",
                            id: "c-print",
                            fn: { kind: "ident", id: "i-print", name: "print" },
                            args: [
                                {
                                    kind: "call",
                                    id: "c-4",
                                    fn: { kind: "ident", id: "i-4", name: "hmac" },
                                    args: [
                                        { kind: "literal", id: "a-4", value: "sha256" },
                                        { kind: "ident", id: "k-4", name: "k3" },
                                        { kind: "literal", id: "d-4", value: stringToSign },
                                    ],
                                },
                            ],
                        },
                        { kind: "literal", id: "l-ret", value: 0 },
                    ],
                },
            ],
        };

        const checked = await check(ast);
        expect(checked.ok, JSON.stringify(checked.errors)).toBe(true);
        const compiled = compile(checked.module!);
        expect(compiled.ok).toBe(true);
        if (!compiled.ok) throw new Error(compiled.errors.join(", "));

        const res = await runDirect(compiled.wasm);
        expect(res.exitCode).toBe(0);
        expect(res.output).toBe(expectedSig);
    });
});

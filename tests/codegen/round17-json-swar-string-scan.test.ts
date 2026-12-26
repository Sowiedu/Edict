// =============================================================================
// Round 17 Pure-WASM 8-Byte i64 SWAR JSON String Scanner (p17-1)
// =============================================================================
// Verifies:
//   1. 100% RFC 8259 parity across native WebAssembly === pure-JS
//      wasm-interpreter === JS JSON.parse / JSON.stringify:
//      - Clean ASCII strings of every length 0..32, 63, 64, 65, 4095, 4096, 4097
//        and across all 8 starting byte alignments (0..7 leading spaces).
//      - Closing quote '"' and backslash '\\' at every byte lane 0..7 inside an
//        8-byte word (both at offset 0..7 and after 8+ clean ASCII bytes).
//      - Every unescaped control char 0x00..0x1F rejected at every byte lane 0..7
//        (and 0x20 space / 0x7F DEL accepted at every byte lane 0..7).
//      - All RFC 8259 escapes (\", \\, \/, \b, \f, \n, \r, \t, \u0041,
//        \uD83D\uDE00 surrogate pairs, lone surrogates, invalid escapes) at
//        offset 0 and after clean 8-byte+ prefixes.
//      - Multi-byte UTF-8 (2/3/4-byte accents, CJK, emojis) at every lane 0..7
//        and mixed with long ASCII runs.
//      - Round-trip jsonStringify and json_to_string parity across all cases.
//   2. 4 KB JSON string payload benchmark in native WASM (< 50 us CI ceiling).
//   3. Stage 2 single-body sentinel extractability (0 imports, calls ONLY
//      __alloc) for json_parse, jsonParse, jsonStringify, and json_to_string.

import { describe, it, expect } from "vitest";
import * as binaryen from "../../src/codegen/wasm-encoder.js";
import {
    generateJsonDomParse,
    generateJsonParse,
    generateJsonStringify,
    generateJsonToString,
    generateJsonStr,
    generateJsonFieldStr,
    generateJsonFromStr,
    generateJsonKind,
} from "../../src/codegen/wasm-json-builtins.js";
import { wasmInstantiate } from "../../src/codegen/wasm-interpreter.js";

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

interface SwarHarness {
    wasmModule: WebAssembly.Module;
    nativeExports: Record<string, unknown>;
    interpExports: Record<string, unknown>;
    allocString: (ex: Record<string, unknown>, s: string) => number;
    allocRawBytes: (ex: Record<string, unknown>, bytes: Uint8Array) => number;
    readString: (ex: Record<string, unknown>, ptr: number) => string;
    readResult: (ex: Record<string, unknown>, ptr: number) => { tag: number; value: number };
    resetHeap: (ex: Record<string, unknown>, mark: number) => void;
}

async function buildSwarHarness(): Promise<SwarHarness> {
    const mod = new binaryen.Module();
    mod.setMemory(8, 1024, "memory", []);
    mod.addGlobal("__heap_start", binaryen.i32, false, mod.i32.const(16));
    mod.addGlobal("__heap_ptr", binaryen.i32, true, mod.i32.const(16));

    emitAllocHelper(mod);
    mod.addFunctionExport("__alloc", "__alloc");
    mod.addFunction(
        "__reset_heap",
        binaryen.createType([binaryen.i32]),
        binaryen.none,
        [],
        mod.global.set("__heap_ptr", mod.local.get(0, binaryen.i32)),
    );
    mod.addFunctionExport("__reset_heap", "__reset_heap");

    const fns: [string, (m: binaryen.Module) => void][] = [
        ["json_parse", generateJsonDomParse],
        ["jsonParse", generateJsonParse],
        ["jsonStringify", generateJsonStringify],
        ["json_to_string", generateJsonToString],
        ["json_str", generateJsonStr],
        ["json_field_str", generateJsonFieldStr],
        ["json_from_str", generateJsonFromStr],
        ["json_kind", generateJsonKind],
    ];
    for (const [name, gen] of fns) {
        gen(mod);
        mod.addFunctionExport(name, name);
    }

    const wasmBytes = mod.emitBinary();
    const wasmModule = new WebAssembly.Module(wasmBytes as BufferSource);
    const nativeInst = await WebAssembly.instantiate(wasmModule, {});
    const interpInst = wasmInstantiate(wasmBytes, {}, { maxSteps: 50_000_000 });

    const allocRawBytes = (ex: Record<string, unknown>, bytes: Uint8Array): number => {
        const alloc = ex.__alloc as (n: number) => number;
        const ptr = alloc(4 + bytes.length);
        const mem = ex.memory as { buffer: ArrayBuffer };
        new DataView(mem.buffer).setInt32(ptr, bytes.length, true);
        new Uint8Array(mem.buffer).set(bytes, ptr + 4);
        return ptr;
    };

    const allocString = (ex: Record<string, unknown>, s: string): number =>
        allocRawBytes(ex, encoder.encode(s));

    const readString = (ex: Record<string, unknown>, ptr: number): string => {
        const mem = ex.memory as { buffer: ArrayBuffer };
        const len = new DataView(mem.buffer).getInt32(ptr, true);
        return decoder.decode(new Uint8Array(mem.buffer, ptr + 4, len).slice());
    };

    const readResult = (ex: Record<string, unknown>, ptr: number): { tag: number; value: number } => {
        const mem = ex.memory as { buffer: ArrayBuffer };
        const dv = new DataView(mem.buffer);
        return { tag: dv.getInt32(ptr, true), value: dv.getInt32(ptr + 8, true) };
    };

    const resetHeap = (ex: Record<string, unknown>, mark: number): void => {
        (ex.__reset_heap as (m: number) => void)(mark);
    };

    return {
        wasmModule,
        nativeExports: nativeInst.exports as Record<string, unknown>,
        interpExports: interpInst.instance.exports,
        allocString,
        allocRawBytes,
        readString,
        readResult,
        resetHeap,
    };
}

function runBoth<T>(h: SwarHarness, fn: (ex: Record<string, unknown>) => T): T {
    const nativeRes = fn(h.nativeExports);
    const interpRes = fn(h.interpExports);
    expect(interpRes).toEqual(nativeRes);
    return nativeRes;
}

function extractSingleBodyBytes(wasm: Uint8Array): Uint8Array {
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
            const fnCount = readU32();
            expect(fnCount).toBe(1);
            const bodyLen = readU32();
            return wasm.subarray(p, p + bodyLen);
        }
        p = secEnd;
    }
    throw new Error("Code section not found");
}

function makeAsciiString(len: number): string {
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let out = "";
    for (let i = 0; i < len; i++) {
        out += alphabet[i % alphabet.length]!;
    }
    return out;
}

/** Verify full parse + validate + stringify + json_to_string parity against JS JSON. */
function assertValidStringParity(h: SwarHarness, rawJson: string, expectedJsValue: string): void {
    expect(JSON.parse(rawJson)).toBe(expectedJsValue);
    const expectedJson = JSON.stringify(expectedJsValue);

    const out = runBoth(h, (ex) => {
        const mark = (ex.__alloc as (n: number) => number)(0);
        try {
            const inPtr = h.allocString(ex, rawJson);
            const domRes = h.readResult(ex, (ex.json_parse as (p: number) => number)(inPtr));
            const valRes = h.readResult(ex, (ex.jsonParse as (p: number) => number)(inPtr));
            expect(domRes.tag).toBe(0);
            expect(valRes.tag).toBe(0);
            const decoded = h.readString(ex, (ex.json_str as (n: number) => number)(domRes.value));
            const toStr = h.readString(ex, (ex.json_to_string as (n: number) => number)(domRes.value));
            const stringified = h.readString(ex, (ex.jsonStringify as (p: number) => number)(inPtr));
            const fromStrNode = (ex.json_from_str as (p: number) => number)(h.allocString(ex, expectedJsValue));
            const fromStrSer = h.readString(ex, (ex.json_to_string as (n: number) => number)(fromStrNode));
            return { decoded, toStr, stringified, fromStrSer };
        } finally {
            h.resetHeap(ex, mark);
        }
    });

    expect(out.decoded).toBe(expectedJsValue);
    expect(out.toStr).toBe(expectedJson);
    expect(out.stringified).toBe(expectedJson);
    expect(out.fromStrSer).toBe(expectedJson);
}

/** Verify invalid raw JSON bytes are rejected by json_parse & jsonParse on both engines. */
function assertInvalidBytesRejected(h: SwarHarness, rawBytes: Uint8Array, label: string): void {
    const out = runBoth(h, (ex) => {
        const mark = (ex.__alloc as (n: number) => number)(0);
        try {
            const inPtr = h.allocRawBytes(ex, rawBytes);
            const domRes = h.readResult(ex, (ex.json_parse as (p: number) => number)(inPtr));
            const valRes = h.readResult(ex, (ex.jsonParse as (p: number) => number)(inPtr));
            return { domTag: domRes.tag, valTag: valRes.tag };
        } finally {
            h.resetHeap(ex, mark);
        }
    });
    expect(out, `Expected rejection for ${label}`).toEqual({ domTag: 1, valTag: 1 });
}

// ---------------------------------------------------------------------------
// 1. Clean ASCII Lengths (0..32, 63..65, 4095..4097) & All 8 Alignments
// ---------------------------------------------------------------------------

describe("Round 17 8-byte i64 SWAR JSON string scanner - clean ASCII parity", () => {
    it("matches native WASM === wasm-interpreter === JSON.parse for lengths 0..32, 63..65, 4095..4097", async () => {
        const h = await buildSwarHarness();
        const lengths = [
            ...Array.from({ length: 33 }, (_, i) => i),
            63, 64, 65,
            4095, 4096, 4097,
        ];
        for (const n of lengths) {
            const text = makeAsciiString(n);
            assertValidStringParity(h, `"${text}"`, text);
        }
    });

    it("handles every unaligned starting byte offset 0..7 modulo 8", async () => {
        const h = await buildSwarHarness();
        const payloads = [makeAsciiString(0), makeAsciiString(7), makeAsciiString(8), makeAsciiString(15), makeAsciiString(64)];
        for (let leadSpaces = 0; leadSpaces < 8; leadSpaces++) {
            const ws = " ".repeat(leadSpaces);
            for (const text of payloads) {
                assertValidStringParity(h, `${ws}"${text}"`, text);
            }
        }
    });

    it("accepts boundary printable ASCII bytes 0x20 (space) and 0x7F (DEL) at every lane 0..7", async () => {
        const h = await buildSwarHarness();
        for (const code of [0x20, 0x21, 0x23, 0x5B, 0x5D, 0x7E, 0x7F]) {
            const ch = String.fromCharCode(code);
            for (const prefixLen of [0, 8, 16]) {
                for (let lane = 0; lane < 8; lane++) {
                    const before = "a".repeat(prefixLen + lane);
                    const after = "b".repeat(15 - lane);
                    const text = `${before}${ch}${after}`;
                    assertValidStringParity(h, `"${text}"`, text);
                }
            }
        }
    });
});

// ---------------------------------------------------------------------------
// 2. Lane-Exhaustive Quote '"', Backslash '\\', and Control Chars 0x00..0x1F
// ---------------------------------------------------------------------------

describe("Round 17 8-byte i64 SWAR JSON string scanner - every byte lane 0..7", () => {
    it("stops accurately on closing quote '\"' at every lane 0..7 (word 0 and after 8+/16+ clean bytes)", async () => {
        const h = await buildSwarHarness();
        for (const baseLen of [0, 8, 16, 64]) {
            for (let lane = 0; lane < 8; lane++) {
                const text = makeAsciiString(baseLen + lane);
                // Follow closing quote with valid object structure so trailing bytes exist in the same 8-byte word
                const rawObj = `{"${text}":"${text}","z":1}`;
                const parsedJs = JSON.parse(rawObj) as Record<string, unknown>;
                const res = runBoth(h, (ex) => {
                    const mark = (ex.__alloc as (n: number) => number)(0);
                    try {
                        const inPtr = h.allocString(ex, rawObj);
                        const domRes = h.readResult(ex, (ex.json_parse as (p: number) => number)(inPtr));
                        const valRes = h.readResult(ex, (ex.jsonParse as (p: number) => number)(inPtr));
                        expect(domRes.tag).toBe(0);
                        expect(valRes.tag).toBe(0);
                        const val = h.readString(
                            ex,
                            (ex.json_field_str as (n: number, k: number) => number)(domRes.value, h.allocString(ex, text)),
                        );
                        const serialized = h.readString(ex, (ex.json_to_string as (n: number) => number)(domRes.value));
                        return { val, serialized };
                    } finally {
                        h.resetHeap(ex, mark);
                    }
                });
                expect(res.val).toBe(parsedJs[text]);
                expect(res.serialized).toBe(JSON.stringify(parsedJs));
            }
        }
    });

    it("handles backslash escape '\\' at every lane 0..7 (before and after 8+ clean bytes)", async () => {
        const h = await buildSwarHarness();
        for (const prefixWords of [0, 8, 24]) {
            for (let lane = 0; lane < 8; lane++) {
                const pre = makeAsciiString(prefixWords + lane);
                const post = makeAsciiString(17 - lane);
                // Escaped quote and escaped backslash
                assertValidStringParity(h, `"${pre}\\"${post}"`, `${pre}"${post}`);
                assertValidStringParity(h, `"${pre}\\\\${post}"`, `${pre}\\${post}`);
                assertValidStringParity(h, `"${pre}\\n${post}"`, `${pre}\n${post}`);
            }
        }
    });

    it("rejects EVERY unescaped control char 0x00..0x1F at EVERY byte lane 0..7", async () => {
        const h = await buildSwarHarness();
        for (let ctrl = 0x00; ctrl <= 0x1F; ctrl++) {
            for (const prefixWords of [0, 8]) {
                for (let lane = 0; lane < 8; lane++) {
                    const totalInner = prefixWords + 16;
                    const bytes = new Uint8Array(totalInner + 2);
                    bytes[0] = 0x22; // '"'
                    bytes.fill(0x61, 1, totalInner + 1); // 'a'
                    bytes[1 + prefixWords + lane] = ctrl;
                    bytes[totalInner + 1] = 0x22; // '"'
                    assertInvalidBytesRejected(
                        h,
                        bytes,
                        `ctrl=0x${ctrl.toString(16).padStart(2, "0")} prefix=${prefixWords} lane=${lane}`,
                    );
                }
            }
        }
    });

    it("rejects control char occurring after a valid escape + 8-byte SWAR resumption", async () => {
        const h = await buildSwarHarness();
        const bytes = encoder.encode('"abcdefgh\\n12345678\x07trailing"');
        assertInvalidBytesRejected(h, bytes, "ctrl after escape + SWAR resume");
    });

    it("round-trips json_to_string escaping for every control char 0x00..0x1F, '\"', and '\\' at every lane 0..7", async () => {
        const h = await buildSwarHarness();
        const specialCodes = [...Array.from({ length: 32 }, (_, i) => i), 0x22, 0x5C];
        for (const code of specialCodes) {
            const ch = String.fromCharCode(code);
            for (const prefixWords of [0, 8]) {
                for (let lane = 0; lane < 8; lane++) {
                    const value = `${"x".repeat(prefixWords + lane)}${ch}${"y".repeat(12 - lane)}`;
                    const expectedJson = JSON.stringify(value);
                    const out = runBoth(h, (ex) => {
                        const mark = (ex.__alloc as (n: number) => number)(0);
                        try {
                            const node = (ex.json_from_str as (p: number) => number)(h.allocString(ex, value));
                            const jsonOut = h.readString(ex, (ex.json_to_string as (n: number) => number)(node));
                            const reparsed = h.readResult(ex, (ex.json_parse as (p: number) => number)(h.allocString(ex, jsonOut)));
                            expect(reparsed.tag).toBe(0);
                            const roundTripped = h.readString(ex, (ex.json_str as (n: number) => number)(reparsed.value));
                            return { jsonOut, roundTripped };
                        } finally {
                            h.resetHeap(ex, mark);
                        }
                    });
                    expect(out.jsonOut).toBe(expectedJson);
                    expect(out.roundTripped).toBe(value);
                }
            }
        }
    });
});

// ---------------------------------------------------------------------------
// 3. RFC 8259 Escape Sequences & Multi-Byte UTF-8
// ---------------------------------------------------------------------------

describe("Round 17 8-byte i64 SWAR JSON string scanner - escapes & UTF-8 parity", () => {
    it("decodes all escape sequences and surrogate pairs at offset 0 and after clean 8+/32+ byte prefixes", async () => {
        const h = await buildSwarHarness();
        const escapeSnippets: [string, string][] = [
            ['\\"', '"'],
            ["\\\\", "\\"],
            ["\\/", "/"],
            ["\\b", "\b"],
            ["\\f", "\f"],
            ["\\n", "\n"],
            ["\\r", "\r"],
            ["\\t", "\t"],
            ["\\u0041", "A"],
            ["\\u0000", "\u0000"],
            ["\\u00e9", "é"],
            ["\\u4e2d", "中"],
            ["\\uD83D\\uDE00", "😀"],
            ["\\uD83D\\uDE80", "🚀"],
            ["\\uD834\\uDD1E", "𝄞"],
            ['\\"\\\\\\/\\b\\f\\n\\r\\t\\u0041\\uD83D\\uDE00', '"\\/\b\f\n\r\tA😀'],
        ];

        for (const prefixLen of [0, 8, 13, 32]) {
            const pre = makeAsciiString(prefixLen);
            const post = makeAsciiString(24);
            for (const [rawEsc, expected] of escapeSnippets) {
                assertValidStringParity(h, `"${pre}${rawEsc}${post}"`, `${pre}${expected}${post}`);
                assertValidStringParity(h, `"${pre}${rawEsc}"`, `${pre}${expected}`);
            }
        }

        // Lone surrogates map to U+FFFD cleanly after long prefixes too
        for (const prefixLen of [0, 16]) {
            const pre = makeAsciiString(prefixLen);
            for (const rawEsc of ["\\uD800", "\\uDC00", "\\uD83Dabc"]) {
                const rawJson = `"${pre}${rawEsc}"`;
                const expected = `${pre}${rawEsc === "\\uD83Dabc" ? "\uFFFDabc" : "\uFFFD"}`;
                const decoded = runBoth(h, (ex) => {
                    const res = h.readResult(ex, (ex.json_parse as (p: number) => number)(h.allocString(ex, rawJson)));
                    expect(res.tag).toBe(0);
                    return h.readString(ex, (ex.json_str as (n: number) => number)(res.value));
                });
                expect(decoded).toBe(expected);
            }
        }
    });

    it("rejects invalid escapes and unterminated strings after clean SWAR prefixes", async () => {
        const h = await buildSwarHarness();
        const prefix = makeAsciiString(24);
        const badInputs = [
            `"${prefix}`,
            `"${prefix}\\`,
            `"${prefix}\\"`,
            `"${prefix}\\x20"`,
            `"${prefix}\\a"`,
            `"${prefix}\\u12"`,
            `"${prefix}\\uZZZZ"`,
            `"${prefix}\\uD83D\\uZZZZ"`,
            `"${prefix}café`,
        ];
        for (const bad of badInputs) {
            assertInvalidBytesRejected(h, encoder.encode(bad), bad);
        }
    });

    it("preserves 2/3/4-byte UTF-8 at every lane 0..7 and mixed with long ASCII runs & escapes", async () => {
        const h = await buildSwarHarness();
        const utf8Samples = ["é", "ü", "中", "日本語", "😀", "🚀"];
        for (const sample of utf8Samples) {
            for (const prefixWords of [0, 8, 24]) {
                for (let lane = 0; lane < 8; lane++) {
                    const pre = makeAsciiString(prefixWords + lane);
                    const post = makeAsciiString(25 - lane);
                    const text = `${pre}${sample}${post}`;
                    assertValidStringParity(h, `"${text}"`, text);
                    // Also mix UTF-8 before and after an escape sequence
                    const mixedRaw = `"${pre}${sample}${makeAsciiString(16)}\\n${sample}${post}"`;
                    const mixedExpected = `${pre}${sample}${makeAsciiString(16)}\n${sample}${post}`;
                    assertValidStringParity(h, mixedRaw, mixedExpected);
                }
            }
        }
    });
});

// ---------------------------------------------------------------------------
// 4. Stage 2 Sentinel Extractability & 4 KB Performance Benchmark
// ---------------------------------------------------------------------------

describe("Round 17 8-byte i64 SWAR JSON string scanner - Stage 2 & 4 KB benchmark", () => {
    it("preserves Stage 2 single-body __alloc-only extractability and zero imports", async () => {
        const h = await buildSwarHarness();
        expect(WebAssembly.Module.imports(h.wasmModule)).toEqual([]);

        const targets: [string, (m: binaryen.Module) => void][] = [
            ["json_parse", generateJsonDomParse],
            ["jsonParse", generateJsonParse],
            ["jsonStringify", generateJsonStringify],
            ["json_to_string", generateJsonToString],
        ];
        for (const [name, genFn] of targets) {
            const compileWithAllocAt = (allocIdx: number): Uint8Array => {
                const m = new binaryen.Module();
                m.setMemory(1, 256, "memory");
                m.addGlobal("__heap_start", binaryen.i32, false, m.i32.const(1024));
                m.addGlobal("__heap_ptr", binaryen.i32, true, m.i32.const(1024));
                for (let i = 0; i < allocIdx; i++) {
                    m.addFunctionImport(`__pad_${i}`, "p", `p${i}`, binaryen.none, binaryen.none);
                }
                m.addFunctionImport("__alloc", "p", "__alloc", binaryen.createType([binaryen.i32]), binaryen.i32);
                genFn(m);
                const bin = m.emitBinary();
                new WebAssembly.Module(bin as BufferSource);
                return extractSingleBodyBytes(bin);
            };
            const bA = compileWithAllocAt(200);
            const bB = compileWithAllocAt(300);
            expect(bA.length, `${name}: sentinel body length mismatch`).toBe(bB.length);
            let i = 0;
            while (i < bA.length) {
                if (
                    i + 2 < bA.length
                    && bA[i] === 0x10 && bA[i + 1] === 0xC8 && bA[i + 2] === 0x01
                    && bB[i] === 0x10 && bB[i + 1] === 0xAC && bB[i + 2] === 0x02
                ) {
                    i += 3;
                } else {
                    expect(bA[i], `${name}: unexpected diff at byte ${i}`).toBe(bB[i]);
                    i++;
                }
            }
        }
    });

    it("parses and serializes 4 KB JSON base64 payload in native WASM well under 50 us", async () => {
        const h = await buildSwarHarness();
        const b64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".repeat(64);
        expect(b64.length).toBe(4096);
        const payload = JSON.stringify({ kind: "frame", data: b64, ok: true });

        // First assert native === interpreter === JSON.parse correctness
        const verified = runBoth(h, (ex) => {
            const inPtr = h.allocString(ex, payload);
            const domRes = h.readResult(ex, (ex.json_parse as (p: number) => number)(inPtr));
            const valRes = h.readResult(ex, (ex.jsonParse as (p: number) => number)(inPtr));
            expect(domRes.tag).toBe(0);
            expect(valRes.tag).toBe(0);
            const dataField = h.readString(
                ex,
                (ex.json_field_str as (n: number, k: number) => number)(domRes.value, h.allocString(ex, "data")),
            );
            const serialized = h.readString(ex, (ex.json_to_string as (n: number) => number)(domRes.value));
            return { dataField, serialized };
        });
        expect(verified.dataField).toBe(b64);
        expect(verified.serialized).toBe(payload);

        // Benchmark in native WASM with heap reset per iteration
        const ex = h.nativeExports;
        const inPtr = h.allocString(ex, payload);
        const parse = ex.json_parse as (p: number) => number;
        const validate = ex.jsonParse as (p: number) => number;
        const toString = ex.json_to_string as (n: number) => number;
        const mark = (ex.__alloc as (n: number) => number)(0);

        // Warmup
        for (let i = 0; i < 1000; i++) {
            h.resetHeap(ex, mark);
            parse(inPtr);
            validate(inPtr);
        }

        const iters = 5000;
        const t0 = performance.now();
        for (let i = 0; i < iters; i++) {
            h.resetHeap(ex, mark);
            parse(inPtr);
        }
        const parseUs = ((performance.now() - t0) * 1000) / iters;

        const rootPtr = h.readResult(ex, parse(inPtr)).value;
        const mark2 = (ex.__alloc as (n: number) => number)(0);
        const t1 = performance.now();
        for (let i = 0; i < iters; i++) {
            h.resetHeap(ex, mark2);
            toString(rootPtr);
        }
        const serUs = ((performance.now() - t1) * 1000) / iters;

        expect(parseUs).toBeLessThan(50);
        expect(serUs).toBeLessThan(50);
    });

    it("decodes 10-byte negative SLEB128 i64.const (0x8080808080808080n) identically in wasm-interpreter", async () => {
        const mod = new binaryen.Module();
        // 0x8080808080808080n has bit 63 set (signed -9187201950435737472n, 10-byte SLEB128)
        const hi = 0x80808080 | 0;
        const lo = 0x80808080 | 0;
        mod.addFunction(
            "check_const_eq",
            binaryen.createType([binaryen.i64]),
            binaryen.i32,
            [],
            mod.i64.eq(mod.local.get(0, binaryen.i64), mod.i64.const(lo, hi)),
        );
        mod.addFunctionExport("check_const_eq", "check_const_eq");
        const bytes = mod.emitBinary();

        const nativeInst = await WebAssembly.instantiate(bytes as BufferSource, {});
        const interpInst = wasmInstantiate(bytes, {});
        const val = BigInt.asIntN(64, 0x8080808080808080n);

        expect((nativeInst.instance.exports.check_const_eq as (x: bigint) => number)(val)).toBe(1);
        expect((interpInst.instance.exports.check_const_eq as (x: bigint) => number)(val)).toBe(1);
        expect((interpInst.instance.exports.check_const_eq as (x: bigint) => number)(0n)).toBe(0);
    });
});

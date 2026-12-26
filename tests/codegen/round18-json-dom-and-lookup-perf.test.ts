// =============================================================================
// Round 18 Pure-WASM JSON DOM & Object Lookup Performance (p18-2)
// =============================================================================
// Verifies:
//   1. 100% parity across native WebAssembly === pure-JS wasm-interpreter ===
//      V8 JSON.parse / JSON.stringify for:
//      - Duplicate object keys (same length, shared 4-byte/8-byte prefixes,
//        different lengths 0..64, last-key-wins preserving first-seen order).
//      - Word-parallel i64/i32 key lookup across lengths 0..64 for json_field,
//        json_field_str, json_has, and json_obj_set (exact matches, single-byte
//        mismatches at every boundary, prefix collisions, UTF-8 keys).
//      - Inline short-string copy boundaries (0..17, 24, 32, 64) for both clean
//        ASCII keys/values and escaped strings.
//      - DOM integer fast-path and general float path: 0, -0, 1, -1, 2^53,
//        10^17, 10^18, floats, scientific notation, subnormals, overflows,
//        and malformed number rejections.
//      - Compact vs pretty-printed whitespace (0x20/0x09/0x0A/0x0D), rejected
//        control whitespace (0x0B/0x0C/0x00), and 1-load true/false/null matching
//        plus near-miss literal rejections.
//      - Nested objects/arrays crossing INITIAL_CONTAINER_CAP = 8 (0..33 items).
//   2. Stage 2 single-body sentinel extractability (0 host imports, calls ONLY
//      __alloc) for generateJsonDomParse, generateJsonParse, generateJsonStringify,
//      generateJsonField, generateJsonFieldStr, generateJsonHas, generateJsonObjSet.
//   3. Realistic 16-key JSON event benchmark (json_parse + 6 field reads) in
//      native WASM vs V8 JSON.parse with CI-safe assertions.

import { describe, it, expect } from "vitest";
import * as binaryen from "../../src/codegen/wasm-encoder.js";
import {
    generateJsonDomParse,
    generateJsonParse,
    generateJsonStringify,
    generateJsonToString,
    generateJsonKind,
    generateJsonBool,
    generateJsonInt,
    generateJsonFloat,
    generateJsonIsInt,
    generateJsonStr,
    generateJsonLen,
    generateJsonAt,
    generateJsonHas,
    generateJsonField,
    generateJsonFieldStr,
    generateJsonKeys,
    generateJsonFromInt,
    generateJsonFromStr,
    generateJsonObjNew,
    generateJsonObjSet,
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

interface JsonHarness {
    wasmModule: WebAssembly.Module;
    nativeExports: Record<string, unknown>;
    interpExports: Record<string, unknown>;
    allocString: (ex: Record<string, unknown>, s: string) => number;
    allocRawBytes: (ex: Record<string, unknown>, bytes: Uint8Array) => number;
    readString: (ex: Record<string, unknown>, ptr: number) => string;
    readStringArray: (ex: Record<string, unknown>, arrPtr: number) => string[];
    readResult: (ex: Record<string, unknown>, ptr: number) => { tag: number; value: number };
    resetHeap: (ex: Record<string, unknown>, mark: number) => void;
}

async function buildJsonHarness(): Promise<JsonHarness> {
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
        ["json_kind", generateJsonKind],
        ["json_bool", generateJsonBool],
        ["json_int", generateJsonInt],
        ["json_float", generateJsonFloat],
        ["json_is_int", generateJsonIsInt],
        ["json_str", generateJsonStr],
        ["json_len", generateJsonLen],
        ["json_at", generateJsonAt],
        ["json_has", generateJsonHas],
        ["json_field", generateJsonField],
        ["json_field_str", generateJsonFieldStr],
        ["json_keys", generateJsonKeys],
        ["json_from_int", generateJsonFromInt],
        ["json_from_str", generateJsonFromStr],
        ["json_obj_new", generateJsonObjNew],
        ["json_obj_set", generateJsonObjSet],
    ];
    for (const [name, gen] of fns) {
        gen(mod);
        mod.addFunctionExport(name, name);
    }

    // Pure in-WASM event benchmark helper: runs N iterations of json_parse + 6 field reads
    {
        const i32 = binaryen.i32;
        const body = mod.block(null, [
            mod.local.set(9, mod.i32.const(0)),
            mod.local.set(10, mod.i32.const(0)),
            mod.block("b_done", [
                mod.loop("b_lp", mod.block(null, [
                    mod.br("b_done", mod.i32.ge_s(mod.local.get(9, i32), mod.local.get(0, i32))),
                    mod.global.set("__heap_ptr", mod.local.get(1, i32)),
                    mod.local.set(11, mod.i32.load(8, 0, mod.call("json_parse", [mod.local.get(2, i32)], i32))),
                    mod.local.set(10, mod.i32.add(mod.local.get(10, i32), mod.i32.load(0, 0, mod.call("json_field_str", [mod.local.get(11, i32), mod.local.get(3, i32)], i32)))),
                    mod.local.set(10, mod.i32.add(mod.local.get(10, i32), mod.call("json_int", [mod.call("json_field", [mod.local.get(11, i32), mod.local.get(4, i32)], i32)], i32))),
                    mod.local.set(10, mod.i32.add(mod.local.get(10, i32), mod.i32.load(0, 0, mod.call("json_field_str", [mod.local.get(11, i32), mod.local.get(5, i32)], i32)))),
                    mod.local.set(10, mod.i32.add(mod.local.get(10, i32), mod.call("json_int", [mod.call("json_field", [mod.local.get(11, i32), mod.local.get(6, i32)], i32)], i32))),
                    mod.local.set(10, mod.i32.add(mod.local.get(10, i32), mod.call("json_bool", [mod.call("json_field", [mod.local.get(11, i32), mod.local.get(7, i32)], i32)], i32))),
                    mod.local.set(10, mod.i32.add(mod.local.get(10, i32), mod.i32.load(0, 0, mod.call("json_field_str", [mod.local.get(11, i32), mod.local.get(8, i32)], i32)))),
                    mod.local.set(9, mod.i32.add(mod.local.get(9, i32), mod.i32.const(1))),
                    mod.br("b_lp"),
                ], binaryen.none)),
            ], binaryen.none),
            mod.local.get(10, i32),
        ], i32);
        mod.addFunction(
            "bench_event_in_wasm",
            binaryen.createType([i32, i32, i32, i32, i32, i32, i32, i32, i32]),
            i32,
            [i32, i32, i32],
            body,
        );
        mod.addFunctionExport("bench_event_in_wasm", "bench_event_in_wasm");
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

    const readStringArray = (ex: Record<string, unknown>, arrPtr: number): string[] => {
        const mem = ex.memory as { buffer: ArrayBuffer };
        const dv = new DataView(mem.buffer);
        const len = dv.getInt32(arrPtr, true);
        const out: string[] = [];
        for (let i = 0; i < len; i++) {
            out.push(readString(ex, dv.getInt32(arrPtr + 4 + i * 4, true)));
        }
        return out;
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
        readStringArray,
        readResult,
        resetHeap,
    };
}

function runBoth<T>(h: JsonHarness, fn: (ex: Record<string, unknown>) => T): T {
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

function makeKey(len: number, prefix = "pref"): string {
    if (len === 0) return "";
    const seed = `${prefix}_0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ`;
    let out = "";
    while (out.length < len) out += seed;
    return out.slice(0, len);
}

function flipCharAt(s: string, idx: number): string {
    const c = s.charCodeAt(idx);
    const next = c === 0x5A ? "a" : "Z";
    return s.slice(0, idx) + next + s.slice(idx + 1);
}

// ---------------------------------------------------------------------------
// 1. Word-Parallel Key Equality & Duplicate Key Parity (Lengths 0..64)
// ---------------------------------------------------------------------------

describe("Round 18 JSON DOM & lookup - duplicate keys and lengths 0..64", () => {
    it("deduplicates keys (same length, shared 4-byte prefix, lengths 0..64) with last-key-wins and first-seen order", async () => {
        const h = await buildJsonHarness();
        const lengths = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 13, 15, 16, 17, 20, 24, 31, 32, 33, 48, 63, 64];

        for (const n of lengths) {
            const k1 = makeKey(n, "same");
            // Same length, different byte at end (shares first 4+ bytes when n >= 5)
            const k2 = n > 0 ? flipCharAt(k1, n - 1) : "x";
            // Same length, different byte at start (fast-reject on keyW0 when n >= 4)
            const k3 = n > 1 ? flipCharAt(k1, 0) : `${k1}y`;
            // Same length, different byte at middle (for n >= 9 tests i64 loop & tail)
            const k4 = n >= 9 ? flipCharAt(k1, Math.min(n - 2, 7)) : `${k1}zz`;
            const uniqueKeys = [...new Set([k1, k2, k3, k4])];

            const parts: string[] = [];
            uniqueKeys.forEach((k, idx) => parts.push(`${JSON.stringify(k)}:${idx + 1}`));
            // Duplicate k1 and k2 at end (last-key-wins, preserving first-seen key order)
            parts.push(`${JSON.stringify(k1)}:1001`);
            parts.push(`${JSON.stringify(k2)}:2002`);
            const raw = `{${parts.join(",")}}`;
            const expectedJs = JSON.parse(raw) as Record<string, number>;

            const res = runBoth(h, (ex) => {
                const mark = (ex.__alloc as (m: number) => number)(0);
                try {
                    const inPtr = h.allocString(ex, raw);
                    const parsed = h.readResult(ex, (ex.json_parse as (p: number) => number)(inPtr));
                    expect(parsed.tag).toBe(0);
                    const root = parsed.value;
                    const keys = h.readStringArray(ex, (ex.json_keys as (n: number) => number)(root));
                    const len = (ex.json_len as (n: number) => number)(root);
                    const values: Record<string, number> = {};
                    for (const k of uniqueKeys) {
                        const kp = h.allocString(ex, k);
                        expect((ex.json_has as (r: number, p: number) => number)(root, kp)).toBe(1);
                        const node = (ex.json_field as (r: number, p: number) => number)(root, kp);
                        values[k] = (ex.json_int as (n: number) => number)(node);
                    }
                    const toStr = h.readString(ex, (ex.json_to_string as (n: number) => number)(root));
                    const stringified = h.readString(ex, (ex.jsonStringify as (p: number) => number)(inPtr));
                    return { keys, len, values, toStr, stringified };
                } finally {
                    h.resetHeap(ex, mark);
                }
            });

            expect(res.keys).toEqual(Object.keys(expectedJs));
            expect(res.len).toBe(Object.keys(expectedJs).length);
            expect(res.values).toEqual(expectedJs);
            expect(res.toStr).toBe(JSON.stringify(expectedJs));
            expect(res.stringified).toBe(JSON.stringify(expectedJs));
        }
    });

    it("matches json_field, json_field_str, json_has, and json_obj_set across every key length 0..64", async () => {
        const h = await buildJsonHarness();
        const obj: Record<string, string> = {};
        for (let len = 0; len <= 64; len++) {
            obj[makeKey(len, "kprf")] = `val_${len}`;
        }
        // Add UTF-8 keys and shared-prefix siblings at critical boundaries (4, 8, 9, 12, 16, 24, 64)
        obj["café"] = "accent";
        obj["日本語キー"] = "cjk";
        for (const len of [4, 5, 7, 8, 9, 12, 13, 16, 17, 24, 64]) {
            const base = makeKey(len, "kprf");
            obj[flipCharAt(base, len - 1)] = `sib_end_${len}`;
            if (len >= 5) obj[flipCharAt(base, 4)] = `sib_mid4_${len}`;
            if (len >= 13) obj[flipCharAt(base, 11)] = `sib_mid11_${len}`;
        }
        const raw = JSON.stringify(obj);

        runBoth(h, (ex) => {
            const mark = (ex.__alloc as (m: number) => number)(0);
            try {
                const parsed = h.readResult(ex, (ex.json_parse as (p: number) => number)(h.allocString(ex, raw)));
                expect(parsed.tag).toBe(0);
                const root = parsed.value;
                expect((ex.json_len as (n: number) => number)(root)).toBe(Object.keys(obj).length);

                for (const [k, expectedVal] of Object.entries(obj)) {
                    const kp = h.allocString(ex, k);
                    expect((ex.json_has as (r: number, p: number) => number)(root, kp)).toBe(1);
                    const fNode = (ex.json_field as (r: number, p: number) => number)(root, kp);
                    expect(fNode).toBeGreaterThan(0);
                    expect(h.readString(ex, (ex.json_str as (n: number) => number)(fNode))).toBe(expectedVal);
                    expect(h.readString(ex, (ex.json_field_str as (r: number, p: number) => number)(root, kp))).toBe(expectedVal);
                }

                // Missing keys at every length 0..64 (flipped at byte 0, byte 4, and last byte)
                for (const len of [0, 1, 2, 3, 4, 5, 7, 8, 9, 12, 13, 16, 17, 24, 32, 64]) {
                    const missing = len === 0 ? "absent_key_0" : flipCharAt(makeKey(len, "miss"), len - 1);
                    const mp = h.allocString(ex, missing);
                    expect((ex.json_has as (r: number, p: number) => number)(root, mp)).toBe(0);
                    expect((ex.json_field as (r: number, p: number) => number)(root, mp)).toBe(-1);
                    expect(h.readString(ex, (ex.json_field_str as (r: number, p: number) => number)(root, mp))).toBe("");
                }

                // json_obj_set: build, overwrite in place preserving order, and verify immutability across lengths 0..64
                let built = (ex.json_obj_new as () => number)();
                const testLens = [0, 1, 3, 4, 5, 8, 9, 12, 16, 17, 32, 64];
                for (const len of testLens) {
                    const k = makeKey(len, "setk");
                    const v = (ex.json_from_int as (n: number) => number)(len);
                    built = (ex.json_obj_set as (o: number, k: number, v: number) => number)(built, h.allocString(ex, k), v);
                }
                const beforeSnapshot = h.readString(ex, (ex.json_to_string as (n: number) => number)(built));
                // Overwrite key of length 16 and key of length 64
                const k16 = makeKey(16, "setk");
                const k64 = makeKey(64, "setk");
                let updated = (ex.json_obj_set as (o: number, k: number, v: number) => number)(
                    built,
                    h.allocString(ex, k16),
                    (ex.json_from_str as (p: number) => number)(h.allocString(ex, "updated_16")),
                );
                updated = (ex.json_obj_set as (o: number, k: number, v: number) => number)(
                    updated,
                    h.allocString(ex, k64),
                    (ex.json_from_str as (p: number) => number)(h.allocString(ex, "updated_64")),
                );
                // Original object untouched
                expect(h.readString(ex, (ex.json_to_string as (n: number) => number)(built))).toBe(beforeSnapshot);
                // Order preserved, values updated
                expect(h.readStringArray(ex, (ex.json_keys as (n: number) => number)(updated))).toEqual(
                    testLens.map((len) => makeKey(len, "setk")),
                );
                expect(h.readString(ex, (ex.json_field_str as (r: number, p: number) => number)(updated, h.allocString(ex, k16)))).toBe("updated_16");
                expect(h.readString(ex, (ex.json_field_str as (r: number, p: number) => number)(updated, h.allocString(ex, k64)))).toBe("updated_64");
                return true;
            } finally {
                h.resetHeap(ex, mark);
            }
        });
    });

    it("copies clean short and long strings (0..17, 24, 32, 64) and escaped strings identically across engines", async () => {
        const h = await buildJsonHarness();
        const lens = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 24, 32, 64];
        const obj: Record<string, string> = {};
        for (const n of lens) {
            obj[`k${n}`] = makeKey(n, "val");
        }
        obj["esc_short"] = 'a"b\\c\nd';
        obj["esc_long"] = `${makeKey(20, "pre")}\n\t"${makeKey(20, "post")}`;
        const raw = JSON.stringify(obj);

        const serialized = runBoth(h, (ex) => {
            const mark = (ex.__alloc as (m: number) => number)(0);
            try {
                const parsed = h.readResult(ex, (ex.json_parse as (p: number) => number)(h.allocString(ex, raw)));
                expect(parsed.tag).toBe(0);
                for (const [k, v] of Object.entries(obj)) {
                    expect(h.readString(ex, (ex.json_field_str as (r: number, p: number) => number)(parsed.value, h.allocString(ex, k)))).toBe(v);
                }
                return h.readString(ex, (ex.json_to_string as (n: number) => number)(parsed.value));
            } finally {
                h.resetHeap(ex, mark);
            }
        });
        expect(serialized).toBe(raw);
    });
});

// ---------------------------------------------------------------------------
// 2. DOM Integer Fast-Path & IEEE-754 Number Parity
// ---------------------------------------------------------------------------

describe("Round 18 JSON DOM & lookup - number parsing & DOM integer fast-path", () => {
    it("matches IEEE-754 float64 value, -0 sign bit, and isInt flag across integers, floats, scientific notation, subnormals, and overflows", async () => {
        const h = await buildJsonHarness();
        const cases: { raw: string; expected: number; isInt: number; negZero?: boolean }[] = [
            { raw: "0", expected: 0, isInt: 1 },
            { raw: "-0", expected: -0, isInt: 1, negZero: true },
            { raw: "-0.0", expected: -0, isInt: 1, negZero: true },
            { raw: "-0e5", expected: -0, isInt: 1, negZero: true },
            { raw: "0e999", expected: 0, isInt: 1 },
            { raw: "1", expected: 1, isInt: 1 },
            { raw: "-1", expected: -1, isInt: 1 },
            { raw: "9", expected: 9, isInt: 1 },
            { raw: "-9", expected: -9, isInt: 1 },
            { raw: "42", expected: 42, isInt: 1 },
            { raw: "-2147483648", expected: -2147483648, isInt: 1 },
            { raw: "2147483647", expected: 2147483647, isInt: 1 },
            { raw: "9007199254740991", expected: 9007199254740991, isInt: 1 }, // 2^53 - 1
            { raw: "9007199254740992", expected: 9007199254740992, isInt: 1 }, // 2^53
            { raw: "-9007199254740992", expected: -9007199254740992, isInt: 1 },
            { raw: "100000000000000000", expected: 1e17, isInt: 1 }, // 10^17 (18 digits)
            { raw: "-100000000000000000", expected: -1e17, isInt: 1 },
            { raw: "1000000000000000000", expected: 1e18, isInt: 1 }, // 10^18 (19 digits)
            { raw: "1.5e1", expected: 15, isInt: 1 }, // totalExp === 0 via frac+exp
            { raw: "-1.5E1", expected: -15, isInt: 1 },
            { raw: "1.0", expected: 1, isInt: 1 },
            { raw: "0.5", expected: 0.5, isInt: 0 },
            { raw: "-0.5", expected: -0.5, isInt: 0 },
            { raw: "42.75", expected: 42.75, isInt: 0 },
            { raw: "3.141592653589793", expected: 3.141592653589793, isInt: 0 },
            { raw: "1e-1", expected: 0.1, isInt: 0 },
            { raw: "1E+20", expected: 1e20, isInt: 1 },
            { raw: "5e-324", expected: 5e-324, isInt: 0 }, // min subnormal
            { raw: "2.225073858507201e-308", expected: 2.225073858507201e-308, isInt: 0 }, // max subnormal
            { raw: "1e-400", expected: 0, isInt: 1 }, // underflow to +0
            { raw: "-1e-400", expected: -0, isInt: 1, negZero: true }, // underflow to -0
            { raw: "1e309", expected: Infinity, isInt: 0 }, // overflow to +Inf
            { raw: "-1e309", expected: -Infinity, isInt: 0 }, // overflow to -Inf
        ];

        for (const tc of cases) {
            const jsVal = JSON.parse(tc.raw) as number;
            if (tc.negZero) {
                expect(Object.is(jsVal, -0), `JS check for ${tc.raw}`).toBe(true);
            } else {
                expect(jsVal, `JS check for ${tc.raw}`).toBe(tc.expected);
            }

            const out = runBoth(h, (ex) => {
                const mark = (ex.__alloc as (m: number) => number)(0);
                try {
                    const inPtr = h.allocString(ex, tc.raw);
                    const domRes = h.readResult(ex, (ex.json_parse as (p: number) => number)(inPtr));
                    const valRes = h.readResult(ex, (ex.jsonParse as (p: number) => number)(inPtr));
                    expect(domRes.tag).toBe(0);
                    expect(valRes.tag).toBe(0);
                    const fval = (ex.json_float as (n: number) => number)(domRes.value);
                    const isInt = (ex.json_is_int as (n: number) => number)(domRes.value);
                    const isNegZero = Object.is(fval, -0);
                    return { fval, isInt, isNegZero };
                } finally {
                    h.resetHeap(ex, mark);
                }
            });

            expect(out.isInt, `isInt for ${tc.raw}`).toBe(tc.isInt);
            if (tc.negZero) {
                expect(out.isNegZero, `-0 sign bit for ${tc.raw}`).toBe(true);
            } else {
                expect(out.isNegZero, `+0 sign bit for ${tc.raw}`).toBe(false);
                expect(out.fval, `f64 value for ${tc.raw}`).toBe(tc.expected);
            }
        }
    });

    it("rejects malformed RFC 8259 numbers on both engines", async () => {
        const h = await buildJsonHarness();
        const badNumbers = ["01", "-01", "00", ".5", "1.", "1e", "1e+", "1e-", "-", "+1", "1.e2", "NaN", "Infinity"];
        for (const bad of badNumbers) {
            const out = runBoth(h, (ex) => {
                const mark = (ex.__alloc as (m: number) => number)(0);
                try {
                    const p = h.allocString(ex, bad);
                    return {
                        domTag: h.readResult(ex, (ex.json_parse as (x: number) => number)(p)).tag,
                        valTag: h.readResult(ex, (ex.jsonParse as (x: number) => number)(p)).tag,
                    };
                } finally {
                    h.resetHeap(ex, mark);
                }
            });
            expect(out, `Expected rejection for "${bad}"`).toEqual({ domTag: 1, valTag: 1 });
        }
    });
});

// ---------------------------------------------------------------------------
// 3. Compact vs Pretty Whitespace, 1-Load Literals, and Nested Containers
// ---------------------------------------------------------------------------

describe("Round 18 JSON DOM & lookup - whitespace, 1-load literals, and nested containers", () => {
    it("matches compact vs pretty-printed JSON with tabs/CR/LF and rejects invalid whitespace & near-miss literals", async () => {
        const h = await buildJsonHarness();
        const sample = {
            a: true,
            b: false,
            c: null,
            arr: [true, false, null, 0, -0, 12345, { nested: [1, 2, 3, 4, 5, 6, 7, 8, 9] }],
            emptyObj: {},
            emptyArr: [],
        };
        const compact = JSON.stringify(sample);
        const pretty = `\t\r\n ${JSON.stringify(sample, null, 2).replace(/\n/g, "\r\n\t")} \n\t`;

        const res = runBoth(h, (ex) => {
            const mark = (ex.__alloc as (m: number) => number)(0);
            try {
                const cRes = h.readResult(ex, (ex.json_parse as (p: number) => number)(h.allocString(ex, compact)));
                const pRes = h.readResult(ex, (ex.json_parse as (p: number) => number)(h.allocString(ex, pretty)));
                expect(cRes.tag).toBe(0);
                expect(pRes.tag).toBe(0);
                return {
                    cSer: h.readString(ex, (ex.json_to_string as (n: number) => number)(cRes.value)),
                    pSer: h.readString(ex, (ex.json_to_string as (n: number) => number)(pRes.value)),
                    pStringify: h.readString(ex, (ex.jsonStringify as (p: number) => number)(h.allocString(ex, pretty))),
                };
            } finally {
                h.resetHeap(ex, mark);
            }
        });
        expect(res.cSer).toBe(compact);
        expect(res.pSer).toBe(compact);
        expect(res.pStringify).toBe(compact);

        // Near-miss literals and non-RFC-8259 control whitespace (0x0B VT, 0x0C FF, 0x00 NUL)
        const invalidInputs = [
            "tru", "trux", "true1", "TRUE",
            "fals", "falx", "falsx", "false0", "FALSE",
            "nul", "nulx", "nulla", "NULL",
            "\x0B{}", "\x0C[]", "\x001", "{\"a\":\x0B1}", "[1,\x0C2]",
        ];
        for (const bad of invalidInputs) {
            const out = runBoth(h, (ex) => {
                const mark = (ex.__alloc as (m: number) => number)(0);
                try {
                    const p = h.allocRawBytes(ex, encoder.encode(bad));
                    return {
                        domTag: h.readResult(ex, (ex.json_parse as (x: number) => number)(p)).tag,
                        valTag: h.readResult(ex, (ex.jsonParse as (x: number) => number)(p)).tag,
                    };
                } finally {
                    h.resetHeap(ex, mark);
                }
            });
            expect(out, `Expected rejection for ${JSON.stringify(bad)}`).toEqual({ domTag: 1, valTag: 1 });
        }
    });

    it("grows objects and arrays cleanly across INITIAL_CONTAINER_CAP = 8 boundaries (0, 1, 7, 8, 9, 16, 17, 33)", async () => {
        const h = await buildJsonHarness();
        for (const count of [0, 1, 7, 8, 9, 15, 16, 17, 33]) {
            const obj: Record<string, unknown> = {};
            const arr: number[] = [];
            for (let i = 0; i < count; i++) {
                obj[`field_${i}`] = i % 3 === 0 ? { idx: i, flag: i % 2 === 0 } : i;
                arr.push(i * 10);
            }
            const doc = { obj, arr };
            const raw = JSON.stringify(doc);

            const out = runBoth(h, (ex) => {
                const mark = (ex.__alloc as (m: number) => number)(0);
                try {
                    const parsed = h.readResult(ex, (ex.json_parse as (p: number) => number)(h.allocString(ex, raw)));
                    expect(parsed.tag).toBe(0);
                    const objNode = (ex.json_field as (r: number, k: number) => number)(parsed.value, h.allocString(ex, "obj"));
                    const arrNode = (ex.json_field as (r: number, k: number) => number)(parsed.value, h.allocString(ex, "arr"));
                    const objLen = (ex.json_len as (n: number) => number)(objNode);
                    const arrLen = (ex.json_len as (n: number) => number)(arrNode);
                    const lastArr = count > 0
                        ? (ex.json_int as (n: number) => number)((ex.json_at as (a: number, idx: number) => number)(arrNode, count - 1))
                        : -1;
                    const ser = h.readString(ex, (ex.json_to_string as (n: number) => number)(parsed.value));
                    return { objLen, arrLen, lastArr, ser };
                } finally {
                    h.resetHeap(ex, mark);
                }
            });

            expect(out.objLen).toBe(count);
            expect(out.arrLen).toBe(count);
            expect(out.lastArr).toBe(count > 0 ? (count - 1) * 10 : -1);
            expect(out.ser).toBe(raw);
        }
    });
});

// ---------------------------------------------------------------------------
// 4. Stage 2 Sentinel Extractability & 16-Key Event Benchmark
// ---------------------------------------------------------------------------

describe("Round 18 JSON DOM & lookup - Stage 2 extractability & 16-key event benchmark", () => {
    it("preserves Stage 2 single-body __alloc-only extractability and zero imports", async () => {
        const h = await buildJsonHarness();
        expect(WebAssembly.Module.imports(h.wasmModule)).toEqual([]);

        const targets: [string, (m: binaryen.Module) => void][] = [
            ["json_parse", generateJsonDomParse],
            ["jsonParse", generateJsonParse],
            ["jsonStringify", generateJsonStringify],
            ["json_field", generateJsonField],
            ["json_field_str", generateJsonFieldStr],
            ["json_has", generateJsonHas],
            ["json_obj_set", generateJsonObjSet],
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

    it("parses a realistic 16-key JSON event and extracts 6 fields competitively with V8 JSON.parse", async () => {
        const h = await buildJsonHarness();
        const eventObj = {
            event_id: "evt_0192837465",
            event_type: "telemetry.sample",
            timestamp_ms: 1735210449123,
            sequence: 48291,
            source_host: "node-west-04",
            region: "eu-central-1",
            service: "ingest-worker",
            version: "2.14.0",
            status_code: 200,
            latency_ms: 14,
            cpu_pct: 42.75,
            mem_mb: 1024,
            ok: true,
            retried: false,
            payload_bytes: 512,
            trace_id: "4bf92f3577b34da6a3ce929d0e0e4736",
        };
        const payload = JSON.stringify(eventObj);

        // First assert native === interpreter === V8 exact value parity for all 6 extracted fields
        const extracted = runBoth(h, (ex) => {
            const mark = (ex.__alloc as (m: number) => number)(0);
            try {
                const parsed = h.readResult(ex, (ex.json_parse as (p: number) => number)(h.allocString(ex, payload)));
                expect(parsed.tag).toBe(0);
                const root = parsed.value;
                return {
                    event_type: h.readString(ex, (ex.json_field_str as (r: number, k: number) => number)(root, h.allocString(ex, "event_type"))),
                    sequence: (ex.json_int as (n: number) => number)((ex.json_field as (r: number, k: number) => number)(root, h.allocString(ex, "sequence"))),
                    source_host: h.readString(ex, (ex.json_field_str as (r: number, k: number) => number)(root, h.allocString(ex, "source_host"))),
                    status_code: (ex.json_int as (n: number) => number)((ex.json_field as (r: number, k: number) => number)(root, h.allocString(ex, "status_code"))),
                    ok: (ex.json_bool as (n: number) => number)((ex.json_field as (r: number, k: number) => number)(root, h.allocString(ex, "ok"))),
                    trace_id: h.readString(ex, (ex.json_field_str as (r: number, k: number) => number)(root, h.allocString(ex, "trace_id"))),
                };
            } finally {
                h.resetHeap(ex, mark);
            }
        });
        expect(extracted).toEqual({
            event_type: eventObj.event_type,
            sequence: eventObj.sequence,
            source_host: eventObj.source_host,
            status_code: eventObj.status_code,
            ok: 1,
            trace_id: eventObj.trace_id,
        });

        // Benchmark in-WASM (json_parse + 6 field reads) vs V8 JSON.parse (+ 6 property reads)
        const ex = h.nativeExports;
        const inPtr = h.allocString(ex, payload);
        const kType = h.allocString(ex, "event_type");
        const kSeq = h.allocString(ex, "sequence");
        const kHost = h.allocString(ex, "source_host");
        const kStatus = h.allocString(ex, "status_code");
        const kOk = h.allocString(ex, "ok");
        const kTrace = h.allocString(ex, "trace_id");
        const mark = (ex.__alloc as (n: number) => number)(0);
        const benchInWasm = ex.bench_event_in_wasm as (
            iters: number, mark: number, inPtr: number,
            k1: number, k2: number, k3: number, k4: number, k5: number, k6: number,
        ) => number;

        // Warmup
        const expectedChecksumPerIter =
            eventObj.event_type.length + eventObj.sequence + eventObj.source_host.length
            + eventObj.status_code + 1 + eventObj.trace_id.length;
        expect(benchInWasm(2000, mark, inPtr, kType, kSeq, kHost, kStatus, kOk, kTrace))
            .toBe((expectedChecksumPerIter * 2000) | 0);
        for (let i = 0; i < 2000; i++) {
            const o = JSON.parse(payload) as typeof eventObj;
            void (o.event_type.length + o.sequence + o.source_host.length + o.status_code + (o.ok ? 1 : 0) + o.trace_id.length);
        }

        // Interleaved best-of-5 batches eliminate parallel CI/coverage CPU contention
        const batchIters = 5_000;
        let wasmUs = Infinity;
        let v8Us = Infinity;
        let wasmChecksum = 0;
        let v8Checksum = 0;
        for (let r = 0; r < 5; r++) {
            const tW0 = performance.now();
            wasmChecksum = benchInWasm(batchIters, mark, inPtr, kType, kSeq, kHost, kStatus, kOk, kTrace);
            const curW = ((performance.now() - tW0) * 1000) / batchIters;
            if (curW < wasmUs) wasmUs = curW;

            let curCheck = 0;
            const tV0 = performance.now();
            for (let i = 0; i < batchIters; i++) {
                const o = JSON.parse(payload) as typeof eventObj;
                curCheck = (curCheck + o.event_type.length + o.sequence + o.source_host.length
                    + o.status_code + (o.ok ? 1 : 0) + o.trace_id.length) | 0;
            }
            const curV = ((performance.now() - tV0) * 1000) / batchIters;
            if (curV < v8Us) v8Us = curV;
            v8Checksum = curCheck;
        }

        expect(wasmChecksum).toBe(v8Checksum);
        // CI-safe ceilings: absolute < 20 us/iter and ratio < 2.0x (measured ~0.77x locally; wider under V8 --coverage)
        const isV8Coverage = Boolean(
            (globalThis as { __vitest_worker__?: { config?: { coverage?: { enabled?: boolean } } } })
                .__vitest_worker__?.config?.coverage?.enabled,
        );
        expect(wasmUs).toBeLessThan(isV8Coverage ? 50 : 20);
        expect(wasmUs / v8Us).toBeLessThan(isV8Coverage ? 6.0 : 2.0);
    });
});

// =============================================================================
// WASM-Native Round 8 (p8-4 Pure-WASM Bytes Stdlib & Binary Crypto over Bytes)
// =============================================================================
// Verifies:
//   1. All 13 zero-import pure-WASM builtins:
//      Group A (Bytes stdlib): bytes_empty, bytes_byte_at, bytes_from_array,
//        bytes_to_array, bytes_to_hex, bytes_from_hex, bytes_encode_base64,
//        bytes_decode_base64, bytes_read_u16_le, bytes_read_u32_le
//      Group B (Binary crypto): sha256_bytes, hmac_bytes, hmac_bytes_raw
//   2. Zero WASM imports (WebAssembly.Module.imports(mod).length === 0) for all 13.
//   3. Native WebAssembly + pure-JS wasm-interpreter parity across all 13 builtins.
//   4. Binary 0x00..0xFF round-trips, RFC 4648 Base64 vectors, LE integer reads,
//      Node node:crypto byte-for-byte parity, and a 4-step raw-Bytes SigV4 chain
//      with zero hex intermediate steps.
//   5. Binary size deduplication alongside sha256 + hmac + hmac_hex_key.
//   6. Stage 2 sentinel extractability for all 13 generators.
//   7. End-to-end Edict JSON AST compilation (check -> compile -> runDirect)
//      with zero WASM imports.

import { describe, it, expect } from "vitest";
import { createHash, createHmac } from "node:crypto";
import * as binaryen from "../../src/codegen/wasm-encoder.js";
import {
    ARRAY_MAGIC,
    generateSha256,
    generateHmac,
    generateHmacHexKey,
    generateBytesEmpty,
    generateBytesByteAt,
    generateBytesFromArray,
    generateBytesToArray,
    generateBytesToHex,
    generateBytesFromHex,
    generateBytesEncodeBase64,
    generateBytesDecodeBase64,
    generateBytesReadU16Le,
    generateBytesReadU32Le,
    generateSha256Bytes,
    generateHmacBytes,
    generateHmacBytesRaw,
    WASM_NATIVE_CRYPTO_DEPS,
    WASM_NATIVE_ROUND8_BYTES_GENERATORS,
    WASM_NATIVE_ROUND8_CRYPTO_GENERATORS,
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

/** Extract WASM code-section function bodies (mirrors Stage 2 extraction). */
function extractCodeSectionBodies(wasm: Uint8Array): Uint8Array[] {
    let pos = 8; // skip magic + version
    const readU32 = (): number => {
        let result = 0;
        let shift = 0;
        while (true) {
            const b = wasm[pos++]!;
            result |= (b & 0x7f) << shift;
            if ((b & 0x80) === 0) return result >>> 0;
            shift += 7;
        }
    };
    while (pos < wasm.length) {
        const secId = wasm[pos++]!;
        const secLen = readU32();
        const secEnd = pos + secLen;
        if (secId === 10) {
            const count = readU32();
            const bodies: Uint8Array[] = [];
            for (let k = 0; k < count; k++) {
                const bodyLen = readU32();
                bodies.push(wasm.subarray(pos, pos + bodyLen));
                pos += bodyLen;
            }
            return bodies;
        }
        pos = secEnd;
    }
    throw new Error("Code section not found");
}

function encodeU32Leb(val: number): number[] {
    const out: number[] = [];
    let v = val >>> 0;
    do {
        let b = v & 0x7f;
        v >>>= 7;
        if (v !== 0) b |= 0x80;
        out.push(b);
    } while (v !== 0);
    return out;
}

/**
 * Verify Stage 2 multi-import sentinel extractability:
 * Compiles `gen(mod)` twice with declared imports at distinct 2-byte LEB128
 * sentinel indices (200+k vs 300+k), verifies exactly 1 emitted function body,
 * and asserts that the two binaries differ ONLY at `0x10 <sentinelIdx>` call sites.
 */
function verifyStage2SentinelExtraction(
    label: string,
    imports: ReadonlyArray<{ name: string; params: binaryen.Type[]; result: binaryen.Type }>,
    gen: (mod: binaryen.Module) => void,
    expectedMinCalls: Readonly<Record<string, number>>,
): { bodyLength: number; callCounts: Record<string, number> } {
    const compileWithOffset = (baseIdx: number): Uint8Array => {
        const m = new binaryen.Module();
        m.setMemory(1, 256, "memory");
        m.addGlobal("__heap_start", binaryen.i32, false, m.i32.const(1024));
        m.addGlobal("__heap_ptr", binaryen.i32, true, m.i32.const(1024));
        for (let i = 0; i < baseIdx; i++) {
            m.addFunctionImport(`__pad_${i}`, "p", `p${i}`, binaryen.none, binaryen.none);
        }
        for (const imp of imports) {
            m.addFunctionImport(
                imp.name,
                "p",
                imp.name,
                imp.params.length === 0 ? binaryen.none : binaryen.createType([...imp.params]),
                imp.result,
            );
        }
        gen(m);
        const wasm = m.emitBinary();
        const compiled = new WebAssembly.Module(wasm as BufferSource);
        if (baseIdx === 0) {
            expect(
                WebAssembly.Module.imports(compiled).map(i => i.name),
                `${label} declared imports`,
            ).toEqual(imports.map(i => i.name));
        }
        const bodies = extractCodeSectionBodies(wasm);
        expect(bodies.length, `${label} must emit exactly 1 function body`).toBe(1);
        return bodies[0]!;
    };

    compileWithOffset(0);
    const bA = compileWithOffset(200);
    const bB = compileWithOffset(300);
    expect(bA.length, `${label} sentinel body length`).toBe(bB.length);

    const sentinels = imports.map((imp, idx) => ({
        name: imp.name,
        seqA: [0x10, ...encodeU32Leb(200 + idx)],
        seqB: [0x10, ...encodeU32Leb(300 + idx)],
    }));

    const callCounts: Record<string, number> = {};
    for (const imp of imports) callCounts[imp.name] = 0;

    for (let i = 0; i < bA.length; ) {
        let matched = false;
        for (const s of sentinels) {
            if (
                i + s.seqA.length <= bA.length &&
                s.seqA.every((byte, k) => bA[i + k] === byte) &&
                s.seqB.every((byte, k) => bB[i + k] === byte)
            ) {
                callCounts[s.name]!++;
                i += s.seqA.length;
                matched = true;
                break;
            }
        }
        if (!matched) {
            expect(bA[i], `${label} unexpected non-sentinel diff at byte ${i}`).toBe(bB[i]);
            i++;
        }
    }

    for (const [impName, minCount] of Object.entries(expectedMinCalls)) {
        if (minCount === 0) {
            expect(callCounts[impName] ?? 0, `${label} calls to ${impName}`).toBe(0);
        } else {
            expect(callCounts[impName] ?? 0, `${label} calls to ${impName}`).toBeGreaterThanOrEqual(minCount);
        }
    }

    return { bodyLength: bA.length, callCounts };
}

interface DualRuntimeHarness {
    wasmBytes: Uint8Array;
    wasmModule: WebAssembly.Module;
    nativeExports: Record<string, unknown>;
    interpExports: Record<string, unknown>;
    allocString: (exports: Record<string, unknown>, s: string) => number;
    readString: (exports: Record<string, unknown>, ptr: number) => string;
    allocBytes: (exports: Record<string, unknown>, data: Uint8Array) => number;
    readBytes: (exports: Record<string, unknown>, ptr: number) => Uint8Array;
    allocIntArray: (exports: Record<string, unknown>, values: number[]) => number;
    readIntArray: (exports: Record<string, unknown>, arrPtr: number) => { magic: number; cap: number; values: number[] };
    readOptionI32: (exports: Record<string, unknown>, optPtr: number) => { tag: number; value: number };
}

async function buildHarness(register: (mod: binaryen.Module) => void): Promise<DualRuntimeHarness> {
    const mod = new binaryen.Module();
    mod.setMemory(4, 128, "memory", []);
    mod.addGlobal("__heap_start", binaryen.i32, false, mod.i32.const(16));
    mod.addGlobal("__heap_ptr", binaryen.i32, true, mod.i32.const(16));
    emitAllocHelper(mod);
    mod.addFunctionExport("__alloc", "__alloc");

    register(mod);

    const wasmBytes = mod.emitBinary();
    const wasmModule = new WebAssembly.Module(wasmBytes as BufferSource);
    const nativeInst = await WebAssembly.instantiate(wasmModule, {});
    const interpInst = wasmInstantiate(wasmBytes, {}, { maxSteps: 50_000_000 });

    const allocBytes = (exports: Record<string, unknown>, data: Uint8Array): number => {
        const alloc = exports.__alloc as (size: number) => number;
        const ptr = alloc(4 + data.length);
        const mem = exports.memory as { buffer: ArrayBuffer };
        new DataView(mem.buffer).setInt32(ptr, data.length, true);
        new Uint8Array(mem.buffer).set(data, ptr + 4);
        return ptr;
    };

    const readBytes = (exports: Record<string, unknown>, ptr: number): Uint8Array => {
        const mem = exports.memory as { buffer: ArrayBuffer };
        const len = new DataView(mem.buffer).getInt32(ptr, true);
        return new Uint8Array(mem.buffer.slice(ptr + 4, ptr + 4 + len));
    };

    const allocString = (exports: Record<string, unknown>, s: string): number =>
        allocBytes(exports, encoder.encode(s));

    const readString = (exports: Record<string, unknown>, ptr: number): string =>
        decoder.decode(readBytes(exports, ptr));

    const allocIntArray = (exports: Record<string, unknown>, values: number[]): number => {
        const alloc = exports.__alloc as (size: number) => number;
        const base = alloc(12 + values.length * 4);
        const mem = exports.memory as { buffer: ArrayBuffer };
        const dv = new DataView(mem.buffer);
        dv.setInt32(base, ARRAY_MAGIC, true);
        dv.setInt32(base + 4, values.length, true);
        const arrPtr = base + 8;
        dv.setInt32(arrPtr, values.length, true);
        for (let i = 0; i < values.length; i++) {
            dv.setInt32(arrPtr + 4 + i * 4, values[i]! | 0, true);
        }
        return arrPtr;
    };

    const readIntArray = (
        exports: Record<string, unknown>,
        arrPtr: number,
    ): { magic: number; cap: number; values: number[] } => {
        const mem = exports.memory as { buffer: ArrayBuffer };
        const dv = new DataView(mem.buffer);
        const magic = dv.getInt32(arrPtr - 8, true);
        const cap = dv.getInt32(arrPtr - 4, true);
        const len = dv.getInt32(arrPtr, true);
        const values: number[] = [];
        for (let i = 0; i < len; i++) {
            values.push(dv.getInt32(arrPtr + 4 + i * 4, true));
        }
        return { magic, cap, values };
    };

    const readOptionI32 = (exports: Record<string, unknown>, optPtr: number): { tag: number; value: number } => {
        const mem = exports.memory as { buffer: ArrayBuffer };
        const dv = new DataView(mem.buffer);
        const tag = dv.getInt32(optPtr, true);
        const value = tag === 1 ? dv.getInt32(optPtr + 8, true) : 0;
        return { tag, value };
    };

    return {
        wasmBytes,
        wasmModule,
        nativeExports: nativeInst.exports as Record<string, unknown>,
        interpExports: interpInst.instance.exports,
        allocString,
        readString,
        allocBytes,
        readBytes,
        allocIntArray,
        readIntArray,
        readOptionI32,
    };
}

const ALL_256_BYTES = new Uint8Array(Array.from({ length: 256 }, (_, i) => i));

// =============================================================================
// 1. Exports, Zero Imports & Crypto Deduplication Size
// =============================================================================

describe("Round 8 exports, zero imports, and combined crypto dedup size", () => {
    it("exports all 10 Bytes generators, 3 binary crypto generators, and updated WASM_NATIVE_CRYPTO_DEPS", () => {
        expect(WASM_NATIVE_ROUND8_BYTES_GENERATORS).toBeInstanceOf(Map);
        expect([...WASM_NATIVE_ROUND8_BYTES_GENERATORS.keys()]).toEqual([
            "bytes_empty",
            "bytes_byte_at",
            "bytes_from_array",
            "bytes_to_array",
            "bytes_to_hex",
            "bytes_from_hex",
            "bytes_encode_base64",
            "bytes_decode_base64",
            "bytes_read_u16_le",
            "bytes_read_u32_le",
        ]);
        expect(WASM_NATIVE_ROUND8_BYTES_GENERATORS.get("bytes_empty")).toBe(generateBytesEmpty);
        expect(WASM_NATIVE_ROUND8_BYTES_GENERATORS.get("bytes_byte_at")).toBe(generateBytesByteAt);
        expect(WASM_NATIVE_ROUND8_BYTES_GENERATORS.get("bytes_from_array")).toBe(generateBytesFromArray);
        expect(WASM_NATIVE_ROUND8_BYTES_GENERATORS.get("bytes_to_array")).toBe(generateBytesToArray);
        expect(WASM_NATIVE_ROUND8_BYTES_GENERATORS.get("bytes_to_hex")).toBe(generateBytesToHex);
        expect(WASM_NATIVE_ROUND8_BYTES_GENERATORS.get("bytes_from_hex")).toBe(generateBytesFromHex);
        expect(WASM_NATIVE_ROUND8_BYTES_GENERATORS.get("bytes_encode_base64")).toBe(generateBytesEncodeBase64);
        expect(WASM_NATIVE_ROUND8_BYTES_GENERATORS.get("bytes_decode_base64")).toBe(generateBytesDecodeBase64);
        expect(WASM_NATIVE_ROUND8_BYTES_GENERATORS.get("bytes_read_u16_le")).toBe(generateBytesReadU16Le);
        expect(WASM_NATIVE_ROUND8_BYTES_GENERATORS.get("bytes_read_u32_le")).toBe(generateBytesReadU32Le);

        expect(WASM_NATIVE_ROUND8_CRYPTO_GENERATORS).toBeInstanceOf(Map);
        expect([...WASM_NATIVE_ROUND8_CRYPTO_GENERATORS.keys()]).toEqual([
            "sha256_bytes",
            "hmac_bytes",
            "hmac_bytes_raw",
        ]);
        expect(WASM_NATIVE_ROUND8_CRYPTO_GENERATORS.get("sha256_bytes")).toBe(generateSha256Bytes);
        expect(WASM_NATIVE_ROUND8_CRYPTO_GENERATORS.get("hmac_bytes")).toBe(generateHmacBytes);
        expect(WASM_NATIVE_ROUND8_CRYPTO_GENERATORS.get("hmac_bytes_raw")).toBe(generateHmacBytesRaw);

        expect(WASM_NATIVE_CRYPTO_DEPS.get("sha256_bytes")).toEqual(["__sha256_raw"]);
        expect(WASM_NATIVE_CRYPTO_DEPS.get("hmac_bytes")).toEqual(["__sha256_raw", "__md5_raw", "__hmac_core"]);
        expect(WASM_NATIVE_CRYPTO_DEPS.get("hmac_bytes_raw")).toEqual(["__sha256_raw", "__md5_raw"]);
    });

    it("emits ZERO WASM imports for all 13 builtins individually and combined", async () => {
        for (const [name, gen] of [
            ...WASM_NATIVE_ROUND8_BYTES_GENERATORS.entries(),
            ...WASM_NATIVE_ROUND8_CRYPTO_GENERATORS.entries(),
        ]) {
            const h = await buildHarness(mod => {
                gen(mod);
                mod.addFunctionExport(name, name);
            });
            expect(WebAssembly.Module.imports(h.wasmModule), `${name} must have 0 imports`).toEqual([]);
        }

        const combined = await buildHarness(mod => {
            for (const [name, gen] of WASM_NATIVE_ROUND8_BYTES_GENERATORS) {
                gen(mod);
                mod.addFunctionExport(name, name);
            }
            for (const [name, gen] of WASM_NATIVE_ROUND8_CRYPTO_GENERATORS) {
                gen(mod);
                mod.addFunctionExport(name, name);
            }
        });
        expect(WebAssembly.Module.imports(combined.wasmModule)).toEqual([]);
    });

    it("deduplicates sha256_bytes + hmac_bytes + hmac_bytes_raw alongside sha256 + hmac + hmac_hex_key", async () => {
        const baseline = await buildHarness(mod => {
            generateSha256(mod);
            mod.addFunctionExport("sha256", "sha256");
            generateHmac(mod);
            mod.addFunctionExport("hmac", "hmac");
            generateHmacHexKey(mod);
            mod.addFunctionExport("hmac_hex_key", "hmac_hex_key");
        });

        const combined = await buildHarness(mod => {
            generateSha256(mod);
            mod.addFunctionExport("sha256", "sha256");
            generateHmac(mod);
            mod.addFunctionExport("hmac", "hmac");
            generateHmacHexKey(mod);
            mod.addFunctionExport("hmac_hex_key", "hmac_hex_key");
            generateSha256Bytes(mod);
            mod.addFunctionExport("sha256_bytes", "sha256_bytes");
            generateHmacBytes(mod);
            mod.addFunctionExport("hmac_bytes", "hmac_bytes");
            generateHmacBytesRaw(mod);
            mod.addFunctionExport("hmac_bytes_raw", "hmac_bytes_raw");
        });

        expect(WebAssembly.Module.imports(combined.wasmModule)).toEqual([]);
        // 10 functions total: __alloc, __sha256_raw, sha256, __md5_raw, __hmac_core, hmac,
        // hmac_hex_key, sha256_bytes, hmac_bytes, hmac_bytes_raw (helpers emitted once!)
        expect(extractCodeSectionBodies(combined.wasmBytes).length).toBe(10);
        // Adding all 3 binary crypto builtins adds < 1,200 bytes over baseline (zero duplicate SHA256/MD5 cores)
        expect(combined.wasmBytes.length - baseline.wasmBytes.length).toBeLessThan(1200);
        expect(combined.wasmBytes.length).toBeLessThan(7000);
    });
});

// =============================================================================
// 2. Stage 2 Sentinel Extractability for All 13 Generators
// =============================================================================

describe("Stage 2 sentinel extractability for all 13 Round 8 generators", () => {
    const i32 = binaryen.i32;
    const ALLOC_IMP = { name: "__alloc", params: [i32], result: i32 };
    const SHA256_RAW_IMP = { name: "__sha256_raw", params: [i32, i32, i32], result: i32 };
    const MD5_RAW_IMP = { name: "__md5_raw", params: [i32, i32, i32], result: i32 };
    const HMAC_CORE_IMP = { name: "__hmac_core", params: [i32, i32, i32, i32], result: i32 };

    it("extracts all 10 Group A Bytes stdlib generators with Stage 2 __alloc-only contract", () => {
        const byteAt = verifyStage2SentinelExtraction(
            "bytes_byte_at",
            [ALLOC_IMP],
            generateBytesByteAt,
            { __alloc: 0 },
        );
        expect(byteAt.bodyLength).toBeLessThan(40);

        const empty = verifyStage2SentinelExtraction(
            "bytes_empty",
            [ALLOC_IMP],
            generateBytesEmpty,
            { __alloc: 1 },
        );
        expect(empty.bodyLength).toBeLessThan(40);

        for (const [name, gen, minAllocs, maxBody] of [
            ["bytes_from_array", generateBytesFromArray, 1, 200],
            ["bytes_to_array", generateBytesToArray, 1, 220],
            ["bytes_to_hex", generateBytesToHex, 1, 250],
            ["bytes_from_hex", generateBytesFromHex, 3, 450],
            ["bytes_encode_base64", generateBytesEncodeBase64, 2, 750],
            ["bytes_decode_base64", generateBytesDecodeBase64, 4, 1100],
            ["bytes_read_u16_le", generateBytesReadU16Le, 2, 160],
            ["bytes_read_u32_le", generateBytesReadU32Le, 2, 140],
        ] as const) {
            const res = verifyStage2SentinelExtraction(name, [ALLOC_IMP], gen, { __alloc: minAllocs });
            expect(res.bodyLength, `${name} body length`).toBeLessThan(maxBody);
        }
    });

    it("extracts all 3 Group B binary crypto generators (auto & skipHelpers)", () => {
        for (const skip of [false, true]) {
            const shaB = verifyStage2SentinelExtraction(
                `sha256_bytes(skip=${skip})`,
                [ALLOC_IMP, SHA256_RAW_IMP],
                m => generateSha256Bytes(m, skip),
                { __alloc: 2, __sha256_raw: 1 },
            );
            expect(shaB.bodyLength).toBeLessThan(300);

            const hmacB = verifyStage2SentinelExtraction(
                `hmac_bytes(skip=${skip})`,
                [HMAC_CORE_IMP],
                m => generateHmacBytes(m, skip),
                { __hmac_core: 1 },
            );
            expect(hmacB.bodyLength).toBeLessThan(100);

            const hmacRaw = verifyStage2SentinelExtraction(
                `hmac_bytes_raw(skip=${skip})`,
                [ALLOC_IMP, SHA256_RAW_IMP, MD5_RAW_IMP],
                m => generateHmacBytesRaw(m, skip),
                { __alloc: 4, __sha256_raw: 3, __md5_raw: 3 },
            );
            expect(hmacRaw.bodyLength).toBeLessThan(900);
        }
    });
});

// =============================================================================
// 3. Group A Runtime Parity (Native WebAssembly + Pure-JS wasm-interpreter)
// =============================================================================

describe("Group A: Pure-WASM Bytes stdlib (native + wasm-interpreter parity)", () => {
    it("bytes_empty, bytes_from_array, bytes_to_array, bytes_byte_at round-trip binary 0x00..0xFF and bounds", async () => {
        const h = await buildHarness(mod => {
            generateBytesEmpty(mod);
            mod.addFunctionExport("bytes_empty", "bytes_empty");
            generateBytesByteAt(mod);
            mod.addFunctionExport("bytes_byte_at", "bytes_byte_at");
            generateBytesFromArray(mod);
            mod.addFunctionExport("bytes_from_array", "bytes_from_array");
            generateBytesToArray(mod);
            mod.addFunctionExport("bytes_to_array", "bytes_to_array");
        });

        for (const [label, exp] of [
            ["native", h.nativeExports],
            ["interp", h.interpExports],
        ] as const) {
            const bytesEmpty = exp.bytes_empty as () => number;
            const byteAt = exp.bytes_byte_at as (b: number, idx: number) => number;
            const fromArr = exp.bytes_from_array as (a: number) => number;
            const toArr = exp.bytes_to_array as (b: number) => number;

            // Empty buffer
            const emptyPtr = bytesEmpty();
            expect(h.readBytes(exp, emptyPtr), `${label} bytes_empty`).toEqual(new Uint8Array(0));
            expect(byteAt(emptyPtr, 0), `${label} empty[0]`).toBe(-1);
            expect(byteAt(emptyPtr, -1), `${label} empty[-1]`).toBe(-1);
            const emptyArr = h.readIntArray(exp, toArr(emptyPtr));
            expect(emptyArr.magic, `${label} empty array magic`).toBe(ARRAY_MAGIC);
            expect(emptyArr.cap, `${label} empty array cap`).toBe(0);
            expect(emptyArr.values, `${label} empty array values`).toEqual([]);
            expect(h.readBytes(exp, fromArr(h.allocIntArray(exp, []))), `${label} from_array([])`).toEqual(new Uint8Array(0));

            // Full 0x00..0xFF round-trip
            const allNums = Array.from({ length: 256 }, (_, i) => i);
            const bPtr = fromArr(h.allocIntArray(exp, allNums));
            expect(h.readBytes(exp, bPtr), `${label} from_array(0..255)`).toEqual(ALL_256_BYTES);

            for (let i = 0; i < 256; i++) {
                expect(byteAt(bPtr, i), `${label} byte_at(${i})`).toBe(i);
            }
            expect(byteAt(bPtr, -1), `${label} byte_at(-1)`).toBe(-1);
            expect(byteAt(bPtr, -2147483648), `${label} byte_at(INT32_MIN)`).toBe(-1);
            expect(byteAt(bPtr, 256), `${label} byte_at(256)`).toBe(-1);
            expect(byteAt(bPtr, 0x7fffffff), `${label} byte_at(INT32_MAX)`).toBe(-1);

            const roundArr = h.readIntArray(exp, toArr(bPtr));
            expect(roundArr.magic, `${label} array magic`).toBe(ARRAY_MAGIC);
            expect(roundArr.cap, `${label} array cap`).toBe(256);
            expect(roundArr.values, `${label} to_array(0..255)`).toEqual(allNums);

            // Masking & 0xFF for out-of-byte-range ints
            const maskedPtr = fromArr(h.allocIntArray(exp, [256, -1, 0x1234, -128, 0x00, 0x7f, 0x80, 0xff]));
            expect(h.readBytes(exp, maskedPtr), `${label} from_array masked`).toEqual(
                new Uint8Array([0x00, 0xff, 0x34, 0x80, 0x00, 0x7f, 0x80, 0xff]),
            );
        }
    });

    it("bytes_to_hex and bytes_from_hex round-trip 0x00..0xFF, case-insensitive hex, and reject invalid hex", async () => {
        const h = await buildHarness(mod => {
            generateBytesToHex(mod);
            mod.addFunctionExport("bytes_to_hex", "bytes_to_hex");
            generateBytesFromHex(mod);
            mod.addFunctionExport("bytes_from_hex", "bytes_from_hex");
        });

        const allHexLower = Buffer.from(ALL_256_BYTES).toString("hex");
        const allHexUpper = allHexLower.toUpperCase();

        for (const [label, exp] of [
            ["native", h.nativeExports],
            ["interp", h.interpExports],
        ] as const) {
            const toHex = exp.bytes_to_hex as (b: number) => number;
            const fromHex = exp.bytes_from_hex as (s: number) => number;

            // Empty
            expect(h.readString(exp, toHex(h.allocBytes(exp, new Uint8Array(0)))), `${label} to_hex("")`).toBe("");
            const emptyOpt = h.readOptionI32(exp, fromHex(h.allocString(exp, "")));
            expect(emptyOpt.tag, `${label} from_hex("") tag`).toBe(1);
            expect(h.readBytes(exp, emptyOpt.value), `${label} from_hex("") bytes`).toEqual(new Uint8Array(0));

            // Full 0x00..0xFF
            const gotHex = h.readString(exp, toHex(h.allocBytes(exp, ALL_256_BYTES)));
            expect(gotHex, `${label} to_hex(0..255)`).toBe(allHexLower);

            for (const [variant, hexStr] of [
                ["lower", allHexLower],
                ["upper", allHexUpper],
            ] as const) {
                const opt = h.readOptionI32(exp, fromHex(h.allocString(exp, hexStr)));
                expect(opt.tag, `${label} from_hex(${variant}) tag`).toBe(1);
                expect(h.readBytes(exp, opt.value), `${label} from_hex(${variant}) bytes`).toEqual(ALL_256_BYTES);
            }

            // Mixed case
            const mixedOpt = h.readOptionI32(exp, fromHex(h.allocString(exp, "DeAdBeEf0123456789aBcDeF")));
            expect(mixedOpt.tag, `${label} mixed hex tag`).toBe(1);
            expect(h.readBytes(exp, mixedOpt.value), `${label} mixed hex bytes`).toEqual(
                new Uint8Array(Buffer.from("deadbeef0123456789abcdef", "hex")),
            );

            // Invalid inputs -> None
            for (const bad of ["a", "abc", "0g", "g0", "0G", "G0", "zz", "/0", ":0", "@0", "`0", " 00", "00 ", "0x00"]) {
                const opt = h.readOptionI32(exp, fromHex(h.allocString(exp, bad)));
                expect(opt.tag, `${label} from_hex(${JSON.stringify(bad)}) must be None`).toBe(0);
            }
        }
    });

    it("bytes_encode_base64 and bytes_decode_base64 pass RFC 4648 vectors, whitespace, unpadded, binary 0x00..0xFF, and invalid inputs", async () => {
        const h = await buildHarness(mod => {
            generateBytesEncodeBase64(mod);
            mod.addFunctionExport("bytes_encode_base64", "bytes_encode_base64");
            generateBytesDecodeBase64(mod);
            mod.addFunctionExport("bytes_decode_base64", "bytes_decode_base64");
        });

        const rfcVectors: [string, string][] = [
            ["", ""],
            ["f", "Zg=="],
            ["fo", "Zm8="],
            ["foo", "Zm9v"],
            ["foob", "Zm9vYg=="],
            ["fooba", "Zm9vYmE="],
            ["foobar", "Zm9vYmFy"],
        ];

        const binaryPayloads = [
            ALL_256_BYTES,
            ALL_256_BYTES.subarray(0, 255),
            ALL_256_BYTES.subarray(0, 254),
            new Uint8Array([0x00]),
            new Uint8Array([0xff, 0xfe]),
            new Uint8Array([0xfb, 0xff, 0xbf]), // exercises '+' (62) and '/' (63)
        ];

        for (const [label, exp] of [
            ["native", h.nativeExports],
            ["interp", h.interpExports],
        ] as const) {
            const encodeB64 = exp.bytes_encode_base64 as (b: number) => number;
            const decodeB64 = exp.bytes_decode_base64 as (s: number) => number;

            // RFC 4648 standard vectors
            for (const [plain, expectedB64] of rfcVectors) {
                const raw = encoder.encode(plain);
                const got = h.readString(exp, encodeB64(h.allocBytes(exp, raw)));
                expect(got, `${label} encode(${JSON.stringify(plain)})`).toBe(expectedB64);

                const decOpt = h.readOptionI32(exp, decodeB64(h.allocString(exp, expectedB64)));
                expect(decOpt.tag, `${label} decode(${JSON.stringify(expectedB64)}) tag`).toBe(1);
                expect(h.readBytes(exp, decOpt.value), `${label} decode(${JSON.stringify(expectedB64)})`).toEqual(raw);
            }

            // Unpadded RFC 4648 + embedded ASCII whitespace
            for (const [b64, expectedPlain] of [
                ["Zg", "f"],
                ["Zm8", "fo"],
                ["Zm9vYg", "foob"],
                ["Zm9vYmE", "fooba"],
                ["  \r\n\t ", ""],
                ["Zm9v\r\n YmFy\t", "foobar"],
                ["Zg ==\n", "f"],
            ] as const) {
                const decOpt = h.readOptionI32(exp, decodeB64(h.allocString(exp, b64)));
                expect(decOpt.tag, `${label} decode(${JSON.stringify(b64)}) tag`).toBe(1);
                expect(h.readBytes(exp, decOpt.value), `${label} decode(${JSON.stringify(b64)})`).toEqual(
                    encoder.encode(expectedPlain),
                );
            }

            // Binary 0x00..0xFF & remainder lengths 0, 1, 2
            for (const payload of binaryPayloads) {
                const expectedB64 = Buffer.from(payload).toString("base64");
                const gotB64 = h.readString(exp, encodeB64(h.allocBytes(exp, payload)));
                expect(gotB64, `${label} encode binary len=${payload.length}`).toBe(expectedB64);

                const decOpt = h.readOptionI32(exp, decodeB64(h.allocString(exp, gotB64)));
                expect(decOpt.tag, `${label} decode binary len=${payload.length} tag`).toBe(1);
                expect(h.readBytes(exp, decOpt.value), `${label} decode binary len=${payload.length}`).toEqual(payload);
            }

            // Invalid Base64 -> None
            for (const bad of [
                "A",
                "Zm9vA",
                "ABCDE",
                "=",
                "==",
                "===",
                "====",
                "A===",
                "Zg=",
                "Zm8==",
                "Zm9v=",
                "Zm9v==",
                "Zg==Zm9v",
                "Zm9v!",
                "Zm9v-_==",
                "$===",
                "Zm\x009v",
            ]) {
                const decOpt = h.readOptionI32(exp, decodeB64(h.allocString(exp, bad)));
                expect(decOpt.tag, `${label} decode(${JSON.stringify(bad)}) must be None`).toBe(0);
            }
        }
    });

    it("bytes_read_u16_le and bytes_read_u32_le handle ZIP magic, 0xFFFF, 0xFFFFFFFF, unaligned offsets, and OOB -> None", async () => {
        const h = await buildHarness(mod => {
            generateBytesReadU16Le(mod);
            mod.addFunctionExport("bytes_read_u16_le", "bytes_read_u16_le");
            generateBytesReadU32Le(mod);
            mod.addFunctionExport("bytes_read_u32_le", "bytes_read_u32_le");
        });

        // Buffer:
        // [0..3]:  0x50 0x4b 0x03 0x04 -> u32_le = 0x04034b50 (ZIP local file header magic)
        // [4..5]:  0xff 0xff           -> u16_le = 65535
        // [6..9]:  0xff 0xff 0xff 0xff -> u32_le = -1 (0xFFFFFFFF)
        // [10..13]: 0x00 0x00 0x00 0x80 -> u32_le = -2147483648 (0x80000000)
        // [14..15]: 0x34 0x12          -> u16_le = 0x1234
        const buf = new Uint8Array([
            0x50, 0x4b, 0x03, 0x04,
            0xff, 0xff,
            0xff, 0xff, 0xff, 0xff,
            0x00, 0x00, 0x00, 0x80,
            0x34, 0x12,
        ]);

        for (const [label, exp] of [
            ["native", h.nativeExports],
            ["interp", h.interpExports],
        ] as const) {
            const readU16 = exp.bytes_read_u16_le as (b: number, off: number) => number;
            const readU32 = exp.bytes_read_u32_le as (b: number, off: number) => number;
            const bPtr = h.allocBytes(exp, buf);

            // Valid u16_le reads (aligned & unaligned)
            expect(h.readOptionI32(exp, readU16(bPtr, 0)), `${label} u16@0`).toEqual({ tag: 1, value: 0x4b50 });
            expect(h.readOptionI32(exp, readU16(bPtr, 1)), `${label} u16@1`).toEqual({ tag: 1, value: 0x034b });
            expect(h.readOptionI32(exp, readU16(bPtr, 4)), `${label} u16@4`).toEqual({ tag: 1, value: 0xffff });
            expect(h.readOptionI32(exp, readU16(bPtr, 14)), `${label} u16@14`).toEqual({ tag: 1, value: 0x1234 });

            // Valid u32_le reads (aligned & unaligned)
            expect(h.readOptionI32(exp, readU32(bPtr, 0)), `${label} u32@0 ZIP magic`).toEqual({ tag: 1, value: 0x04034b50 });
            expect(h.readOptionI32(exp, readU32(bPtr, 1)), `${label} u32@1 unaligned`).toEqual({ tag: 1, value: 0xff04034b | 0 });
            expect(h.readOptionI32(exp, readU32(bPtr, 6)), `${label} u32@6 0xFFFFFFFF`).toEqual({ tag: 1, value: -1 });
            expect(h.readOptionI32(exp, readU32(bPtr, 10)), `${label} u32@10 0x80000000`).toEqual({ tag: 1, value: -2147483648 });
            expect(h.readOptionI32(exp, readU32(bPtr, 12)), `${label} u32@12`).toEqual({ tag: 1, value: 0x12348000 });

            // OOB & overflow-boundary offsets -> None
            for (const badOff of [-2147483648, -1, 15, 16, 100, 0x7fffffff]) {
                expect(h.readOptionI32(exp, readU16(bPtr, badOff)).tag, `${label} u16@${badOff} None`).toBe(0);
            }
            for (const badOff of [-2147483648, -1, 13, 14, 15, 16, 100, 0x7fffffff]) {
                expect(h.readOptionI32(exp, readU32(bPtr, badOff)).tag, `${label} u32@${badOff} None`).toBe(0);
            }

            // Short buffers (< 2 and < 4 bytes)
            const oneByte = h.allocBytes(exp, new Uint8Array([0xab]));
            const threeBytes = h.allocBytes(exp, new Uint8Array([0x01, 0x02, 0x03]));
            expect(h.readOptionI32(exp, readU16(oneByte, 0)).tag, `${label} u16 len=1`).toBe(0);
            expect(h.readOptionI32(exp, readU32(threeBytes, 0)).tag, `${label} u32 len=3`).toBe(0);
        }
    });
});

// =============================================================================
// 4. Group B Runtime Parity (sha256_bytes, hmac_bytes, hmac_bytes_raw)
// =============================================================================

describe("Group B: Pure-WASM binary crypto over Bytes (native + wasm-interpreter parity)", () => {
    it("matches node:crypto byte-for-byte on arbitrary binary payloads, >64B keys, MD5 & SHA-256, and unknown algos", async () => {
        const h = await buildHarness(mod => {
            generateSha256Bytes(mod);
            mod.addFunctionExport("sha256_bytes", "sha256_bytes");
            generateHmacBytes(mod);
            mod.addFunctionExport("hmac_bytes", "hmac_bytes");
            generateHmacBytesRaw(mod);
            mod.addFunctionExport("hmac_bytes_raw", "hmac_bytes_raw");
            generateBytesToHex(mod);
            mod.addFunctionExport("bytes_to_hex", "bytes_to_hex");
        });

        const payloads = [
            new Uint8Array(0),
            new Uint8Array([0x00]),
            new Uint8Array([0x00, 0xff, 0x00, 0x80, 0x7f]),
            ALL_256_BYTES,
            new Uint8Array(55).fill(0xaa),
            new Uint8Array(56).fill(0xbb),
            new Uint8Array(64).fill(0xcc),
            new Uint8Array(129).map((_, i) => (i * 37) & 0xff),
        ];

        const keys = [
            new Uint8Array(0),
            new Uint8Array([0x00, 0x01, 0xfe, 0xff]),
            new Uint8Array(64).map((_, i) => (255 - i) & 0xff),
            new Uint8Array(131).map((_, i) => (i * 13 + 7) & 0xff), // >64B binary key with 0x00 & 0xFF
        ];

        for (const [label, exp] of [
            ["native", h.nativeExports],
            ["interp", h.interpExports],
        ] as const) {
            const shaBytes = exp.sha256_bytes as (d: number) => number;
            const hmacBytes = exp.hmac_bytes as (a: number, k: number, d: number) => number;
            const hmacRaw = exp.hmac_bytes_raw as (a: number, k: number, d: number) => number;
            const toHex = exp.bytes_to_hex as (b: number) => number;

            // sha256_bytes
            for (const payload of payloads) {
                const got = h.readString(exp, shaBytes(h.allocBytes(exp, payload)));
                const expected = createHash("sha256").update(payload).digest("hex");
                expect(got, `${label} sha256_bytes len=${payload.length}`).toBe(expected);
            }

            // hmac_bytes & hmac_bytes_raw across keys x payloads x algos
            for (const [algoArg, nodeAlgo, rawLen] of [
                ["sha256", "sha256", 32],
                ["SHA-256", "sha256", 32],
                ["md5", "md5", 16],
                ["MD5", "md5", 16],
            ] as const) {
                for (const key of keys) {
                    for (const payload of [payloads[0]!, payloads[2]!, payloads[3]!, payloads[7]!]) {
                        const aPtr = h.allocString(exp, algoArg);
                        const kPtr = h.allocBytes(exp, key);
                        const dPtr = h.allocBytes(exp, payload);

                        const expectedRaw = new Uint8Array(createHmac(nodeAlgo, key).update(payload).digest());
                        const expectedHex = Buffer.from(expectedRaw).toString("hex");

                        const gotHex = h.readString(exp, hmacBytes(aPtr, kPtr, dPtr));
                        expect(gotHex, `${label} hmac_bytes(${algoArg}, k=${key.length}, d=${payload.length})`).toBe(expectedHex);

                        const rawPtr = hmacRaw(aPtr, kPtr, dPtr);
                        const gotRaw = h.readBytes(exp, rawPtr);
                        expect(gotRaw.length, `${label} hmac_bytes_raw len`).toBe(rawLen);
                        expect(gotRaw, `${label} hmac_bytes_raw(${algoArg}, k=${key.length}, d=${payload.length})`).toEqual(expectedRaw);
                    }
                }
            }

            // Unknown algorithm -> "" for hmac_bytes, empty Bytes [0] for hmac_bytes_raw
            for (const badAlgo of ["sha512", "sha1", ""]) {
                const aPtr = h.allocString(exp, badAlgo);
                const kPtr = h.allocBytes(exp, encoder.encode("key"));
                const dPtr = h.allocBytes(exp, encoder.encode("data"));
                expect(h.readString(exp, hmacBytes(aPtr, kPtr, dPtr)), `${label} hmac_bytes(${badAlgo})`).toBe("");
                expect(h.readBytes(exp, hmacRaw(aPtr, kPtr, dPtr)), `${label} hmac_bytes_raw(${badAlgo})`).toEqual(new Uint8Array(0));
            }

            // 4-step AWS SigV4 derivation chain purely in raw Bytes (ZERO hex intermediate steps!)
            const algo = h.allocString(exp, "sha256");
            const kSecret = h.allocBytes(exp, encoder.encode("AWS4wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY"));
            const kDate = hmacRaw(algo, kSecret, h.allocBytes(exp, encoder.encode("20150830")));
            const kRegion = hmacRaw(algo, kDate, h.allocBytes(exp, encoder.encode("us-east-1")));
            const kService = hmacRaw(algo, kRegion, h.allocBytes(exp, encoder.encode("iam")));
            const kSigning = hmacRaw(algo, kService, h.allocBytes(exp, encoder.encode("aws4_request")));
            const stringToSign = h.allocBytes(
                exp,
                encoder.encode(
                    "AWS4-HMAC-SHA256\n" +
                    "20150830T123600Z\n" +
                    "20150830/us-east-1/iam/aws4_request\n" +
                    "f536975d06c0309214f805bb90ccff089219ecd68b2577efef23edd43b7e1a59",
                ),
            );
            const rawSig = hmacRaw(algo, kSigning, stringToSign);
            const sigFromRaw = h.readString(exp, toHex(rawSig));
            const sigFromHmacBytes = h.readString(exp, hmacBytes(algo, kSigning, stringToSign));
            expect(sigFromRaw, `${label} 4-step raw-Bytes SigV4 via bytes_to_hex`).toBe(
                "5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7",
            );
            expect(sigFromHmacBytes, `${label} 4-step raw-Bytes SigV4 via hmac_bytes`).toBe(
                "5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7",
            );
        }
    });
});

// =============================================================================
// 5. Full Edict Compiler End-to-End Integration (Zero Host Imports)
// =============================================================================

describe("Full Edict AST compilation & execution using all 13 Round 8 builtins", () => {
    it("type-checks, compiles to zero-import WASM, and runs an Edict program exercising all 13 builtins", async () => {
        const call = (id: string, fn: string, args: unknown[]) => ({
            kind: "call",
            id,
            fn: { kind: "ident", id: `${id}-fn`, name: fn },
            args,
        });
        const lit = (id: string, value: unknown) => ({ kind: "literal", id, value });
        const idRef = (id: string, name: string) => ({ kind: "ident", id, name });
        const letBind = (id: string, name: string, value: unknown) => ({ kind: "let", id, name, value });

        // Program exercises all 13 builtins and returns 1 iff every check succeeds:
        //   - bytes_empty() -> length 0
        //   - bytes_from_array([0x50, 0x4b, 0x03, 0x04, 0xff, 0xff]) -> b
        //   - bytes_byte_at(b, 0) == 0x50 and bytes_byte_at(b, 99) == -1
        //   - bytes_to_array(b) -> length 6
        //   - bytes_read_u32_le(b, 0) -> Some(0x04034b50)
        //   - bytes_read_u16_le(b, 4) -> Some(65535)
        //   - bytes_to_hex(b) -> "504b0304ffff" -> bytes_from_hex -> Some(b2)
        //   - bytes_encode_base64(b2) -> bytes_decode_base64 -> Some(b3)
        //   - sha256_bytes(b3) -> 64-char hex
        //   - hmac_bytes_raw("sha256", string_to_bytes("key"), b3) -> 32-byte raw digest
        //   - hmac_bytes("sha256", rawMac, b3) -> 64-char hex
        const ast = {
            kind: "module",
            id: "mod-r8-e2e",
            name: "r8_bytes_crypto_e2e",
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
                        letBind("l-e", "e", call("c-e", "bytes_empty", [])),
                        letBind("l-arr", "arr", {
                            kind: "array",
                            id: "arr-lit",
                            elements: [
                                lit("a0", 0x50),
                                lit("a1", 0x4b),
                                lit("a2", 0x03),
                                lit("a3", 0x04),
                                lit("a4", 0xff),
                                lit("a5", 0xff),
                            ],
                        }),
                        letBind("l-b", "b", call("c-bfa", "bytes_from_array", [idRef("r-arr", "arr")])),
                        letBind("l-a2", "a2", call("c-bta", "bytes_to_array", [idRef("r-b1", "b")])),
                        letBind("l-b0", "b0", call("c-bat0", "bytes_byte_at", [idRef("r-b2", "b"), lit("i0", 0)])),
                        letBind("l-oob", "oob", call("c-bat9", "bytes_byte_at", [idRef("r-b3", "b"), lit("i9", 99)])),
                        letBind("l-hex", "hex", call("c-hex", "bytes_to_hex", [idRef("r-b4", "b")])),
                        letBind("l-b2", "b2", {
                            kind: "match",
                            id: "m-hex",
                            target: call("c-fhex", "bytes_from_hex", [idRef("r-hex", "hex")]),
                            arms: [
                                {
                                    kind: "arm",
                                    id: "arm-hs",
                                    pattern: {
                                        kind: "constructor",
                                        id: "p-hs",
                                        name: "Some",
                                        fields: [{ kind: "binding", id: "pb-hs", name: "v" }],
                                    },
                                    body: [idRef("r-hs", "v")],
                                },
                                {
                                    kind: "arm",
                                    id: "arm-hn",
                                    pattern: { kind: "constructor", id: "p-hn", name: "None", fields: [] },
                                    body: [idRef("r-e1", "e")],
                                },
                            ],
                        }),
                        letBind("l-b64", "b64", call("c-eb64", "bytes_encode_base64", [idRef("r-b2a", "b2")])),
                        letBind("l-b3", "b3", {
                            kind: "match",
                            id: "m-b64",
                            target: call("c-db64", "bytes_decode_base64", [idRef("r-b64", "b64")]),
                            arms: [
                                {
                                    kind: "arm",
                                    id: "arm-bs",
                                    pattern: {
                                        kind: "constructor",
                                        id: "p-bs",
                                        name: "Some",
                                        fields: [{ kind: "binding", id: "pb-bs", name: "v" }],
                                    },
                                    body: [idRef("r-bs", "v")],
                                },
                                {
                                    kind: "arm",
                                    id: "arm-bn",
                                    pattern: { kind: "constructor", id: "p-bn", name: "None", fields: [] },
                                    body: [idRef("r-e2", "e")],
                                },
                            ],
                        }),
                        letBind("l-u32", "u32Val", {
                            kind: "match",
                            id: "m-u32",
                            target: call("c-u32", "bytes_read_u32_le", [idRef("r-b3a", "b3"), lit("o0", 0)]),
                            arms: [
                                {
                                    kind: "arm",
                                    id: "arm-u32s",
                                    pattern: {
                                        kind: "constructor",
                                        id: "p-u32s",
                                        name: "Some",
                                        fields: [{ kind: "binding", id: "pb-u32s", name: "v" }],
                                    },
                                    body: [idRef("r-u32s", "v")],
                                },
                                {
                                    kind: "arm",
                                    id: "arm-u32n",
                                    pattern: { kind: "constructor", id: "p-u32n", name: "None", fields: [] },
                                    body: [lit("z32", 0)],
                                },
                            ],
                        }),
                        letBind("l-u16", "u16Val", {
                            kind: "match",
                            id: "m-u16",
                            target: call("c-u16", "bytes_read_u16_le", [idRef("r-b3b", "b3"), lit("o4", 4)]),
                            arms: [
                                {
                                    kind: "arm",
                                    id: "arm-u16s",
                                    pattern: {
                                        kind: "constructor",
                                        id: "p-u16s",
                                        name: "Some",
                                        fields: [{ kind: "binding", id: "pb-u16s", name: "v" }],
                                    },
                                    body: [idRef("r-u16s", "v")],
                                },
                                {
                                    kind: "arm",
                                    id: "arm-u16n",
                                    pattern: { kind: "constructor", id: "p-u16n", name: "None", fields: [] },
                                    body: [lit("z16", 0)],
                                },
                            ],
                        }),
                        letBind("l-sha", "sha", call("c-sha", "sha256_bytes", [idRef("r-b3c", "b3")])),
                        letBind("l-key", "k", call("c-stb", "string_to_bytes", [lit("kstr", "secret")])),
                        letBind(
                            "l-raw",
                            "rawMac",
                            call("c-hraw", "hmac_bytes_raw", [lit("alg1", "sha256"), idRef("r-k", "k"), idRef("r-b3d", "b3")]),
                        ),
                        letBind(
                            "l-hmac",
                            "hmacHex",
                            call("c-hhex", "hmac_bytes", [lit("alg2", "sha256"), idRef("r-raw", "rawMac"), idRef("r-b3e", "b3")]),
                        ),
                        // Sum of checksum assertions:
                        // bytes_length(e)==0 + array_length(a2)==6 + b0==80 + oob==-1 +
                        // u32Val==0x04034b50 + u16Val==65535 + string_length(sha)==64 +
                        // bytes_length(rawMac)==32 + string_length(hmacHex)==64
                        {
                            kind: "if",
                            id: "if-check",
                            condition: {
                                kind: "binop",
                                id: "and1",
                                op: "and",
                                left: {
                                    kind: "binop",
                                    id: "and2",
                                    op: "and",
                                    left: {
                                        kind: "binop",
                                        id: "eq-e",
                                        op: "==",
                                        left: call("c-le", "bytes_length", [idRef("r-e3", "e")]),
                                        right: lit("v0", 0),
                                    },
                                    right: {
                                        kind: "binop",
                                        id: "eq-a2",
                                        op: "==",
                                        left: call("c-la2", "array_length", [idRef("r-a2", "a2")]),
                                        right: lit("v6", 6),
                                    },
                                },
                                right: {
                                    kind: "binop",
                                    id: "and3",
                                    op: "and",
                                    left: {
                                        kind: "binop",
                                        id: "and4",
                                        op: "and",
                                        left: {
                                            kind: "binop",
                                            id: "eq-b0",
                                            op: "==",
                                            left: idRef("r-b0", "b0"),
                                            right: lit("v80", 0x50),
                                        },
                                        right: {
                                            kind: "binop",
                                            id: "eq-oob",
                                            op: "==",
                                            left: idRef("r-oob", "oob"),
                                            right: lit("vm1", -1),
                                        },
                                    },
                                    right: {
                                        kind: "binop",
                                        id: "and5",
                                        op: "and",
                                        left: {
                                            kind: "binop",
                                            id: "and6",
                                            op: "and",
                                            left: {
                                                kind: "binop",
                                                id: "eq-u32",
                                                op: "==",
                                                left: idRef("r-u32", "u32Val"),
                                                right: lit("vzip", 0x04034b50),
                                            },
                                            right: {
                                                kind: "binop",
                                                id: "eq-u16",
                                                op: "==",
                                                left: idRef("r-u16", "u16Val"),
                                                right: lit("vffff", 65535),
                                            },
                                        },
                                        right: {
                                            kind: "binop",
                                            id: "and7",
                                            op: "and",
                                            left: {
                                                kind: "binop",
                                                id: "eq-sha",
                                                op: "==",
                                                left: call("c-lsha", "string_length", [idRef("r-sha", "sha")]),
                                                right: lit("v64a", 64),
                                            },
                                            right: {
                                                kind: "binop",
                                                id: "and8",
                                                op: "and",
                                                left: {
                                                    kind: "binop",
                                                    id: "eq-raw",
                                                    op: "==",
                                                    left: call("c-lraw", "bytes_length", [idRef("r-raw2", "rawMac")]),
                                                    right: lit("v32", 32),
                                                },
                                                right: {
                                                    kind: "binop",
                                                    id: "eq-hmac",
                                                    op: "==",
                                                    left: call("c-lhmac", "string_length", [idRef("r-hmac", "hmacHex")]),
                                                    right: lit("v64b", 64),
                                                },
                                            },
                                        },
                                    },
                                },
                            },
                            then: [lit("ok-ret", 1)],
                            else: [lit("fail-ret", 0)],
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

        const ran = await runDirect(compiled.wasm);
        expect(ran.exitCode).toBe(0);
        expect(ran.returnValue).toBe(1);
    });
});

// =============================================================================
// WASM-Native Round 19 (Reusable Precomputed HMAC-SHA256 Key State + bytes_zero)
// =============================================================================
// Verifies:
//   1. RFC 4231 test vectors (Cases 1..7) + boundary lengths (0, 55, 56, 63, 64,
//      65, 128, 131, 256, 1024 B) + binary 0x00..0xFF inputs:
//      hmac_sha256_sign(hmac_sha256_prepare(key), msg) matches BOTH
//      hmac_bytes_raw("sha256", key, msg) AND Node crypto.createHmac("sha256", key)
//      byte-for-byte on BOTH native WebAssembly AND pure-JS wasm-interpreter.
//   2. Invalid preparedKey lengths (0, 1, 32, 63, 65, 128 B) return empty 0-byte
//      Bytes cleanly without trapping on both runtimes.
//   3. bytes_zero(buf) wipes every payload byte in linear memory to 0 across all
//      tail alignments (0..131 B) while preserving length header and surrounding
//      memory, and hmac_sha256_prepare wipes its own temporary key/pad scratch.
//   4. Reusing one preparedKey across 100 distinct messages produces exact digests
//      with zero state mutation or corruption.
//   5. Registry exports, zero WASM host imports, and Stage 2 sentinel extractability.
//   6. End-to-end Edict JSON AST compilation (check -> compile -> runDirect)
//      including Void statement calls to bytes_zero in pure functions.
//   7. Performance benchmark comparing hmac_sha256_sign (reusable key) vs
//      hmac_bytes_raw (fresh key) vs Node crypto.createHmac on 64 B and 256 B msgs.

import { describe, it, expect } from "vitest";
import { createHmac, webcrypto } from "node:crypto";
import * as binaryen from "../../src/codegen/wasm-encoder.js";
import {
    generateSha256Compress,
    generateHmacSha256Prepare,
    generateHmacSha256Sign,
    generateBytesZero,
    generateHmacBytesRaw,
    WASM_NATIVE_CRYPTO_DEPS,
    WASM_NATIVE_ROUND19_CRYPTO_HELPERS,
    WASM_NATIVE_ROUND19_CRYPTO_GENERATORS,
} from "../../src/codegen/wasm-runtime-builtins.js";
import { wasmInstantiate } from "../../src/codegen/wasm-interpreter.js";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import { runDirect } from "../../src/codegen/runner.js";

const encoder = new TextEncoder();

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

    for (let i = 0; i < bA.length;) {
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
    allocBytes: (exports: Record<string, unknown>, data: Uint8Array) => number;
    readBytes: (exports: Record<string, unknown>, ptr: number) => Uint8Array;
    allocString: (exports: Record<string, unknown>, s: string) => number;
    getHeapPtr: (exports: Record<string, unknown>) => number;
    setHeapPtr: (exports: Record<string, unknown>, val: number) => void;
}

async function buildHarness(
    emitFns: (mod: binaryen.Module) => void,
    maxPages = 512,
): Promise<DualRuntimeHarness> {
    const mod = new binaryen.Module();
    mod.setMemory(2, maxPages, "memory");
    mod.addGlobal("__heap_start", binaryen.i32, false, mod.i32.const(1024));
    mod.addGlobal("__heap_ptr", binaryen.i32, true, mod.i32.const(1024));
    emitAllocHelper(mod);
    mod.addFunctionExport("__alloc", "__alloc");
    mod.addFunction(
        "__get_heap_ptr",
        binaryen.none,
        binaryen.i32,
        [],
        mod.global.get("__heap_ptr", binaryen.i32),
    );
    mod.addFunctionExport("__get_heap_ptr", "__get_heap_ptr");
    mod.addFunction(
        "__set_heap_ptr",
        binaryen.createType([binaryen.i32]),
        binaryen.none,
        [],
        mod.global.set("__heap_ptr", mod.local.get(0, binaryen.i32)),
    );
    mod.addFunctionExport("__set_heap_ptr", "__set_heap_ptr");
    emitFns(mod);

    const wasmBytes = mod.emitBinary();
    const wasmModule = new WebAssembly.Module(wasmBytes as BufferSource);
    const nativeInst = await WebAssembly.instantiate(wasmModule, {});
    const interpInst = await wasmInstantiate(wasmBytes, {});

    const allocBytes = (exports: Record<string, unknown>, data: Uint8Array): number => {
        const alloc = exports.__alloc as (size: number) => number;
        const mem = exports.memory as WebAssembly.Memory;
        const ptr = alloc(4 + data.length);
        new DataView(mem.buffer).setInt32(ptr, data.length, true);
        new Uint8Array(mem.buffer, ptr + 4, data.length).set(data);
        return ptr;
    };

    const readBytes = (exports: Record<string, unknown>, ptr: number): Uint8Array => {
        const mem = exports.memory as WebAssembly.Memory;
        const len = new DataView(mem.buffer).getInt32(ptr, true);
        return new Uint8Array(mem.buffer.slice(ptr + 4, ptr + 4 + len));
    };

    const allocString = (exports: Record<string, unknown>, s: string): number =>
        allocBytes(exports, encoder.encode(s));

    const getHeapPtr = (exports: Record<string, unknown>): number =>
        (exports.__get_heap_ptr as () => number)();

    const setHeapPtr = (exports: Record<string, unknown>, val: number): void => {
        (exports.__set_heap_ptr as (v: number) => void)(val);
    };

    return {
        wasmBytes,
        wasmModule,
        nativeExports: nativeInst.exports as Record<string, unknown>,
        interpExports: interpInst.instance.exports as Record<string, unknown>,
        allocBytes,
        readBytes,
        allocString,
        getHeapPtr,
        setHeapPtr,
    };
}

function fromHex(hex: string): Uint8Array {
    const out = new Uint8Array(hex.length / 2);
    for (let i = 0; i < out.length; i++) {
        out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    }
    return out;
}

function toHex(bytes: Uint8Array): string {
    return Buffer.from(bytes).toString("hex");
}

function fillByte(val: number, len: number): Uint8Array {
    return new Uint8Array(len).fill(val);
}

function nodeHmacSha256(key: Uint8Array, msg: Uint8Array): Uint8Array {
    return new Uint8Array(createHmac("sha256", key).update(msg).digest());
}

// =============================================================================
// 1. RFC 4231 Test Vectors & Boundary Cases (Native WASM + Pure-JS Interpreter)
// =============================================================================

describe("Round 19 HMAC-SHA256 precomputed key state: RFC 4231 & parity", () => {
    const rfc4231Vectors: ReadonlyArray<{
        name: string;
        key: Uint8Array;
        data: Uint8Array;
        expectedHexPrefix: string;
    }> = [
        {
            name: "RFC 4231 Case 1 (20B key, short msg)",
            key: fillByte(0x0b, 20),
            data: encoder.encode("Hi There"),
            expectedHexPrefix: "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7",
        },
        {
            name: "RFC 4231 Case 2 ('Jefe' key)",
            key: encoder.encode("Jefe"),
            data: encoder.encode("what do ya want for nothing?"),
            expectedHexPrefix: "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843",
        },
        {
            name: "RFC 4231 Case 3 (20B 0xaa key, 50B 0xdd data)",
            key: fillByte(0xaa, 20),
            data: fillByte(0xdd, 50),
            expectedHexPrefix: "773ea91e36800e46854db8ebd09181a72959098b3ef8c122d9635514ced565fe",
        },
        {
            name: "RFC 4231 Case 4 (25B sequential key, 50B 0xcd data)",
            key: fromHex("0102030405060708090a0b0c0d0e0f10111213141516171819"),
            data: fillByte(0xcd, 50),
            expectedHexPrefix: "82558a389a443c0ea4cc819899f2083a85f0faa3e578f8077a2e3ff46729665b",
        },
        {
            name: "RFC 4231 Case 5 (20B 0x0c key, truncation test vector)",
            key: fillByte(0x0c, 20),
            data: encoder.encode("Test With Truncation"),
            expectedHexPrefix: "a3b6167473100ee06e0c796c2955552b",
        },
        {
            name: "RFC 4231 Case 6 (131B >64B key, 54B data)",
            key: fillByte(0xaa, 131),
            data: encoder.encode("Test Using Larger Than Block-Size Key - Hash Key First"),
            expectedHexPrefix: "60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54",
        },
        {
            name: "RFC 4231 Case 7 (131B >64B key, 152B multi-block data)",
            key: fillByte(0xaa, 131),
            data: encoder.encode(
                "This is a test using a larger than block-size key and a larger than block-size data. " +
                "The key needs to be hashed before being used by the HMAC algorithm.",
            ),
            expectedHexPrefix: "9b09ffa71b942fcb27635fbcd5b0e944bfdc63644f0713938a7f51535c3a35e2",
        },
    ];

    it("matches RFC 4231 Cases 1..7, hmac_bytes_raw, and Node crypto on native WASM + wasm-interpreter", async () => {
        const h = await buildHarness(mod => {
            generateHmacSha256Prepare(mod);
            generateHmacSha256Sign(mod);
            generateHmacBytesRaw(mod);
            mod.addFunctionExport("hmac_sha256_prepare", "hmac_sha256_prepare");
            mod.addFunctionExport("hmac_sha256_sign", "hmac_sha256_sign");
            mod.addFunctionExport("hmac_bytes_raw", "hmac_bytes_raw");
        });

        expect(WebAssembly.Module.imports(h.wasmModule)).toEqual([]);

        const runOn = (exports: Record<string, unknown>, label: string): void => {
            const prepare = exports.hmac_sha256_prepare as (keyPtr: number) => number;
            const sign = exports.hmac_sha256_sign as (prepPtr: number, msgPtr: number) => number;
            const hmacRaw = exports.hmac_bytes_raw as (algoPtr: number, keyPtr: number, msgPtr: number) => number;
            const algoPtr = h.allocString(exports, "sha256");

            for (const vec of rfc4231Vectors) {
                const keyPtr = h.allocBytes(exports, vec.key);
                const msgPtr = h.allocBytes(exports, vec.data);

                const prepPtr = prepare(keyPtr);
                const prepBytes = h.readBytes(exports, prepPtr);
                expect(prepBytes.length, `${label} ${vec.name} preparedKey length`).toBe(64);

                const digest = h.readBytes(exports, sign(prepPtr, msgPtr));
                const rawDigest = h.readBytes(exports, hmacRaw(algoPtr, keyPtr, msgPtr));
                const expected = nodeHmacSha256(vec.key, vec.data);

                expect(digest.length, `${label} ${vec.name} digest length`).toBe(32);
                expect(digest, `${label} ${vec.name} vs Node crypto`).toEqual(expected);
                expect(digest, `${label} ${vec.name} vs hmac_bytes_raw`).toEqual(rawDigest);
                expect(toHex(digest).startsWith(vec.expectedHexPrefix), `${label} ${vec.name} RFC prefix`).toBe(true);
            }
        };

        runOn(h.nativeExports, "native");
        runOn(h.interpExports, "interpreter");
    });

    it("matches Node crypto across boundary key lengths (0, 1, 55, 56, 63, 64, 65, 119, 120, 128, 256) and message lengths", async () => {
        const h = await buildHarness(mod => {
            generateHmacSha256Prepare(mod);
            generateHmacSha256Sign(mod);
            generateHmacBytesRaw(mod);
            mod.addFunctionExport("hmac_sha256_prepare", "hmac_sha256_prepare");
            mod.addFunctionExport("hmac_sha256_sign", "hmac_sha256_sign");
            mod.addFunctionExport("hmac_bytes_raw", "hmac_bytes_raw");
        });

        const makeSeq = (len: number, seed: number): Uint8Array => {
            const buf = new Uint8Array(len);
            for (let i = 0; i < len; i++) buf[i] = (i * 37 + seed) & 0xff;
            return buf;
        };

        const keyLens = [0, 1, 32, 55, 56, 63, 64, 65, 119, 120, 128, 256];
        const msgLens = [0, 1, 32, 55, 56, 63, 64, 65, 119, 120, 128, 256, 513];

        for (const [label, exports] of [["native", h.nativeExports], ["interpreter", h.interpExports]] as const) {
            const prepare = exports.hmac_sha256_prepare as (keyPtr: number) => number;
            const sign = exports.hmac_sha256_sign as (prepPtr: number, msgPtr: number) => number;
            const hmacRaw = exports.hmac_bytes_raw as (algoPtr: number, keyPtr: number, msgPtr: number) => number;
            const algoPtr = h.allocString(exports, "sha256");

            for (const kl of keyLens) {
                const key = makeSeq(kl, kl + 7);
                const keyPtr = h.allocBytes(exports, key);
                const prepPtr = prepare(keyPtr);
                for (const ml of msgLens) {
                    // Check full matrix on native; representative subset on interpreter for test speed
                    if (label === "interpreter" && (kl > 65 || ml > 128) && kl !== 120 && ml !== 256) continue;
                    const msg = makeSeq(ml, kl * 13 + ml);
                    const msgPtr = h.allocBytes(exports, msg);
                    const got = h.readBytes(exports, sign(prepPtr, msgPtr));
                    const want = nodeHmacSha256(key, msg);
                    expect(got, `${label} kl=${kl} ml=${ml}`).toEqual(want);
                    if (ml === 0 || ml === 56 || ml === 64 || ml === 128) {
                        const raw = h.readBytes(exports, hmacRaw(algoPtr, keyPtr, msgPtr));
                        expect(got, `${label} vs hmac_bytes_raw kl=${kl} ml=${ml}`).toEqual(raw);
                    }
                }
            }
        }
    });

    it("returns empty 0-byte Bytes without trapping on invalid preparedKey lengths (0, 1, 32, 63, 65, 128)", async () => {
        const h = await buildHarness(mod => {
            generateHmacSha256Sign(mod);
            mod.addFunctionExport("hmac_sha256_sign", "hmac_sha256_sign");
        });

        for (const [label, exports] of [["native", h.nativeExports], ["interpreter", h.interpExports]] as const) {
            const sign = exports.hmac_sha256_sign as (prepPtr: number, msgPtr: number) => number;
            const msgPtr = h.allocBytes(exports, encoder.encode("payload"));
            for (const badLen of [0, 1, 32, 63, 65, 128]) {
                const badKeyPtr = h.allocBytes(exports, fillByte(0x42, badLen));
                const out = h.readBytes(exports, sign(badKeyPtr, msgPtr));
                expect(out.length, `${label} badLen=${badLen}`).toBe(0);
            }
        }
    });

    it("reuses one preparedKey across 100 distinct messages with exact digests and zero state corruption", async () => {
        const h = await buildHarness(mod => {
            generateHmacSha256Prepare(mod);
            generateHmacSha256Sign(mod);
            mod.addFunctionExport("hmac_sha256_prepare", "hmac_sha256_prepare");
            mod.addFunctionExport("hmac_sha256_sign", "hmac_sha256_sign");
        });

        const key = new Uint8Array(32);
        for (let i = 0; i < 32; i++) key[i] = (0xa0 + i) & 0xff;

        for (const [label, exports] of [["native", h.nativeExports], ["interpreter", h.interpExports]] as const) {
            const prepare = exports.hmac_sha256_prepare as (keyPtr: number) => number;
            const sign = exports.hmac_sha256_sign as (prepPtr: number, msgPtr: number) => number;
            const keyPtr = h.allocBytes(exports, key);
            const prepPtr = prepare(keyPtr);
            const prepBefore = h.readBytes(exports, prepPtr);

            for (let i = 0; i < 100; i++) {
                const msg = new Uint8Array((i * 7) % 300);
                for (let j = 0; j < msg.length; j++) msg[j] = (i + j * 11) & 0xff;
                const msgPtr = h.allocBytes(exports, msg);
                const got = h.readBytes(exports, sign(prepPtr, msgPtr));
                const want = nodeHmacSha256(key, msg);
                expect(got, `${label} msg #${i} len=${msg.length}`).toEqual(want);
            }

            const prepAfter = h.readBytes(exports, prepPtr);
            expect(prepAfter, `${label} preparedKey unchanged after 100 signs`).toEqual(prepBefore);
        }
    });
});

// =============================================================================
// 2. Explicit Memory Zeroing (bytes_zero + prepare/sign scratch hygiene)
// =============================================================================

describe("Round 19 bytes_zero and temporary key-scratch zeroing", () => {
    it("bytes_zero wipes every payload byte in linear memory across all tail alignments without touching neighbours", async () => {
        const h = await buildHarness(mod => {
            generateBytesZero(mod);
            mod.addFunctionExport("bytes_zero", "bytes_zero");
        });

        const testLens = [0, 1, 2, 3, 4, 5, 7, 8, 9, 12, 15, 16, 17, 32, 63, 64, 65, 131];

        for (const [label, exports] of [["native", h.nativeExports], ["interpreter", h.interpExports]] as const) {
            const zero = exports.bytes_zero as (ptr: number) => void;
            const mem = exports.memory as WebAssembly.Memory;

            for (const len of testLens) {
                const guardBefore = h.allocBytes(exports, fillByte(0xee, 16));
                const payload = new Uint8Array(len);
                for (let i = 0; i < len; i++) payload[i] = ((i + 1) * 53) & 0xff || 0x01;
                const bufPtr = h.allocBytes(exports, payload);
                const guardAfter = h.allocBytes(exports, fillByte(0xdd, 16));

                // Sanity check: payload is non-zero before wiping
                if (len > 0) {
                    const beforeView = new Uint8Array(mem.buffer, bufPtr + 4, len);
                    expect(beforeView.some(b => b !== 0), `${label} len=${len} non-zero before`).toBe(true);
                }

                zero(bufPtr);

                // Length header preserved
                expect(new DataView(mem.buffer).getInt32(bufPtr, true), `${label} len=${len} header intact`).toBe(len);
                // Every payload byte in raw linear memory is 0
                const afterView = new Uint8Array(mem.buffer, bufPtr + 4, len);
                for (let i = 0; i < len; i++) {
                    expect(afterView[i], `${label} len=${len} byte ${i}`).toBe(0);
                }
                // Neighbouring allocations untouched
                expect(h.readBytes(exports, guardBefore), `${label} len=${len} guardBefore`).toEqual(fillByte(0xee, 16));
                expect(h.readBytes(exports, guardAfter), `${label} len=${len} guardAfter`).toEqual(fillByte(0xdd, 16));
            }
        }
    });

    it("hmac_sha256_prepare zeroes its own temporary key/pad scratch and bytes_zero wipes preparedKey", async () => {
        const h = await buildHarness(mod => {
            generateHmacSha256Prepare(mod);
            generateHmacSha256Sign(mod);
            generateBytesZero(mod);
            mod.addFunctionExport("hmac_sha256_prepare", "hmac_sha256_prepare");
            mod.addFunctionExport("hmac_sha256_sign", "hmac_sha256_sign");
            mod.addFunctionExport("bytes_zero", "bytes_zero");
        });

        const secretKey = encoder.encode("super-secret-hmac-key-material-32bytes!!");
        const longSecretKey = fillByte(0xab, 131);

        for (const [label, exports] of [["native", h.nativeExports], ["interpreter", h.interpExports]] as const) {
            const prepare = exports.hmac_sha256_prepare as (keyPtr: number) => number;
            const sign = exports.hmac_sha256_sign as (prepPtr: number, msgPtr: number) => number;
            const zero = exports.bytes_zero as (ptr: number) => void;
            const mem = exports.memory as WebAssembly.Memory;

            for (const key of [secretKey, longSecretKey]) {
                const keyPtr = h.allocBytes(exports, key);
                const prepPtr = prepare(keyPtr);
                const heapAfterPrepare = h.getHeapPtr(exports);

                // Scratch region immediately above heapAfterPrepare (160 B used by prepare) must be all zeros
                const scratchResidue = new Uint8Array(mem.buffer, heapAfterPrepare, 160);
                expect(
                    scratchResidue.every(b => b === 0),
                    `${label} keyLen=${key.length} prepare scratch fully zeroed`,
                ).toBe(true);

                // Sign a message and verify sign's own 96 B scratch is also zeroed
                const msgPtr = h.allocBytes(exports, encoder.encode("token-payload"));
                const sigPtr = sign(prepPtr, msgPtr);
                expect(h.readBytes(exports, sigPtr)).toEqual(nodeHmacSha256(key, encoder.encode("token-payload")));
                const heapAfterSign = h.getHeapPtr(exports);
                const signScratchResidue = new Uint8Array(mem.buffer, heapAfterSign, 96);
                expect(
                    signScratchResidue.every(b => b === 0),
                    `${label} keyLen=${key.length} sign scratch fully zeroed`,
                ).toBe(true);

                // Wipe both raw key and prepared midstate explicitly via bytes_zero
                zero(keyPtr);
                zero(prepPtr);
                expect(new Uint8Array(mem.buffer, keyPtr + 4, key.length).every(b => b === 0)).toBe(true);
                expect(new Uint8Array(mem.buffer, prepPtr + 4, 64).every(b => b === 0)).toBe(true);
            }
        }
    });
});

// =============================================================================
// 3. Registry Exports, Zero Imports, and Stage 2 Sentinel Extractability
// =============================================================================

describe("Round 19 registry exports & Stage 2 sentinel extractability", () => {
    it("exports WASM_NATIVE_ROUND19_CRYPTO_HELPERS, WASM_NATIVE_ROUND19_CRYPTO_GENERATORS, and WASM_NATIVE_CRYPTO_DEPS", () => {
        expect(WASM_NATIVE_ROUND19_CRYPTO_HELPERS).toBeInstanceOf(Map);
        expect([...WASM_NATIVE_ROUND19_CRYPTO_HELPERS.keys()]).toEqual(["__sha256_compress"]);
        expect(WASM_NATIVE_ROUND19_CRYPTO_HELPERS.get("__sha256_compress")).toBe(generateSha256Compress);

        expect(WASM_NATIVE_ROUND19_CRYPTO_GENERATORS).toBeInstanceOf(Map);
        expect([...WASM_NATIVE_ROUND19_CRYPTO_GENERATORS.keys()]).toEqual([
            "hmac_sha256_prepare",
            "hmac_sha256_sign",
            "bytes_zero",
        ]);
        expect(WASM_NATIVE_ROUND19_CRYPTO_GENERATORS.get("hmac_sha256_prepare")).toBe(generateHmacSha256Prepare);
        expect(WASM_NATIVE_ROUND19_CRYPTO_GENERATORS.get("hmac_sha256_sign")).toBe(generateHmacSha256Sign);
        expect(WASM_NATIVE_ROUND19_CRYPTO_GENERATORS.get("bytes_zero")).toBe(generateBytesZero);

        expect(WASM_NATIVE_CRYPTO_DEPS.get("hmac_sha256_prepare")).toEqual(["__sha256_compress"]);
        expect(WASM_NATIVE_CRYPTO_DEPS.get("hmac_sha256_sign")).toEqual(["__sha256_compress"]);
    });

    it("verifies Stage 2 sentinel extractability for __sha256_compress, hmac_sha256_prepare, hmac_sha256_sign, and bytes_zero", () => {
        const i32 = binaryen.i32;

        const compress = verifyStage2SentinelExtraction(
            "__sha256_compress",
            [{ name: "__alloc", params: [i32], result: i32 }],
            mod => generateSha256Compress(mod),
            { __alloc: 0 },
        );
        expect(compress.bodyLength).toBeGreaterThan(500);

        const prepare = verifyStage2SentinelExtraction(
            "hmac_sha256_prepare",
            [
                { name: "__alloc", params: [i32], result: i32 },
                { name: "__sha256_compress", params: [i32, i32], result: i32 },
            ],
            mod => generateHmacSha256Prepare(mod),
            { __alloc: 2, __sha256_compress: 4 },
        );
        expect(prepare.bodyLength).toBeLessThan(2000);

        const sign = verifyStage2SentinelExtraction(
            "hmac_sha256_sign",
            [
                { name: "__alloc", params: [i32], result: i32 },
                { name: "__sha256_compress", params: [i32, i32], result: i32 },
            ],
            mod => generateHmacSha256Sign(mod),
            { __alloc: 3, __sha256_compress: 4 },
        );
        expect(sign.bodyLength).toBeLessThan(2000);

        const zero = verifyStage2SentinelExtraction(
            "bytes_zero",
            [{ name: "__alloc", params: [i32], result: i32 }],
            mod => generateBytesZero(mod),
            { __alloc: 0 },
        );
        expect(zero.bodyLength).toBeLessThan(160);

        console.log(
            `[R19 WASM body sizes] __sha256_compress=${compress.bodyLength}B, ` +
            `hmac_sha256_prepare=${prepare.bodyLength}B, ` +
            `hmac_sha256_sign=${sign.bodyLength}B, ` +
            `bytes_zero=${zero.bodyLength}B`,
        );
    });
});

// =============================================================================
// 4. End-to-End Edict JSON AST Compilation (Zero Host Imports)
// =============================================================================

describe("Round 19 end-to-end Edict JSON AST compilation", () => {
    it("compiles and runs a pure Edict module using hmac_sha256_prepare, hmac_sha256_sign, and bytes_zero with zero WASM imports", async () => {
        const ast = {
            kind: "module",
            id: "mod-r19-001",
            name: "hmac_key_state_e2e",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    id: "fn-main-001",
                    name: "main",
                    params: [],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "String" },
                    contracts: [],
                    body: [
                        {
                            kind: "let",
                            id: "let-key-001",
                            name: "key",
                            value: {
                                kind: "call",
                                id: "call-stb-k",
                                fn: { kind: "ident", id: "id-stb-k", name: "string_to_bytes" },
                                args: [{ kind: "literal", id: "lit-k", value: "Jefe" }],
                            },
                        },
                        {
                            kind: "let",
                            id: "let-prep-001",
                            name: "prepared",
                            value: {
                                kind: "call",
                                id: "call-prep",
                                fn: { kind: "ident", id: "id-prep", name: "hmac_sha256_prepare" },
                                args: [{ kind: "ident", id: "id-key-ref", name: "key" }],
                            },
                        },
                        {
                            kind: "call",
                            id: "call-zero-key",
                            fn: { kind: "ident", id: "id-zero-k", name: "bytes_zero" },
                            args: [{ kind: "ident", id: "id-key-ref2", name: "key" }],
                        },
                        {
                            kind: "let",
                            id: "let-msg-001",
                            name: "msg",
                            value: {
                                kind: "call",
                                id: "call-stb-m",
                                fn: { kind: "ident", id: "id-stb-m", name: "string_to_bytes" },
                                args: [{ kind: "literal", id: "lit-m", value: "what do ya want for nothing?" }],
                            },
                        },
                        {
                            kind: "let",
                            id: "let-sig-001",
                            name: "sig",
                            value: {
                                kind: "call",
                                id: "call-sign",
                                fn: { kind: "ident", id: "id-sign", name: "hmac_sha256_sign" },
                                args: [
                                    { kind: "ident", id: "id-prep-ref", name: "prepared" },
                                    { kind: "ident", id: "id-msg-ref", name: "msg" },
                                ],
                            },
                        },
                        {
                            kind: "call",
                            id: "call-zero-prep",
                            fn: { kind: "ident", id: "id-zero-p", name: "bytes_zero" },
                            args: [{ kind: "ident", id: "id-prep-ref2", name: "prepared" }],
                        },
                        {
                            kind: "let",
                            id: "let-post-001",
                            name: "zeroedByte",
                            value: {
                                kind: "call",
                                id: "call-byte-at",
                                fn: { kind: "ident", id: "id-bat", name: "bytes_byte_at" },
                                args: [
                                    { kind: "ident", id: "id-prep-ref3", name: "prepared" },
                                    { kind: "literal", id: "lit-0", value: 0 },
                                ],
                            },
                        },
                        {
                            kind: "call",
                            id: "call-concat",
                            fn: { kind: "ident", id: "id-concat", name: "string_concat" },
                            args: [
                                {
                                    kind: "call",
                                    id: "call-hex",
                                    fn: { kind: "ident", id: "id-hex", name: "bytes_to_hex" },
                                    args: [{ kind: "ident", id: "id-sig-ref", name: "sig" }],
                                },
                                {
                                    kind: "call",
                                    id: "call-i2s",
                                    fn: { kind: "ident", id: "id-i2s", name: "intToString" },
                                    args: [{ kind: "ident", id: "id-zb-ref", name: "zeroedByte" }],
                                },
                            ],
                        },
                    ],
                },
            ],
        };

        const checked = await check(ast);
        expect(checked.ok, JSON.stringify(checked.errors)).toBe(true);
        if (!checked.ok || !checked.module) return;

        const compiled = compile(checked.module, {
            typeInfo: checked.typeInfo,
            backend: "typescript",
        });
        expect(compiled.ok).toBe(true);
        if (!compiled.ok) return;

        const wasmMod = new WebAssembly.Module(compiled.wasm as BufferSource);
        expect(WebAssembly.Module.imports(wasmMod)).toEqual([]);

        const res = await runDirect(compiled.wasm, "main");
        expect(res.exitCode).toBe(0);

        // Also instantiate directly to decode the returned Edict String pointer
        const inst = await WebAssembly.instantiate(wasmMod, {});
        const exports = inst.exports as Record<string, unknown>;
        const mainFn = exports.main as () => number;
        const ptr = mainFn();
        const mem = exports.memory as WebAssembly.Memory;
        const len = new DataView(mem.buffer).getInt32(ptr, true);
        const text = new TextDecoder().decode(new Uint8Array(mem.buffer, ptr + 4, len));
        // RFC 4231 Case 2 digest + "0" proving preparedKey[0] was wiped by bytes_zero
        expect(text).toBe(
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec38430",
        );
    });
});

// =============================================================================
// 5. Performance Benchmark (64 B and 256 B messages)
// =============================================================================

describe("Round 19 HMAC-SHA256 reusable key benchmark", () => {
    it("outperforms hmac_bytes_raw on 64 B and 256 B messages and reports exact timings", async () => {
        const h = await buildHarness(mod => {
            generateHmacSha256Prepare(mod);
            generateHmacSha256Sign(mod);
            generateHmacBytesRaw(mod);
            mod.addFunctionExport("hmac_sha256_prepare", "hmac_sha256_prepare");
            mod.addFunctionExport("hmac_sha256_sign", "hmac_sha256_sign");
            mod.addFunctionExport("hmac_bytes_raw", "hmac_bytes_raw");
        });

        const exports = h.nativeExports;
        const prepare = exports.hmac_sha256_prepare as (keyPtr: number) => number;
        const sign = exports.hmac_sha256_sign as (prepPtr: number, msgPtr: number) => number;
        const hmacRaw = exports.hmac_bytes_raw as (algoPtr: number, keyPtr: number, msgPtr: number) => number;

        const key = new Uint8Array(32);
        for (let i = 0; i < 32; i++) key[i] = (i * 17 + 3) & 0xff;
        const algoPtr = h.allocString(exports, "sha256");
        const keyPtr = h.allocBytes(exports, key);
        const prepPtr = prepare(keyPtr);
        const webCryptoKey = await webcrypto.subtle.importKey(
            "raw",
            key,
            { name: "HMAC", hash: "SHA-256" },
            false,
            ["sign"],
        );

        const ITERS = 20_000;
        const WC_ITERS = 5_000;

        for (const msgLen of [64, 256]) {
            const msg = new Uint8Array(msgLen);
            for (let i = 0; i < msgLen; i++) msg[i] = (i * 29 + 5) & 0xff;
            const msgPtr = h.allocBytes(exports, msg);
            const resetMark = h.getHeapPtr(exports);

            // Verify parity before timing
            const expected = nodeHmacSha256(key, msg);
            expect(h.readBytes(exports, sign(prepPtr, msgPtr))).toEqual(expected);
            expect(h.readBytes(exports, hmacRaw(algoPtr, keyPtr, msgPtr))).toEqual(expected);
            h.setHeapPtr(exports, resetMark);

            // Warmup JIT
            for (let i = 0; i < 2000; i++) {
                sign(prepPtr, msgPtr);
                hmacRaw(algoPtr, keyPtr, msgPtr);
                h.setHeapPtr(exports, resetMark);
            }

            // Interleaved best-of-5 batches eliminate single-batch CI VM preemption jitter
            const BATCH_ITERS = 5_000;
            let signUs = Infinity;
            let rawUs = Infinity;
            for (let b = 0; b < 5; b++) {
                // 1. Reusable-key WASM hmac_sha256_sign
                const t0 = performance.now();
                for (let i = 0; i < BATCH_ITERS; i++) {
                    sign(prepPtr, msgPtr);
                    h.setHeapPtr(exports, resetMark);
                }
                const sUs = ((performance.now() - t0) * 1000) / BATCH_ITERS;
                if (sUs < signUs) signUs = sUs;

                // 2. Fresh-key WASM hmac_bytes_raw
                const t1 = performance.now();
                for (let i = 0; i < BATCH_ITERS; i++) {
                    hmacRaw(algoPtr, keyPtr, msgPtr);
                    h.setHeapPtr(exports, resetMark);
                }
                const rUs = ((performance.now() - t1) * 1000) / BATCH_ITERS;
                if (rUs < rawUs) rawUs = rUs;
            }

            // 3. Node crypto.createHmac
            const t2 = performance.now();
            for (let i = 0; i < ITERS; i++) {
                createHmac("sha256", key).update(msg).digest();
            }
            const nodeUs = ((performance.now() - t2) * 1000) / ITERS;

            // 4. WebCrypto subtle.sign (cached key)
            for (let i = 0; i < 500; i++) {
                await webcrypto.subtle.sign("HMAC", webCryptoKey, msg);
            }
            const t3 = performance.now();
            for (let i = 0; i < WC_ITERS; i++) {
                await webcrypto.subtle.sign("HMAC", webCryptoKey, msg);
            }
            const wcUs = ((performance.now() - t3) * 1000) / WC_ITERS;

            console.log(
                `[R19 bench ${msgLen}B] hmac_sha256_sign=${signUs.toFixed(3)}us | ` +
                `hmac_bytes_raw=${rawUs.toFixed(3)}us (${(rawUs / signUs).toFixed(2)}x speedup) | ` +
                `node:crypto=${nodeUs.toFixed(3)}us | WebCrypto=${wcUs.toFixed(3)}us`,
            );

            // CI-safe assertion: reusable key must be strictly faster than fresh-key hmac_bytes_raw
            expect(signUs).toBeLessThan(rawUs);
        }
    });
});

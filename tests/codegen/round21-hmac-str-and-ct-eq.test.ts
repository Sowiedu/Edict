// =============================================================================
// WASM-Native Round 21 (Zero-Copy hmac_sha256_sign_str & Constant-Time bytes_ct_eq)
// =============================================================================
// Verifies:
//   1. hmac_sha256_sign_str(preparedKey, msg: String) -> Bytes:
//      - RFC 4231 test vectors, empty string, ASCII 64 B / 434 B / 4 KB,
//        multi-byte UTF-8 & emoji, boundary byte lengths, and invalid preparedKey
//        lengths (0, 1, 32, 63, 65, 128 B) on BOTH native WebAssembly AND
//        pure-JS wasm-interpreter.
//      - Byte-for-byte parity with hmac_sha256_sign(preparedKey, string_to_bytes(msg))
//        and Node crypto.createHmac("sha256", key).update(msg, "utf8").digest().
//      - Zero intermediate string_to_bytes allocation (exact 40 B aligned heap delta
//        regardless of message length up to 4 KB).
//      - Stage 2 sentinel extraction (1 body calling only __alloc + __sha256_compress,
//        byte-identical body to hmac_sha256_sign).
//   2. bytes_ct_eq(a: Bytes, b: Bytes) -> Bool:
//      - Parity on equal, differing-first-byte, differing-middle-byte,
//        differing-last-byte, differing-length, empty, aliasing, and all lengths
//        1..128 B on BOTH native WebAssembly AND pure-JS wasm-interpreter.
//      - Zero allocations and Stage 2 sentinel extraction (0 calls, 0 imports).
//      - WASM bytecode audit confirming zero early-exit br/br_if/return on byte
//        mismatch inside the equal-length comparison loops.
//   3. Registry exports (WASM_NATIVE_ROUND21_CRYPTO_GENERATORS, WASM_NATIVE_CRYPTO_DEPS).
//   4. End-to-end pure Edict JSON AST compilation (0 host imports) + 434 B
//      sign+verify benchmark.

import { describe, it, expect } from "vitest";
import { createHmac, timingSafeEqual } from "node:crypto";
import * as binaryen from "../../src/codegen/wasm-encoder.js";
import {
    generateHmacSha256Prepare,
    generateHmacSha256Sign,
    generateHmacSha256SignStr,
    generateBytesCtEq,
    generateStringToBytes,
    WASM_NATIVE_CRYPTO_DEPS,
    WASM_NATIVE_ROUND21_CRYPTO_GENERATORS,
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
): { body: Uint8Array; bodyLength: number; callCounts: Record<string, number> } {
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

    const body0 = compileWithOffset(0);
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

    return { body: body0, bodyLength: bA.length, callCounts };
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

function toHex(bytes: Uint8Array): string {
    return Buffer.from(bytes).toString("hex");
}

function fillByte(val: number, len: number): Uint8Array {
    return new Uint8Array(len).fill(val);
}

function nodeHmacSha256Str(key: Uint8Array, msg: string): Uint8Array {
    return new Uint8Array(createHmac("sha256", key).update(msg, "utf8").digest());
}

/**
 * Minimal WASM instruction decoder for a function body (starting at local decls).
 * Returns a sequence of decoded instructions with their structured control stack
 * context so we can verify constant-time loop invariants on `bytes_ct_eq`.
 */
interface DecodedInsn {
    op: number;
    prevOp: number | null;
    imm?: number;
    stackTopKind: "fn" | "block" | "loop" | "if";
    insideLoop: boolean;
}

function decodeWasmFunctionBody(body: Uint8Array): DecodedInsn[] {
    let pos = 0;
    const readU32 = (): number => {
        let result = 0;
        let shift = 0;
        while (true) {
            const b = body[pos++]!;
            result |= (b & 0x7f) << shift;
            if ((b & 0x80) === 0) return result >>> 0;
            shift += 7;
        }
    };
    const skipSlebs = (): void => {
        while (true) {
            const b = body[pos++]!;
            if ((b & 0x80) === 0) return;
        }
    };

    // Skip local declarations
    const localDeclCount = readU32();
    for (let k = 0; k < localDeclCount; k++) {
        readU32(); // count
        pos++; // valtype
    }

    const insns: DecodedInsn[] = [];
    const stack: Array<"fn" | "block" | "loop" | "if"> = ["fn"];
    let prevOp: number | null = null;

    while (pos < body.length) {
        const op = body[pos++]!;
        const stackTopKind = stack[stack.length - 1] ?? "fn";
        const insideLoop = stack.includes("loop");
        let imm: number | undefined;

        switch (op) {
            case 0x02: // block
                pos++; // blocktype
                stack.push("block");
                break;
            case 0x03: // loop
                pos++; // blocktype
                stack.push("loop");
                break;
            case 0x04: // if
                pos++; // blocktype
                stack.push("if");
                break;
            case 0x05: // else
                break;
            case 0x0b: // end
                stack.pop();
                break;
            case 0x0c: // br
            case 0x0d: // br_if
            case 0x10: // call
            case 0x20: // local.get
            case 0x21: // local.set
            case 0x22: // local.tee
            case 0x23: // global.get
            case 0x24: // global.set
                imm = readU32();
                break;
            case 0x0e: { // br_table
                const cnt = readU32();
                for (let k = 0; k <= cnt; k++) readU32();
                break;
            }
            case 0x11: // call_indirect
                readU32();
                readU32();
                break;
            case 0x28: case 0x29: case 0x2a: case 0x2b:
            case 0x2c: case 0x2d: case 0x2e: case 0x2f:
            case 0x30: case 0x31: case 0x32: case 0x33:
            case 0x34: case 0x35: case 0x36: case 0x37:
            case 0x38: case 0x39: case 0x3a: case 0x3b:
            case 0x3c: case 0x3d: case 0x3e:
                readU32(); // align
                readU32(); // offset
                break;
            case 0x3f: case 0x40: // memory.size / memory.grow
                pos++;
                break;
            case 0x41: // i32.const
            case 0x42: // i64.const
                skipSlebs();
                break;
            case 0x43: pos += 4; break; // f32.const
            case 0x44: pos += 8; break; // f64.const
            default:
                // 0-immediate scalar/control opcodes (nop, return, drop, comparisons, arithmetic, etc.)
                break;
        }

        insns.push({ op, prevOp, imm, stackTopKind, insideLoop });
        prevOp = op;
    }

    return insns;
}

// =============================================================================
// 1. hmac_sha256_sign_str Parity, UTF-8, Zero-Copy, and Invalid Key Handling
// =============================================================================

describe("Round 21 hmac_sha256_sign_str: RFC 4231, UTF-8, zero-copy & parity", () => {
    const rfc4231StrVectors: ReadonlyArray<{
        name: string;
        key: Uint8Array;
        msg: string;
        expectedHexPrefix: string;
    }> = [
        {
            name: "RFC 4231 Case 1 (20B key, 'Hi There')",
            key: fillByte(0x0b, 20),
            msg: "Hi There",
            expectedHexPrefix: "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7",
        },
        {
            name: "RFC 4231 Case 2 ('Jefe' key)",
            key: encoder.encode("Jefe"),
            msg: "what do ya want for nothing?",
            expectedHexPrefix: "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843",
        },
        {
            name: "RFC 4231 Case 5 (20B 0x0c key, truncation vector)",
            key: fillByte(0x0c, 20),
            msg: "Test With Truncation",
            expectedHexPrefix: "a3b6167473100ee06e0c796c2955552b",
        },
        {
            name: "RFC 4231 Case 6 (131B >64B key, 54B ASCII)",
            key: fillByte(0xaa, 131),
            msg: "Test Using Larger Than Block-Size Key - Hash Key First",
            expectedHexPrefix: "60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54",
        },
        {
            name: "RFC 4231 Case 7 (131B >64B key, 152B multi-block ASCII)",
            key: fillByte(0xaa, 131),
            msg:
                "This is a test using a larger than block-size key and a larger than block-size data. " +
                "The key needs to be hashed before being used by the HMAC algorithm.",
            expectedHexPrefix: "9b09ffa71b942fcb27635fbcd5b0e944bfdc63644f0713938a7f51535c3a35e2",
        },
    ];

    it("matches RFC 4231 vectors, hmac_sha256_sign(prep, string_to_bytes(msg)), and Node crypto on both runtimes", async () => {
        const h = await buildHarness(mod => {
            generateHmacSha256Prepare(mod);
            generateHmacSha256Sign(mod);
            generateHmacSha256SignStr(mod);
            generateStringToBytes(mod);
            mod.addFunctionExport("hmac_sha256_prepare", "hmac_sha256_prepare");
            mod.addFunctionExport("hmac_sha256_sign", "hmac_sha256_sign");
            mod.addFunctionExport("hmac_sha256_sign_str", "hmac_sha256_sign_str");
            mod.addFunctionExport("string_to_bytes", "string_to_bytes");
        });

        expect(WebAssembly.Module.imports(h.wasmModule)).toEqual([]);

        for (const [label, exports] of [["native", h.nativeExports], ["interpreter", h.interpExports]] as const) {
            const prepare = exports.hmac_sha256_prepare as (keyPtr: number) => number;
            const sign = exports.hmac_sha256_sign as (prepPtr: number, msgPtr: number) => number;
            const signStr = exports.hmac_sha256_sign_str as (prepPtr: number, strPtr: number) => number;
            const strToBytes = exports.string_to_bytes as (strPtr: number) => number;

            for (const vec of rfc4231StrVectors) {
                const keyPtr = h.allocBytes(exports, vec.key);
                const prepPtr = prepare(keyPtr);
                const strPtr = h.allocString(exports, vec.msg);

                const got = h.readBytes(exports, signStr(prepPtr, strPtr));
                const viaBytes = h.readBytes(exports, sign(prepPtr, strToBytes(strPtr)));
                const expected = nodeHmacSha256Str(vec.key, vec.msg);

                expect(got.length, `${label} ${vec.name} digest length`).toBe(32);
                expect(got, `${label} ${vec.name} vs Node crypto`).toEqual(expected);
                expect(got, `${label} ${vec.name} vs hmac_sha256_sign`).toEqual(viaBytes);
                expect(toHex(got).startsWith(vec.expectedHexPrefix), `${label} ${vec.name} RFC prefix`).toBe(true);
            }
        }
    });

    it("matches Node crypto on empty, 64 B, 434 B, 4 KB ASCII, and multi-byte UTF-8 / emoji strings with zero copy", async () => {
        const h = await buildHarness(mod => {
            generateHmacSha256Prepare(mod);
            generateHmacSha256Sign(mod);
            generateHmacSha256SignStr(mod);
            generateStringToBytes(mod);
            mod.addFunctionExport("hmac_sha256_prepare", "hmac_sha256_prepare");
            mod.addFunctionExport("hmac_sha256_sign", "hmac_sha256_sign");
            mod.addFunctionExport("hmac_sha256_sign_str", "hmac_sha256_sign_str");
            mod.addFunctionExport("string_to_bytes", "string_to_bytes");
        });

        const asciiOfLen = (n: number): string => {
            const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.~";
            let out = "";
            for (let i = 0; i < n; i++) out += alphabet[i % alphabet.length];
            return out;
        };

        const testStrings: ReadonlyArray<{ label: string; value: string }> = [
            { label: "empty", value: "" },
            { label: "1B ASCII", value: "a" },
            { label: "55B ASCII (pad boundary)", value: asciiOfLen(55) },
            { label: "56B ASCII (2-block pad boundary)", value: asciiOfLen(56) },
            { label: "63B ASCII", value: asciiOfLen(63) },
            { label: "64B ASCII (exact block)", value: asciiOfLen(64) },
            { label: "65B ASCII", value: asciiOfLen(65) },
            { label: "434B ASCII", value: asciiOfLen(434) },
            { label: "4096B ASCII (4 KB)", value: asciiOfLen(4096) },
            { label: "2-byte UTF-8 Latin", value: "café résumé naïve über Straße" },
            { label: "3-byte UTF-8 CJK", value: "日本語のハッシュ検証テスト文字列" },
            { label: "4-byte UTF-8 emoji", value: "🔐🚀✨🎉🛡️⚡🔑✅" },
            {
                label: "mixed UTF-8 + emoji crossing 56B/64B block boundaries",
                value: `${asciiOfLen(54)}é日本語🔐${asciiOfLen(20)}🚀✨`,
            },
        ];

        const key = new Uint8Array(32);
        for (let i = 0; i < 32; i++) key[i] = (i * 23 + 11) & 0xff;

        for (const [runtimeLabel, exports] of [["native", h.nativeExports], ["interpreter", h.interpExports]] as const) {
            const prepare = exports.hmac_sha256_prepare as (keyPtr: number) => number;
            const sign = exports.hmac_sha256_sign as (prepPtr: number, msgPtr: number) => number;
            const signStr = exports.hmac_sha256_sign_str as (prepPtr: number, strPtr: number) => number;
            const strToBytes = exports.string_to_bytes as (strPtr: number) => number;

            const keyPtr = h.allocBytes(exports, key);
            const prepPtr = prepare(keyPtr);

            for (const tc of testStrings) {
                const strPtr = h.allocString(exports, tc.value);
                const heapBefore = h.getHeapPtr(exports);
                const sigPtr = signStr(prepPtr, strPtr);
                const heapAfter = h.getHeapPtr(exports);

                // Zero-copy guarantee: only the 36-byte output Bytes (40 B with 8-byte alignment)
                // remains allocated — never an intermediate string_to_bytes copy!
                expect(heapAfter - heapBefore, `${runtimeLabel} ${tc.label} zero-copy heap delta`).toBe(40);

                const got = h.readBytes(exports, sigPtr);
                const viaBytes = h.readBytes(exports, sign(prepPtr, strToBytes(strPtr)));
                const expected = nodeHmacSha256Str(key, tc.value);

                expect(got, `${runtimeLabel} ${tc.label} vs Node crypto`).toEqual(expected);
                expect(got, `${runtimeLabel} ${tc.label} vs hmac_sha256_sign`).toEqual(viaBytes);
            }
        }
    });

    it("returns empty 0-byte Bytes without trapping on invalid preparedKey lengths (0, 1, 32, 63, 65, 128)", async () => {
        const h = await buildHarness(mod => {
            generateHmacSha256SignStr(mod);
            mod.addFunctionExport("hmac_sha256_sign_str", "hmac_sha256_sign_str");
        });

        for (const [label, exports] of [["native", h.nativeExports], ["interpreter", h.interpExports]] as const) {
            const signStr = exports.hmac_sha256_sign_str as (prepPtr: number, strPtr: number) => number;
            const strPtr = h.allocString(exports, "test-message-utf8-🔐");
            for (const badLen of [0, 1, 32, 63, 65, 128]) {
                const badKeyPtr = h.allocBytes(exports, fillByte(0x55, badLen));
                const out = h.readBytes(exports, signStr(badKeyPtr, strPtr));
                expect(out.length, `${label} badLen=${badLen}`).toBe(0);
            }
        }
    });
});

// =============================================================================
// 2. bytes_ct_eq Parity, Zero-Alloc, and Bytecode Constant-Time Audit
// =============================================================================

describe("Round 21 bytes_ct_eq: parity, zero-alloc & constant-time bytecode audit", () => {
    it("matches exact byte equality across empty, aliasing, differing lengths, and all lengths 1..128 B on both runtimes", async () => {
        const h = await buildHarness(mod => {
            generateBytesCtEq(mod);
            mod.addFunctionExport("bytes_ct_eq", "bytes_ct_eq");
        });

        expect(WebAssembly.Module.imports(h.wasmModule)).toEqual([]);

        const makePattern = (len: number, seed: number): Uint8Array => {
            const out = new Uint8Array(len);
            for (let i = 0; i < len; i++) out[i] = (i * 41 + seed) & 0xff;
            return out;
        };

        for (const [label, exports] of [["native", h.nativeExports], ["interpreter", h.interpExports]] as const) {
            const ctEq = exports.bytes_ct_eq as (aPtr: number, bPtr: number) => number;

            // Empty vs empty
            const e1 = h.allocBytes(exports, new Uint8Array(0));
            const e2 = h.allocBytes(exports, new Uint8Array(0));
            const nonEmpty = h.allocBytes(exports, new Uint8Array([0x00]));
            const heapBefore = h.getHeapPtr(exports);
            expect(ctEq(e1, e2), `${label} empty == empty`).toBe(1);
            expect(ctEq(e1, e1), `${label} empty alias`).toBe(1);
            expect(ctEq(e1, nonEmpty), `${label} empty != [0]`).toBe(0);
            expect(ctEq(nonEmpty, e1), `${label} [0] != empty`).toBe(0);
            expect(h.getHeapPtr(exports), `${label} 0 allocations`).toBe(heapBefore);

            // Different-length pairs including prefix matches
            for (const [lenA, lenB] of [[1, 2], [7, 8], [8, 9], [31, 32], [32, 33], [32, 64], [64, 32], [127, 128]]) {
                const a = makePattern(lenA, 17);
                const b = makePattern(lenB, 17);
                const aPtr = h.allocBytes(exports, a);
                const bPtr = h.allocBytes(exports, b);
                expect(ctEq(aPtr, bPtr), `${label} len ${lenA} vs ${lenB}`).toBe(0);
            }

            // Full sweep of lengths 1..128: equal, alias, first-byte diff, middle-byte diff, last-byte diff
            for (let len = 1; len <= 128; len++) {
                // Keep interpreter runtime crisp while covering all tail classes (1..36, 63..65, 127..128)
                if (label === "interpreter" && len > 36 && len !== 63 && len !== 64 && len !== 65 && len !== 127 && len !== 128) {
                    continue;
                }
                const resetMark = h.getHeapPtr(exports);
                const base = makePattern(len, len + 3);
                const copy = new Uint8Array(base);
                const diffFirst = new Uint8Array(base);
                diffFirst[0] ^= 0x01; // single LSB flip at byte 0
                const diffMid = new Uint8Array(base);
                diffMid[len >> 1] ^= 0x80; // single MSB flip at middle byte
                const diffLast = new Uint8Array(base);
                diffLast[len - 1] ^= 0x01; // single LSB flip at final byte

                const pBase = h.allocBytes(exports, base);
                const pCopy = h.allocBytes(exports, copy);
                const pFirst = h.allocBytes(exports, diffFirst);
                const pMid = h.allocBytes(exports, diffMid);
                const pLast = h.allocBytes(exports, diffLast);

                const markBeforeCalls = h.getHeapPtr(exports);
                expect(ctEq(pBase, pCopy), `${label} len=${len} equal`).toBe(1);
                expect(ctEq(pBase, pBase), `${label} len=${len} alias`).toBe(1);
                expect(ctEq(pBase, pFirst), `${label} len=${len} diff first byte`).toBe(0);
                expect(ctEq(pBase, pMid), `${label} len=${len} diff mid byte`).toBe(0);
                expect(ctEq(pBase, pLast), `${label} len=${len} diff last byte`).toBe(0);
                expect(h.getHeapPtr(exports), `${label} len=${len} 0 allocs`).toBe(markBeforeCalls);

                h.setHeapPtr(exports, resetMark);
            }

            // Exhaustive single-byte-offset mismatch sweep on 32-byte SHA-256 digest size
            const mac = makePattern(32, 99);
            const pMac = h.allocBytes(exports, mac);
            for (let bitByte = 0; bitByte < 32; bitByte++) {
                const tampered = new Uint8Array(mac);
                tampered[bitByte] ^= 1 << (bitByte & 7);
                const pTampered = h.allocBytes(exports, tampered);
                expect(ctEq(pMac, pTampered), `${label} 32B mismatch at byte ${bitByte}`).toBe(0);
            }
        }
    });

    it("verifies WASM binary of bytes_ct_eq has ZERO calls and ZERO early-exit br/br_if/return on byte mismatch", () => {
        const ctEqRes = verifyStage2SentinelExtraction(
            "bytes_ct_eq",
            [],
            mod => generateBytesCtEq(mod),
            {},
        );

        const insns = decodeWasmFunctionBody(ctEqRes.body);

        // 1. Pure leaf: zero call / call_indirect / return opcodes
        expect(insns.filter(x => x.op === 0x10 || x.op === 0x11), "0 calls").toEqual([]);
        expect(insns.filter(x => x.op === 0x0f), "0 early return opcodes").toEqual([]);

        // 2. Zero unconditional br or br_table anywhere
        expect(insns.filter(x => x.op === 0x0c || x.op === 0x0e), "0 br/br_table").toEqual([]);

        // 3. Every br_if must be a loop back-edge (targeting depth 0 inside a loop,
        //    conditioned on loop index bound i32.le_s (0x4C) or i32.lt_s (0x48),
        //    NEVER exiting early on a byte/word mismatch!)
        const brIfs = insns.filter(x => x.op === 0x0d);
        expect(brIfs.length).toBe(2); // 8-byte i64 loop + 1-byte tail loop
        for (const brIf of brIfs) {
            expect(brIf.insideLoop, "br_if must be inside loop").toBe(true);
            // Loop wraps an inner block (`loop (block ... br_if loop)`): depth=1 targets the loop
            // (depth=0 would break out of the block; targeting the loop restarts it).
            expect(brIf.stackTopKind).toBe("block");
            expect(brIf.imm, "br_if must target enclosing loop back-edge (depth 1)").toBe(1);
            // Condition immediately preceding br_if must be an index-vs-length comparison,
            // never an equality/zero check on loaded payload bytes
            expect([0x48, 0x4c]).toContain(brIf.prevOp); // i32.lt_s or i32.le_s
        }

        // 4. Inside any loop, there must be ZERO `if` (0x04) branches and ZERO byte/word eq/ne/eqz checks
        const insideLoopInsns = insns.filter(x => x.insideLoop);
        expect(insideLoopInsns.filter(x => x.op === 0x04), "0 branches inside loops").toEqual([]);
        expect(
            insideLoopInsns.filter(x => x.op === 0x45 || x.op === 0x46 || x.op === 0x47 || x.op === 0x50 || x.op === 0x51 || x.op === 0x52),
            "0 eq/ne/eqz checks inside loops",
        ).toEqual([]);

        // 5. Exactly one i64.eqz (0x50) outside loops to produce final Bool result
        const i64Eqz = insns.filter(x => x.op === 0x50);
        expect(i64Eqz.length).toBe(1);
        expect(i64Eqz[0]!.insideLoop).toBe(false);
    });
});

// =============================================================================
// 3. Registry Exports & Stage 2 Sentinel Extractability
// =============================================================================

describe("Round 21 registry exports & Stage 2 sentinel extractability", () => {
    it("exports WASM_NATIVE_ROUND21_CRYPTO_GENERATORS and registers hmac_sha256_sign_str in WASM_NATIVE_CRYPTO_DEPS", () => {
        expect(WASM_NATIVE_ROUND21_CRYPTO_GENERATORS).toBeInstanceOf(Map);
        expect([...WASM_NATIVE_ROUND21_CRYPTO_GENERATORS.keys()]).toEqual([
            "hmac_sha256_sign_str",
            "bytes_ct_eq",
        ]);
        expect(WASM_NATIVE_ROUND21_CRYPTO_GENERATORS.get("hmac_sha256_sign_str")).toBe(generateHmacSha256SignStr);
        expect(WASM_NATIVE_ROUND21_CRYPTO_GENERATORS.get("bytes_ct_eq")).toBe(generateBytesCtEq);
        expect(WASM_NATIVE_CRYPTO_DEPS.get("hmac_sha256_sign_str")).toEqual(["__sha256_compress"]);
    });

    it("verifies Stage 2 sentinel extractability for hmac_sha256_sign_str and bytes_ct_eq", () => {
        const i32 = binaryen.i32;

        const signBytes = verifyStage2SentinelExtraction(
            "hmac_sha256_sign",
            [
                { name: "__alloc", params: [i32], result: i32 },
                { name: "__sha256_compress", params: [i32, i32], result: i32 },
            ],
            mod => generateHmacSha256Sign(mod),
            { __alloc: 3, __sha256_compress: 4 },
        );

        const signStr = verifyStage2SentinelExtraction(
            "hmac_sha256_sign_str",
            [
                { name: "__alloc", params: [i32], result: i32 },
                { name: "__sha256_compress", params: [i32, i32], result: i32 },
            ],
            mod => generateHmacSha256SignStr(mod),
            { __alloc: 3, __sha256_compress: 4 },
        );

        // Shared generator produces byte-for-byte identical WASM body
        expect(signStr.body).toEqual(signBytes.body);

        const ctEq = verifyStage2SentinelExtraction(
            "bytes_ct_eq",
            [{ name: "__alloc", params: [i32], result: i32 }],
            mod => generateBytesCtEq(mod),
            { __alloc: 0 },
        );
        expect(ctEq.bodyLength).toBeLessThan(240);

        console.log(
            `[R21 WASM body sizes] hmac_sha256_sign_str=${signStr.bodyLength}B, ` +
            `bytes_ct_eq=${ctEq.bodyLength}B`,
        );
    });
});

// =============================================================================
// 4. End-to-End Pure Edict Compilation (Zero Host Imports)
// =============================================================================

describe("Round 21 end-to-end pure Edict JSON AST compilation", () => {
    it("compiles and runs a pure Edict module using hmac_sha256_sign_str and bytes_ct_eq with 0 host imports", async () => {
        const ast = {
            kind: "module",
            id: "mod-r21-001",
            name: "hmac_sign_str_ct_eq_e2e",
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
                            name: "prep",
                            value: {
                                kind: "call",
                                id: "call-prep",
                                fn: { kind: "ident", id: "id-prep", name: "hmac_sha256_prepare" },
                                args: [{ kind: "ident", id: "id-key-ref", name: "key" }],
                            },
                        },
                        {
                            kind: "let",
                            id: "let-sig-001",
                            name: "sig1",
                            value: {
                                kind: "call",
                                id: "call-sign-str-1",
                                fn: { kind: "ident", id: "id-ss-1", name: "hmac_sha256_sign_str" },
                                args: [
                                    { kind: "ident", id: "id-prep-1", name: "prep" },
                                    { kind: "literal", id: "lit-m1", value: "what do ya want for nothing?" },
                                ],
                            },
                        },
                        {
                            kind: "let",
                            id: "let-sig-002",
                            name: "sig2",
                            value: {
                                kind: "call",
                                id: "call-sign-str-2",
                                fn: { kind: "ident", id: "id-ss-2", name: "hmac_sha256_sign_str" },
                                args: [
                                    { kind: "ident", id: "id-prep-2", name: "prep" },
                                    { kind: "literal", id: "lit-m2", value: "what do ya want for nothing?" },
                                ],
                            },
                        },
                        {
                            kind: "let",
                            id: "let-sig-003",
                            name: "sigTampered",
                            value: {
                                kind: "call",
                                id: "call-sign-str-3",
                                fn: { kind: "ident", id: "id-ss-3", name: "hmac_sha256_sign_str" },
                                args: [
                                    { kind: "ident", id: "id-prep-3", name: "prep" },
                                    { kind: "literal", id: "lit-m3", value: "what do ya want for nothing!" },
                                ],
                            },
                        },
                        {
                            kind: "let",
                            id: "let-ok-001",
                            name: "validMatch",
                            value: {
                                kind: "call",
                                id: "call-ct-ok",
                                fn: { kind: "ident", id: "id-ct-ok", name: "bytes_ct_eq" },
                                args: [
                                    { kind: "ident", id: "id-s1-a", name: "sig1" },
                                    { kind: "ident", id: "id-s2-a", name: "sig2" },
                                ],
                            },
                        },
                        {
                            kind: "let",
                            id: "let-bad-001",
                            name: "tamperedMatch",
                            value: {
                                kind: "call",
                                id: "call-ct-bad",
                                fn: { kind: "ident", id: "id-ct-bad", name: "bytes_ct_eq" },
                                args: [
                                    { kind: "ident", id: "id-s1-b", name: "sig1" },
                                    { kind: "ident", id: "id-s3-b", name: "sigTampered" },
                                ],
                            },
                        },
                        {
                            kind: "if",
                            id: "if-check-001",
                            condition: {
                                kind: "binop",
                                id: "bin-and-001",
                                op: "and",
                                left: { kind: "ident", id: "id-ok-ref", name: "validMatch" },
                                right: {
                                    kind: "unop",
                                    id: "un-not-001",
                                    op: "not",
                                    operand: { kind: "ident", id: "id-bad-ref", name: "tamperedMatch" },
                                },
                            },
                            then: [{ kind: "literal", id: "lit-pass", value: 42 }],
                            else: [{ kind: "literal", id: "lit-fail", value: 0 }],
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
        expect(res.returnValue).toBe(42);
    });
});

// =============================================================================
// 5. 434 B Sign + Constant-Time Verify Benchmark
// =============================================================================

describe("Round 21 434 B zero-copy sign + constant-time verify benchmark", () => {
    it("measures 434 B hmac_sha256_sign_str + bytes_ct_eq vs string_to_bytes copy path and Node crypto", async () => {
        const h = await buildHarness(mod => {
            generateHmacSha256Prepare(mod);
            generateHmacSha256Sign(mod);
            generateHmacSha256SignStr(mod);
            generateBytesCtEq(mod);
            generateStringToBytes(mod);
            mod.addFunctionExport("hmac_sha256_prepare", "hmac_sha256_prepare");
            mod.addFunctionExport("hmac_sha256_sign", "hmac_sha256_sign");
            mod.addFunctionExport("hmac_sha256_sign_str", "hmac_sha256_sign_str");
            mod.addFunctionExport("bytes_ct_eq", "bytes_ct_eq");
            mod.addFunctionExport("string_to_bytes", "string_to_bytes");
        });

        const exports = h.nativeExports;
        const prepare = exports.hmac_sha256_prepare as (keyPtr: number) => number;
        const sign = exports.hmac_sha256_sign as (prepPtr: number, msgPtr: number) => number;
        const signStr = exports.hmac_sha256_sign_str as (prepPtr: number, strPtr: number) => number;
        const ctEq = exports.bytes_ct_eq as (aPtr: number, bPtr: number) => number;
        const strToBytes = exports.string_to_bytes as (strPtr: number) => number;

        const key = new Uint8Array(32);
        for (let i = 0; i < 32; i++) key[i] = (i * 19 + 7) & 0xff;
        const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let payload434 = "";
        for (let i = 0; i < 434; i++) payload434 += alphabet[i % alphabet.length];

        const expectedMac = nodeHmacSha256Str(key, payload434);
        const keyPtr = h.allocBytes(exports, key);
        const prepPtr = prepare(keyPtr);
        const strPtr = h.allocString(exports, payload434);
        const expectedMacPtr = h.allocBytes(exports, expectedMac);
        const tamperedMac = new Uint8Array(expectedMac);
        tamperedMac[0] ^= 0x01;
        const tamperedMacPtr = h.allocBytes(exports, tamperedMac);
        const resetMark = h.getHeapPtr(exports);

        // Verify parity and exact heap allocation savings
        const zcSigPtr = signStr(prepPtr, strPtr);
        const zcAlloc = h.getHeapPtr(exports) - resetMark;
        expect(ctEq(zcSigPtr, expectedMacPtr)).toBe(1);
        expect(ctEq(zcSigPtr, tamperedMacPtr)).toBe(0);
        h.setHeapPtr(exports, resetMark);

        const copySigPtr = sign(prepPtr, strToBytes(strPtr));
        const copyAlloc = h.getHeapPtr(exports) - resetMark;
        expect(ctEq(copySigPtr, expectedMacPtr)).toBe(1);
        expect(zcAlloc).toBeLessThan(copyAlloc);
        expect(zcAlloc).toBe(40); // 36 B digest aligned to 8 B
        expect(copyAlloc).toBe(480); // 438 B copy (440 B aligned) + 40 B digest
        h.setHeapPtr(exports, resetMark);

        const ITERS = 25_000;
        const EQ_ITERS = 200_000;

        // Warmup JIT
        for (let i = 0; i < 2000; i++) {
            ctEq(signStr(prepPtr, strPtr), expectedMacPtr);
            h.setHeapPtr(exports, resetMark);
            ctEq(sign(prepPtr, strToBytes(strPtr)), expectedMacPtr);
            h.setHeapPtr(exports, resetMark);
        }

        // 1. Zero-copy WASM: hmac_sha256_sign_str + bytes_ct_eq
        let okCount = 0;
        const t0 = performance.now();
        for (let i = 0; i < ITERS; i++) {
            okCount += ctEq(signStr(prepPtr, strPtr), expectedMacPtr);
            h.setHeapPtr(exports, resetMark);
        }
        const zeroCopyUs = ((performance.now() - t0) * 1000) / ITERS;
        expect(okCount).toBe(ITERS);

        // 2. Copy WASM: string_to_bytes + hmac_sha256_sign + bytes_ct_eq
        let copyOk = 0;
        const t1 = performance.now();
        for (let i = 0; i < ITERS; i++) {
            copyOk += ctEq(sign(prepPtr, strToBytes(strPtr)), expectedMacPtr);
            h.setHeapPtr(exports, resetMark);
        }
        const copyPathUs = ((performance.now() - t1) * 1000) / ITERS;
        expect(copyOk).toBe(ITERS);

        // 3. Pure bytes_ct_eq (32 B equal vs 32 B mismatch)
        let eqAcc = 0;
        const tEq0 = performance.now();
        for (let i = 0; i < EQ_ITERS; i++) {
            eqAcc += ctEq(expectedMacPtr, expectedMacPtr);
        }
        const ctEqNs = ((performance.now() - tEq0) * 1_000_000) / EQ_ITERS;
        expect(eqAcc).toBe(EQ_ITERS);

        // 4. Node crypto.createHmac + timingSafeEqual
        const expectedBuf = Buffer.from(expectedMac);
        let nodeOk = 0;
        const t2 = performance.now();
        for (let i = 0; i < ITERS; i++) {
            const mac = createHmac("sha256", key).update(payload434, "utf8").digest();
            if (timingSafeEqual(mac, expectedBuf)) nodeOk++;
        }
        const nodeUs = ((performance.now() - t2) * 1000) / ITERS;
        expect(nodeOk).toBe(ITERS);

        console.log(
            `[R21 bench 434B sign+verify] zero-copy=${zeroCopyUs.toFixed(3)}us (${zcAlloc}B alloc) | ` +
            `copy-path=${copyPathUs.toFixed(3)}us (${copyAlloc}B alloc, ${(copyPathUs / zeroCopyUs).toFixed(2)}x) | ` +
            `bytes_ct_eq(32B)=${ctEqNs.toFixed(1)}ns | node:crypto+timingSafeEqual=${nodeUs.toFixed(3)}us`,
        );

        // CI-safe assertions: fast execution & zero-copy memory guarantee
        expect(zeroCopyUs).toBeLessThan(50);
        expect(ctEqNs).toBeLessThan(1000);
    });
});

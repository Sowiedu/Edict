// =============================================================================
// WASM-Native Round 7 (p7-1 Crypto Deduplication & p7-5 Pure-WASM Bytes)
// =============================================================================
// Verifies:
//   1. Crypto helper deduplication (__sha256_raw, __md5_raw, __hmac_core):
//      - Combined sha256 + hmac + hmac_hex_key WASM < 7,000 B (down from 12,233 B
//        standalone / 13,481 B full Edict module)
//      - sha256-only module does NOT emit __md5_raw or __hmac_core
//      - Idempotent helper guards (WeakSet + import/definition check + skipHelpers)
//      - Stage 2 sentinel extraction for every helper and thin wrapper
//      - Native WebAssembly + pure-JS wasm-interpreter parity (FIPS 180-4, RFC 1321,
//        RFC 4231 including >64B keys, 4-step AWS SigV4 chain, invalid inputs)
//   2. Five zero-import pure-WASM Bytes primitives (__alloc-only, Stage 2 extractable):
//      - bytes_length, bytes_from_string, bytes_to_string, bytes_concat, bytes_slice
//      - Native WebAssembly + pure-JS wasm-interpreter parity across binary 0x00..0xFF,
//        UTF-8, alignment/tail-byte boundaries, empty buffers, and clamped slice bounds.

import { describe, it, expect } from "vitest";
import { createHash, createHmac } from "node:crypto";
import * as binaryen from "../../src/codegen/wasm-encoder.js";
import {
    generateSha256Raw,
    generateMd5Raw,
    generateHmacCore,
    generateSha256,
    generateMd5,
    generateHmac,
    generateHmacHexKey,
    WASM_NATIVE_CRYPTO_HELPERS,
    WASM_NATIVE_CRYPTO_DEPS,
    WASM_NATIVE_ROUND5_GENERATORS,
    WASM_NATIVE_ROUND6_GENERATORS,
    generateBytesLength,
    generateBytesFromString,
    generateBytesToString,
    generateBytesConcat,
    generateBytesSlice,
    WASM_NATIVE_BYTES_GENERATORS,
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

/** Extract single WASM code-section function body and count (mirrors Stage 2 extraction). */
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
 * Compiles `gen(mod)` twice with every declared import placed at distinct
 * 2-byte LEB128 sentinel indices (200+k vs 300+k), verifies there is exactly
 * 1 emitted function body, and asserts that the two binaries differ ONLY at
 * `0x10 <sentinelIdx>` call sites matching the declared imports.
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
        // Verify valid WASM module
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
    allocRaw: (exports: Record<string, unknown>, data: Uint8Array) => number;
    readRaw: (exports: Record<string, unknown>, ptr: number, len: number) => Uint8Array;
}

async function buildHarness(
    register: (mod: binaryen.Module) => void,
): Promise<DualRuntimeHarness> {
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

    const allocRaw = (exports: Record<string, unknown>, data: Uint8Array): number => {
        const alloc = exports.__alloc as (size: number) => number;
        const ptr = alloc(Math.max(1, data.length));
        const mem = exports.memory as { buffer: ArrayBuffer };
        new Uint8Array(mem.buffer).set(data, ptr);
        return ptr;
    };

    const readRaw = (exports: Record<string, unknown>, ptr: number, len: number): Uint8Array => {
        const mem = exports.memory as { buffer: ArrayBuffer };
        return new Uint8Array(mem.buffer.slice(ptr, ptr + len));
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
        allocRaw,
        readRaw,
    };
}

// =============================================================================
// 1. Registry Exports, Binary Size Dedup, Isolation & Idempotency
// =============================================================================

describe("Round 7 crypto deduplication: exports, size targets, isolation & idempotency", () => {
    it("exports helper generators, dependency maps, and preserves Round 5/6 registries", () => {
        expect(WASM_NATIVE_CRYPTO_HELPERS).toBeInstanceOf(Map);
        expect([...WASM_NATIVE_CRYPTO_HELPERS.keys()]).toEqual([
            "__sha256_raw",
            "__md5_raw",
            "__hmac_core",
        ]);
        expect(WASM_NATIVE_CRYPTO_HELPERS.get("__sha256_raw")).toBe(generateSha256Raw);
        expect(WASM_NATIVE_CRYPTO_HELPERS.get("__md5_raw")).toBe(generateMd5Raw);
        expect(WASM_NATIVE_CRYPTO_HELPERS.get("__hmac_core")).toBe(generateHmacCore);

        expect(WASM_NATIVE_CRYPTO_DEPS).toBeInstanceOf(Map);
        expect(WASM_NATIVE_CRYPTO_DEPS.get("sha256")).toEqual(["__sha256_raw"]);
        expect(WASM_NATIVE_CRYPTO_DEPS.get("md5")).toEqual(["__md5_raw"]);
        expect(WASM_NATIVE_CRYPTO_DEPS.get("hmac")).toEqual(["__sha256_raw", "__md5_raw", "__hmac_core"]);
        expect(WASM_NATIVE_CRYPTO_DEPS.get("hmac_hex_key")).toEqual(["__sha256_raw", "__md5_raw", "__hmac_core"]);

        expect(Object.keys(WASM_NATIVE_ROUND5_GENERATORS).sort()).toEqual([
            "datetime_parse_iso",
            "hmac",
            "md5",
            "sha256",
            "string_split",
            "uri_encode",
        ]);
        expect([...WASM_NATIVE_ROUND6_GENERATORS.keys()]).toEqual(["hmac_hex_key"]);
    });

    it("deduplicates sha256 + hmac + hmac_hex_key under 7,000 B (down from 12,233 B standalone / 13,481 B Edict)", async () => {
        // Standalone module with __alloc + sha256 + hmac + hmac_hex_key
        const standalone = await buildHarness(mod => {
            generateSha256(mod);
            mod.addFunctionExport("sha256", "sha256");
            generateHmac(mod);
            mod.addFunctionExport("hmac", "hmac");
            generateHmacHexKey(mod);
            mod.addFunctionExport("hmac_hex_key", "hmac_hex_key");
        });
        expect(WebAssembly.Module.imports(standalone.wasmModule)).toEqual([]);
        // Exact standalone size: ~5,470 B (well below 7,000 B target)
        expect(standalone.wasmBytes.length).toBeLessThan(7000);
        // Should contain 7 functions: __alloc, __sha256_raw, sha256, __md5_raw, __hmac_core, hmac, hmac_hex_key
        expect(extractCodeSectionBodies(standalone.wasmBytes).length).toBe(7);

        // Full compiled Edict module calling sha256 + hmac + hmac_hex_key
        const ast = {
            kind: "module",
            id: "mod-r7-dedup",
            name: "r7_crypto_dedup",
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
                            id: "l-h",
                            name: "h",
                            value: {
                                kind: "call",
                                id: "c-sha",
                                fn: { kind: "ident", id: "i-sha", name: "sha256" },
                                args: [{ kind: "literal", id: "lit-msg", value: "hello" }],
                            },
                        },
                        {
                            kind: "let",
                            id: "l-m1",
                            name: "m1",
                            value: {
                                kind: "call",
                                id: "c-hmac",
                                fn: { kind: "ident", id: "i-hmac", name: "hmac" },
                                args: [
                                    { kind: "literal", id: "lit-alg1", value: "sha256" },
                                    { kind: "literal", id: "lit-key1", value: "secret" },
                                    { kind: "ident", id: "i-h1", name: "h" },
                                ],
                            },
                        },
                        {
                            kind: "let",
                            id: "l-m2",
                            name: "m2",
                            value: {
                                kind: "call",
                                id: "c-hhk",
                                fn: { kind: "ident", id: "i-hhk", name: "hmac_hex_key" },
                                args: [
                                    { kind: "literal", id: "lit-alg2", value: "sha256" },
                                    { kind: "ident", id: "i-m1", name: "m1" },
                                    { kind: "literal", id: "lit-data2", value: "payload" },
                                ],
                            },
                        },
                        {
                            kind: "call",
                            id: "c-len",
                            fn: { kind: "ident", id: "i-len", name: "string_length" },
                            args: [{ kind: "ident", id: "i-m2", name: "m2" }],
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
        // Full Edict compiled module MUST be < 7,000 bytes (down from ~13,481 B!)
        expect(compiled.wasm.length).toBeLessThan(7000);

        const ran = await runDirect(compiled.wasm);
        expect(ran.exitCode).toBe(0);
        expect(ran.returnValue).toBe(64);
    });

    it("sha256-only module does NOT pull in __md5_raw or __hmac_core (and md5-only does NOT pull in __sha256_raw)", () => {
        const buildSingle = (gen: (mod: binaryen.Module) => void) => {
            const mod = new binaryen.Module();
            mod.setMemory(1, 16, "memory");
            mod.addGlobal("__heap_start", binaryen.i32, false, mod.i32.const(16));
            mod.addGlobal("__heap_ptr", binaryen.i32, true, mod.i32.const(16));
            emitAllocHelper(mod);
            gen(mod);
            const wasm = mod.emitBinary();
            new WebAssembly.Module(wasm as BufferSource);
            return { wasm, wat: mod.emitText(), count: extractCodeSectionBodies(wasm).length };
        };

        const shaOnly = buildSingle(generateSha256);
        expect(shaOnly.count).toBe(3); // __alloc, __sha256_raw, sha256
        expect(shaOnly.wat).toContain("__sha256_raw");
        expect(shaOnly.wat).not.toContain("__md5_raw");
        expect(shaOnly.wat).not.toContain("__hmac_core");

        const md5Only = buildSingle(generateMd5);
        expect(md5Only.count).toBe(3); // __alloc, __md5_raw, md5
        expect(md5Only.wat).toContain("__md5_raw");
        expect(md5Only.wat).not.toContain("__sha256_raw");
        expect(md5Only.wat).not.toContain("__hmac_core");
    });

    it("helper guards are idempotent regardless of emission order or repeated helper calls", () => {
        const mod = new binaryen.Module();
        mod.setMemory(1, 16, "memory");
        mod.addGlobal("__heap_start", binaryen.i32, false, mod.i32.const(16));
        mod.addGlobal("__heap_ptr", binaryen.i32, true, mod.i32.const(16));
        emitAllocHelper(mod);

        // Emit in reverse order + repeat helper calls
        generateHmacHexKey(mod);
        generateHmac(mod);
        generateSha256Raw(mod);
        generateMd5Raw(mod);
        generateHmacCore(mod);
        generateSha256(mod);
        generateMd5(mod);

        const wasm = mod.emitBinary();
        const compiled = new WebAssembly.Module(wasm as BufferSource);
        expect(WebAssembly.Module.imports(compiled)).toEqual([]);
        // Exactly 8 functions: __alloc, __sha256_raw, __md5_raw, __hmac_core, hmac_hex_key, hmac, sha256, md5
        expect(extractCodeSectionBodies(wasm).length).toBe(8);
    });
});

// =============================================================================
// 2. Stage 2 Sentinel Extractability for Crypto Helpers, Thin Wrappers & Bytes
// =============================================================================

describe("Stage 2 sentinel extractability for crypto helpers, thin wrappers, and Bytes generators", () => {
    const i32 = binaryen.i32;
    const ALLOC_IMP = { name: "__alloc", params: [i32], result: i32 };
    const SHA256_RAW_IMP = { name: "__sha256_raw", params: [i32, i32, i32], result: i32 };
    const MD5_RAW_IMP = { name: "__md5_raw", params: [i32, i32, i32], result: i32 };
    const HMAC_CORE_IMP = { name: "__hmac_core", params: [i32, i32, i32, i32], result: i32 };

    it("extracts __sha256_raw and __md5_raw as single __alloc-only functions", () => {
        const sha = verifyStage2SentinelExtraction(
            "__sha256_raw",
            [ALLOC_IMP],
            generateSha256Raw,
            { __alloc: 2 },
        );
        const md5 = verifyStage2SentinelExtraction(
            "__md5_raw",
            [ALLOC_IMP],
            generateMd5Raw,
            { __alloc: 2 },
        );
        expect(sha.bodyLength).toBeGreaterThan(500);
        expect(md5.bodyLength).toBeGreaterThan(500);
    });

    it("extracts __hmac_core calling only __alloc, __sha256_raw, and __md5_raw (auto & skipHelpers)", () => {
        for (const skip of [false, true]) {
            const res = verifyStage2SentinelExtraction(
                `__hmac_core(skip=${skip})`,
                [ALLOC_IMP, SHA256_RAW_IMP, MD5_RAW_IMP],
                m => generateHmacCore(m, skip),
                { __alloc: 2, __sha256_raw: 3, __md5_raw: 3 },
            );
            expect(res.bodyLength).toBeLessThan(1200);
        }
    });

    it("extracts sha256, md5, hmac, and hmac_hex_key as tiny thin wrappers (auto & skipHelpers)", () => {
        for (const skip of [false, true]) {
            const sha = verifyStage2SentinelExtraction(
                `sha256(skip=${skip})`,
                [ALLOC_IMP, SHA256_RAW_IMP],
                m => generateSha256(m, skip),
                { __alloc: 2, __sha256_raw: 1 },
            );
            expect(sha.bodyLength).toBeLessThan(300);

            const md5 = verifyStage2SentinelExtraction(
                `md5(skip=${skip})`,
                [ALLOC_IMP, MD5_RAW_IMP],
                m => generateMd5(m, skip),
                { __alloc: 2, __md5_raw: 1 },
            );
            expect(md5.bodyLength).toBeLessThan(300);

            const hmac = verifyStage2SentinelExtraction(
                `hmac(skip=${skip})`,
                [HMAC_CORE_IMP],
                m => generateHmac(m, skip),
                { __hmac_core: 1 },
            );
            expect(hmac.bodyLength).toBeLessThan(100);

            const hhk = verifyStage2SentinelExtraction(
                `hmac_hex_key(skip=${skip})`,
                [ALLOC_IMP, HMAC_CORE_IMP],
                m => generateHmacHexKey(m, skip),
                { __alloc: 2, __hmac_core: 1 },
            );
            expect(hhk.bodyLength).toBeLessThan(400);
        }
    });

    it("extracts all 5 Bytes generators with Stage 2 __alloc-only sentinel contract", () => {
        const len = verifyStage2SentinelExtraction(
            "bytes_length",
            [ALLOC_IMP],
            generateBytesLength,
            { __alloc: 0 },
        );
        expect(len.bodyLength).toBeLessThan(20);

        for (const [name, gen] of [
            ["bytes_from_string", generateBytesFromString],
            ["bytes_to_string", generateBytesToString],
            ["bytes_concat", generateBytesConcat],
            ["bytes_slice", generateBytesSlice],
        ] as const) {
            const res = verifyStage2SentinelExtraction(name, [ALLOC_IMP], gen, { __alloc: 1 });
            expect(res.bodyLength, `${name} body bytes`).toBeLessThan(400);
        }
    });
});

// =============================================================================
// 3. Crypto Runtime Parity (Native WebAssembly + Pure-JS wasm-interpreter)
// =============================================================================

describe("Deduplicated crypto helpers & builtins (native + wasm-interpreter parity)", () => {
    it("verifies __sha256_raw and __md5_raw raw digest bytes and return pointer", async () => {
        const h = await buildHarness(mod => {
            generateSha256Raw(mod);
            mod.addFunctionExport("__sha256_raw", "__sha256_raw");
            generateMd5Raw(mod);
            mod.addFunctionExport("__md5_raw", "__md5_raw");
        });
        expect(WebAssembly.Module.imports(h.wasmModule)).toEqual([]);

        const payloads = [
            new Uint8Array(0),
            encoder.encode("abc"),
            new Uint8Array(Array.from({ length: 256 }, (_, i) => i)), // full binary 0x00..0xFF
            encoder.encode("a".repeat(55)),
            encoder.encode("a".repeat(56)),
            encoder.encode("a".repeat(64)),
            encoder.encode("a".repeat(128)),
        ];

        for (const [label, exp] of [
            ["native", h.nativeExports],
            ["interp", h.interpExports],
        ] as const) {
            const shaRaw = exp.__sha256_raw as (p: number, l: number, o: number) => number;
            const md5Raw = exp.__md5_raw as (p: number, l: number, o: number) => number;
            const alloc = exp.__alloc as (s: number) => number;

            for (const data of payloads) {
                const inPtr = h.allocRaw(exp, data);
                const shaOut = alloc(32);
                expect(shaRaw(inPtr, data.length, shaOut), `${label} __sha256_raw ret`).toBe(shaOut);
                const gotSha = Buffer.from(h.readRaw(exp, shaOut, 32)).toString("hex");
                const expSha = createHash("sha256").update(data).digest("hex");
                expect(gotSha, `${label} __sha256_raw len=${data.length}`).toBe(expSha);

                const md5Out = alloc(16);
                expect(md5Raw(inPtr, data.length, md5Out), `${label} __md5_raw ret`).toBe(md5Out);
                const gotMd5 = Buffer.from(h.readRaw(exp, md5Out, 16)).toString("hex");
                const expMd5 = createHash("md5").update(data).digest("hex");
                expect(gotMd5, `${label} __md5_raw len=${data.length}`).toBe(expMd5);
            }
        }
    });

    it("matches sha256, md5, hmac, hmac_hex_key across RFC 4231, >64B keys, AWS SigV4 chain, and invalid inputs", async () => {
        const h = await buildHarness(mod => {
            generateSha256(mod);
            mod.addFunctionExport("sha256", "sha256");
            generateMd5(mod);
            mod.addFunctionExport("md5", "md5");
            generateHmac(mod);
            mod.addFunctionExport("hmac", "hmac");
            generateHmacHexKey(mod);
            mod.addFunctionExport("hmac_hex_key", "hmac_hex_key");
        });
        expect(WebAssembly.Module.imports(h.wasmModule)).toEqual([]);

        const hashInputs = [
            "",
            "hello",
            "abc",
            "a".repeat(55),
            "a".repeat(56),
            "a".repeat(64),
            "café € 🚀 日本語".repeat(8),
        ];

        for (const [label, exp] of [
            ["native", h.nativeExports],
            ["interp", h.interpExports],
        ] as const) {
            const shaFn = exp.sha256 as (s: number) => number;
            const md5Fn = exp.md5 as (s: number) => number;
            const hmacFn = exp.hmac as (a: number, k: number, d: number) => number;
            const hhkFn = exp.hmac_hex_key as (a: number, k: number, d: number) => number;

            for (const s of hashInputs) {
                expect(
                    h.readString(exp, shaFn(h.allocString(exp, s))),
                    `${label} sha256 len=${s.length}`,
                ).toBe(createHash("sha256").update(s).digest("hex"));
                expect(
                    h.readString(exp, md5Fn(h.allocString(exp, s))),
                    `${label} md5 len=${s.length}`,
                ).toBe(createHash("md5").update(s).digest("hex"));
            }

            // RFC 4231 & >64-byte key cases for hmac and hmac_hex_key
            const longKey = "K".repeat(131);
            const rfc6Data = "Test Using Larger Than Block-Size Key - Hash Key First";
            const rfc7Data =
                "This is a test using a larger than block-size key and a larger than block-size data. " +
                "The key needs to be hashed before being used by the HMAC algorithm.";

            const hmacCases: [string, string, string, string][] = [
                ["sha256", "Jefe", "what do ya want for nothing?", "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"],
                ["SHA-256", "", "", createHmac("sha256", "").update("").digest("hex")],
                ["SHA256", longKey, rfc6Data, createHmac("sha256", longKey).update(rfc6Data).digest("hex")],
                ["md5", "Jefe", "what do ya want for nothing?", "750c783e6ab0b503eaa86e310a5db738"],
                ["MD5", longKey, rfc7Data, createHmac("md5", longKey).update(rfc7Data).digest("hex")],
                ["sha512", "key", "data", ""],
                ["", "key", "data", ""],
            ];

            for (const [algo, key, data, expected] of hmacCases) {
                const got = h.readString(
                    exp,
                    hmacFn(h.allocString(exp, algo), h.allocString(exp, key), h.allocString(exp, data)),
                );
                expect(got, `${label} hmac(${algo}, klen=${key.length})`).toBe(expected);
            }

            const hexCases: [string, string, string, string][] = [
                ["sha256", "0b".repeat(20), "Hi There", "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7"],
                ["sha256", "aa".repeat(131), rfc6Data, "60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54"],
                ["sha-256", "AA".repeat(131), rfc7Data, "9b09ffa71b942fcb27635fbcd5b0e944bfdc63644f0713938a7f51535c3a35e2"],
                ["sha256", "", "msg", createHmac("sha256", Buffer.alloc(0)).update("msg").digest("hex")],
                ["md5", "0b".repeat(16), "Hi There", "9294727a3638bb1c13f48ef8158bfc9d"],
                ["md5", "aa".repeat(131), rfc6Data, createHmac("md5", Buffer.from("aa".repeat(131), "hex")).update(rfc6Data).digest("hex")],
                // Invalid hex & unknown algo
                ["sha256", "abc", "data", ""],
                ["sha256", "0g", "data", ""],
                ["sha256", "zz", "data", ""],
                ["sha1", "00112233", "data", ""],
            ];

            for (const [algo, keyHex, data, expected] of hexCases) {
                const got = h.readString(
                    exp,
                    hhkFn(h.allocString(exp, algo), h.allocString(exp, keyHex), h.allocString(exp, data)),
                );
                expect(got, `${label} hmac_hex_key(${algo}, hexLen=${keyHex.length})`).toBe(expected);
            }

            // 4-step AWS SigV4 binary-key HMAC-SHA256 derivation chain
            const secretKey = "AWS4wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY";
            const stringToSign =
                "AWS4-HMAC-SHA256\n" +
                "20150830T123600Z\n" +
                "20150830/us-east-1/iam/aws4_request\n" +
                "f536975d06c0309214f805bb90ccff089219ecd68b2577efef23edd43b7e1a59";
            const kDate = h.readString(
                exp,
                hmacFn(h.allocString(exp, "sha256"), h.allocString(exp, secretKey), h.allocString(exp, "20150830")),
            );
            const kRegion = h.readString(
                exp,
                hhkFn(h.allocString(exp, "sha256"), h.allocString(exp, kDate), h.allocString(exp, "us-east-1")),
            );
            const kService = h.readString(
                exp,
                hhkFn(h.allocString(exp, "sha256"), h.allocString(exp, kRegion), h.allocString(exp, "iam")),
            );
            const kSigning = h.readString(
                exp,
                hhkFn(h.allocString(exp, "sha256"), h.allocString(exp, kService), h.allocString(exp, "aws4_request")),
            );
            const sig = h.readString(
                exp,
                hhkFn(h.allocString(exp, "sha256"), h.allocString(exp, kSigning), h.allocString(exp, stringToSign)),
            );
            expect(sig, `${label} AWS SigV4 signature`).toBe(
                "5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7",
            );
        }
    });
});

// =============================================================================
// 4. Five Pure-WASM Bytes Primitive Generators (p7-5)
// =============================================================================

describe("Pure-WASM Bytes primitives (native + wasm-interpreter parity)", () => {
    it("exports all 5 Bytes generators individually and in WASM_NATIVE_BYTES_GENERATORS with 0 imports", async () => {
        expect(WASM_NATIVE_BYTES_GENERATORS).toBeInstanceOf(Map);
        expect([...WASM_NATIVE_BYTES_GENERATORS.keys()]).toEqual([
            "bytes_length",
            "bytes_from_string",
            "bytes_to_string",
            "bytes_concat",
            "bytes_slice",
        ]);
        expect(WASM_NATIVE_BYTES_GENERATORS.get("bytes_length")).toBe(generateBytesLength);
        expect(WASM_NATIVE_BYTES_GENERATORS.get("bytes_from_string")).toBe(generateBytesFromString);
        expect(WASM_NATIVE_BYTES_GENERATORS.get("bytes_to_string")).toBe(generateBytesToString);
        expect(WASM_NATIVE_BYTES_GENERATORS.get("bytes_concat")).toBe(generateBytesConcat);
        expect(WASM_NATIVE_BYTES_GENERATORS.get("bytes_slice")).toBe(generateBytesSlice);

        const h = await buildHarness(mod => {
            for (const [name, gen] of WASM_NATIVE_BYTES_GENERATORS) {
                gen(mod);
                mod.addFunctionExport(name, name);
            }
        });
        expect(WebAssembly.Module.imports(h.wasmModule)).toEqual([]);
    });

    it("verifies bytes_length, bytes_from_string, and bytes_to_string across empty, UTF-8, and binary 0x00..0xFF", async () => {
        const h = await buildHarness(mod => {
            for (const [name, gen] of WASM_NATIVE_BYTES_GENERATORS) {
                gen(mod);
                mod.addFunctionExport(name, name);
            }
        });

        const all256 = new Uint8Array(Array.from({ length: 256 }, (_, i) => i));
        const strCases = [
            "",
            "a",
            "ab",
            "abc",
            "abcd",
            "abcde",
            "hello world!",
            "café € 🚀 日本語",
            "x".repeat(65),
        ];

        for (const [label, exp] of [
            ["native", h.nativeExports],
            ["interp", h.interpExports],
        ] as const) {
            const bytesLength = exp.bytes_length as (p: number) => number;
            const bytesFromString = exp.bytes_from_string as (p: number) => number;
            const bytesToString = exp.bytes_to_string as (p: number) => number;

            // Binary lengths including 0, 1..9, and 256 (0x00..0xFF)
            for (const buf of [
                new Uint8Array(0),
                new Uint8Array([0x00]),
                new Uint8Array([0x00, 0xff, 0x80]),
                new Uint8Array([1, 2, 3, 4]),
                new Uint8Array([1, 2, 3, 4, 5, 6, 7]),
                all256,
            ]) {
                const ptr = h.allocBytes(exp, buf);
                expect(bytesLength(ptr), `${label} bytes_length(${buf.length})`).toBe(buf.length);
            }

            // String <-> Bytes round-trip + immutability (distinct heap pointers)
            for (const s of strCases) {
                const sPtr = h.allocString(exp, s);
                const bPtr = bytesFromString(sPtr);
                expect(bPtr, `${label} bytes_from_string fresh copy`).not.toBe(sPtr);
                const expectedUtf8 = encoder.encode(s);
                expect(bytesLength(bPtr), `${label} utf8 byte length of ${JSON.stringify(s)}`).toBe(expectedUtf8.length);
                expect(h.readBytes(exp, bPtr), `${label} bytes_from_string content`).toEqual(expectedUtf8);

                const s2Ptr = bytesToString(bPtr);
                expect(s2Ptr, `${label} bytes_to_string fresh copy`).not.toBe(bPtr);
                expect(h.readString(exp, s2Ptr), `${label} round-trip string`).toBe(s);
            }
        }
    });

    it("verifies bytes_concat across all mod-4 alignment/tail boundaries and full binary 0x00..0xFF", async () => {
        const h = await buildHarness(mod => {
            for (const [name, gen] of WASM_NATIVE_BYTES_GENERATORS) {
                gen(mod);
                mod.addFunctionExport(name, name);
            }
        });

        const makeSeq = (len: number, offset: number): Uint8Array =>
            new Uint8Array(Array.from({ length: len }, (_, i) => (offset + i * 37) & 0xff));

        const pairs: [Uint8Array, Uint8Array][] = [
            // Full 0..7 x 0..7 matrix exercises 0, tail-only, exact-word, and word+tail paths
            // at every possible unaligned destination offset!
            ...Array.from({ length: 8 }, (_, la) =>
                Array.from({ length: 8 }, (_, lb): [Uint8Array, Uint8Array] => [
                    makeSeq(la, 1),
                    makeSeq(lb, 129),
                ]),
            ).flat(),
            // Full binary 0x00..0xFF + NUL-heavy payload
            [
                new Uint8Array(Array.from({ length: 256 }, (_, i) => i)),
                new Uint8Array([0x00, 0x00, 0xff, 0x80, 0x7f, 0x01, 0xfe]),
            ],
        ];

        for (const [label, exp] of [
            ["native", h.nativeExports],
            ["interp", h.interpExports],
        ] as const) {
            const bytesConcat = exp.bytes_concat as (a: number, b: number) => number;
            const bytesLength = exp.bytes_length as (p: number) => number;

            for (const [a, b] of pairs) {
                const aPtr = h.allocBytes(exp, a);
                const bPtr = h.allocBytes(exp, b);
                const outPtr = bytesConcat(aPtr, bPtr);
                expect(outPtr, `${label} fresh concat buffer`).not.toBe(aPtr);
                expect(outPtr, `${label} fresh concat buffer`).not.toBe(bPtr);

                const expected = new Uint8Array(a.length + b.length);
                expected.set(a, 0);
                expected.set(b, a.length);

                expect(bytesLength(outPtr), `${label} concat len(${a.length}+${b.length})`).toBe(expected.length);
                expect(h.readBytes(exp, outPtr), `${label} concat(${a.length}+${b.length})`).toEqual(expected);
            }
        }
    });

    it("verifies bytes_slice clamping, empty/inverted/out-of-range bounds, alignment, and binary 0x00..0xFF", async () => {
        const h = await buildHarness(mod => {
            for (const [name, gen] of WASM_NATIVE_BYTES_GENERATORS) {
                gen(mod);
                mod.addFunctionExport(name, name);
            }
        });

        const binary256 = new Uint8Array(Array.from({ length: 256 }, (_, i) => i));
        const sample13 = new Uint8Array([0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99, 0xaa, 0xbb, 0xff]);
        const empty = new Uint8Array(0);

        const clamp = (v: number, len: number): number => (v < 0 ? 0 : v > len ? len : v);
        const refSlice = (buf: Uint8Array, start: number, end: number): Uint8Array => {
            const s = clamp(start, buf.length);
            const e = clamp(end, buf.length);
            return s >= e ? new Uint8Array(0) : buf.slice(s, e);
        };

        const cases: [Uint8Array, number, number][] = [
            // Normal slices across every alignment and length mod 4
            [sample13, 0, 13],
            [sample13, 0, 0],
            [sample13, 0, 1],
            [sample13, 0, 3],
            [sample13, 0, 4],
            [sample13, 0, 5],
            [sample13, 1, 2],
            [sample13, 1, 5],
            [sample13, 1, 8],
            [sample13, 2, 11],
            [sample13, 3, 13],
            [sample13, 12, 13],
            // Negative start / end clamping
            [sample13, -5, 4],
            [sample13, -100, 100],
            [sample13, -10, -2],
            [sample13, -1, 0],
            // Out-of-range end / start clamping
            [sample13, 5, 999],
            [sample13, 13, 20],
            [sample13, 50, 100],
            // Inverted & equal bounds
            [sample13, 8, 3],
            [sample13, 13, 0],
            [sample13, 6, 6],
            [sample13, 999, -999],
            // Empty source buffer
            [empty, 0, 0],
            [empty, -5, 5],
            [empty, 2, 1],
            // Full 256-byte binary slices
            [binary256, 0, 256],
            [binary256, 0, 1],
            [binary256, 1, 255],
            [binary256, 127, 136],
            [binary256, 200, 300],
        ];

        for (const [label, exp] of [
            ["native", h.nativeExports],
            ["interp", h.interpExports],
        ] as const) {
            const bytesSlice = exp.bytes_slice as (b: number, s: number, e: number) => number;
            const bytesLength = exp.bytes_length as (p: number) => number;

            for (const [buf, start, end] of cases) {
                const ptr = h.allocBytes(exp, buf);
                const outPtr = bytesSlice(ptr, start, end);
                expect(outPtr, `${label} fresh slice copy`).not.toBe(ptr);

                const expected = refSlice(buf, start, end);
                expect(bytesLength(outPtr), `${label} slice(${buf.length}, ${start}, ${end}) len`).toBe(expected.length);
                expect(h.readBytes(exp, outPtr), `${label} slice(${buf.length}, ${start}, ${end})`).toEqual(expected);
            }
        }
    });
});

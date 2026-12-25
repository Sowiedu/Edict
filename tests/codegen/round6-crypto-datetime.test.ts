// =============================================================================
// WASM-Native Round 6 Builtins (p6-2 & p6-3) - hmac_hex_key & ISO Minute-Only
// =============================================================================
// Verifies 0-import WASM compilation, Stage 2 __alloc-only extraction contract,
// native WebAssembly + pure-JS wasm-interpreter parity, RFC 4231 & AWS SigV4
// chained binary-key HMAC derivation, and ISO-8601 minute-only timestamps.

import { describe, it, expect } from "vitest";
import { createHmac } from "node:crypto";
import * as binaryen from "../../src/codegen/wasm-encoder.js";
import {
    WASM_NATIVE_ROUND6_GENERATORS,
    generateHmac,
    generateHmacHexKey,
    generateDatetimeParseIso,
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

interface Round6Harness {
    wasmBytes: Uint8Array;
    wasmModule: WebAssembly.Module;
    nativeExports: Record<string, unknown>;
    interpExports: Record<string, unknown>;
    allocString: (exports: Record<string, unknown>, s: string) => number;
    readString: (exports: Record<string, unknown>, ptr: number) => string;
    readOptionInt64: (exports: Record<string, unknown>, ptr: number) => { some: true; value: bigint } | { some: false };
}

async function buildRound6Harness(): Promise<Round6Harness> {
    const mod = new binaryen.Module();
    mod.setMemory(4, 128, "memory", []);
    mod.addGlobal("__heap_start", binaryen.i32, false, mod.i32.const(16));
    mod.addGlobal("__heap_ptr", binaryen.i32, true, mod.i32.const(16));

    emitAllocHelper(mod);
    mod.addFunctionExport("__alloc", "__alloc");

    generateHmac(mod);
    mod.addFunctionExport("hmac", "hmac");
    generateHmacHexKey(mod);
    mod.addFunctionExport("hmac_hex_key", "hmac_hex_key");
    generateDatetimeParseIso(mod);
    mod.addFunctionExport("datetime_parse_iso", "datetime_parse_iso");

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
        readOptionInt64,
    };
}

/** Extract single WASM code-section function body (mirrors Stage 2 buildWasmHelperEmitterCore). */
function extractSingleBodyBytes(wasm: Uint8Array): Uint8Array {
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
            expect(count).toBe(1);
            const bodyLen = readU32();
            return wasm.subarray(pos, pos + bodyLen);
        }
        pos = secEnd;
    }
    throw new Error("Code section not found");
}

// =============================================================================
// 1. Registry Exports, Zero Imports, and Stage 2 __alloc-Only Contract
// =============================================================================

describe("Round 6 registry, zero WASM imports, and Stage 2 extraction contract", () => {
    it("exports generateHmacHexKey and WASM_NATIVE_ROUND6_GENERATORS Map", () => {
        expect(WASM_NATIVE_ROUND6_GENERATORS).toBeInstanceOf(Map);
        expect([...WASM_NATIVE_ROUND6_GENERATORS.keys()]).toEqual(["hmac_hex_key"]);
        expect(WASM_NATIVE_ROUND6_GENERATORS.get("hmac_hex_key")).toBe(generateHmacHexKey);
    });

    it("standalone harness for hmac_hex_key and datetime_parse_iso has 0 WASM imports", async () => {
        const h = await buildRound6Harness();
        expect(WebAssembly.Module.imports(h.wasmModule)).toEqual([]);
        expect(WebAssembly.Module.imports(h.wasmModule).length).toBe(0);
    });

    it("hmac_hex_key and datetime_parse_iso satisfy Stage 2 sentinel extraction contract", () => {
        for (const [name, gen, withHmacHelper] of [
            ["hmac_hex_key", (m: binaryen.Module) => generateHmacHexKey(m, true), true],
            ["datetime_parse_iso", generateDatetimeParseIso, false],
        ] as const) {
            const compileAt = (allocIdx: number): Uint8Array => {
                const m = new binaryen.Module();
                m.setMemory(1, 256, "memory");
                m.addGlobal("__heap_start", binaryen.i32, false, m.i32.const(1024));
                m.addGlobal("__heap_ptr", binaryen.i32, true, m.i32.const(1024));
                for (let i = 0; i < allocIdx; i++) {
                    m.addFunctionImport(`__pad_${i}`, "p", `p${i}`, binaryen.none, binaryen.none);
                }
                m.addFunctionImport("__alloc", "p", "__alloc", binaryen.createType([binaryen.i32]), binaryen.i32);
                if (withHmacHelper) {
                    m.addFunctionImport(
                        "__hmac_core",
                        "p",
                        "__hmac_core",
                        binaryen.createType([binaryen.i32, binaryen.i32, binaryen.i32, binaryen.i32]),
                        binaryen.i32,
                    );
                }
                gen(m);
                const wasm = m.emitBinary();
                if (allocIdx === 0) {
                    const compiled = new WebAssembly.Module(wasm as BufferSource);
                    const expectedImports = withHmacHelper
                        ? [
                            { module: "p", name: "__alloc", kind: "function" },
                            { module: "p", name: "__hmac_core", kind: "function" },
                        ]
                        : [{ module: "p", name: "__alloc", kind: "function" }];
                    expect(WebAssembly.Module.imports(compiled), `${name} imports`).toEqual(expectedImports);
                }
                return extractSingleBodyBytes(wasm);
            };

            compileAt(0);
            const bA = compileAt(200); // [0xC8, 0x01]
            const bB = compileAt(300); // [0xAC, 0x02]
            expect(bA.length, `${name} Stage 2 sentinel length`).toBe(bB.length);

            let allocSites = 0;
            for (let i = 0; i < bA.length; ) {
                if (
                    i + 2 < bA.length
                    && bA[i] === 0x10 && bA[i + 1] === 0xC8 && bA[i + 2] === 0x01
                    && bB[i] === 0x10 && bB[i + 1] === 0xAC && bB[i + 2] === 0x02
                ) {
                    allocSites++;
                    i += 3;
                } else if (
                    withHmacHelper
                    && i + 2 < bA.length
                    && bA[i] === 0x10 && bA[i + 1] === 0xC9 && bA[i + 2] === 0x01
                    && bB[i] === 0x10 && bB[i + 1] === 0xAD && bB[i + 2] === 0x02
                ) {
                    i += 3;
                } else {
                    expect(bA[i], `${name} unexpected non-sentinel diff at byte ${i}`).toBe(bB[i]);
                    i++;
                }
            }
            expect(allocSites, `${name} __alloc call sites`).toBeGreaterThan(0);
        }
    });

    it("compiled Edict module calling hmac_hex_key and datetime_parse_iso has 0 WASM imports", async () => {
        const ast = {
            kind: "module",
            id: "mod-r6-zero",
            name: "r6_zero_imports",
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
                                args: [{ kind: "literal", id: "l-iso", value: "2026-12-25T18:53Z" }],
                            },
                        },
                        {
                            kind: "let",
                            id: "let-mac",
                            name: "mac",
                            value: {
                                kind: "call",
                                id: "c-hhk",
                                fn: { kind: "ident", id: "i-hhk", name: "hmac_hex_key" },
                                args: [
                                    { kind: "literal", id: "l-alg", value: "sha256" },
                                    { kind: "literal", id: "l-key", value: "0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b" },
                                    { kind: "literal", id: "l-data", value: "Hi There" },
                                ],
                            },
                        },
                        {
                            kind: "binop",
                            id: "b-sum",
                            op: "+",
                            left: {
                                kind: "call",
                                id: "c-slen",
                                fn: { kind: "ident", id: "i-slen", name: "string_length" },
                                args: [{ kind: "ident", id: "i-mac", name: "mac" }],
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
        expect(res.returnValue).toBe(65); // 64 hex chars + 1 (Some)
    });
});

// =============================================================================
// 2. hmac_hex_key - RFC 4231, AWS SigV4 Chain, Edge Cases, Native + Interp Parity
// =============================================================================

describe("hmac_hex_key (native + wasm-interpreter parity)", () => {
    it("matches RFC 4231 vectors (including >64-byte raw keys), MD5, case-insensitive hex, UTF-8, and invalid inputs", async () => {
        const h = await buildRound6Harness();

        // RFC 4231 Test Case 1: 20 bytes of 0x0b, "Hi There"
        const rfcTc1KeyHex = "0b".repeat(20);
        const rfcTc1Expected = "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7";

        // RFC 4231 Test Case 2: "Jefe" (4a656665), "what do ya want for nothing?"
        const rfcTc2KeyHex = Buffer.from("Jefe").toString("hex");
        const rfcTc2Expected = "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843";

        // RFC 4231 Test Case 6: 131 bytes of 0xaa (>64-byte raw key -> pre-hashed!)
        const rfcTc6KeyHex = "aa".repeat(131);
        const rfcTc6Data = "Test Using Larger Than Block-Size Key - Hash Key First";
        const rfcTc6Expected = "60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54";
        expect(createHmac("sha256", Buffer.from(rfcTc6KeyHex, "hex")).update(rfcTc6Data).digest("hex")).toBe(rfcTc6Expected);

        // RFC 4231 Test Case 7: 131 bytes of 0xaa + 152-byte multi-block message
        const rfcTc7Data = "This is a test using a larger than block-size key and a larger than block-size data. The key needs to be hashed before being used by the HMAC algorithm.";
        const rfcTc7Expected = "9b09ffa71b942fcb27635fbcd5b0e944bfdc63644f0713938a7f51535c3a35e2";
        expect(createHmac("sha256", Buffer.from(rfcTc6KeyHex, "hex")).update(rfcTc7Data).digest("hex")).toBe(rfcTc7Expected);

        // Boundary raw key lengths: 1B, 32B, 63B, 64B, 65B, 131B
        const key1Hex = "ff";
        const key32Hex = "0123456789abcdefABCDEF0123456789fedcba9876543210FEDCBA9876543210";
        const key63Hex = "ab".repeat(63);
        const key64Hex = "cd".repeat(64);
        const key65Hex = "ef".repeat(65);
        const longUtf8Data = "café € 🚀 日本語 - ".repeat(10);

        const cases: [string, string, string, string][] = [
            // Official RFC 4231 vectors
            ["sha256", rfcTc1KeyHex, "Hi There", rfcTc1Expected],
            ["sha256", rfcTc1KeyHex.toUpperCase(), "Hi There", rfcTc1Expected],
            ["sha256", rfcTc2KeyHex, "what do ya want for nothing?", rfcTc2Expected],
            ["SHA256", rfcTc6KeyHex, rfcTc6Data, rfcTc6Expected],
            ["sha-256", rfcTc6KeyHex.toUpperCase(), rfcTc7Data, rfcTc7Expected],
            // Empty key & empty data
            ["sha256", "", "", createHmac("sha256", Buffer.alloc(0)).update("").digest("hex")],
            ["sha256", "", "payload", createHmac("sha256", Buffer.alloc(0)).update("payload").digest("hex")],
            ["sha256", key32Hex, "", createHmac("sha256", Buffer.from(key32Hex, "hex")).update("").digest("hex")],
            // Key length boundaries + mixed-case hex + multi-block UTF-8 data
            ["sha256", key1Hex, longUtf8Data, createHmac("sha256", Buffer.from(key1Hex, "hex")).update(longUtf8Data).digest("hex")],
            ["sha256", key32Hex, longUtf8Data, createHmac("sha256", Buffer.from(key32Hex, "hex")).update(longUtf8Data).digest("hex")],
            ["sha256", key63Hex, longUtf8Data, createHmac("sha256", Buffer.from(key63Hex, "hex")).update(longUtf8Data).digest("hex")],
            ["sha256", key64Hex, longUtf8Data, createHmac("sha256", Buffer.from(key64Hex, "hex")).update(longUtf8Data).digest("hex")],
            ["sha256", key65Hex, longUtf8Data, createHmac("sha256", Buffer.from(key65Hex, "hex")).update(longUtf8Data).digest("hex")],
            // MD5 (RFC 2202 cases + empty + >64-byte raw key + uppercase hex)
            ["md5", "0b".repeat(16), "Hi There", "9294727a3638bb1c13f48ef8158bfc9d"],
            ["MD5", rfcTc2KeyHex.toUpperCase(), "what do ya want for nothing?", "750c783e6ab0b503eaa86e310a5db738"],
            ["md5", "", "hello", createHmac("md5", Buffer.alloc(0)).update("hello").digest("hex")],
            ["md5", rfcTc6KeyHex, rfcTc6Data, createHmac("md5", Buffer.from(rfcTc6KeyHex, "hex")).update(rfcTc6Data).digest("hex")],
            ["md5", key65Hex, longUtf8Data, createHmac("md5", Buffer.from(key65Hex, "hex")).update(longUtf8Data).digest("hex")],
            // Odd-length hex -> ""
            ["sha256", "a", "data", ""],
            ["sha256", "abc", "data", ""],
            ["md5", "01234", "data", ""],
            // Invalid hex characters -> ""
            ["sha256", "zz", "data", ""],
            ["sha256", "0g", "data", ""],
            ["sha256", "0G", "data", ""],
            ["sha256", "@0", "data", ""],
            ["sha256", "00 11", "data", ""],
            ["sha256", "0x12", "data", ""],
            ["sha256", "12/4", "data", ""],
            ["sha256", "deadbeefXX", "data", ""],
            ["sha256", "é", "data", ""], // 2 UTF-8 bytes 0xC3 0xA9 (even length, non-ASCII)
            ["md5", "12345g", "data", ""],
            // Unknown / unsupported algorithms -> ""
            ["sha1", key32Hex, "data", ""],
            ["sha512", key32Hex, "data", ""],
            ["", key32Hex, "data", ""],
            ["invalid_algo", key32Hex, "data", ""],
        ];

        const nFn = h.nativeExports.hmac_hex_key as (a: number, k: number, d: number) => number;
        const iFn = h.interpExports.hmac_hex_key as (a: number, k: number, d: number) => number;

        for (const [algo, keyHex, data, expected] of cases) {
            const nOut = h.readString(
                h.nativeExports,
                nFn(
                    h.allocString(h.nativeExports, algo),
                    h.allocString(h.nativeExports, keyHex),
                    h.allocString(h.nativeExports, data),
                ),
            );
            const iOut = h.readString(
                h.interpExports,
                iFn(
                    h.allocString(h.interpExports, algo),
                    h.allocString(h.interpExports, keyHex),
                    h.allocString(h.interpExports, data),
                ),
            );
            expect(nOut, `native hmac_hex_key(${algo}, keyHexLen=${keyHex.length}, dataLen=${data.length})`).toBe(expected);
            expect(iOut, `interp hmac_hex_key(${algo}, keyHexLen=${keyHex.length}, dataLen=${data.length})`).toBe(expected);
        }
    });

    it("matches official AWS Signature V4 4-step binary-key HMAC-SHA256 derivation byte-for-byte", async () => {
        const h = await buildRound6Harness();

        // Official AWS SigV4 documentation example vector:
        // https://docs.aws.amazon.com/IAM/latest/UserGuide/create-signed-request.html
        const secretKey = "AWS4wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY";
        const dateStamp = "20150830";
        const region = "us-east-1";
        const service = "iam";
        const terminator = "aws4_request";
        const stringToSign =
            "AWS4-HMAC-SHA256\n" +
            "20150830T123600Z\n" +
            "20150830/us-east-1/iam/aws4_request\n" +
            "f536975d06c0309214f805bb90ccff089219ecd68b2577efef23edd43b7e1a59";

        // Reference via Node crypto using raw binary keys (Buffer.from(hex, "hex"))
        const refKDate = createHmac("sha256", secretKey).update(dateStamp).digest("hex");
        const refKRegion = createHmac("sha256", Buffer.from(refKDate, "hex")).update(region).digest("hex");
        const refKService = createHmac("sha256", Buffer.from(refKRegion, "hex")).update(service).digest("hex");
        const refKSigning = createHmac("sha256", Buffer.from(refKService, "hex")).update(terminator).digest("hex");
        const refSignature = createHmac("sha256", Buffer.from(refKSigning, "hex")).update(stringToSign).digest("hex");

        // Published AWS SigV4 official signature value
        expect(refSignature).toBe("5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7");

        // Verify every step on BOTH native WebAssembly AND pure-JS wasm-interpreter
        for (const [label, exportsObj] of [
            ["native", h.nativeExports],
            ["interp", h.interpExports],
        ] as const) {
            const hmacFn = exportsObj.hmac as (a: number, k: number, d: number) => number;
            const hhkFn = exportsObj.hmac_hex_key as (a: number, k: number, d: number) => number;
            const callHmac = (key: string, data: string) =>
                h.readString(
                    exportsObj,
                    hmacFn(
                        h.allocString(exportsObj, "sha256"),
                        h.allocString(exportsObj, key),
                        h.allocString(exportsObj, data),
                    ),
                );
            const callHhk = (keyHex: string, data: string) =>
                h.readString(
                    exportsObj,
                    hhkFn(
                        h.allocString(exportsObj, "sha256"),
                        h.allocString(exportsObj, keyHex),
                        h.allocString(exportsObj, data),
                    ),
                );

            const kDate = callHmac(secretKey, dateStamp);
            expect(kDate, `${label} kDate`).toBe(refKDate);
            const kRegion = callHhk(kDate, region);
            expect(kRegion, `${label} kRegion`).toBe(refKRegion);
            const kService = callHhk(kRegion, service);
            expect(kService, `${label} kService`).toBe(refKService);
            const kSigning = callHhk(kService, terminator);
            expect(kSigning, `${label} kSigning`).toBe(refKSigning);
            const signature = callHhk(kSigning, stringToSign);
            expect(signature, `${label} signature`).toBe("5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7");
        }

        // Full Edict end-to-end compilation & execution of the 4-step SigV4 derivation chain
        const ast = {
            kind: "module",
            id: "mod-sigv4-hexkey",
            name: "sigv4_hexkey",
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
                            id: "l-kd",
                            name: "kDate",
                            value: {
                                kind: "call",
                                id: "c-kd",
                                fn: { kind: "ident", id: "i-kd", name: "hmac" },
                                args: [
                                    { kind: "literal", id: "a-kd", value: "sha256" },
                                    { kind: "literal", id: "k-kd", value: secretKey },
                                    { kind: "literal", id: "d-kd", value: dateStamp },
                                ],
                            },
                        },
                        {
                            kind: "let",
                            id: "l-kr",
                            name: "kRegion",
                            value: {
                                kind: "call",
                                id: "c-kr",
                                fn: { kind: "ident", id: "i-kr", name: "hmac_hex_key" },
                                args: [
                                    { kind: "literal", id: "a-kr", value: "sha256" },
                                    { kind: "ident", id: "k-kr", name: "kDate" },
                                    { kind: "literal", id: "d-kr", value: region },
                                ],
                            },
                        },
                        {
                            kind: "let",
                            id: "l-ks",
                            name: "kService",
                            value: {
                                kind: "call",
                                id: "c-ks",
                                fn: { kind: "ident", id: "i-ks", name: "hmac_hex_key" },
                                args: [
                                    { kind: "literal", id: "a-ks", value: "sha256" },
                                    { kind: "ident", id: "k-ks", name: "kRegion" },
                                    { kind: "literal", id: "d-ks", value: service },
                                ],
                            },
                        },
                        {
                            kind: "let",
                            id: "l-ksig",
                            name: "kSigning",
                            value: {
                                kind: "call",
                                id: "c-ksig",
                                fn: { kind: "ident", id: "i-ksig", name: "hmac_hex_key" },
                                args: [
                                    { kind: "literal", id: "a-ksig", value: "sha256" },
                                    { kind: "ident", id: "k-ksig", name: "kService" },
                                    { kind: "literal", id: "d-ksig", value: terminator },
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
                                    id: "c-sig",
                                    fn: { kind: "ident", id: "i-sig", name: "hmac_hex_key" },
                                    args: [
                                        { kind: "literal", id: "a-sig", value: "sha256" },
                                        { kind: "ident", id: "k-sig", name: "kSigning" },
                                        { kind: "literal", id: "d-sig", value: stringToSign },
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
        const ran = await runDirect(compiled.wasm);
        expect(ran.exitCode).toBe(0);
        expect(ran.output).toBe("5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7");
    });
});

// =============================================================================
// 3. datetime_parse_iso - ISO-8601 Minute-Only Timestamps (Native + Interp Parity)
// =============================================================================

describe("datetime_parse_iso minute-only ISO-8601 timestamps (native + wasm-interpreter parity)", () => {
    it("matches Date.parse() on minute-only UTC, offsets, space separator, naive, leap day, and full timestamps", async () => {
        const h = await buildRound6Harness();
        const cases: [string, bigint][] = [
            // Minute-only UTC
            ["2026-12-25T18:53Z", BigInt(Date.parse("2026-12-25T18:53Z"))],
            ["2026-12-25T18:53Z", 1798224780000n],
            ["2026-12-25t18:53z", BigInt(Date.parse("2026-12-25T18:53Z"))],
            ["1970-01-01T00:00Z", 0n],
            // Positive & negative timezone offsets (+HH:MM, -HH:MM, +HHMM, -HHMM)
            ["2026-12-25T18:53+02:00", BigInt(Date.parse("2026-12-25T18:53+02:00"))],
            ["2026-12-25T18:53-05:30", BigInt(Date.parse("2026-12-25T18:53-05:30"))],
            ["2026-12-25T18:53+0200", BigInt(Date.parse("2026-12-25T18:53+02:00"))],
            ["2026-12-25T18:53-0530", BigInt(Date.parse("2026-12-25T18:53-05:30"))],
            ["2026-12-25T00:00+00:00", BigInt(Date.parse("2026-12-25T00:00Z"))],
            // Space separator
            ["2026-12-25 18:53Z", BigInt(Date.parse("2026-12-25T18:53Z"))],
            ["2026-12-25 18:53+02:00", BigInt(Date.parse("2026-12-25T18:53+02:00"))],
            ["2026-12-25 18:53", BigInt(Date.parse("2026-12-25T18:53Z"))],
            // Naive (omitted TZ defaults to UTC, consistent with naive HH:MM:SS)
            ["2026-12-25T18:53", BigInt(Date.parse("2026-12-25T18:53Z"))],
            ["  2026-12-25T18:53  ", BigInt(Date.parse("2026-12-25T18:53Z"))],
            // Leap day & pre-1970
            ["2024-02-29T23:59Z", BigInt(Date.parse("2024-02-29T23:59Z"))],
            ["1969-12-31T23:59Z", -60000n],
            // Existing full-precision timestamps remain intact
            ["2026-12-25", BigInt(Date.parse("2026-12-25T00:00:00Z"))],
            ["2026-12-25T18:53:42Z", BigInt(Date.parse("2026-12-25T18:53:42Z"))],
            ["2026-12-25T18:53:42.5Z", BigInt(Date.parse("2026-12-25T18:53:42.500Z"))],
            ["2026-12-25T18:53:42.123456+02:00", BigInt(Date.parse("2026-12-25T18:53:42.123+02:00"))],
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

    it("rejects invalid minute-only and malformed second/fractional/timezone edge cases", async () => {
        const h = await buildRound6Harness();
        const invalidCases = [
            "2026-12-25T18:53:",
            "2026-12-25T18:53:9Z",
            "2026-12-25T18:53:60Z",
            "2026-12-25T18:60Z",
            "2026-12-25T24:00Z",
            "2026-12-25T18:53.123Z",
            "2026-12-25T18:53.500Z",
            "2026-12-25T18:5Z",
            "2026-12-25T18:5",
            "2026-12-25T18Z",
            "2026-12-25T18",
            "2026-12-25T18:53Zfoo",
            "2026-12-25T18:53+24:00",
            "2026-12-25T18:53+02:60",
            "2026-12-25T18:53+02",
            "2025-02-29T23:59Z",
            "2026-12-25T18:53:12.",
            "2026-12-25T18:53:12.Z",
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

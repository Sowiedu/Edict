// =============================================================================
// WASM-Native Round 7 (p7-1 Crypto Deduplication & p7-5 Pure-WASM Bytes)
// =============================================================================
// Verifies via Stage 2 self-hosted WASM (`compile()`):
//   1. Crypto helper deduplication (__sha256_raw, __md5_raw, __hmac_core):
//      - Combined sha256 + hmac + hmac_hex_key WASM < 7,000 B (down from 12,233 B
//        standalone / 13,481 B full Edict module)
//      - sha256-only and md5-only modules stay isolated without pulling in unused cores
//      - Native WebAssembly + pure-JS wasm-interpreter parity (FIPS 180-4, RFC 1321,
//        RFC 4231 including >64B keys, 4-step AWS SigV4 chain, invalid inputs)
//   2. Five zero-import pure-WASM Bytes primitives:
//      - bytes_length, string_to_bytes, bytes_to_string, bytes_append, bytes_slice
//      - Native WebAssembly + pure-JS wasm-interpreter parity across binary 0x00..0xFF,
//        UTF-8, alignment/tail-byte boundaries, empty buffers, and clamped slice bounds.

import { describe, it, expect } from "vitest";
import { createHash, createHmac } from "node:crypto";
import { wasmInstantiate } from "../../src/codegen/wasm-interpreter.js";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import { runDirect } from "../../src/codegen/runner.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const STR_TYPE = { kind: "basic", name: "String" } as const;
const BYTES_TYPE = { kind: "basic", name: "Bytes" } as const;
const INT_TYPE = { kind: "basic", name: "Int" } as const;

interface BuiltinSpec {
    readonly builtin: string;
    readonly params: readonly unknown[];
    readonly returnType: unknown;
}

const BUILTIN_SPECS: Readonly<Record<string, BuiltinSpec>> = {
    sha256: { builtin: "sha256", params: [STR_TYPE], returnType: STR_TYPE },
    md5: { builtin: "md5", params: [STR_TYPE], returnType: STR_TYPE },
    hmac: { builtin: "hmac", params: [STR_TYPE, STR_TYPE, STR_TYPE], returnType: STR_TYPE },
    hmac_hex_key: { builtin: "hmac_hex_key", params: [STR_TYPE, STR_TYPE, STR_TYPE], returnType: STR_TYPE },
    bytes_length: { builtin: "bytes_length", params: [BYTES_TYPE], returnType: INT_TYPE },
    string_to_bytes: { builtin: "string_to_bytes", params: [STR_TYPE], returnType: BYTES_TYPE },
    bytes_to_string: { builtin: "bytes_to_string", params: [BYTES_TYPE], returnType: STR_TYPE },
    bytes_append: { builtin: "bytes_append", params: [BYTES_TYPE, BYTES_TYPE], returnType: BYTES_TYPE },
    bytes_slice: { builtin: "bytes_slice", params: [BYTES_TYPE, INT_TYPE, INT_TYPE], returnType: BYTES_TYPE },
};

const ROUND7_BYTES_BUILTINS = [
    "bytes_length",
    "string_to_bytes",
    "bytes_to_string",
    "bytes_append",
    "bytes_slice",
] as const;

interface DualRuntimeHarness {
    wasmBytes: Uint8Array;
    wasmModule: WebAssembly.Module;
    nativeExports: Record<string, unknown>;
    interpExports: Record<string, unknown>;
    allocString: (exports: Record<string, unknown>, s: string) => number;
    readString: (exports: Record<string, unknown>, ptr: number) => string;
    allocBytes: (exports: Record<string, unknown>, data: Uint8Array) => number;
    readBytes: (exports: Record<string, unknown>, ptr: number) => Uint8Array;
}

async function buildHarness(builtins: readonly string[]): Promise<DualRuntimeHarness> {
    const ast = {
        kind: "module",
        id: "mod-r7-harness",
        name: "r7_harness",
        imports: [],
        definitions: builtins.map((name, i) => {
            const spec = BUILTIN_SPECS[name];
            if (!spec) throw new Error(`Unknown builtin spec: ${name}`);
            return {
                kind: "fn",
                id: `fn-w-${i}`,
                name: `w_${spec.builtin}`,
                export: true,
                params: spec.params.map((type, j) => ({
                    kind: "param",
                    id: `p-${i}-${j}`,
                    name: `a${j}`,
                    type,
                })),
                effects: ["pure"],
                returnType: spec.returnType,
                contracts: [],
                body: [
                    {
                        kind: "call",
                        id: `c-${i}`,
                        fn: { kind: "ident", id: `id-${i}`, name: spec.builtin },
                        args: spec.params.map((_, j) => ({
                            kind: "ident",
                            id: `arg-${i}-${j}`,
                            name: `a${j}`,
                        })),
                    },
                ],
            };
        }),
    };
    const checked = await check(ast);
    if (!checked.ok || !checked.module) {
        throw new Error(`Check failed: ${JSON.stringify(checked.errors)}`);
    }
    const compiled = compile(checked.module);
    if (!compiled.ok) {
        throw new Error(`Compile failed: ${JSON.stringify(compiled.errors)}`);
    }

    const wasmBytes = compiled.wasm;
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

    return {
        wasmBytes,
        wasmModule,
        nativeExports: nativeInst.exports as Record<string, unknown>,
        interpExports: interpInst.instance.exports,
        allocString,
        readString,
        allocBytes,
        readBytes,
    };
}

// =============================================================================
// 1. Binary Size Dedup & Isolation
// =============================================================================

describe("Round 7 crypto deduplication: size targets & isolation", () => {
    it("deduplicates sha256 + hmac + hmac_hex_key under 7,000 B (down from 12,233 B standalone / 13,481 B Edict)", async () => {
        // Standalone Stage 2 wrapper module for sha256 + hmac + hmac_hex_key
        const standalone = await buildHarness(["sha256", "hmac", "hmac_hex_key"]);
        expect(WebAssembly.Module.imports(standalone.wasmModule)).toEqual([]);
        expect(standalone.wasmBytes.length).toBeLessThan(7000);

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

    it("sha256-only and md5-only modules stay isolated without pulling in unused crypto cores", async () => {
        const shaOnly = await buildHarness(["sha256"]);
        const md5Only = await buildHarness(["md5"]);
        const combined = await buildHarness(["sha256", "md5", "hmac", "hmac_hex_key"]);

        expect(WebAssembly.Module.imports(shaOnly.wasmModule)).toEqual([]);
        expect(WebAssembly.Module.imports(md5Only.wasmModule)).toEqual([]);
        expect(WebAssembly.Module.imports(combined.wasmModule)).toEqual([]);

        // Each single-hash module stays well under 3,500 B (~2.7 KB), proving it omits unused cores + HMAC
        expect(shaOnly.wasmBytes.length).toBeLessThan(3500);
        expect(md5Only.wasmBytes.length).toBeLessThan(3500);
        expect(combined.wasmBytes.length).toBeLessThan(7000);
        expect(combined.wasmBytes.length - shaOnly.wasmBytes.length).toBeGreaterThan(2000);
        expect(combined.wasmBytes.length - md5Only.wasmBytes.length).toBeGreaterThan(2000);
    });

    it("compiles all 4 crypto builtins in reverse order with zero imports and identical deduplicated size", async () => {
        const forward = await buildHarness(["sha256", "md5", "hmac", "hmac_hex_key"]);
        const reverse = await buildHarness(["hmac_hex_key", "hmac", "md5", "sha256"]);
        expect(WebAssembly.Module.imports(reverse.wasmModule)).toEqual([]);
        expect(reverse.wasmBytes.length).toBeLessThan(7000);
        expect(Math.abs(reverse.wasmBytes.length - forward.wasmBytes.length)).toBeLessThan(64);
    });
});

// =============================================================================
// 2. Crypto Runtime Parity (Native WebAssembly + Pure-JS wasm-interpreter)
// =============================================================================

describe("Deduplicated crypto builtins (native + wasm-interpreter parity)", () => {
    it("matches sha256, md5, hmac, hmac_hex_key across RFC 4231, >64B keys, AWS SigV4 chain, and invalid inputs", async () => {
        const h = await buildHarness(["sha256", "md5", "hmac", "hmac_hex_key"]);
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
            const shaFn = exp.w_sha256 as (s: number) => number;
            const md5Fn = exp.w_md5 as (s: number) => number;
            const hmacFn = exp.w_hmac as (a: number, k: number, d: number) => number;
            const hhkFn = exp.w_hmac_hex_key as (a: number, k: number, d: number) => number;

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
// 3. Five Pure-WASM Bytes Primitives (p7-5)
// =============================================================================

describe("Pure-WASM Bytes primitives (native + wasm-interpreter parity)", () => {
    it("compiles all 5 Bytes primitives with 0 WASM imports individually and combined", async () => {
        for (const name of ROUND7_BYTES_BUILTINS) {
            const single = await buildHarness([name]);
            expect(WebAssembly.Module.imports(single.wasmModule), `${name} must have 0 imports`).toEqual([]);
        }
        const h = await buildHarness(ROUND7_BYTES_BUILTINS);
        expect(WebAssembly.Module.imports(h.wasmModule)).toEqual([]);
    });

    it("verifies bytes_length, string_to_bytes, and bytes_to_string across empty, UTF-8, and binary 0x00..0xFF", async () => {
        const h = await buildHarness(ROUND7_BYTES_BUILTINS);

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
            const bytesLength = exp.w_bytes_length as (p: number) => number;
            const bytesFromString = exp.w_string_to_bytes as (p: number) => number;
            const bytesToString = exp.w_bytes_to_string as (p: number) => number;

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
                expect(bPtr, `${label} string_to_bytes fresh copy`).not.toBe(sPtr);
                const expectedUtf8 = encoder.encode(s);
                expect(bytesLength(bPtr), `${label} utf8 byte length of ${JSON.stringify(s)}`).toBe(expectedUtf8.length);
                expect(h.readBytes(exp, bPtr), `${label} string_to_bytes content`).toEqual(expectedUtf8);

                const s2Ptr = bytesToString(bPtr);
                expect(s2Ptr, `${label} bytes_to_string fresh copy`).not.toBe(bPtr);
                expect(h.readString(exp, s2Ptr), `${label} round-trip string`).toBe(s);
            }
        }
    });

    it("verifies bytes_append across all mod-4 alignment/tail boundaries and full binary 0x00..0xFF", async () => {
        const h = await buildHarness(ROUND7_BYTES_BUILTINS);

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
            const bytesConcat = exp.w_bytes_append as (a: number, b: number) => number;
            const bytesLength = exp.w_bytes_length as (p: number) => number;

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
        const h = await buildHarness(ROUND7_BYTES_BUILTINS);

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
            const bytesSlice = exp.w_bytes_slice as (b: number, s: number, e: number) => number;
            const bytesLength = exp.w_bytes_length as (p: number) => number;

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

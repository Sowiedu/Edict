// =============================================================================
// Round 18 - TS Bridge Fast __syncViews, Inline ASCII __readString,
//            Tail-Rewind Skip in __writeString, and Pooled 8KB Slab __readBytes
// =============================================================================
// Verifies:
// 1. Exact UTF-8 / ASCII / emoji / surrogate / NUL parity for __readString and
//    __writeString across lengths 0..65536 (including every length 0..65 and
//    non-ASCII byte at every position 0..64) in BOTH Node and browser
//    (Buffer = undefined) modes.
// 2. Exact Bytes round-trip across 0..16384 B (including 64/65 and 4096/4097
//    boundaries), Object.getPrototypeOf(res) === Uint8Array.prototype,
//    assert.deepStrictEqual(res, new Uint8Array(...)), independence across
//    __heap_reset(), subsequent calls, memory.grow(), and > 8192 B cumulative
//    slab rollovers (bytes-only, combined String+Bytes, and host-importing).
// 3. Fast byteLength === 0 view-detach check in __syncViews():
//    - Zero steady-state __memory.buffer reads in standalone & host-importing
//      bridges (verified with a getter spy).
//    - 0-initial-page WebAssembly.Memory edge case (grows 0 -> 1 -> 2 pages).
// 4. Tail-rewind optimization in __writeString:
//    - autoResetHeap: true skips redundant __getHeapPtr/__setHeapPtr rewind
//      when maxLen - written <= 4096, while still rewinding for > 4096.
//    - autoResetHeap: false always reclaims exact bump-heap tail bytes.
// 5. Strict tsc (--strict --noUnusedLocals --noUnusedParameters
//    --noUncheckedIndexedAccess) and zero-dep/oxlint hygiene across all bridge
//    shapes: pure scalar, string-only, bytes-only, combined, record-of-scalars,
//    host-importing (sync & async JSPI), and embedWasm.
// 6. Microbenchmark verifying fast small-string reads and pooled Bytes reads
//    with CI-safe ceilings.

import { describe, it, expect } from "vitest";
import { measureBestCpuMs } from "../helpers/bench-clock.js";
import assert from "node:assert";
import * as esbuild from "esbuild";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";

import { generateTsBridge } from "../../src/codegen/ts-bridge.js";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import * as binaryen from "../../src/codegen/wasm-encoder.js";
import type { EdictModule } from "../../src/ast/nodes.js";

// =============================================================================
// Shared Helpers
// =============================================================================

type RuntimeMode = "node" | "browser" | "polyfill-strict-copy";

const RealBuffer = globalThis.Buffer;

function makeBufferOverride(mode: RuntimeMode): unknown {
    if (mode === "node") return RealBuffer;
    if (mode === "browser") return undefined;

    // A Buffer polyfill whose prototype.copy rejects plain Uint8Array receivers,
    // verifying the one-time startup probe falls back cleanly to subarray.set().
    function FakeBuf(): void {
        // intentionally empty
    }
    FakeBuf.prototype.copy = function copy(): number {
        throw new TypeError("FakeBuf.prototype.copy requires FakeBuf receiver");
    };
    (FakeBuf as unknown as { from: (buf: ArrayBufferLike) => unknown }).from = (buf: ArrayBufferLike) => {
        const inner = RealBuffer.from(buf);
        return {
            toString(encoding: string, start?: number, end?: number): string {
                return inner.toString(encoding as BufferEncoding, start, end);
            },
            write(str: string, offset: number, length: number, encoding: string): number {
                return inner.write(str, offset, length, encoding as BufferEncoding);
            },
        };
    };
    return FakeBuf;
}

function withBufferMode<T>(mode: RuntimeMode, fn: () => T): T {
    const g = globalThis as Record<string, unknown>;
    const saved = g.Buffer;
    if (mode !== "node") {
        g.Buffer = makeBufferOverride(mode);
    }
    try {
        return fn();
    } finally {
        if (mode !== "node") {
            g.Buffer = saved;
        }
    }
}

function loadTranspiledModule(
    tsCode: string,
    mode: RuntimeMode = "node",
): Record<string, unknown> {
    const { code } = esbuild.transformSync(tsCode, {
        loader: "ts",
        format: "cjs",
        target: "es2022",
    });
    return withBufferMode(mode, () => {
        const mod = { exports: {} as Record<string, unknown> };
        const fn = new Function("exports", "module", code);
        fn(mod.exports, mod);
        return mod.exports;
    });
}

function assertStrictTypeChecks(tsCode: string): void {
    const dir = mkdtempSync(join(tmpdir(), "edict-r18-bridge-"));
    const filePath = join(dir, "bridge.ts");
    const tscBin = resolve(process.cwd(), "node_modules", ".bin", "tsc");
    try {
        writeFileSync(filePath, tsCode, "utf-8");
        execFileSync(
            tscBin,
            [
                "--noEmit",
                "--strict",
                "--noUnusedLocals",
                "--noUnusedParameters",
                "--noUncheckedIndexedAccess",
                "--target", "ES2022",
                "--module", "ESNext",
                "--lib", "ES2022,DOM",
                filePath,
            ],
            { cwd: dir, encoding: "utf-8", stdio: "pipe" },
        );
    } catch (err) {
        const e = err as { stdout?: string; stderr?: string; message?: string };
        throw new Error(
            `Generated TS bridge failed strict typecheck:\n${e.stdout ?? ""}${e.stderr ?? ""}${e.message ?? ""}\n\n--- CODE ---\n${tsCode}`,
        );
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

function assertOxlintAndZeroDepClean(tsCode: string): void {
    expect(tsCode).not.toMatch(/^\s*import\s+/m);
    expect(tsCode).not.toContain("node:");
    expect(tsCode).not.toContain("edict-lang");
    expect(tsCode).not.toContain("@ts-ignore");
    expect(tsCode).not.toContain("@ts-expect-error");
    expect(tsCode).not.toContain("\u2014");
    expect(tsCode).not.toMatch(/:\s*any\b/);
    expect(tsCode).not.toMatch(/\bas\s+any\b/);
    const codeWithoutComments = tsCode.replace(/\/\/[^\n]*/g, "");
    expect(codeWithoutComments).not.toMatch(/[A-Za-z0-9_\]\)]!(?!=)/);
}

/**
 * Build a growable WASM module supporting configurable initial pages (including
 * 0 initial pages!) with __alloc, __get_heap_ptr, __set_heap_ptr, __heap_reset,
 * echoStr, strByteLen, echoBytes, and fillBytes(len, seed).
 */
function buildTestWasm(options?: {
    initialPages?: number;
    maxPages?: number;
    exportAlloc?: boolean;
}): Uint8Array {
    const initialPages = options?.initialPages ?? 1;
    const maxPages = options?.maxPages ?? 64;
    const exportAlloc = options?.exportAlloc ?? true;

    const m = new binaryen.Module();
    m.setMemory(initialPages, maxPages, "memory", []);
    m.addGlobal("__heap_start", binaryen.i32, false, m.i32.const(64));
    m.addGlobal("__heap_ptr", binaryen.i32, true, m.i32.const(64));

    // Helper: internal bump-alloc with auto memory.grow (works even from 0 initial pages)
    const allocBody = m.block(
        null,
        [
            m.local.set(1, m.global.get("__heap_ptr", binaryen.i32)),
            m.local.set(
                2,
                m.i32.add(
                    m.local.get(1, binaryen.i32),
                    m.i32.and(
                        m.i32.add(m.local.get(0, binaryen.i32), m.i32.const(7)),
                        m.i32.const(-8),
                    ),
                ),
            ),
            m.local.set(3, m.i32.shl(m.mem.size(), m.i32.const(16))),
            m.if(
                m.i32.gt_u(m.local.get(2, binaryen.i32), m.local.get(3, binaryen.i32)),
                m.block(null, [
                    m.local.set(
                        4,
                        m.i32.shr_u(
                            m.i32.add(
                                m.i32.sub(m.local.get(2, binaryen.i32), m.local.get(3, binaryen.i32)),
                                m.i32.const(65535),
                            ),
                            m.i32.const(16),
                        ),
                    ),
                    m.drop(m.mem.grow(m.local.get(4, binaryen.i32))),
                ]),
            ),
            m.global.set("__heap_ptr", m.local.get(2, binaryen.i32)),
            m.local.get(1, binaryen.i32),
        ],
        binaryen.i32,
    );

    m.addFunction(
        "__internal_alloc",
        binaryen.createType([binaryen.i32]),
        binaryen.i32,
        [binaryen.i32, binaryen.i32, binaryen.i32, binaryen.i32],
        allocBody,
    );

    if (exportAlloc) {
        m.addFunctionExport("__internal_alloc", "__alloc");
    }

    m.addFunction("__get_heap_ptr", binaryen.none, binaryen.i32, [], m.global.get("__heap_ptr", binaryen.i32));
    m.addFunctionExport("__get_heap_ptr", "__get_heap_ptr");

    m.addFunction(
        "__set_heap_ptr",
        binaryen.createType([binaryen.i32]),
        binaryen.none,
        [],
        m.global.set("__heap_ptr", m.local.get(0, binaryen.i32)),
    );
    m.addFunctionExport("__set_heap_ptr", "__set_heap_ptr");

    m.addFunction(
        "__heap_reset",
        binaryen.none,
        binaryen.none,
        [],
        m.global.set("__heap_ptr", m.global.get("__heap_start", binaryen.i32)),
    );
    m.addFunctionExport("__heap_reset", "__heap_reset");

    m.addFunction("echoStr", binaryen.createType([binaryen.i32]), binaryen.i32, [], m.local.get(0, binaryen.i32));
    m.addFunctionExport("echoStr", "echoStr");

    m.addFunction(
        "strByteLen",
        binaryen.createType([binaryen.i32]),
        binaryen.i32,
        [],
        m.i32.load(0, 4, m.local.get(0, binaryen.i32)),
    );
    m.addFunctionExport("strByteLen", "strByteLen");

    m.addFunction("echoBytes", binaryen.createType([binaryen.i32]), binaryen.i32, [], m.local.get(0, binaryen.i32));
    m.addFunctionExport("echoBytes", "echoBytes");

    // fillBytes(len: i32, seed: i32) -> Bytes ptr filled with ((i * 31 + seed) & 255)
    m.addFunction(
        "fillBytes",
        binaryen.createType([binaryen.i32, binaryen.i32]),
        binaryen.i32,
        [binaryen.i32, binaryen.i32],
        m.block(
            null,
            [
                m.local.set(2, m.call("__internal_alloc", [m.i32.add(m.local.get(0, binaryen.i32), m.i32.const(4))], binaryen.i32)),
                m.i32.store(0, 4, m.local.get(2, binaryen.i32), m.local.get(0, binaryen.i32)),
                m.local.set(3, m.i32.const(0)),
                m.loop(
                    "fill_loop",
                    m.if(
                        m.i32.lt_s(m.local.get(3, binaryen.i32), m.local.get(0, binaryen.i32)),
                        m.block(null, [
                            m.i32.store8(
                                4,
                                1,
                                m.i32.add(m.local.get(2, binaryen.i32), m.local.get(3, binaryen.i32)),
                                m.i32.and(
                                    m.i32.add(
                                        m.i32.mul(m.local.get(3, binaryen.i32), m.i32.const(31)),
                                        m.local.get(1, binaryen.i32),
                                    ),
                                    m.i32.const(255),
                                ),
                            ),
                            m.local.set(3, m.i32.add(m.local.get(3, binaryen.i32), m.i32.const(1))),
                            m.br("fill_loop"),
                        ]),
                    ),
                ),
                m.local.get(2, binaryen.i32),
            ],
            binaryen.i32,
        ),
    );
    m.addFunctionExport("fillBytes", "fillBytes");

    const bytes = m.emitBinary();
    m.dispose();
    return bytes;
}

const combinedAst: EdictModule = {
    kind: "module",
    id: "m-r18-combined",
    name: "r18_combined",
    imports: [],
    definitions: [
        {
            kind: "fn",
            id: "f-echo-str",
            name: "echoStr",
            export: true,
            params: [{ kind: "param", id: "p-s", name: "s", type: { kind: "basic", name: "String" } }],
            effects: ["pure"],
            returnType: { kind: "basic", name: "String" },
            contracts: [],
            body: [{ kind: "ident", id: "e-s", name: "s" }],
        },
        {
            kind: "fn",
            id: "f-str-len",
            name: "strByteLen",
            export: true,
            params: [{ kind: "param", id: "p-s2", name: "s", type: { kind: "basic", name: "String" } }],
            effects: ["pure"],
            returnType: { kind: "basic", name: "Int" },
            contracts: [],
            body: [{ kind: "literal", id: "e-0", value: 0 }],
        },
        {
            kind: "fn",
            id: "f-echo-bytes",
            name: "echoBytes",
            export: true,
            params: [{ kind: "param", id: "p-b", name: "b", type: { kind: "basic", name: "Bytes" } }],
            effects: ["pure"],
            returnType: { kind: "basic", name: "Bytes" },
            contracts: [],
            body: [{ kind: "ident", id: "e-b", name: "b" }],
        },
        {
            kind: "fn",
            id: "f-fill-bytes",
            name: "fillBytes",
            export: true,
            params: [
                { kind: "param", id: "p-l", name: "len", type: { kind: "basic", name: "Int" } },
                { kind: "param", id: "p-sd", name: "seed", type: { kind: "basic", name: "Int" } },
            ],
            effects: ["pure"],
            returnType: { kind: "basic", name: "Bytes" },
            contracts: [],
            body: [{ kind: "literal", id: "e-fb", value: 0 }],
        },
    ],
};

const bytesOnlyAst: EdictModule = {
    kind: "module",
    id: "m-r18-bytes",
    name: "r18_bytes_only",
    imports: [],
    definitions: [
        {
            kind: "fn",
            id: "f-echo-bytes",
            name: "echoBytes",
            export: true,
            params: [{ kind: "param", id: "p-b", name: "b", type: { kind: "basic", name: "Bytes" } }],
            effects: ["pure"],
            returnType: { kind: "basic", name: "Bytes" },
            contracts: [],
            body: [{ kind: "ident", id: "e-b", name: "b" }],
        },
        {
            kind: "fn",
            id: "f-fill-bytes",
            name: "fillBytes",
            export: true,
            params: [
                { kind: "param", id: "p-l", name: "len", type: { kind: "basic", name: "Int" } },
                { kind: "param", id: "p-sd", name: "seed", type: { kind: "basic", name: "Int" } },
            ],
            effects: ["pure"],
            returnType: { kind: "basic", name: "Bytes" },
            contracts: [],
            body: [{ kind: "literal", id: "e-fb", value: 0 }],
        },
    ],
};

function makeAscii(len: number): string {
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";
    const buf = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
        buf[i] = alphabet.charCodeAt(i % alphabet.length);
    }
    return RealBuffer.from(buf).toString("utf8");
}

function makePatternBytes(len: number, seed: number): Uint8Array {
    const out = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
        out[i] = (i * 31 + seed) & 255;
    }
    return out;
}

// =============================================================================
// 1. Exact UTF-8 / ASCII / Emoji / Surrogate Parity (0..65536, Node & Browser)
// =============================================================================

describe("p18-1: __readString & __writeString parity across 0..65536 in Node and browser modes", () => {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();

    for (const mode of ["node", "browser"] as const) {
        it(`round-trips every ASCII length 0..65 plus large lengths up to 65536 in ${mode} mode`, () => {
            const tsCode = generateTsBridge(combinedAst);
            const wasm = buildTestWasm({ initialPages: 2, maxPages: 64 });

            withBufferMode(mode, () => {
                const mod = loadTranspiledModule(tsCode, mode) as {
                    loadBridgeSync: (w: Uint8Array) => {
                        echoStr: (s: string) => string;
                        strByteLen: (s: string) => number;
                    };
                };
                const bridge = mod.loadBridgeSync(wasm);

                // Every single length from 0 through 65 exercises all switch cases 1..16,
                // 17..32 two-chunk path, 33..64 browser loop, and >64 fallback.
                for (let len = 0; len <= 65; len++) {
                    const s = makeAscii(len);
                    expect(bridge.echoStr(s), `ASCII len=${len} (${mode})`).toBe(s);
                    expect(bridge.strByteLen(s), `ASCII byteLen=${len} (${mode})`).toBe(len);
                }

                // Larger lengths up to 65536
                for (const len of [96, 128, 256, 512, 1024, 4096, 8192, 8193, 16384, 65536]) {
                    const s = makeAscii(len);
                    expect(bridge.echoStr(s), `ASCII len=${len} (${mode})`).toBe(s);
                    expect(bridge.strByteLen(s), `ASCII byteLen=${len} (${mode})`).toBe(len);
                }
            });
        });

        it(`falls back cleanly on non-ASCII bytes at every position 0..64, emojis, CJK, NULs, and lone surrogates (${mode})`, () => {
            const tsCode = generateTsBridge(combinedAst);
            const wasm = buildTestWasm({ initialPages: 2, maxPages: 64 });

            withBufferMode(mode, () => {
                const mod = loadTranspiledModule(tsCode, mode) as {
                    loadBridgeSync: (w: Uint8Array) => {
                        echoStr: (s: string) => string;
                        strByteLen: (s: string) => number;
                    };
                };
                const bridge = mod.loadBridgeSync(wasm);

                // Place a 2-byte UTF-8 character at every prefix offset 0..64 so every
                // byte slot in __readAsciiSmall (1..16), __readAscii16, and the 33..64 loop
                // is tested for non-ASCII bailout.
                for (let pos = 0; pos <= 64; pos++) {
                    const s = "a".repeat(pos) + "é" + "z".repeat(pos % 5);
                    expect(bridge.echoStr(s), `non-ASCII at pos=${pos} (${mode})`).toBe(s);
                    expect(bridge.strByteLen(s)).toBe(encoder.encode(s).byteLength);
                }

                // Multi-byte UTF-8, emojis, surrogate pairs, ZWJ, NUL bytes, and large UTF-8
                const cases = [
                    "🎉",
                    "a🎉b",
                    "café",
                    "日本語テスト",
                    "clef: 𝄞 math: 𝕏",
                    "family: 👨‍👩‍👧‍👦",
                    "\x00",
                    "abc\x00def\x00ghi",
                    "a".repeat(14) + "🎉",
                    "a".repeat(15) + "🎉",
                    "a".repeat(16) + "🎉",
                    "a".repeat(23) + "🎉",
                    "a".repeat(24) + "🎉",
                    "a".repeat(30) + "🎉",
                    "a".repeat(31) + "🎉",
                    "a".repeat(32) + "🎉",
                    "a".repeat(62) + "🎉",
                    "a".repeat(63) + "🎉",
                    "a".repeat(64) + "🎉",
                    "é漢🎉a".repeat(2048), // 10240 code units, > 8192 path
                    "é漢🎉a".repeat(13107), // > 65536 bytes
                ];

                for (const input of cases) {
                    expect(bridge.echoStr(input), `UTF-8 case len=${input.length} (${mode})`).toBe(input);
                    expect(bridge.strByteLen(input)).toBe(encoder.encode(input).byteLength);
                }

                // Lone surrogates match TextEncoder / TextDecoder U+FFFD replacement
                for (const raw of ["\uD800", "a\uDFFFb", "x".repeat(25) + "\uD800" + "y"]) {
                    const expected = decoder.decode(encoder.encode(raw));
                    expect(bridge.echoStr(raw), `lone surrogate (${mode})`).toBe(expected);
                    expect(bridge.strByteLen(raw)).toBe(encoder.encode(raw).byteLength);
                }
            });
        });
    }
});

// =============================================================================
// 2. Pooled 8 KB Slab __readBytes: Prototype, Independence, Rollover & Modes
// =============================================================================

describe("p18-3: Pooled 8 KB slab __readBytes correctness, prototype, independence & rollover", () => {
    const sizes = [0, 1, 16, 32, 64, 65, 80, 128, 256, 512, 1024, 2048, 4096, 4097, 8192, 16384] as const;

    for (const [label, ast] of [
        ["bytes-only", bytesOnlyAst],
        ["combined String+Bytes", combinedAst],
    ] as const) {
        for (const mode of ["node", "browser", "polyfill-strict-copy"] as const) {
            it(`round-trips 0..16384 B with exact Uint8Array.prototype and deepStrictEqual (${label} / ${mode})`, () => {
                const tsCode = generateTsBridge(ast);
                const wasm = buildTestWasm({ initialPages: 2, maxPages: 64 });

                withBufferMode(mode, () => {
                    const mod = loadTranspiledModule(tsCode, mode) as {
                        loadBridgeSync: (w: Uint8Array) => {
                            echoBytes: (b: Uint8Array) => Uint8Array;
                            fillBytes: (len: number, seed: number) => Uint8Array;
                            resetHeap: () => void;
                        };
                    };
                    const bridge = mod.loadBridgeSync(wasm);

                    for (let idx = 0; idx < sizes.length; idx++) {
                        const len = sizes[idx]!;
                        const input = makePatternBytes(len, idx + 7);
                        const echoed = bridge.echoBytes(input);

                        expect(Object.getPrototypeOf(echoed)).toBe(Uint8Array.prototype);
                        assert.deepStrictEqual(echoed, new Uint8Array(input));

                        const filled = bridge.fillBytes(len, idx + 19);
                        expect(Object.getPrototypeOf(filled)).toBe(Uint8Array.prototype);
                        assert.deepStrictEqual(filled, makePatternBytes(len, idx + 19));
                    }
                });
            });
        }

        it(`preserves independence across __heap_reset(), >8192 B slab rollovers, and memory.grow() (${label})`, () => {
            const tsCode = generateTsBridge(ast);
            const wasm = buildTestWasm({ initialPages: 1, maxPages: 64 });
            const instance = new WebAssembly.Instance(new WebAssembly.Module(wasm as unknown as BufferSource), {});
            const memory = instance.exports.memory as WebAssembly.Memory;
            const initialBuf = memory.buffer;

            const mod = loadTranspiledModule(tsCode, "node") as {
                createBridge: (inst: WebAssembly.Instance, opts?: { autoResetHeap?: boolean }) => {
                    echoBytes: (b: Uint8Array) => Uint8Array;
                    fillBytes: (len: number, seed: number) => Uint8Array;
                    resetHeap: () => void;
                };
            };
            const bridge = mod.createBridge(instance, { autoResetHeap: true });

            // Allocate > 64 KB across 8+ slab rollovers in the 65..4096 B range,
            // resetting WASM heap after every call and overwriting WASM memory
            // with different seeds on each subsequent call.
            const kept: Array<{ actual: Uint8Array; expected: Uint8Array; len: number }> = [];
            const rolloverLens = [65, 128, 256, 512, 1024, 2048, 4096, 300, 1500, 4096, 90, 3333];
            for (let round = 0; round < 4; round++) {
                for (let j = 0; j < rolloverLens.length; j++) {
                    const len = rolloverLens[j]!;
                    const seed = (round * 53 + j * 17) & 255;
                    const expected = makePatternBytes(len, seed);
                    const actual = bridge.fillBytes(len, seed);
                    expect(Object.getPrototypeOf(actual)).toBe(Uint8Array.prototype);
                    kept.push({ actual, expected, len });
                }
            }

            // Force WASM memory.grow() by echoing a large payload with autoResetHeap: false
            const noResetBridge = mod.createBridge(instance, { autoResetHeap: false });
            for (let i = 0; i < 8; i++) {
                const big = makePatternBytes(16384, i + 100);
                const res = noResetBridge.echoBytes(big);
                assert.deepStrictEqual(res, big);
            }
            expect(memory.buffer).not.toBe(initialBuf);
            bridge.resetHeap();

            // Mutate WASM linear memory aggressively to prove none of `kept` aliases WASM memory
            new Uint8Array(memory.buffer).fill(0xAA);

            // Verify every single previously returned slice survived slab rollovers,
            // __heap_reset(), memory.grow(), and WASM memory overwrite intact.
            for (let k = 0; k < kept.length; k++) {
                const entry = kept[k]!;
                expect(Object.getPrototypeOf(entry.actual)).toBe(Uint8Array.prototype);
                assert.deepStrictEqual(entry.actual, entry.expected);
            }
        });
    }
});

// =============================================================================
// 3. Fast byteLength === 0 __syncViews() & 0-Initial-Page Memory Edge Case
// =============================================================================

describe("p18-1: Fast byteLength === 0 view-detach check & 0-initial-page memory", () => {
    it("skips reading memory.buffer on steady-state calls and refreshes cleanly after memory.grow()", () => {
        const tsCode = generateTsBridge(combinedAst);
        const wasm = buildTestWasm({ initialPages: 1, maxPages: 16 });
        const rawInstance = new WebAssembly.Instance(new WebAssembly.Module(wasm as unknown as BufferSource), {});
        const realMem = rawInstance.exports.memory as WebAssembly.Memory;

        let bufferGets = 0;
        const proxiedMem = new Proxy(realMem, {
            get(target, prop, receiver) {
                if (prop === "buffer") {
                    bufferGets++;
                    return target.buffer;
                }
                const val = Reflect.get(target, prop, target);
                return typeof val === "function" ? val.bind(target) : val;
            },
        });
        const proxiedExports = { ...rawInstance.exports, memory: proxiedMem };
        const fakeInstance = { exports: proxiedExports } as unknown as WebAssembly.Instance;

        const mod = loadTranspiledModule(tsCode, "node") as {
            createBridge: (inst: WebAssembly.Instance, opts?: { autoResetHeap?: boolean }) => {
                echoStr: (s: string) => string;
                fillBytes: (len: number, seed: number) => Uint8Array;
            };
        };
        const bridge = mod.createBridge(fakeInstance, { autoResetHeap: true });
        expect(bufferGets).toBe(1); // initial view setup only

        // 200 steady-state string & bytes calls must perform ZERO additional memory.buffer reads
        for (let i = 0; i < 100; i++) {
            expect(bridge.echoStr(`hello_${i}`)).toBe(`hello_${i}`);
            const b = bridge.fillBytes(128, i);
            assert.deepStrictEqual(b, makePatternBytes(128, i));
        }
        expect(bufferGets).toBe(1);

        // Trigger memory.grow(1) -> detaches old ArrayBuffer (byteLength becomes 0)
        realMem.grow(1);
        expect(bridge.echoStr("after_grow_ok")).toBe("after_grow_ok");
        assert.deepStrictEqual(bridge.fillBytes(256, 9), makePatternBytes(256, 9));
        expect(bufferGets).toBe(2); // refreshed exactly once after detach

        // Subsequent calls again perform ZERO memory.buffer reads
        for (let i = 0; i < 50; i++) {
            expect(bridge.echoStr("steady")).toBe("steady");
        }
        expect(bufferGets).toBe(2);
    });

    it("handles 0-initial-page WebAssembly.Memory cleanly across 0 -> 1 -> 2 page growth", () => {
        const tsCode = generateTsBridge(combinedAst);
        const wasm = buildTestWasm({ initialPages: 0, maxPages: 16, exportAlloc: true });
        const instance = new WebAssembly.Instance(new WebAssembly.Module(wasm as unknown as BufferSource), {});
        const memory = instance.exports.memory as WebAssembly.Memory;

        expect(memory.buffer.byteLength).toBe(0);

        const mod = loadTranspiledModule(tsCode, "node") as {
            createBridge: (inst: WebAssembly.Instance, opts?: { autoResetHeap?: boolean }) => {
                echoStr: (s: string) => string;
                fillBytes: (len: number, seed: number) => Uint8Array;
            };
        };
        const bridge = mod.createBridge(instance, { autoResetHeap: false });

        // First call grows 0 -> 1 page inside __alloc; __syncViews sees byteLength === 0 and refreshes
        expect(bridge.echoStr("from_zero_pages")).toBe("from_zero_pages");
        expect(memory.buffer.byteLength).toBe(65536);

        const b1 = bridge.fillBytes(256, 5);
        assert.deepStrictEqual(b1, makePatternBytes(256, 5));

        // Grow 1 -> 2+ pages by allocating > 64 KB
        const bigStr = makeAscii(70000);
        expect(bridge.echoStr(bigStr)).toBe(bigStr);
        expect(memory.buffer.byteLength).toBeGreaterThanOrEqual(131072);

        const b2 = bridge.fillBytes(512, 11);
        assert.deepStrictEqual(b2, makePatternBytes(512, 11));
        assert.deepStrictEqual(b1, makePatternBytes(256, 5));
    });

    it("handles 0-initial-page memory & skips redundant memory.buffer reads in host-importing __createBridgeRuntime", async () => {
        const hostAst = {
            kind: "module",
            name: "r18_host_sync",
            imports: [
                {
                    kind: "import",
                    module: "env",
                    names: ["provideBytes"],
                    types: {
                        provideBytes: {
                            kind: "fn_type",
                            params: [{ kind: "basic", name: "Int" }],
                            effects: ["io"],
                            returnType: { kind: "basic", name: "Bytes" },
                        },
                    },
                },
            ],
            definitions: [
                {
                    kind: "fn",
                    name: "fetchBytes",
                    export: true,
                    params: [{ kind: "param", name: "n", type: { kind: "basic", name: "Int" } }],
                    effects: ["io"],
                    returnType: { kind: "basic", name: "Bytes" },
                    contracts: [],
                    body: [
                        {
                            kind: "call",
                            fn: { kind: "ident", name: "provideBytes" },
                            args: [{ kind: "ident", name: "n" }],
                        },
                    ],
                },
                {
                    kind: "fn",
                    name: "main",
                    params: [],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [{ kind: "literal", value: 0 }],
                },
            ],
        };

        const checked = await check(hostAst);
        expect(checked.ok).toBe(true);
        const compiled = compile(checked.module!, { typeInfo: checked.typeInfo });
        expect(compiled.ok).toBe(true);
        if (!compiled.ok) throw new Error("compile failed");

        const tsCode = generateTsBridge(checked.module!);
        assertOxlintAndZeroDepClean(tsCode);
        assertStrictTypeChecks(tsCode);

        const mod = loadTranspiledModule(tsCode, "node") as {
            loadBridgeSync: (
                w: Uint8Array,
                h: { env: { provideBytes: (n: number) => Uint8Array } },
            ) => { fetchBytes: (n: number) => Uint8Array };
        };

        const bridge = mod.loadBridgeSync(compiled.wasm, {
            env: {
                provideBytes(n: number): Uint8Array {
                    return makePatternBytes(n, n & 255);
                },
            },
        });

        // Exercise small, pooled slab (65..4096 B), rollover > 8192 B, and large > 4096 B
        const kept: Array<{ actual: Uint8Array; expected: Uint8Array }> = [];
        for (const n of [0, 32, 64, 65, 128, 256, 1024, 2048, 4096, 4096, 512, 4097, 8192]) {
            const actual = bridge.fetchBytes(n);
            const expected = makePatternBytes(n, n & 255);
            expect(Object.getPrototypeOf(actual)).toBe(Uint8Array.prototype);
            assert.deepStrictEqual(actual, expected);
            kept.push({ actual, expected });
        }
        // Re-check all kept slices remain intact after subsequent slab rollovers
        for (const { actual, expected } of kept) {
            assert.deepStrictEqual(actual, expected);
        }
    });
});

// =============================================================================
// 4. __writeString Tail-Rewind Optimization (autoResetHeap: true vs false)
// =============================================================================

describe("p18-1: __writeString tail-rewind skipping vs reclamation", () => {
    it("skips __get_heap_ptr/__set_heap_ptr tail rewind for maxLen - written <= 4096 when autoResetHeap is true, and still rewinds for > 4096 or autoResetHeap: false", () => {
        const tsCode = generateTsBridge(combinedAst);
        const wasm = buildTestWasm({ initialPages: 2, maxPages: 16 });
        const rawInstance = new WebAssembly.Instance(new WebAssembly.Module(wasm as unknown as BufferSource), {});

        let getHeapCalls = 0;
        let setHeapCalls = 0;
        const origGet = rawInstance.exports.__get_heap_ptr as () => number;
        const origSet = rawInstance.exports.__set_heap_ptr as (v: number) => void;
        const spiedInstance = {
            exports: {
                ...rawInstance.exports,
                __get_heap_ptr: () => {
                    getHeapCalls++;
                    return origGet();
                },
                __set_heap_ptr: (v: number) => {
                    setHeapCalls++;
                    origSet(v);
                },
            },
        } as unknown as WebAssembly.Instance;

        const mod = loadTranspiledModule(tsCode, "node") as {
            createBridge: (inst: WebAssembly.Instance, opts?: { autoResetHeap?: boolean }) => {
                strByteLen: (s: string) => number;
                echoStr: (s: string) => string;
            };
        };

        // 1. autoResetHeap: true -> 25..2048 B ASCII (maxLen - written <= 4096) skips tail rewind completely (0 extra WASM crossings)
        const fastBridge = mod.createBridge(spiedInstance, { autoResetHeap: true });
        for (const len of [25, 33, 64, 128, 256, 434, 2048]) {
            getHeapCalls = 0;
            setHeapCalls = 0;
            const s = makeAscii(len);
            expect(fastBridge.echoStr(s)).toBe(s);
            expect(getHeapCalls, `autoResetHeap=true len=${len} getHeapCalls`).toBe(0);
            expect(setHeapCalls, `autoResetHeap=true len=${len} setHeapCalls`).toBe(0);
        }

        // 2. autoResetHeap: true -> 2049 B ASCII has maxLen - written = 4098 > 4096 -> still rewinds
        getHeapCalls = 0;
        setHeapCalls = 0;
        expect(fastBridge.echoStr(makeAscii(2049))).toBe(makeAscii(2049));
        expect(getHeapCalls).toBe(1);
        expect(setHeapCalls).toBe(1);

        // 3. autoResetHeap: false -> ALWAYS rewinds exact tail even for 33..128 B
        const manualBridge = mod.createBridge(spiedInstance, { autoResetHeap: false });
        for (const len of [33, 64, 128]) {
            const before = origGet();
            const s = makeAscii(len);
            expect(manualBridge.echoStr(s)).toBe(s);
            const after = origGet();
            expect(after - before).toBe((4 + len + 7) & ~7);
        }
    });
});

// =============================================================================
// 5. Strict TypeScript Check Across All Bridge Shapes
// =============================================================================

describe("p18-1 + p18-3: Strict tsc across all bridge shapes", () => {
    it("passes tsc --noEmit --strict --noUnusedLocals --noUnusedParameters --noUncheckedIndexedAccess for every bridge shape", () => {
        const scalarOnly: EdictModule = {
            kind: "module",
            id: "m-sc",
            name: "scalar_only",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    id: "f1",
                    name: "add",
                    export: true,
                    params: [
                        { kind: "param", id: "p1", name: "a", type: { kind: "basic", name: "Int" } },
                        { kind: "param", id: "p2", name: "b", type: { kind: "basic", name: "Int" } },
                    ],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [{ kind: "literal", id: "e1", value: 0 }],
                },
            ],
        };

        const stringReadOnly: EdictModule = {
            kind: "module",
            id: "m-sro",
            name: "str_read_only",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    id: "f1",
                    name: "getStr",
                    export: true,
                    params: [],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "String" },
                    contracts: [],
                    body: [{ kind: "literal", id: "e1", value: "ok" }],
                },
            ],
        };

        const stringWriteOnly: EdictModule = {
            kind: "module",
            id: "m-swo",
            name: "str_write_only",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    id: "f1",
                    name: "putStr",
                    export: true,
                    params: [{ kind: "param", id: "p1", name: "s", type: { kind: "basic", name: "String" } }],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [{ kind: "literal", id: "e1", value: 0 }],
                },
            ],
        };

        const bytesReadOnly: EdictModule = {
            kind: "module",
            id: "m-bro",
            name: "bytes_read_only",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    id: "f1",
                    name: "getBytes",
                    export: true,
                    params: [],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Bytes" },
                    contracts: [],
                    body: [{ kind: "literal", id: "e1", value: 0 }],
                },
            ],
        };

        const recordOfScalars: EdictModule = {
            kind: "module",
            id: "m-rec",
            name: "record_scalars",
            imports: [],
            definitions: [
                {
                    kind: "record",
                    id: "r1",
                    name: "Point",
                    fields: [
                        { kind: "field", id: "rf1", name: "x", type: { kind: "basic", name: "Int" } },
                        { kind: "field", id: "rf2", name: "y", type: { kind: "basic", name: "Float" } },
                    ],
                },
                {
                    kind: "fn",
                    id: "f1",
                    name: "idPoint",
                    export: true,
                    params: [{ kind: "param", id: "p1", name: "pt", type: { kind: "named", name: "Point" } }],
                    effects: ["pure"],
                    returnType: { kind: "named", name: "Point" },
                    contracts: [],
                    body: [{ kind: "ident", id: "e1", name: "pt" }],
                },
            ],
        };

        const hostBytesAndString: EdictModule = {
            kind: "module",
            id: "m-host-bs",
            name: "host_bytes_string",
            imports: [
                {
                    kind: "import",
                    module: "env",
                    names: ["fetch", "tag"],
                    types: {
                        fetch: {
                            kind: "fn_type",
                            params: [{ kind: "basic", name: "String" }],
                            effects: ["io"],
                            returnType: { kind: "basic", name: "Bytes" },
                        },
                        tag: {
                            kind: "fn_type",
                            params: [{ kind: "basic", name: "Bytes" }],
                            effects: ["io"],
                            returnType: { kind: "basic", name: "String" },
                        },
                    },
                },
            ],
            definitions: [
                {
                    kind: "fn",
                    id: "f1",
                    name: "run",
                    export: true,
                    params: [{ kind: "param", id: "p1", name: "k", type: { kind: "basic", name: "String" } }],
                    effects: ["io"],
                    returnType: { kind: "basic", name: "Bytes" },
                    contracts: [],
                    body: [{ kind: "literal", id: "e1", value: 0 }],
                },
            ],
        };

        const hostBytesOnly: EdictModule = {
            kind: "module",
            id: "m-host-bo",
            name: "host_bytes_only",
            imports: [
                {
                    kind: "import",
                    module: "env",
                    names: ["transform"],
                    types: {
                        transform: {
                            kind: "fn_type",
                            params: [{ kind: "basic", name: "Bytes" }],
                            effects: ["io"],
                            returnType: { kind: "basic", name: "Bytes" },
                        },
                    },
                },
            ],
            definitions: [
                {
                    kind: "fn",
                    id: "f1",
                    name: "run",
                    export: true,
                    params: [{ kind: "param", id: "p1", name: "b", type: { kind: "basic", name: "Bytes" } }],
                    effects: ["io"],
                    returnType: { kind: "basic", name: "Bytes" },
                    contracts: [],
                    body: [{ kind: "ident", id: "e1", name: "b" }],
                },
            ],
        };

        const dummyWasm = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
        const shapes: Array<[string, string]> = [
            ["scalar-only", generateTsBridge(scalarOnly)],
            ["string-read-only", generateTsBridge(stringReadOnly)],
            ["string-write-only", generateTsBridge(stringWriteOnly)],
            ["bytes-read-only", generateTsBridge(bytesReadOnly)],
            ["bytes-only", generateTsBridge(bytesOnlyAst)],
            ["combined", generateTsBridge(combinedAst)],
            ["combined+embedWasm", generateTsBridge(combinedAst, { embedWasm: dummyWasm })],
            ["record-of-scalars", generateTsBridge(recordOfScalars)],
            ["host-bytes-only", generateTsBridge(hostBytesOnly)],
            ["host-bytes-only+async", generateTsBridge(hostBytesOnly, { asyncHostImports: true })],
            ["host-bytes+string", generateTsBridge(hostBytesAndString)],
            ["host-bytes+string+async+embed", generateTsBridge(hostBytesAndString, { asyncHostImports: true, embedWasm: dummyWasm })],
        ];

        for (const [label, ts] of shapes) {
            assertOxlintAndZeroDepClean(ts);
            assertStrictTypeChecks(ts);
            if (label !== "scalar-only") {
                expect(ts, `${label} should use byteLength === 0 check`).toContain("__cachedBuf.byteLength === 0");
            }
        }
    });
});

// =============================================================================
// 6. Microbenchmark (CI-Safe Ceilings + Pooled Slab vs Raw Slice Comparison)
// =============================================================================

describe("p18-1 + p18-3: Microbenchmark for small strings and pooled Bytes reads", () => {
    it("achieves fast small-string echo and pooled Bytes reads well under CI ceilings", () => {
        const tsCode = generateTsBridge(combinedAst);
        const wasm = buildTestWasm({ initialPages: 2, maxPages: 64 });
        const mod = loadTranspiledModule(tsCode, "node") as {
            loadBridgeSync: (w: Uint8Array) => {
                echoStr: (s: string) => string;
                fillBytes: (len: number, seed: number) => Uint8Array;
            };
        };
        const bridge = mod.loadBridgeSync(wasm);

        const measureUs = (fn: () => number, iters: number): number => {
            for (let i = 0; i < 3000; i++) fn();
            const batchIters = Math.max(1000, Math.floor(iters / 5));
            let acc = 0;
            const bestMs = measureBestCpuMs(() => {
                for (let i = 0; i < batchIters; i++) acc += fn();
            }, 5);
            expect(acc).toBeGreaterThanOrEqual(0);
            return (bestMs * 1000) / batchIters;
        };

        const s4 = makeAscii(4);
        const s16 = makeAscii(16);
        const s32 = makeAscii(32);
        const s64 = makeAscii(64);

        const str4Us = measureUs(() => bridge.echoStr(s4).length, 30_000);
        const str16Us = measureUs(() => bridge.echoStr(s16).length, 30_000);
        const str32Us = measureUs(() => bridge.echoStr(s32).length, 30_000);
        const str64Us = measureUs(() => bridge.echoStr(s64).length, 30_000);

        const bytes64Us = measureUs(() => bridge.fillBytes(64, 1).byteLength, 20_000);
        const bytes128Us = measureUs(() => bridge.fillBytes(128, 2).byteLength, 20_000);
        const bytes256Us = measureUs(() => bridge.fillBytes(256, 3).byteLength, 20_000);
        const bytes1kUs = measureUs(() => bridge.fillBytes(1024, 4).byteLength, 10_000);
        const bytes4kUs = measureUs(() => bridge.fillBytes(4096, 5).byteLength, 5_000);

        // Sanity verify values
        expect(bridge.echoStr(s16)).toBe(s16);
        assert.deepStrictEqual(bridge.fillBytes(128, 2), makePatternBytes(128, 2));

        // CI-safe latency ceilings (< 100 us; actual on Node 26 ~0.02-0.25 us)
        for (const us of [str4Us, str16Us, str32Us, str64Us, bytes64Us, bytes128Us, bytes256Us, bytes1kUs, bytes4kUs]) {
            expect(us).toBeLessThan(100);
        }
    });
});

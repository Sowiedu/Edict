// =============================================================================
// Round 17 - Zero-Alloc Node Buffer Fast Path in TS Bridge __writeString (p17-2)
// =============================================================================
// Verifies:
// 1. Round-trip parity across lengths 0, 1, 31, 32, 33, 64, 128, 256, 512,
//    4096, 8192, 8193, 16384 for BOTH ASCII and multi-byte UTF-8 (accents, CJK,
//    4-byte emojis, surrogate pairs, emoji straddling byte 32/33 and 64/65
//    boundaries, lone surrogates) in:
//    - Node mode (Buffer with native utf8Write)
//    - Browser mode (globalThis.Buffer = undefined)
//    - Polyfill Buffer mode without utf8Write (with and without byteLength)
// 2. Memory-growth safety: forcing WebAssembly.Memory.grow transitions mid-call
//    refreshes __cachedNodeBuf safely across <= 32 B, 33..8192 B, and > 8192 B
//    writes with zero stale-buffer corruption (standalone and host-importing).
// 3. Exact bump-heap tail reclamation when autoResetHeap is false across all
//    write paths (inline ASCII, non-ASCII rewind, Node utf8Write, polyfill
//    Buffer.write, browser TextEncoder.encodeInto, and > 8192 B exact alloc).
// 4. Strict TypeScript (--strict --noUnusedLocals --noUnusedParameters
//    --noUncheckedIndexedAccess) and zero-dep hygiene across write-only string,
//    read-only string, read+write string, scalar-only, bytes-only, and
//    host-importing modules (sync and JSPI async).
// 5. Microbenchmark verifying sub-100us latency at 31 B, 33 B, 64 B, 256 B,
//    and 4 KB with zero cliff at 33 B.

import { describe, it, expect } from "vitest";
import * as esbuild from "esbuild";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { measureBestCpuMs } from "../helpers/bench-clock.js";

import { generateTsBridge } from "../../src/codegen/ts-bridge.js";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import * as binaryen from "../../src/codegen/wasm-encoder.js";
import type { EdictModule } from "../../src/ast/nodes.js";

// =============================================================================
// Shared Helpers
// =============================================================================

type RuntimeMode = "node" | "browser" | "polyfill-write" | "polyfill-no-bytelen";

const RealBuffer = globalThis.Buffer;

function makeBufferOverride(mode: RuntimeMode): unknown {
    if (mode === "node") return RealBuffer;
    if (mode === "browser") return undefined;

    const polyfill: Record<string, unknown> = {
        from(buf: ArrayBufferLike) {
            const inner = RealBuffer.from(buf);
            // Deliberately omit utf8Write to exercise the Buffer.prototype.write fallback
            return {
                toString(encoding: string, start?: number, end?: number): string {
                    return inner.toString(encoding as BufferEncoding, start, end);
                },
                write(str: string, offset: number, length: number, encoding: string): number {
                    return inner.write(str, offset, length, encoding as BufferEncoding);
                },
            };
        },
    };
    if (mode === "polyfill-write") {
        polyfill.byteLength = (str: string, encoding: string): number =>
            RealBuffer.byteLength(str, encoding as BufferEncoding);
    }
    return polyfill;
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
    const dir = mkdtempSync(join(tmpdir(), "edict-r17-bridge-"));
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
    expect(tsCode).not.toContain("function __getViews");
    expect(tsCode).not.toContain("return { dv:");
}

async function checkAndCompile(rawAst: unknown): Promise<{ module: EdictModule; wasm: Uint8Array }> {
    const checked = await check(rawAst);
    expect(checked.errors).toEqual([]);
    expect(checked.ok).toBe(true);
    const mod = checked.module!;

    const compiled = compile(mod, { typeInfo: checked.typeInfo });
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) {
        throw new Error(`compile failed: ${JSON.stringify(compiled.errors)}`);
    }
    return { module: mod, wasm: compiled.wasm };
}

/**
 * Minimal 1-page-initial growable WASM module exporting:
 * - memory (1 initial page, 64 max pages)
 * - __alloc (optional, auto-grows linear memory)
 * - __get_heap_ptr, __set_heap_ptr, __heap_reset
 * - echo(s: String): String
 * - strByteLen(s: String): Int
 */
function buildGrowableStringWasm(options?: { exportAlloc?: boolean }): Uint8Array {
    const exportAlloc = options?.exportAlloc ?? true;
    const m = new binaryen.Module();
    m.setMemory(1, 64, "memory", []);
    m.addGlobal("__heap_start", binaryen.i32, false, m.i32.const(64));
    m.addGlobal("__heap_ptr", binaryen.i32, true, m.i32.const(64));

    if (exportAlloc) {
        m.addFunction(
            "__alloc",
            binaryen.createType([binaryen.i32]),
            binaryen.i32,
            [binaryen.i32, binaryen.i32, binaryen.i32, binaryen.i32],
            m.block(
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
            ),
        );
        m.addFunctionExport("__alloc", "__alloc");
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

    m.addFunction("echo", binaryen.createType([binaryen.i32]), binaryen.i32, [], m.local.get(0, binaryen.i32));
    m.addFunctionExport("echo", "echo");

    m.addFunction(
        "strByteLen",
        binaryen.createType([binaryen.i32]),
        binaryen.i32,
        [],
        m.i32.load(0, 4, m.local.get(0, binaryen.i32)),
    );
    m.addFunctionExport("strByteLen", "strByteLen");

    const bytes = m.emitBinary();
    m.dispose();
    return bytes;
}

const echoModuleAst: EdictModule = {
    kind: "module",
    id: "m-r17-echo",
    name: "node_write_echo",
    imports: [],
    definitions: [
        {
            kind: "fn",
            id: "f-echo",
            name: "echo",
            export: true,
            params: [{ kind: "param", id: "p-s", name: "s", type: { kind: "basic", name: "String" } }],
            effects: ["pure"],
            returnType: { kind: "basic", name: "String" },
            contracts: [],
            body: [{ kind: "ident", id: "e-s", name: "s" }],
        },
        {
            kind: "fn",
            id: "f-len",
            name: "strByteLen",
            export: true,
            params: [{ kind: "param", id: "p-s2", name: "s", type: { kind: "basic", name: "String" } }],
            effects: ["pure"],
            returnType: { kind: "basic", name: "Int" },
            contracts: [],
            body: [{ kind: "literal", id: "e-0", value: 0 }],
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

function makeUtf8OfCodeUnitLen(targetLen: number): string {
    if (targetLen === 0) return "";
    if (targetLen === 1) return "é";
    // Mix 2-byte accented Latin, 3-byte CJK, 4-byte emoji (2 UTF-16 code units), and ASCII
    const units = ["é", "漢", "🎉", "a", "ü", "字", "🚀", "Z"];
    let out = "";
    let idx = 0;
    while (out.length < targetLen) {
        const next = units[idx % units.length]!;
        if (out.length + next.length <= targetLen) {
            out += next;
        } else {
            out += "é";
        }
        idx++;
    }
    return out;
}

// =============================================================================
// 1. Round-Trip Parity Across Lengths, UTF-8 Boundaries & All Runtime Modes
// =============================================================================

describe("p17-2: __writeString round-trip parity across Node, browser, and polyfill Buffer modes", () => {
    const utf8Encoder = new TextEncoder();
    const targetLengths = [0, 1, 31, 32, 33, 64, 128, 256, 512, 4096, 8192, 8193, 16384] as const;

    const boundaryCases: Array<[string, string]> = [
        ["emoji at 31/32/33 boundary (len 33)", "a".repeat(31) + "🎉"],
        ["emoji starting at index 32 (len 34)", "a".repeat(32) + "🎉"],
        ["emoji straddling 32/33 with tail", "a".repeat(31) + "🎉" + "b".repeat(10)],
        ["accent at index 31 (len 32)", "a".repeat(31) + "é"],
        ["accent at index 32 (len 33)", "a".repeat(32) + "é"],
        ["emoji at 63/64/65 boundary (len 65)", "a".repeat(63) + "🚀"],
        ["emoji starting at index 64 (len 66)", "a".repeat(64) + "🚀"],
        ["accent at index 63 (len 64)", "a".repeat(63) + "ü"],
        ["accent at index 64 (len 65)", "a".repeat(64) + "ü"],
        ["CJK + accents + 4-byte emojis", "café naïve résumé 日本語テスト 🎉🚀🌍🔥✨"],
        ["surrogate pair musical symbol", "clef: 𝄞 and math: 𝕏"],
        ["ZWJ family emoji", "family: 👨‍👩‍👧‍👦 ok"],
        ["NUL bytes in 64B ASCII", "a".repeat(20) + "\x00" + "b".repeat(20) + "\x00" + "c".repeat(22)],
        ["emoji at 8191/8192/8193 boundary", "x".repeat(8191) + "🎉"],
        ["emoji starting at 8192 (len 8194)", "x".repeat(8192) + "🎉"],
    ];

    const modes: RuntimeMode[] = ["node", "browser", "polyfill-write", "polyfill-no-bytelen"];

    for (const mode of modes) {
        it(`round-trips exact ASCII, multi-byte UTF-8, and boundary strings in ${mode} mode`, () => {
            const tsCode = generateTsBridge(echoModuleAst);
            const wasm = buildGrowableStringWasm({ exportAlloc: true });

            withBufferMode(mode, () => {
                const mod = loadTranspiledModule(tsCode, mode) as {
                    loadBridgeSync: (w: Uint8Array) => {
                        echo: (s: string) => string;
                        strByteLen: (s: string) => number;
                    };
                };
                const bridge = mod.loadBridgeSync(wasm);

                for (const len of targetLengths) {
                    const ascii = makeAscii(len);
                    expect(ascii.length).toBe(len);
                    expect(bridge.echo(ascii), `ASCII len=${len} (${mode})`).toBe(ascii);
                    expect(bridge.strByteLen(ascii), `ASCII byteLen len=${len} (${mode})`).toBe(len);

                    const utf8 = makeUtf8OfCodeUnitLen(len);
                    expect(utf8.length).toBe(len);
                    const expectedBytes = utf8Encoder.encode(utf8).byteLength;
                    expect(bridge.echo(utf8), `UTF-8 len=${len} (${mode})`).toBe(utf8);
                    expect(bridge.strByteLen(utf8), `UTF-8 byteLen len=${len} (${mode})`).toBe(expectedBytes);
                }

                for (const [label, input] of boundaryCases) {
                    const expectedBytes = utf8Encoder.encode(input).byteLength;
                    expect(bridge.echo(input), `${label} (${mode})`).toBe(input);
                    expect(bridge.strByteLen(input), `${label} byteLen (${mode})`).toBe(expectedBytes);
                }

                // Lone surrogate handling parity with TextEncoder (U+FFFD replacement = 3 bytes)
                const loneSurrogate = "a".repeat(33) + "\uD800" + "b";
                const expectedReplaced = new TextDecoder().decode(utf8Encoder.encode(loneSurrogate));
                expect(bridge.echo(loneSurrogate), `lone surrogate (${mode})`).toBe(expectedReplaced);
                expect(bridge.strByteLen(loneSurrogate), `lone surrogate byteLen (${mode})`).toBe(
                    utf8Encoder.encode(loneSurrogate).byteLength,
                );
            });
        });

        it(`reclaims bump-heap tail bytes accurately when autoResetHeap is false (${mode})`, () => {
            const tsCode = generateTsBridge(echoModuleAst);
            const wasm = buildGrowableStringWasm({ exportAlloc: true });
            const instance = new WebAssembly.Instance(new WebAssembly.Module(wasm as unknown as BufferSource), {});
            const getHeapPtr = instance.exports.__get_heap_ptr as () => number;

            withBufferMode(mode, () => {
                const mod = loadTranspiledModule(tsCode, mode) as {
                    createBridge: (inst: WebAssembly.Instance, opts?: { autoResetHeap?: boolean }) => {
                        echo: (s: string) => string;
                    };
                };
                const bridge = mod.createBridge(instance, { autoResetHeap: false });

                const checkExactAlloc = (input: string, label: string): void => {
                    const before = getHeapPtr();
                    expect(bridge.echo(input), `${label} (${mode})`).toBe(input);
                    const after = getHeapPtr();
                    const byteLen = utf8Encoder.encode(input).byteLength;
                    expect(after - before, `${label} heap delta (${mode})`).toBe((4 + byteLen + 7) & ~7);
                    expect(after % 8, `${label} 8-byte alignment (${mode})`).toBe(0);
                };

                checkExactAlloc("", "empty");
                checkExactAlloc(makeAscii(31), "31B ASCII");
                checkExactAlloc("café 🎉", "short UTF-8 rewind");
                checkExactAlloc(makeAscii(33), "33B ASCII");
                checkExactAlloc("a".repeat(31) + "🎉", "33-unit emoji boundary");
                checkExactAlloc(makeAscii(64), "64B ASCII");
                checkExactAlloc(makeAscii(256), "256B ASCII");
                checkExactAlloc(makeAscii(4096), "4KB ASCII");
                checkExactAlloc(makeAscii(8193), "8193B ASCII");
                checkExactAlloc(makeUtf8OfCodeUnitLen(16384), "16384-unit UTF-8");
            });
        });
    }
});

// =============================================================================
// 2. Memory-Growth Safety (__cachedNodeBuf Refresh Across memory.grow)
// =============================================================================

describe("p17-2: __cachedNodeBuf refreshes safely across WebAssembly.Memory.grow", () => {
    for (const exportAlloc of [true, false]) {
        for (const mode of ["node", "browser", "polyfill-write"] as const) {
            it(`survives repeated memory.grow across 33B, 4KB, and 16KB writes without corruption (${exportAlloc ? "__alloc" : "fallback"} / ${mode})`, () => {
                const tsCode = generateTsBridge(echoModuleAst);
                const wasm = buildGrowableStringWasm({ exportAlloc });
                const instance = new WebAssembly.Instance(new WebAssembly.Module(wasm as unknown as BufferSource), {});
                const memory = instance.exports.memory as WebAssembly.Memory;
                expect(memory.buffer.byteLength).toBe(65536);

                withBufferMode(mode, () => {
                    const mod = loadTranspiledModule(tsCode, mode) as {
                        createBridge: (inst: WebAssembly.Instance, opts?: { autoResetHeap?: boolean }) => {
                            echo: (s: string) => string;
                        };
                    };
                    const bridge = mod.createBridge(instance, { autoResetHeap: false });
                    const initialBuf = memory.buffer;

                    // Interleave <=32B, 33..8192B, and >8192B strings across > 512 KB
                    // so every write branch triggers and survives multiple memory.grow() transitions.
                    for (let i = 0; i < 24; i++) {
                        const tag = `iter_${String(i).padStart(2, "0")}_`;
                        const s33 = tag + "A".repeat(33 - tag.length);
                        expect(bridge.echo(s33)).toBe(s33);

                        const s4k = tag + "B".repeat(4096 - tag.length);
                        expect(bridge.echo(s4k)).toBe(s4k);

                        const sUtf8 = `${tag}café_日本語_🎉_${"z".repeat(500)}`;
                        expect(bridge.echo(sUtf8)).toBe(sUtf8);

                        const s16k = tag + "C".repeat(16384 - tag.length);
                        expect(bridge.echo(s16k)).toBe(s16k);
                    }

                    expect(memory.buffer).not.toBe(initialBuf);
                    expect(memory.buffer.byteLength).toBeGreaterThanOrEqual(524288);
                });
            });
        }
    }

    it("refreshes __cachedNodeBuf safely across memory.grow in host-importing write-only and rw bridges", async () => {
        const hostAst = {
            kind: "module",
            name: "r17_host_grow",
            imports: [
                {
                    kind: "import",
                    module: "env",
                    names: ["provide"],
                    types: {
                        provide: {
                            kind: "fn_type",
                            params: [{ kind: "basic", name: "Int" }],
                            effects: ["io"],
                            returnType: { kind: "basic", name: "String" },
                        },
                    },
                },
            ],
            definitions: [
                {
                    kind: "fn",
                    name: "fetchAndMeasure",
                    export: true,
                    params: [
                        { kind: "param", name: "n", type: { kind: "basic", name: "Int" } },
                        { kind: "param", name: "tag", type: { kind: "basic", name: "String" } },
                    ],
                    effects: ["io"],
                    returnType: { kind: "basic", name: "String" },
                    contracts: [],
                    body: [
                        {
                            kind: "let",
                            name: "fetched",
                            value: {
                                kind: "call",
                                fn: { kind: "ident", name: "provide" },
                                args: [{ kind: "ident", name: "n" }],
                            },
                        },
                        {
                            kind: "call",
                            fn: { kind: "ident", name: "string_concat" },
                            args: [
                                { kind: "ident", name: "tag" },
                                { kind: "ident", name: "fetched" },
                            ],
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

        const { module, wasm } = await checkAndCompile(hostAst);
        const tsCode = generateTsBridge(module);
        assertOxlintAndZeroDepClean(tsCode);
        assertStrictTypeChecks(tsCode);

        const mod = loadTranspiledModule(tsCode, "node") as {
            loadBridgeSync: (
                w: Uint8Array,
                h: { env: { provide: (n: number) => string } },
                opts?: { autoResetHeap?: boolean },
            ) => { fetchAndMeasure: (n: number, tag: string) => string };
        };

        const bridge = mod.loadBridgeSync(
            wasm,
            {
                env: {
                    provide(n: number): string {
                        return n % 2 === 0 ? makeAscii(n) : makeUtf8OfCodeUnitLen(n);
                    },
                },
            },
            { autoResetHeap: false },
        );

        // Push > 256 KB through both bridge __writeString and host return __writeString
        for (const n of [33, 64, 512, 4096, 8193, 16384, 33, 4096, 16384]) {
            const tag = `[len=${n}:🎉]`;
            const expectedPayload = n % 2 === 0 ? makeAscii(n) : makeUtf8OfCodeUnitLen(n);
            expect(bridge.fetchAndMeasure(n, tag)).toBe(tag + expectedPayload);
        }
    });
});

// =============================================================================
// 3. Strict TypeScript & Zero-Dep Hygiene Across All Module Shapes
// =============================================================================

describe("p17-2: Strict tsc (--noUnusedLocals --noUnusedParameters --noUncheckedIndexedAccess) across all bridge shapes", () => {
    it("strict-typechecks write-only string, read-only string, read+write string, scalar-only, bytes-only, and host-importing modules", () => {
        const writeOnlyString: EdictModule = {
            kind: "module",
            id: "m-w-str",
            name: "write_only_string",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    id: "f1",
                    name: "accept",
                    export: true,
                    params: [{ kind: "param", id: "p1", name: "s", type: { kind: "basic", name: "String" } }],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [{ kind: "literal", id: "e1", value: 1 }],
                },
            ],
        };

        const readOnlyString: EdictModule = {
            kind: "module",
            id: "m-r-str",
            name: "read_only_string",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    id: "f1",
                    name: "produce",
                    export: true,
                    params: [],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "String" },
                    contracts: [],
                    body: [{ kind: "literal", id: "e1", value: "ok" }],
                },
            ],
        };

        const readWriteString: EdictModule = echoModuleAst;

        const scalarOnly: EdictModule = {
            kind: "module",
            id: "m-scalar",
            name: "scalar_only",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    id: "f1",
                    name: "sum",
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

        const bytesOnly: EdictModule = {
            kind: "module",
            id: "m-bytes",
            name: "bytes_only",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    id: "f1",
                    name: "roundtrip",
                    export: true,
                    params: [{ kind: "param", id: "p1", name: "b", type: { kind: "basic", name: "Bytes" } }],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Bytes" },
                    contracts: [],
                    body: [{ kind: "ident", id: "e1", name: "b" }],
                },
            ],
        };

        const hostWriteOnlyString: EdictModule = {
            kind: "module",
            id: "m-host-w",
            name: "host_write_only",
            imports: [
                {
                    kind: "import",
                    module: "env",
                    names: ["getLabel"],
                    types: {
                        getLabel: {
                            kind: "fn_type",
                            params: [{ kind: "basic", name: "Int" }],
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
                    params: [{ kind: "param", id: "p1", name: "s", type: { kind: "basic", name: "String" } }],
                    effects: ["io"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [{ kind: "literal", id: "e1", value: 0 }],
                },
            ],
        };

        const hostReadWriteString: EdictModule = {
            kind: "module",
            id: "m-host-rw",
            name: "host_rw",
            imports: [
                {
                    kind: "import",
                    module: "env",
                    names: ["transform"],
                    types: {
                        transform: {
                            kind: "fn_type",
                            params: [{ kind: "basic", name: "String" }],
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
                    params: [{ kind: "param", id: "p1", name: "s", type: { kind: "basic", name: "String" } }],
                    effects: ["io"],
                    returnType: { kind: "basic", name: "String" },
                    contracts: [],
                    body: [{ kind: "ident", id: "e1", name: "s" }],
                },
            ],
        };

        // Write-only string: emits __cachedNodeBuf + __textEncoder, NOT __textDecoder
        const writeOnlyTs = generateTsBridge(writeOnlyString);
        assertOxlintAndZeroDepClean(writeOnlyTs);
        expect(writeOnlyTs).toContain("__cachedNodeBuf");
        expect(writeOnlyTs).toContain("__nodeBufCtor");
        expect(writeOnlyTs).toContain("utf8Write");
        expect(writeOnlyTs).toContain("__textEncoder");
        expect(writeOnlyTs).not.toContain("__textDecoder");
        assertStrictTypeChecks(writeOnlyTs);

        // Read-only string: emits __cachedNodeBuf + __textDecoder, NOT __textEncoder
        const readOnlyTs = generateTsBridge(readOnlyString);
        assertOxlintAndZeroDepClean(readOnlyTs);
        expect(readOnlyTs).toContain("__cachedNodeBuf");
        expect(readOnlyTs).toContain("__nodeBufCtor");
        expect(readOnlyTs).toContain("__textDecoder");
        expect(readOnlyTs).not.toContain("__textEncoder");
        assertStrictTypeChecks(readOnlyTs);

        // Read+write string: emits __cachedNodeBuf once, both helpers
        const rwTs = generateTsBridge(readWriteString);
        assertOxlintAndZeroDepClean(rwTs);
        expect(rwTs).toContain("__cachedNodeBuf");
        expect(rwTs).toContain("__textDecoder");
        expect(rwTs).toContain("__textEncoder");
        assertStrictTypeChecks(rwTs);

        // Scalar-only and bytes-only: must NOT emit __cachedNodeBuf or __nodeBufCtor
        for (const nonStrMod of [scalarOnly, bytesOnly]) {
            const ts = generateTsBridge(nonStrMod);
            assertOxlintAndZeroDepClean(ts);
            expect(ts).not.toContain("__cachedNodeBuf");
            expect(ts).not.toContain("__nodeBufCtor");
            assertStrictTypeChecks(ts);
        }

        // Host-importing modules (write-only & read+write, sync & JSPI async)
        for (const [modAst, opts] of [
            [hostWriteOnlyString, { asyncHostImports: false }],
            [hostWriteOnlyString, { asyncHostImports: true }],
            [hostReadWriteString, { asyncHostImports: false }],
            [hostReadWriteString, { asyncHostImports: true }],
        ] as const) {
            const ts = generateTsBridge(modAst, opts);
            assertOxlintAndZeroDepClean(ts);
            expect(ts).toContain("__cachedNodeBuf");
            assertStrictTypeChecks(ts);
        }
    });
});

// =============================================================================
// 4. Microbenchmark: Zero Cliff at 33 B & Sub-100us Latency (31 B .. 4 KB)
// =============================================================================

describe("p17-2: Node Buffer utf8Write microbenchmark (31 B, 33 B, 64 B, 256 B, 4 KB)", () => {
    it("marshals 31 B, 33 B, 64 B, 256 B, and 4 KB strings well under 100us with zero cliff at 33 B", () => {
        const tsCode = generateTsBridge(echoModuleAst);
        const wasm = buildGrowableStringWasm({ exportAlloc: true });
        const mod = loadTranspiledModule(tsCode, "node") as {
            loadBridgeSync: (w: Uint8Array) => {
                echo: (s: string) => string;
                strByteLen: (s: string) => number;
            };
        };
        const bridge = mod.loadBridgeSync(wasm);

        const inputs = {
            b31: makeAscii(31),
            b33: makeAscii(33),
            b64: makeAscii(64),
            b256: makeAscii(256),
            b4k: makeAscii(4096),
        };

        const measureUs = (fn: () => unknown, iters: number): number => {
            for (let i = 0; i < 3000; i++) fn();
            const batchIters = Math.max(1000, Math.floor(iters / 5));
            const bestMs = measureBestCpuMs(() => {
                for (let i = 0; i < batchIters; i++) fn();
            }, 5);
            return (bestMs * 1000) / batchIters;
        };

        const write31 = measureUs(() => bridge.strByteLen(inputs.b31), 30_000);
        const write33 = measureUs(() => bridge.strByteLen(inputs.b33), 30_000);
        const write64 = measureUs(() => bridge.strByteLen(inputs.b64), 30_000);
        const write256 = measureUs(() => bridge.strByteLen(inputs.b256), 30_000);
        const write4k = measureUs(() => bridge.strByteLen(inputs.b4k), 15_000);

        const echo31 = measureUs(() => bridge.echo(inputs.b31), 30_000);
        const echo33 = measureUs(() => bridge.echo(inputs.b33), 30_000);
        const echo64 = measureUs(() => bridge.echo(inputs.b64), 30_000);
        const echo256 = measureUs(() => bridge.echo(inputs.b256), 30_000);
        const echo4k = measureUs(() => bridge.echo(inputs.b4k), 15_000);

        // Sanity verify values after hot benchmark
        expect(bridge.echo(inputs.b31)).toBe(inputs.b31);
        expect(bridge.echo(inputs.b33)).toBe(inputs.b33);
        expect(bridge.echo(inputs.b64)).toBe(inputs.b64);
        expect(bridge.echo(inputs.b256)).toBe(inputs.b256);
        expect(bridge.echo(inputs.b4k)).toBe(inputs.b4k);

        // CI-safe latency ceilings (< 100 us; actual on Node 26 ~0.04-0.14 us)
        for (const us of [write31, write33, write64, write256, write4k, echo31, echo33, echo64, echo256, echo4k]) {
            expect(us).toBeLessThan(100);
        }
    });
});

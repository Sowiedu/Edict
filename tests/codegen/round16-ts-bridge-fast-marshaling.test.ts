// =============================================================================
// Round 16 - Fast ASCII & Zero-Alloc String/View Marshaling in TS Bridges (p16-3a)
// =============================================================================
// Verifies:
// 1. Zero-allocation cached memory views (`__syncViews` + `__getDV`, no per-call
//    `{ dv, u8 }` wrapper object literal allocations).
// 2. Round-trip parity across empty, 1 B..16 KB ASCII strings and multi-byte
//    UTF-8 (accented Latin, CJK, 4-byte emojis, mixed positions, surrogate pairs,
//    NUL bytes) in BOTH Node mode (cached Buffer view) and browser mode
//    (`globalThis.Buffer = undefined`, chunked `String.fromCharCode` + TextDecoder).
// 3. Heap-pointer tail reclamation on `encodeInto` and non-ASCII rewind when
//    `autoResetHeap: false`.
// 4. Memory-growth safety: forcing multiple `WebAssembly.Memory.grow` transitions
//    mid-bridge (both standalone and host-importing) with zero detached-buffer errors.
// 5. Strict TypeScript (`tsc --noEmit --strict --noUnusedLocals --noUnusedParameters
//    --noUncheckedIndexedAccess`) + oxlint/zero-dep hygiene across scalar-only,
//    string-read-only, string-write-only, string-rw, bytes-only, record-of-scalars,
//    empty-record, array/option/result/tuple, and host-importing modules (sync + JSPI).
// 6. CI-safe microbenchmark sanity check on 31 B, 256 B, and 4 KB ASCII strings.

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
// Shared Test Helpers
// =============================================================================

function loadTranspiledModule(
    tsCode: string,
    options?: { simulateBrowser?: boolean },
): Record<string, unknown> {
    const { code } = esbuild.transformSync(tsCode, {
        loader: "ts",
        format: "cjs",
        target: "es2022",
    });
    const savedBuffer = (globalThis as Record<string, unknown>).Buffer;
    if (options?.simulateBrowser) {
        (globalThis as Record<string, unknown>).Buffer = undefined;
    }
    try {
        const mod = { exports: {} as Record<string, unknown> };
        const fn = new Function("exports", "module", code);
        fn(mod.exports, mod);
        return mod.exports;
    } finally {
        if (options?.simulateBrowser) {
            (globalThis as Record<string, unknown>).Buffer = savedBuffer;
        }
    }
}

function assertStrictTypeChecks(tsCode: string): void {
    const dir = mkdtempSync(join(tmpdir(), "edict-r16-bridge-"));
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
    expect(tsCode).not.toContain("\u2014");
    const codeWithoutComments = tsCode.replace(/\/\/[^\n]*/g, "");
    expect(codeWithoutComments).not.toMatch(/[A-Za-z0-9_\]\)]!(?!=)/);
    // Zero wrapper object allocations from the old __getViews() pattern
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
 * Build a minimal 1-page-initial growable WASM module exporting:
 * - memory (1 initial page, 32 max pages)
 * - __alloc (growing memory via memory.grow when needed)
 * - __get_heap_ptr, __set_heap_ptr, __heap_reset
 * - echo(s: String): String
 * - strByteLen(s: String): Int
 * - echoBytes(b: Bytes): Bytes
 */
function buildGrowableEchoWasm(options?: { exportAlloc?: boolean }): Uint8Array {
    const exportAlloc = options?.exportAlloc ?? true;
    const m = new binaryen.Module();
    m.setMemory(1, 32, "memory", []);
    m.addGlobal("__heap_start", binaryen.i32, false, m.i32.const(64));
    m.addGlobal("__heap_ptr", binaryen.i32, true, m.i32.const(64));

    if (exportAlloc) {
        // Bump allocator with automatic memory.grow
        // locals: 0=size, 1=ptr, 2=newPtr, 3=memBytes, 4=pagesNeeded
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

    m.addFunction(
        "__get_heap_ptr",
        binaryen.none,
        binaryen.i32,
        [],
        m.global.get("__heap_ptr", binaryen.i32),
    );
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

    m.addFunction(
        "echo",
        binaryen.createType([binaryen.i32]),
        binaryen.i32,
        [],
        m.local.get(0, binaryen.i32),
    );
    m.addFunctionExport("echo", "echo");

    m.addFunction(
        "strByteLen",
        binaryen.createType([binaryen.i32]),
        binaryen.i32,
        [],
        m.i32.load(0, 4, m.local.get(0, binaryen.i32)),
    );
    m.addFunctionExport("strByteLen", "strByteLen");

    m.addFunction(
        "echoBytes",
        binaryen.createType([binaryen.i32]),
        binaryen.i32,
        [],
        m.local.get(0, binaryen.i32),
    );
    m.addFunctionExport("echoBytes", "echoBytes");

    const bytes = m.emitBinary();
    m.dispose();
    return bytes;
}

const echoModuleAst: EdictModule = {
    kind: "module",
    id: "m-echo",
    name: "fast_echo",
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
        {
            kind: "fn",
            id: "f-bytes",
            name: "echoBytes",
            export: true,
            params: [{ kind: "param", id: "p-b", name: "b", type: { kind: "basic", name: "Bytes" } }],
            effects: ["pure"],
            returnType: { kind: "basic", name: "Bytes" },
            contracts: [],
            body: [{ kind: "ident", id: "e-b", name: "b" }],
        },
    ],
};

// =============================================================================
// 1. Round-Trip Parity Across Sizes & UTF-8 (Node Mode & Browser Mode)
// =============================================================================

describe("p16-3a: Fast ASCII & UTF-8 round-trip parity (Node & browser paths)", () => {
    const utf8Encoder = new TextEncoder();

    const testCases: Array<[string, string]> = [
        ["empty", ""],
        ["1B ASCII", "x"],
        ["3B ASCII", "abc"],
        ["4B ASCII", "abcd"],
        ["7B ASCII", "1234567"],
        ["8B ASCII", "12345678"],
        ["12B ASCII", "hello_world!"],
        ["15B ASCII", "0123456789abcde"],
        ["16B ASCII", "0123456789abcdef"],
        ["31B ASCII", "user_profile_validation_v2_ok!!"],
        ["32B ASCII", "0123456789abcdef0123456789abcdef"],
        ["33B ASCII", "0123456789abcdef0123456789abcdefX"],
        ["48B ASCII", "a".repeat(48)],
        ["64B ASCII", "b".repeat(64)],
        ["65B ASCII", "c".repeat(65)],
        ["128B ASCII", "d".repeat(128)],
        ["256B ASCII", "e".repeat(256)],
        ["257B ASCII", "f".repeat(257)],
        ["4KB ASCII", "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".repeat(64)],
        ["8192B ASCII", "0123456789abcdef".repeat(512)],
        ["8193B ASCII", "0123456789abcdef".repeat(512) + "Z"],
        ["16KB ASCII", "0123456789abcdef".repeat(1024)],
        ["NUL bytes", "a\x00b\x00c\x00"],
        ["ASCII 0x7F boundary", "abc\x7fdef"],
        ["non-ASCII 0x80 boundary", "abc\u0080def"],
        ["accented Latin", "café naïve résumé überstraße"],
        ["CJK", "日本語テスト漢字文字列検証"],
        ["4-byte emojis", "🎉🚀🌍🔥✨"],
        ["ZWJ emoji family", "👨‍👩‍👧‍👦"],
        ["surrogate pair musical G clef", "note: 𝄞 end"],
        ["non-ASCII at byte 0 (short)", "é" + "a".repeat(30)],
        ["non-ASCII in middle (short)", "a".repeat(15) + "🎉" + "b".repeat(15)],
        ["non-ASCII at last byte (31B)", "a".repeat(30) + "é"],
        ["non-ASCII at last byte (64B)", "a".repeat(63) + "é"],
        ["non-ASCII at byte 0 (64B)", "🎉" + "a".repeat(60)],
        ["non-ASCII at last byte (256B)", "a".repeat(255) + "🎉"],
        ["mixed 4KB UTF-8", "café 日本語 🎉 hello_world_12345 ".repeat(128)],
        ["mixed 16KB UTF-8", "café 日本語 🎉 ".repeat(1024)],
    ];

    for (const simulateBrowser of [false, true]) {
        const modeLabel = simulateBrowser ? "browser mode (Buffer=undefined)" : "Node mode (cached Buffer view)";

        it(`round-trips all ASCII & UTF-8 test cases with exact byte lengths in ${modeLabel}`, () => {
            const tsCode = generateTsBridge(echoModuleAst);
            const wasm = buildGrowableEchoWasm({ exportAlloc: true });
            const savedBuffer = (globalThis as Record<string, unknown>).Buffer;
            if (simulateBrowser) {
                (globalThis as Record<string, unknown>).Buffer = undefined;
            }
            try {
                const mod = loadTranspiledModule(tsCode, { simulateBrowser }) as {
                    loadBridgeSync: (w: Uint8Array) => {
                        echo: (s: string) => string;
                        strByteLen: (s: string) => number;
                    };
                };
                const bridge = mod.loadBridgeSync(wasm);

                for (const [label, input] of testCases) {
                    const expectedByteLen = utf8Encoder.encode(input).byteLength;
                    const actual = bridge.echo(input);
                    expect(actual, `${label} (${modeLabel})`).toBe(input);
                    expect(bridge.strByteLen(input), `${label} byteLen (${modeLabel})`).toBe(expectedByteLen);
                }
            } finally {
                if (simulateBrowser) {
                    (globalThis as Record<string, unknown>).Buffer = savedBuffer;
                }
            }
        });
    }

    it("reclaims unused bump-allocator tail bytes on encodeInto and non-ASCII rewind when autoResetHeap is false", () => {
        const tsCode = generateTsBridge(echoModuleAst);
        const wasm = buildGrowableEchoWasm({ exportAlloc: true });
        const instance = new WebAssembly.Instance(new WebAssembly.Module(wasm as unknown as BufferSource), {});
        const getHeapPtr = instance.exports.__get_heap_ptr as () => number;

        const mod = loadTranspiledModule(tsCode) as {
            createBridge: (inst: WebAssembly.Instance, opts?: { autoResetHeap?: boolean }) => {
                echo: (s: string) => string;
                resetHeap: () => void;
            };
        };
        const bridge = mod.createBridge(instance, { autoResetHeap: false });

        // 4 KB ASCII string: exact allocation should be ((4 + 4096 + 7) & ~7) = 4104 bytes, NOT 12296 bytes
        const startPtr = getHeapPtr();
        const s4k = "A".repeat(4096);
        expect(bridge.echo(s4k)).toBe(s4k);
        const after4k = getHeapPtr();
        expect(after4k - startPtr).toBe((4 + 4096 + 7) & ~7);

        // Short non-ASCII string (<= 32 chars): rewinds optimistic ASCII alloc so only exact UTF-8 size is consumed
        const shortUtf8 = "café 🎉";
        const shortUtf8Bytes = new TextEncoder().encode(shortUtf8).byteLength;
        expect(bridge.echo(shortUtf8)).toBe(shortUtf8);
        const afterUtf8 = getHeapPtr();
        expect(afterUtf8 - after4k).toBe((4 + shortUtf8Bytes + 7) & ~7);

        // Heap pointer remains 8-byte aligned
        expect(afterUtf8 % 8).toBe(0);
    });
});

// =============================================================================
// 2. Memory-Growth Safety (`WebAssembly.Memory.grow` Mid-Bridge)
// =============================================================================

describe("p16-3a: Memory-growth safety via __syncViews()", () => {
    for (const exportAlloc of [true, false]) {
        for (const simulateBrowser of [false, true]) {
            const label = `${exportAlloc ? "__alloc" : "fallback allocator"} / ${simulateBrowser ? "browser" : "Node"}`;

            it(`survives multiple WebAssembly.Memory.grow transitions without detached-buffer errors (${label})`, () => {
                const tsCode = generateTsBridge(echoModuleAst);
                const wasm = buildGrowableEchoWasm({ exportAlloc });
                const instance = new WebAssembly.Instance(new WebAssembly.Module(wasm as unknown as BufferSource), {});
                const memory = instance.exports.memory as WebAssembly.Memory;
                expect(memory.buffer.byteLength).toBe(65536);

                const savedBuffer = (globalThis as Record<string, unknown>).Buffer;
                if (simulateBrowser) {
                    (globalThis as Record<string, unknown>).Buffer = undefined;
                }
                try {
                    const mod = loadTranspiledModule(tsCode, { simulateBrowser }) as {
                        createBridge: (inst: WebAssembly.Instance, opts?: { autoResetHeap?: boolean }) => {
                            echo: (s: string) => string;
                            echoBytes: (b: Uint8Array) => Uint8Array;
                            resetHeap: () => void;
                        };
                    };
                    const bridge = mod.createBridge(instance, { autoResetHeap: false });

                    // Repeatedly allocate 4 KB strings + 4 KB byte chunks across > 256 KB
                    // to force multiple memory.grow() transitions (1 -> 2 -> 3 -> 4+ pages)
                    const initialBuf = memory.buffer;
                    for (let i = 0; i < 40; i++) {
                        const tag = `chunk_${String(i).padStart(3, "0")}_`;
                        const asciiPayload = tag + "X".repeat(4096 - tag.length);
                        expect(bridge.echo(asciiPayload)).toBe(asciiPayload);

                        const utf8Payload = `${tag}café_日本語_🎉_${"z".repeat(250)}`;
                        expect(bridge.echo(utf8Payload)).toBe(utf8Payload);

                        const rawBytes = new Uint8Array(2048);
                        rawBytes[0] = i & 0xff;
                        rawBytes[1024] = 0xff;
                        rawBytes[2047] = (i * 7) & 0xff;
                        const echoedBytes = bridge.echoBytes(rawBytes);
                        expect(echoedBytes).toEqual(rawBytes);
                    }

                    expect(memory.buffer).not.toBe(initialBuf);
                    expect(memory.buffer.byteLength).toBeGreaterThanOrEqual(262144);
                } finally {
                    if (simulateBrowser) {
                        (globalThis as Record<string, unknown>).Buffer = savedBuffer;
                    }
                }
            });
        }
    }

    it("refreshes views safely across memory.grow in host-importing bridges (__createBridgeRuntime)", async () => {
        const hostAst = {
            kind: "module",
            name: "host_grow_test",
            imports: [
                {
                    kind: "import",
                    module: "store",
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
                    name: "runTransform",
                    export: true,
                    params: [{ kind: "param", name: "s", type: { kind: "basic", name: "String" } }],
                    effects: ["io"],
                    returnType: { kind: "basic", name: "String" },
                    contracts: [],
                    body: [
                        {
                            kind: "call",
                            fn: { kind: "ident", name: "transform" },
                            args: [{ kind: "ident", name: "s" }],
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

        const mod = loadTranspiledModule(tsCode) as {
            loadBridgeSync: (
                w: Uint8Array,
                h: { store: { transform: (s: string) => string } },
                opts?: { autoResetHeap?: boolean },
            ) => { runTransform: (s: string) => string };
        };

        const bridge = mod.loadBridgeSync(
            wasm,
            {
                store: {
                    transform(s: string): string {
                        return `[ok:${s.length}]${s}`;
                    },
                },
            },
            { autoResetHeap: false },
        );

        // Push > 200 KB through both bridge writeString and host readString/writeString
        // without resetting the heap so memory.grow triggers mid-call
        for (let i = 0; i < 30; i++) {
            const input = `item-${i}-` + "K".repeat(4000) + (i % 2 === 0 ? "" : "🎉");
            const result = bridge.runTransform(input);
            expect(result).toBe(`[ok:${input.length}]${input}`);
        }
    });
});

// =============================================================================
// 3. Strict TypeScript & Oxlint Hygiene Across All Module Shapes
// =============================================================================

describe("p16-3a: Strict tsc (--noUnusedLocals --noUnusedParameters --noUncheckedIndexedAccess) & zero-alloc hygiene", () => {
    it("emits zero unused locals/functions for scalar-only, string-read-only, string-write-only, bytes-only, record-of-scalars, empty-record, compound, and host-importing modules", () => {
        const scalarOnly: EdictModule = {
            kind: "module",
            id: "m-scalar",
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
            id: "m-str-r",
            name: "string_read_only",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    id: "f1",
                    name: "greeting",
                    export: true,
                    params: [],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "String" },
                    contracts: [],
                    body: [{ kind: "literal", id: "e1", value: "hi" }],
                },
            ],
        };

        const stringWriteOnly: EdictModule = {
            kind: "module",
            id: "m-str-w",
            name: "string_write_only",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    id: "f1",
                    name: "isValid",
                    export: true,
                    params: [{ kind: "param", id: "p1", name: "s", type: { kind: "basic", name: "String" } }],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Bool" },
                    contracts: [],
                    body: [{ kind: "literal", id: "e1", value: true }],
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
                    name: "copy",
                    export: true,
                    params: [{ kind: "param", id: "p1", name: "b", type: { kind: "basic", name: "Bytes" } }],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Bytes" },
                    contracts: [],
                    body: [{ kind: "ident", id: "e1", name: "b" }],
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
                        { kind: "field", id: "rf1", name: "x", type: { kind: "basic", name: "Float" } },
                        { kind: "field", id: "rf2", name: "y", type: { kind: "basic", name: "Int" } },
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

        const emptyRecordOnly: EdictModule = {
            kind: "module",
            id: "m-empty-rec",
            name: "empty_record",
            imports: [],
            definitions: [
                {
                    kind: "record",
                    id: "r1",
                    name: "Unit",
                    fields: [],
                },
                {
                    kind: "fn",
                    id: "f1",
                    name: "idUnit",
                    export: true,
                    params: [{ kind: "param", id: "p1", name: "u", type: { kind: "named", name: "Unit" } }],
                    effects: ["pure"],
                    returnType: { kind: "named", name: "Unit" },
                    contracts: [],
                    body: [{ kind: "ident", id: "e1", name: "u" }],
                },
            ],
        };

        const compoundOnly: EdictModule = {
            kind: "module",
            id: "m-comp",
            name: "compound_only",
            imports: [],
            definitions: [
                {
                    kind: "record",
                    id: "r1",
                    name: "Bag",
                    fields: [
                        { kind: "field", id: "rf1", name: "nums", type: { kind: "array", element: { kind: "basic", name: "Int" } } },
                    ],
                },
                {
                    kind: "fn",
                    id: "f1",
                    name: "wrap",
                    export: true,
                    params: [{ kind: "param", id: "p1", name: "xs", type: { kind: "array", element: { kind: "basic", name: "Int" } } }],
                    effects: ["pure"],
                    returnType: {
                        kind: "result",
                        ok: { kind: "option", inner: { kind: "named", name: "Bag" } },
                        err: { kind: "basic", name: "Int" },
                    },
                    contracts: [],
                    body: [{ kind: "ident", id: "e1", name: "xs" }],
                },
            ],
        };

        const hostModule: EdictModule = {
            kind: "module",
            id: "m-host",
            name: "host_full",
            imports: [
                {
                    kind: "import",
                    module: "env",
                    names: ["fetchData"],
                    types: {
                        fetchData: {
                            kind: "fn_type",
                            params: [{ kind: "basic", name: "String" }],
                            effects: ["io"],
                            returnType: {
                                kind: "result",
                                ok: { kind: "basic", name: "Bytes" },
                                err: { kind: "basic", name: "String" },
                            },
                        },
                    },
                },
            ],
            definitions: [
                {
                    kind: "fn",
                    id: "f1",
                    name: "load",
                    export: true,
                    params: [{ kind: "param", id: "p1", name: "key", type: { kind: "basic", name: "String" } }],
                    effects: ["io"],
                    returnType: { kind: "basic", name: "String" },
                    contracts: [],
                    body: [{ kind: "ident", id: "e1", name: "key" }],
                },
            ],
        };

        // Scalar-only must not emit __syncViews, __cachedDV, __cachedU8, or __getDV
        const scalarTs = generateTsBridge(scalarOnly);
        assertOxlintAndZeroDepClean(scalarTs);
        expect(scalarTs).not.toContain("__syncViews");
        expect(scalarTs).not.toContain("__cachedDV");
        expect(scalarTs).not.toContain("__cachedU8");
        expect(scalarTs).not.toContain("__getDV");
        assertStrictTypeChecks(scalarTs);

        // Record-of-scalars must emit __syncViews & __cachedDV, but NOT __cachedU8 or __getDV
        const recTs = generateTsBridge(recordOfScalars);
        assertOxlintAndZeroDepClean(recTs);
        expect(recTs).toContain("function __syncViews");
        expect(recTs).not.toContain("__cachedU8");
        expect(recTs).not.toContain("__getDV");
        assertStrictTypeChecks(recTs);

        // String-read-only, string-write-only, bytes-only, empty-record, compound, and host (sync & async)
        for (const [modAst, opts] of [
            [stringReadOnly, undefined],
            [stringWriteOnly, undefined],
            [bytesOnly, undefined],
            [emptyRecordOnly, undefined],
            [compoundOnly, undefined],
            [hostModule, { asyncHostImports: false }],
            [hostModule, { asyncHostImports: true }],
        ] as const) {
            const ts = generateTsBridge(modAst, opts);
            assertOxlintAndZeroDepClean(ts);
            assertStrictTypeChecks(ts);
        }
    });
});

// =============================================================================
// 4. Marshaling Throughput Microbenchmark (31 B, 256 B, 4 KB ASCII)
// =============================================================================

describe("p16-3a: String marshaling throughput microbenchmark", () => {
    it("marshals 31 B, 256 B, and 4 KB ASCII strings with sub-100us latency and zero detached buffers", () => {
        const tsCode = generateTsBridge(echoModuleAst);
        const wasm = buildGrowableEchoWasm({ exportAlloc: true });
        const mod = loadTranspiledModule(tsCode) as {
            loadBridgeSync: (w: Uint8Array) => {
                echo: (s: string) => string;
                strByteLen: (s: string) => number;
            };
        };
        const bridge = mod.loadBridgeSync(wasm);

        const s31 = "user_profile_validation_v2_ok!!";
        const s256 = "b".repeat(256);
        const s4k = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".repeat(64);

        const measureUs = (fn: () => unknown, iters: number): number => {
            for (let i = 0; i < 2000; i++) fn();
            const batchIters = Math.max(1000, Math.floor(iters / 5));
            const bestMs = measureBestCpuMs(() => {
                for (let i = 0; i < batchIters; i++) fn();
            }, 5);
            return (bestMs * 1000) / batchIters;
        };

        const echo31Us = measureUs(() => bridge.echo(s31), 20_000);
        const echo256Us = measureUs(() => bridge.echo(s256), 20_000);
        const echo4kUs = measureUs(() => bridge.echo(s4k), 10_000);
        const write31Us = measureUs(() => bridge.strByteLen(s31), 20_000);
        const write256Us = measureUs(() => bridge.strByteLen(s256), 20_000);
        const write4kUs = measureUs(() => bridge.strByteLen(s4k), 10_000);

        // Sanity verify values after hot benchmark
        expect(bridge.echo(s31)).toBe(s31);
        expect(bridge.echo(s256)).toBe(s256);
        expect(bridge.echo(s4k)).toBe(s4k);

        // Generous CI-safe latency ceilings (actual on Apple Silicon / Node 26: ~0.05-0.30 us)
        expect(echo31Us).toBeLessThan(100);
        expect(echo256Us).toBeLessThan(100);
        expect(echo4kUs).toBeLessThan(100);
        expect(write31Us).toBeLessThan(100);
        expect(write256Us).toBeLessThan(100);
        expect(write4kUs).toBeLessThan(100);
    });
});

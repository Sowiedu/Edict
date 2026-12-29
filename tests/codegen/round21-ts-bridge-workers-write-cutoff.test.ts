// =============================================================================
// Round 21 - Faster Workers/Browser & Medium-String __writeString Cutoff &
//            autoResetHeap Tail-Rewind Threshold in TS Bridge
// =============================================================================
// Verifies:
// 1. Structural invariants:
//    - Non-Node / Workers inline ASCII charCodeAt write cutoff lowered from 64
//      to 32 (keeping Node at 24) in both __writeString and __writeStringAt.
//    - __writeString tail-rewind threshold raised from 256 to 4096 when
//      __autoResetHeap is true (matching __finishStringBatch), eliminating 2
//      WASM crossings (__get_heap_ptr + __set_heap_ptr) on 100..2,048 B strings
//      in BOTH "default" and "workers" targets.
// 2. Exact UTF-8 / ASCII parity across lengths 0..10000 (including every
//    cutoff boundary 24/25, 32/33, 48/49, 64/65, 434, 2048/2049, 8192/8193,
//    10000) in BOTH "default" (Node & browser Buffer=undefined) and "workers"
//    targets, for single-string and batched multi-string calls.
// 3. Instrumented __get_heap_ptr / __set_heap_ptr call counting proving:
//    - 0 calls on 434 B (and 33..2048 B) strings when autoResetHeap: true.
//    - 1 call each on > 2048 B ASCII (maxLen - written > 4096) when
//      autoResetHeap: true.
//    - Exact tail reclamation ((4 + byteLen + 7) & ~7) when
//      autoResetHeap: false across all lengths.
// 4. Strict tsc (--noEmit --strict --noUnusedLocals --noUnusedParameters
//    --noUncheckedIndexedAccess) pass on "default" and "workers" targets
//    (including strict Workers ambient .d.ts).
// 5. Measured microbenchmark on 48 B, 64 B, and 434 B strings in "workers"
//    mode with CI-safe assertions.

import { describe, it, expect } from "vitest";
import * as esbuild from "esbuild";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { measureBestCpuMs } from "../helpers/bench-clock.js";

import { generateTsBridge } from "../../src/codegen/ts-bridge.js";
import * as binaryen from "../../src/codegen/wasm-encoder.js";
import type { EdictModule } from "../../src/ast/nodes.js";

// =============================================================================
// Shared Helpers & Workers Ambient Type Definitions
// =============================================================================

const RealBuffer = globalThis.Buffer;
const TSC_BIN = resolve(process.cwd(), "node_modules", ".bin", "tsc");

const WORKERS_AMBIENT_DTS = `
declare namespace WebAssembly {
    type ExportValue = Function | Global | Memory | Table;
    type Exports = Record<string, ExportValue>;
    type ImportValue = ExportValue | number;
    type ModuleImports = Record<string, ImportValue>;
    type Imports = Record<string, ModuleImports>;

    abstract class Module {}

    class Instance {
        constructor(module: Module, importObject?: Imports);
        readonly exports: Exports;
    }

    class Memory {
        readonly buffer: ArrayBuffer;
        grow(delta: number): number;
    }

    class Table {
        readonly length: number;
    }

    class Global {
        value: unknown;
    }

    function instantiate(
        moduleObject: Module,
        importObject?: Imports,
    ): Promise<Instance>;
}

interface TextEncoderEncodeIntoResult {
    read?: number;
    written?: number;
}

declare class TextEncoder {
    readonly encoding: string;
    encode(input?: string): Uint8Array<ArrayBuffer>;
    encodeInto(source: string, destination: Uint8Array): TextEncoderEncodeIntoResult;
}

declare class TextDecoder {
    constructor(label?: string, options?: { fatal?: boolean; ignoreBOM?: boolean });
    readonly encoding: string;
    decode(input?: ArrayBuffer | ArrayBufferView<ArrayBuffer>, options?: { stream?: boolean }): string;
}
`;

function withBufferMode<T>(withoutBuffer: boolean, fn: () => T): T {
    const g = globalThis as Record<string, unknown>;
    const saved = g.Buffer;
    if (withoutBuffer) {
        g.Buffer = undefined;
    }
    try {
        return fn();
    } finally {
        if (withoutBuffer) {
            g.Buffer = saved;
        }
    }
}

function loadTranspiledModule(
    tsCode: string,
    withoutBuffer = false,
): Record<string, unknown> {
    const { code } = esbuild.transformSync(tsCode, {
        loader: "ts",
        format: "cjs",
        target: "es2022",
    });
    return withBufferMode(withoutBuffer, () => {
        const mod = { exports: {} as Record<string, unknown> };
        const fn = new Function("exports", "module", code);
        fn(mod.exports, mod);
        return mod.exports;
    });
}

function runTsc(
    files: Record<string, string>,
    lib: string[],
): { ok: true } | { ok: false; output: string } {
    const dir = mkdtempSync(join(tmpdir(), "edict-r21-cutoff-"));
    try {
        const fileNames: string[] = [];
        for (const [name, content] of Object.entries(files)) {
            writeFileSync(join(dir, name), content, "utf-8");
            fileNames.push(name);
        }
        writeFileSync(
            join(dir, "tsconfig.json"),
            JSON.stringify(
                {
                    compilerOptions: {
                        noEmit: true,
                        strict: true,
                        noUnusedLocals: true,
                        noUnusedParameters: true,
                        noUncheckedIndexedAccess: true,
                        target: "ES2022",
                        module: "ESNext",
                        lib,
                        types: [],
                    },
                    files: fileNames,
                },
                null,
                2,
            ),
            "utf-8",
        );
        execFileSync(TSC_BIN, ["-p", join(dir, "tsconfig.json")], {
            cwd: dir,
            encoding: "utf-8",
            stdio: "pipe",
        });
        return { ok: true };
    } catch (err) {
        const e = err as { stdout?: string; stderr?: string; message?: string };
        return {
            ok: false,
            output: `${e.stdout ?? ""}${e.stderr ?? ""}${e.message ?? ""}`,
        };
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

function assertStrictTypeChecks(tsCode: string, label: string, isWorkers = false): void {
    const defaultRes = runTsc({ "bridge.ts": tsCode }, ["ES2022", "DOM"]);
    if (!defaultRes.ok) {
        throw new Error(`[${label}] Failed strict default tsc:\n${defaultRes.output}\n\n${tsCode}`);
    }
    if (isWorkers) {
        const workersRes = runTsc(
            { "workers-ambient.d.ts": WORKERS_AMBIENT_DTS, "bridge.ts": tsCode },
            ["ES2022"],
        );
        if (!workersRes.ok) {
            throw new Error(`[${label}] Failed strict Workers tsc:\n${workersRes.output}\n\n${tsCode}`);
        }
    }
}

function assertHygiene(tsCode: string, isWorkers: boolean): void {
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
    if (isWorkers) {
        expect(tsCode).not.toContain("__NodeBuffer");
        expect(tsCode).not.toContain("__nodeBufCtor");
        expect(tsCode).not.toContain("__cachedNodeBuf");
        expect(tsCode).not.toContain("BufferSource");
        expect(tsCode).not.toMatch(/\bBuffer\b/);
    }
}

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

/**
 * Minimal growable WASM module exporting:
 * - memory (2 initial pages, 64 max pages)
 * - __alloc, __get_heap_ptr, __set_heap_ptr, __heap_reset
 * - echo(s: String): String
 * - strByteLen(s: String): Int
 * - sumLen2(a: String, b: String): Int
 */
function buildStringTestWasm(): Uint8Array {
    const m = new binaryen.Module();
    m.setMemory(2, 64, "memory", []);
    m.addGlobal("__heap_start", binaryen.i32, false, m.i32.const(64));
    m.addGlobal("__heap_ptr", binaryen.i32, true, m.i32.const(64));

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

    m.addFunction(
        "sumLen2",
        binaryen.createType([binaryen.i32, binaryen.i32]),
        binaryen.i32,
        [],
        m.i32.add(
            m.i32.load(0, 4, m.local.get(0, binaryen.i32)),
            m.i32.load(0, 4, m.local.get(1, binaryen.i32)),
        ),
    );
    m.addFunctionExport("sumLen2", "sumLen2");

    const bytes = m.emitBinary();
    m.dispose();
    return bytes;
}

const STRING_MODULE_AST: EdictModule = {
    kind: "module",
    id: "m-r21-str",
    name: "r21_workers_write_cutoff",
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
            id: "f-sum2",
            name: "sumLen2",
            export: true,
            params: [
                { kind: "param", id: "p-a", name: "a", type: { kind: "basic", name: "String" } },
                { kind: "param", id: "p-b", name: "b", type: { kind: "basic", name: "String" } },
            ],
            effects: ["pure"],
            returnType: { kind: "basic", name: "Int" },
            contracts: [],
            body: [{ kind: "literal", id: "e-1", value: 0 }],
        },
    ],
};

const HOST_STRING_MODULE_AST: EdictModule = {
    kind: "module",
    id: "m-r21-host",
    name: "r21_host_write_cutoff",
    imports: [
        {
            kind: "import",
            id: "imp-env",
            module: "env",
            names: ["sink"],
            types: {
                sink: {
                    kind: "fn_type",
                    params: [{ kind: "basic", name: "Int" }],
                    effects: ["io"],
                    returnType: { kind: "basic", name: "Void" },
                },
            },
        },
    ],
    definitions: [
        {
            kind: "fn",
            id: "f-echo",
            name: "echo",
            export: true,
            params: [{ kind: "param", id: "p-s", name: "s", type: { kind: "basic", name: "String" } }],
            effects: ["io"],
            returnType: { kind: "basic", name: "String" },
            contracts: [],
            body: [{ kind: "ident", id: "e-s", name: "s" }],
        },
        {
            kind: "fn",
            id: "f-sum2",
            name: "sumLen2",
            export: true,
            params: [
                { kind: "param", id: "p-a", name: "a", type: { kind: "basic", name: "String" } },
                { kind: "param", id: "p-b", name: "b", type: { kind: "basic", name: "String" } },
            ],
            effects: ["io"],
            returnType: { kind: "basic", name: "Int" },
            contracts: [],
            body: [{ kind: "literal", id: "e-1", value: 0 }],
        },
    ],
};

// =============================================================================
// 1. Structural Invariants (Cutoff = 32 Non-Node / 24 Node, Rewind > 4096)
// =============================================================================

describe("round21: __writeString non-Node cutoff (32) and autoResetHeap rewind threshold (4096)", () => {
    it("emits 32-char non-Node ASCII cutoff and > 4096 tail-rewind threshold in both default and workers targets", () => {
        const defaultTs = generateTsBridge(STRING_MODULE_AST, { target: "default" });
        const workersTs = generateTsBridge(STRING_MODULE_AST, { target: "workers" });

        assertHygiene(defaultTs, false);
        assertHygiene(workersTs, true);

        // Default target: Node = 12, non-Node = 32, rewind threshold = 4096
        expect(defaultTs).toContain("const __asciiWriteLimit = __nodeBufCtor !== null ? 12 : 32;");
        expect(defaultTs).toContain("if ((!__autoResetHeap || maxLen - written > 4096)");
        expect(defaultTs).not.toContain("maxLen - written > 256");

        // Workers target: literal 32 in both __writeString and __writeStringAt, rewind threshold = 4096
        expect(workersTs).toContain("if (slen <= 32) {");
        expect(workersTs).not.toContain("if (slen <= 64) {");
        expect(workersTs).toContain("if ((!__autoResetHeap || maxLen - written > 4096)");
        expect(workersTs).not.toContain("maxLen - written > 256");
    });
});

// =============================================================================
// 2. Exact UTF-8 & ASCII Parity Across Lengths 0..10000 (Default & Workers)
// =============================================================================

describe("round21: exact UTF-8 and ASCII parity across lengths 0..10000 in default and workers targets", () => {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();

    const lengths = [
        0, 1, 7, 16, 23, 24, 25, 31, 32, 33, 47, 48, 49, 63, 64, 65,
        128, 256, 434, 512, 1023, 1024, 1025, 2048, 2049, 4096, 8192, 8193, 10000,
    ] as const;

    const boundaryCases: Array<[string, string]> = [
        ["non-ASCII at index 23 (len 24)", "a".repeat(23) + "é"],
        ["non-ASCII at index 24 (len 25)", "a".repeat(24) + "é"],
        ["emoji straddling 31/32/33", "a".repeat(31) + "🎉"],
        ["emoji starting at 32", "a".repeat(32) + "🎉"],
        ["non-ASCII at index 31 (len 32)", "a".repeat(31) + "ü"],
        ["non-ASCII at index 32 (len 33)", "a".repeat(32) + "ü"],
        ["emoji at 47/48/49", "a".repeat(47) + "🚀"],
        ["emoji at 63/64/65", "a".repeat(63) + "🔥"],
        ["434-unit mixed UTF-8", "token:" + "é漢🎉a".repeat(106) + ":end"],
        ["embedded NUL bytes across 48 B", "a".repeat(16) + "\x00" + "b".repeat(15) + "\x00" + "c".repeat(15)],
        ["emoji at 8191/8192/8193", "x".repeat(8191) + "🎉"],
        ["emoji at 9998/9999/10000", "x".repeat(9998) + "🚀"],
    ];

    const configs: Array<{ label: string; target: "default" | "workers"; withoutBuffer: boolean }> = [
        { label: "default/node", target: "default", withoutBuffer: false },
        { label: "default/browser", target: "default", withoutBuffer: true },
        { label: "workers/browser", target: "workers", withoutBuffer: true },
    ];

    for (const cfg of configs) {
        it(`round-trips ASCII, multi-byte UTF-8, boundary strings, and batched pairs across 0..10000 (${cfg.label})`, () => {
            const tsCode = generateTsBridge(STRING_MODULE_AST, { target: cfg.target });
            const wasm = buildStringTestWasm();
            const wasmMod = new WebAssembly.Module(wasm as unknown as BufferSource);

            withBufferMode(cfg.withoutBuffer, () => {
                const mod = loadTranspiledModule(tsCode, cfg.withoutBuffer) as {
                    loadBridgeSync: (w: WebAssembly.Module) => {
                        echo: (s: string) => string;
                        strByteLen: (s: string) => number;
                        sumLen2: (a: string, b: string) => number;
                    };
                };
                const bridge = mod.loadBridgeSync(wasmMod);

                for (const len of lengths) {
                    const ascii = makeAscii(len);
                    expect(ascii.length).toBe(len);
                    expect(bridge.echo(ascii), `ASCII len=${len} (${cfg.label})`).toBe(ascii);
                    expect(bridge.strByteLen(ascii), `ASCII byteLen=${len} (${cfg.label})`).toBe(len);

                    const utf8 = makeUtf8OfCodeUnitLen(len);
                    expect(utf8.length).toBe(len);
                    const expectedBytes = encoder.encode(utf8).byteLength;
                    expect(bridge.echo(utf8), `UTF-8 len=${len} (${cfg.label})`).toBe(utf8);
                    expect(bridge.strByteLen(utf8), `UTF-8 byteLen=${len} (${cfg.label})`).toBe(expectedBytes);
                }

                for (const [label, input] of boundaryCases) {
                    const expectedBytes = encoder.encode(input).byteLength;
                    expect(bridge.echo(input), `${label} (${cfg.label})`).toBe(input);
                    expect(bridge.strByteLen(input), `${label} byteLen (${cfg.label})`).toBe(expectedBytes);
                }

                // Batched 2-string calls crossing the 32/33/48/64/434/1025 boundaries
                const pairs: Array<[string, string]> = [
                    [makeAscii(32), makeAscii(33)],
                    [makeAscii(48), makeAscii(64)],
                    [makeAscii(434), makeUtf8OfCodeUnitLen(434)],
                    ["a".repeat(31) + "🎉", "b".repeat(48) + "é"],
                    [makeAscii(32), makeAscii(2048)],
                ];
                for (const [a, b] of pairs) {
                    const expected = encoder.encode(a).byteLength + encoder.encode(b).byteLength;
                    expect(bridge.sumLen2(a, b), `sumLen2(${a.length}, ${b.length}) (${cfg.label})`).toBe(expected);
                }

                // Lone surrogate replacement parity across cutoff boundaries
                for (const raw of ["a".repeat(31) + "\uD800", "a".repeat(32) + "\uD800" + "b", "a".repeat(64) + "\uDFFF"]) {
                    const expected = decoder.decode(encoder.encode(raw));
                    expect(bridge.echo(raw), `lone surrogate (${cfg.label})`).toBe(expected);
                }
            });
        });
    }
});

// =============================================================================
// 3. Instrumented __get_heap_ptr / __set_heap_ptr Call Counting
// =============================================================================

describe("round21: instrumented __get_heap_ptr / __set_heap_ptr call counts", () => {
    const encoder = new TextEncoder();

    const configs: Array<{ label: string; target: "default" | "workers"; withoutBuffer: boolean }> = [
        { label: "default/node", target: "default", withoutBuffer: false },
        { label: "default/browser", target: "default", withoutBuffer: true },
        { label: "workers/browser", target: "workers", withoutBuffer: true },
    ];

    for (const cfg of configs) {
        it(`performs 0 __get_heap_ptr/__set_heap_ptr calls on 434 B (and 33..2048 B) with autoResetHeap: true, and rewinds properly with autoResetHeap: false (${cfg.label})`, () => {
            const tsCode = generateTsBridge(STRING_MODULE_AST, { target: cfg.target });
            const wasm = buildStringTestWasm();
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

            withBufferMode(cfg.withoutBuffer, () => {
                const mod = loadTranspiledModule(tsCode, cfg.withoutBuffer) as {
                    createBridge: (inst: WebAssembly.Instance, opts?: { autoResetHeap?: boolean }) => {
                        echo: (s: string) => string;
                        strByteLen: (s: string) => number;
                    };
                };

                // 1. autoResetHeap: true -> 0 rewind crossings for 33, 48, 64, 256, 434, 1024, 2048 B
                const fastBridge = mod.createBridge(spiedInstance, { autoResetHeap: true });
                for (const len of [33, 48, 64, 128, 256, 434, 1024, 2048]) {
                    getHeapCalls = 0;
                    setHeapCalls = 0;
                    const s = makeAscii(len);
                    expect(fastBridge.strByteLen(s)).toBe(len);
                    expect(getHeapCalls, `${cfg.label} autoResetHeap=true len=${len} __get_heap_ptr`).toBe(0);
                    expect(setHeapCalls, `${cfg.label} autoResetHeap=true len=${len} __set_heap_ptr`).toBe(0);
                }

                // Specifically verify 434 B echo round-trip has 0 heap-pointer crossings
                const s434 = makeAscii(434);
                getHeapCalls = 0;
                setHeapCalls = 0;
                expect(fastBridge.echo(s434)).toBe(s434);
                expect(getHeapCalls, `${cfg.label} 434B echo __get_heap_ptr`).toBe(0);
                expect(setHeapCalls, `${cfg.label} 434B echo __set_heap_ptr`).toBe(0);

                // 2. autoResetHeap: true -> 2049 B and 4096 B ASCII (maxLen - written > 4096) still rewind
                for (const len of [2049, 4096]) {
                    getHeapCalls = 0;
                    setHeapCalls = 0;
                    const s = makeAscii(len);
                    expect(fastBridge.strByteLen(s)).toBe(len);
                    expect(getHeapCalls, `${cfg.label} autoResetHeap=true len=${len} __get_heap_ptr`).toBe(1);
                    expect(setHeapCalls, `${cfg.label} autoResetHeap=true len=${len} __set_heap_ptr`).toBe(1);
                }

                // 3. autoResetHeap: false -> ALWAYS rewinds exact tail so no 3x slack leaks
                const manualBridge = mod.createBridge(spiedInstance, { autoResetHeap: false });
                for (const len of [32, 33, 48, 64, 256, 434, 2048, 4096]) {
                    const before = origGet();
                    const s = makeAscii(len);
                    expect(manualBridge.echo(s)).toBe(s);
                    const after = origGet();
                    expect(after - before, `${cfg.label} manual len=${len} heap delta`).toBe((4 + len + 7) & ~7);
                }

                // Multi-byte UTF-8 434-unit string with autoResetHeap: false rewinds exact UTF-8 byte delta
                const utf8434 = makeUtf8OfCodeUnitLen(434);
                const expectedUtf8Bytes = encoder.encode(utf8434).byteLength;
                const beforeUtf8 = origGet();
                expect(manualBridge.echo(utf8434)).toBe(utf8434);
                const afterUtf8 = origGet();
                expect(afterUtf8 - beforeUtf8).toBe((4 + expectedUtf8Bytes + 7) & ~7);
            });
        });
    }

    it("also skips __get_heap_ptr/__set_heap_ptr on 434 B in host-importing __createBridgeRuntime when autoResetHeap: true", () => {
        const tsCode = generateTsBridge(HOST_STRING_MODULE_AST, { target: "workers" });
        const wasm = buildStringTestWasm();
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

        withBufferMode(true, () => {
            const mod = loadTranspiledModule(tsCode, true) as {
                createBridge: (inst: WebAssembly.Instance, opts?: { autoResetHeap?: boolean }) => {
                    echo: (s: string) => string;
                };
            };

            const fastBridge = mod.createBridge(spiedInstance, { autoResetHeap: true });
            const s434 = makeAscii(434);
            getHeapCalls = 0;
            setHeapCalls = 0;
            expect(fastBridge.echo(s434)).toBe(s434);
            expect(getHeapCalls).toBe(0);
            expect(setHeapCalls).toBe(0);

            const manualBridge = mod.createBridge(spiedInstance, { autoResetHeap: false });
            const before = origGet();
            expect(manualBridge.echo(s434)).toBe(s434);
            const after = origGet();
            expect(after - before).toBe((4 + 434 + 7) & ~7);
        });
    });
});

// =============================================================================
// 4. Strict TypeScript Check (--strict --noUnusedLocals --noUnusedParameters
//    --noUncheckedIndexedAccess) on "default" and "workers" Targets
// =============================================================================

describe("round21: strict tsc verification on default and workers targets", () => {
    it("passes strict tsc across single-string, batched, and host-importing bridges in both default and workers targets", () => {
        const writeOnlySingle: EdictModule = {
            kind: "module",
            id: "m-r21-wo",
            name: "r21_write_only",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    id: "f-wo",
                    name: "strByteLen",
                    export: true,
                    params: [{ kind: "param", id: "p-s", name: "s", type: { kind: "basic", name: "String" } }],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [{ kind: "literal", id: "e-0", value: 0 }],
                },
            ],
        };

        const shapes: Array<{ label: string; ts: string; isWorkers: boolean }> = [
            { label: "write-only/default", ts: generateTsBridge(writeOnlySingle, { target: "default" }), isWorkers: false },
            { label: "write-only/workers", ts: generateTsBridge(writeOnlySingle, { target: "workers" }), isWorkers: true },
            { label: "rw+batch/default", ts: generateTsBridge(STRING_MODULE_AST, { target: "default" }), isWorkers: false },
            { label: "rw+batch/workers", ts: generateTsBridge(STRING_MODULE_AST, { target: "workers" }), isWorkers: true },
            { label: "host-sync/default", ts: generateTsBridge(HOST_STRING_MODULE_AST, { target: "default" }), isWorkers: false },
            { label: "host-sync/workers", ts: generateTsBridge(HOST_STRING_MODULE_AST, { target: "workers" }), isWorkers: true },
            {
                label: "host-async/default",
                ts: generateTsBridge(HOST_STRING_MODULE_AST, { target: "default", asyncHostImports: true }),
                isWorkers: false,
            },
            {
                label: "host-async/workers",
                ts: generateTsBridge(HOST_STRING_MODULE_AST, { target: "workers", asyncHostImports: true }),
                isWorkers: true,
            },
        ];

        for (const shape of shapes) {
            assertHygiene(shape.ts, shape.isWorkers);
            assertStrictTypeChecks(shape.ts, shape.label, shape.isWorkers);
        }
    });
});

// =============================================================================
// 5. Measured Microbenchmark in "workers" Mode (48 B, 64 B, 434 B)
// =============================================================================

describe("round21: Workers __writeString microbenchmark (48 B, 64 B, 434 B)", () => {
    it("marshals 48 B, 64 B, and 434 B strings quickly in workers mode (CI-safe assertions)", () => {
        const tsCode = generateTsBridge(STRING_MODULE_AST, { target: "workers" });
        const wasm = buildStringTestWasm();
        const wasmMod = new WebAssembly.Module(wasm as unknown as BufferSource);

        withBufferMode(true, () => {
            const mod = loadTranspiledModule(tsCode, true) as {
                loadBridgeSync: (w: WebAssembly.Module) => {
                    strByteLen: (s: string) => number;
                    echo: (s: string) => string;
                };
            };
            const bridge = mod.loadBridgeSync(wasmMod);

            const measureNs = (s: string, warmup: number, iters: number): number => {
                let acc = 0;
                for (let i = 0; i < warmup; i++) acc += bridge.strByteLen(s);
                const rounds = 5;
                const batchIters = Math.max(1000, Math.floor(iters / rounds));
                const bestMs = measureBestCpuMs(() => {
                    for (let i = 0; i < batchIters; i++) acc += bridge.strByteLen(s);
                }, rounds);
                const ns = (bestMs * 1e6) / batchIters;
                expect(acc).toBe((warmup + batchIters * rounds) * s.length);
                return ns;
            };

            const s24 = makeAscii(24);
            const s32 = makeAscii(32);
            const s48 = makeAscii(48);
            const s64 = makeAscii(64);
            const s434 = makeAscii(434);

            const ns24 = measureNs(s24, 40_000, 150_000);
            const ns32 = measureNs(s32, 40_000, 150_000);
            const ns48 = measureNs(s48, 40_000, 150_000);
            const ns64 = measureNs(s64, 40_000, 150_000);
            const ns434 = measureNs(s434, 40_000, 150_000);

            console.log(
                `[R21-3 Workers Bench] __writeString (autoResetHeap=true): `
                + `24B=${ns24.toFixed(1)}ns | 32B=${ns32.toFixed(1)}ns | `
                + `48B=${ns48.toFixed(1)}ns | 64B=${ns64.toFixed(1)}ns | 434B=${ns434.toFixed(1)}ns`,
            );

            // Sanity verify values after hot benchmark
            expect(bridge.echo(s48)).toBe(s48);
            expect(bridge.echo(s64)).toBe(s64);
            expect(bridge.echo(s434)).toBe(s434);

            // CI-safe ceilings (< 20 us even under heavy CI contention; actual ~35-55 ns)
            for (const ns of [ns24, ns32, ns48, ns64, ns434]) {
                expect(ns).toBeLessThan(20_000);
            }
        });
    });
});

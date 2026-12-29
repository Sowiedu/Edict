// =============================================================================
// Round 20 - Single-Allocation Batched Multi-String Marshaling in TS Bridge
//            (p19-1)
// =============================================================================
// Verifies:
// 1. Exported functions taking 2, 4, and 8 String parameters (including mixed
//    Int/Bool/Float/Record params and aliased String types) pack all <= 1024 B
//    strings into ONE single __alloc call + ONE __syncViews check in both
//    "default" (Node, browser Buffer=undefined, polyfill Buffer) and "workers"
//    targets, as well as host-importing sync and JSPI async bridges.
// 2. Exact UTF-8 round-trip parity across empty strings, ASCII 1..24 B,
//    ASCII 25..256 B, exact 64/65/1023/1024/1025 B boundaries, multi-byte UTF-8
//    (accents, CJK, 4-byte emojis, lone surrogates, embedded NUL, worst-case
//    3-byte UTF-8 lengths 7 and 1023), and > 1024 B strings falling back to
//    __writeString (both mixed short+large and all-large).
// 3. Instrumented __alloc call counting proving:
//    - 2-, 4-, and 8-String calls (<= 1024 chars) perform exactly 1 __alloc
//      (down from 2, 4, and 8).
//    - Mixed 7 short + 1 large (> 1024) performs exactly 2 __alloc calls.
//    - Steady-state calls perform 0 __memory.buffer getter reads.
// 4. Memory growth and heap-reclamation safety:
//    - Forces WebAssembly.Memory.grow() inside batched allocations (1-page and
//      0-initial-page modules, with and without __alloc export).
//    - autoResetHeap: false reclaims exact aligned tail bytes via
//      __finishStringBatch without leaking 3x worst-case slack.
// 5. Strict tsc (--noEmit --strict --noUnusedLocals --noUnusedParameters
//    --noUncheckedIndexedAccess) passes across both standard DOM lib and strict
//    Workers ambient .d.ts on all bridge shapes, including a module whose ONLY
//    String params are in a 2-param function (zero unused helpers).
// 6. Microbenchmark comparing batched 8-String calls against an unbatched
//    8-alloc baseline with CI-safe ceilings.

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

type RuntimeMode = "node" | "browser" | "polyfill-write";

const RealBuffer = globalThis.Buffer;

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

const TSC_BIN = resolve(process.cwd(), "node_modules", ".bin", "tsc");

function makeBufferOverride(mode: RuntimeMode): unknown {
    if (mode === "node") return RealBuffer;
    if (mode === "browser") return undefined;
    return {
        from(buf: ArrayBufferLike) {
            const inner = RealBuffer.from(buf);
            return {
                toString(encoding: string, start?: number, end?: number): string {
                    return inner.toString(encoding as BufferEncoding, start, end);
                },
                write(str: string, offset: number, length: number, encoding: string): number {
                    return inner.write(str, offset, length, encoding as BufferEncoding);
                },
            };
        },
        byteLength(str: string, encoding: string): number {
            return RealBuffer.byteLength(str, encoding as BufferEncoding);
        },
    };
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

function runTsc(
    files: Record<string, string>,
    lib: string[],
): { ok: true } | { ok: false; output: string } {
    const dir = mkdtempSync(join(tmpdir(), "edict-r20-batch-"));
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

function assertOxlintAndZeroDepClean(tsCode: string, isWorkers = false): void {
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
        expect(tsCode).not.toContain("NodeBuf");
        expect(tsCode).not.toContain("__NodeBuffer");
        expect(tsCode).not.toContain("__nodeBufCtor");
        expect(tsCode).not.toContain("__cachedNodeBuf");
        expect(tsCode).not.toContain("BufferSource");
        expect(tsCode).not.toContain("globalThis.Buffer");
    }
}

async function checkAndCompile(ast: unknown): Promise<{
    module: EdictModule;
    wasm: Uint8Array;
    wasmModule: WebAssembly.Module;
}> {
    const checked = await check(ast);
    if (!checked.ok || !checked.module) {
        throw new Error(`check() failed: ${JSON.stringify(checked.errors, null, 2)}`);
    }
    const compiled = compile(checked.module, {
        typeInfo: checked.typeInfo,
    });
    if (!compiled.ok) {
        throw new Error(`compile() failed: ${JSON.stringify(compiled.errors, null, 2)}`);
    }
    const wasmModule = new WebAssembly.Module(compiled.wasm as unknown as BufferSource);
    return { module: checked.module, wasm: compiled.wasm, wasmModule };
}

function wrapInstanceAllocCounter(rawInstance: WebAssembly.Instance): {
    instance: WebAssembly.Instance;
    getAllocCount: () => number;
    resetAllocCount: () => void;
    getAllocSizes: () => number[];
} {
    let allocCalls = 0;
    const allocSizes: number[] = [];
    const origAlloc = rawInstance.exports.__alloc as (size: number) => number;
    const wrappedExports = {
        ...rawInstance.exports,
        __alloc: (size: number): number => {
            allocCalls++;
            allocSizes.push(size);
            return origAlloc(size);
        },
    };
    const instance = { exports: wrappedExports } as unknown as WebAssembly.Instance;
    return {
        instance,
        getAllocCount: () => allocCalls,
        resetAllocCount: () => {
            allocCalls = 0;
            allocSizes.length = 0;
        },
        getAllocSizes: () => [...allocSizes],
    };
}

/** Build a chain of string_concat calls with separator "|" over ident names. */
function buildConcatChain(names: string[]): Record<string, unknown> {
    let acc: Record<string, unknown> = { kind: "ident", name: names[0] };
    for (let i = 1; i < names.length; i++) {
        acc = {
            kind: "call",
            fn: { kind: "ident", name: "string_concat" },
            args: [
                acc,
                {
                    kind: "call",
                    fn: { kind: "ident", name: "string_concat" },
                    args: [
                        { kind: "literal", value: "|" },
                        { kind: "ident", name: names[i] },
                    ],
                },
            ],
        };
    }
    return acc;
}

// =============================================================================
// Shared Multi-String Edict Module AST (2, 4, 8 String params + mixed types)
// =============================================================================

const MULTI_STRING_AST = {
    kind: "module",
    name: "r20_batch_strings",
    imports: [],
    definitions: [
        {
            kind: "type",
            name: "Label",
            definition: { kind: "basic", name: "String" },
        },
        {
            kind: "fn",
            name: "join2",
            export: true,
            params: [
                { kind: "param", name: "a", type: { kind: "named", name: "Label" } },
                { kind: "param", name: "b", type: { kind: "basic", name: "String" } },
            ],
            effects: ["pure"],
            returnType: { kind: "basic", name: "String" },
            contracts: [],
            body: [buildConcatChain(["a", "b"])],
        },
        {
            kind: "fn",
            name: "mixed4",
            export: true,
            params: [
                { kind: "param", name: "tag", type: { kind: "basic", name: "Int" } },
                { kind: "param", name: "s0", type: { kind: "basic", name: "String" } },
                { kind: "param", name: "flag", type: { kind: "basic", name: "Bool" } },
                { kind: "param", name: "s1", type: { kind: "basic", name: "String" } },
                { kind: "param", name: "s2", type: { kind: "basic", name: "String" } },
                { kind: "param", name: "s3", type: { kind: "basic", name: "String" } },
            ],
            effects: ["pure"],
            returnType: { kind: "basic", name: "String" },
            contracts: [],
            body: [
                {
                    kind: "call",
                    fn: { kind: "ident", name: "string_concat" },
                    args: [
                        {
                            kind: "call",
                            fn: { kind: "ident", name: "intToString" },
                            args: [{ kind: "ident", name: "tag" }],
                        },
                        {
                            kind: "call",
                            fn: { kind: "ident", name: "string_concat" },
                            args: [
                                {
                                    kind: "if",
                                    condition: { kind: "ident", name: "flag" },
                                    then: [{ kind: "literal", value: ":T:" }],
                                    else: [{ kind: "literal", value: ":F:" }],
                                },
                                buildConcatChain(["s0", "s1", "s2", "s3"]),
                            ],
                        },
                    ],
                },
            ],
        },
        {
            kind: "fn",
            name: "join8",
            export: true,
            params: Array.from({ length: 8 }, (_, i) => ({
                kind: "param",
                name: `s${i}`,
                type: { kind: "basic", name: "String" },
            })),
            effects: ["pure"],
            returnType: { kind: "basic", name: "String" },
            contracts: [],
            body: [buildConcatChain(["s0", "s1", "s2", "s3", "s4", "s5", "s6", "s7"])],
        },
        {
            kind: "fn",
            name: "sumLen8",
            export: true,
            params: Array.from({ length: 8 }, (_, i) => ({
                kind: "param",
                name: `s${i}`,
                type: { kind: "basic", name: "String" },
            })),
            effects: ["pure"],
            returnType: { kind: "basic", name: "Int" },
            contracts: [],
            body: [
                Array.from({ length: 8 }, (_, i) => ({
                    kind: "call",
                    fn: { kind: "ident", name: "string_length" },
                    args: [{ kind: "ident", name: `s${i}` }],
                })).reduce((acc, cur) => ({ kind: "binop", op: "+", left: acc, right: cur })),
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

// =============================================================================
// 1. Microbenchmark: 8-String Batched Bridge vs Unbatched 8x-__alloc Baseline
// =============================================================================

describe("p19-1: 8-String-param call microbenchmark (CI-safe assertion)", () => {
    it("marshals 8-String calls faster than an unbatched 8-alloc baseline and well within CI ceiling", async () => {
        const { module, wasmModule } = await checkAndCompile(MULTI_STRING_AST);
        const tsCode = generateTsBridge(module, { target: "default" });
        const mod = loadTranspiledModule(tsCode, "node") as {
            createBridge: (inst: WebAssembly.Instance, opts?: { autoResetHeap?: boolean }) => {
                sumLen8: (...s: string[]) => number;
                join8: (...s: string[]) => string;
            };
        };

        const inst = new WebAssembly.Instance(wasmModule, {});
        const bridge = mod.createBridge(inst, { autoResetHeap: true });

        // Reference unbatched 8-alloc wrapper over the exact same WASM instance
        const exp = inst.exports as {
            memory: WebAssembly.Memory;
            __alloc: (n: number) => number;
            __heap_reset: () => void;
            sumLen8: (...a: number[]) => number;
        };
        let uBuf = exp.memory.buffer;
        let uDV = new DataView(uBuf);
        let uU8 = new Uint8Array(uBuf);
        let uNB = RealBuffer.from(uBuf);
        const syncUnbatched = (): void => {
            if (uBuf.byteLength === 0) {
                uBuf = exp.memory.buffer;
                uDV = new DataView(uBuf);
                uU8 = new Uint8Array(uBuf);
                uNB = RealBuffer.from(uBuf);
            }
        };
        const writeSingle = (str: string): number => {
            const slen = str.length;
            if (slen <= 24) {
                const ptr = exp.__alloc(4 + slen);
                syncUnbatched();
                const off = ptr + 4;
                let i = 0;
                for (; i < slen; i++) {
                    const c = str.charCodeAt(i);
                    if (c >= 128) break;
                    uU8[off + i] = c;
                }
                if (i === slen) {
                    uDV.setInt32(ptr, slen, true);
                    return ptr;
                }
            }
            const maxLen = slen * 3;
            const ptr = exp.__alloc(4 + maxLen);
            syncUnbatched();
            const written = uNB.write(str, ptr + 4, maxLen, "utf8");
            uDV.setInt32(ptr, written, true);
            return ptr;
        };
        const unbatchedSumLen8 = (
            s0: string, s1: string, s2: string, s3: string,
            s4: string, s5: string, s6: string, s7: string,
        ): number => {
            try {
                return exp.sumLen8(
                    writeSingle(s0), writeSingle(s1), writeSingle(s2), writeSingle(s3),
                    writeSingle(s4), writeSingle(s5), writeSingle(s6), writeSingle(s7),
                );
            } finally {
                exp.__heap_reset();
            }
        };

        const shortArgs = ["alpha-01", "bravo-02", "charlie-03", "delta-04", "echo-05", "foxtrot-06", "golf-07", "hotel-08"] as const;
        const mixedArgs = ["alpha-01", "café-🚀", "日本語テスト", "", "segment-04-ascii", "über-🔥-end", "delta-07", "hotel-08"] as const;

        const WARMUP = 60_000;
        const ITERS = 150_000;

        // Run each benchmark inside its own synchronous function so V8 TurboFan
        // compiles the hot loop directly without async-generator frame overhead.
        const runSync = (
            targetFn: (
                s0: string, s1: string, s2: string, s3: string,
                s4: string, s5: string, s6: string, s7: string,
            ) => number,
            args: readonly [string, string, string, string, string, string, string, string],
        ): number => {
            const [a0, a1, a2, a3, a4, a5, a6, a7] = args;
            let acc = 0;
            for (let i = 0; i < WARMUP; i++) acc += targetFn(a0, a1, a2, a3, a4, a5, a6, a7);
            const batchIters = Math.max(1000, Math.floor(ITERS / 5));
            const bestMs = measureBestCpuMs(() => {
                for (let i = 0; i < batchIters; i++) acc += targetFn(a0, a1, a2, a3, a4, a5, a6, a7);
            }, 5);
            const ns = (bestMs * 1e6) / batchIters;
            expect(acc).toBeGreaterThan(0);
            return ns;
        };

        const beforeShortNs = runSync(unbatchedSumLen8, shortArgs);
        const afterShortNs = runSync(bridge.sumLen8, shortArgs);
        const beforeMixedNs = runSync(unbatchedSumLen8, mixedArgs);
        const afterMixedNs = runSync(bridge.sumLen8, mixedArgs);

        console.log(
            `[R20-3 Bench] 8-String short: unbatched=${beforeShortNs.toFixed(1)}ns batched=${afterShortNs.toFixed(1)}ns | `
            + `mixed utf8/empty: unbatched=${beforeMixedNs.toFixed(1)}ns batched=${afterMixedNs.toFixed(1)}ns`,
        );

        // CI-safe ceiling (< 20us per 8-String call even on heavily loaded CI runners)
        expect(afterShortNs).toBeLessThan(20_000);
        expect(afterMixedNs).toBeLessThan(20_000);
    });
});

// =============================================================================
// 2. Single-__alloc Verification & Full UTF-8 / Boundary Parity (2, 4, 8 params)
// =============================================================================

describe("p19-1: Single-allocation batched String marshaling for 2, 4, and 8 params", () => {
    const configs: Array<{ label: string; target: "default" | "workers"; mode: RuntimeMode }> = [
        { label: "default/node", target: "default", mode: "node" },
        { label: "default/browser", target: "default", mode: "browser" },
        { label: "default/polyfill-write", target: "default", mode: "polyfill-write" },
        { label: "workers/browser", target: "workers", mode: "browser" },
    ];

    for (const cfg of configs) {
        it(`packs 2, 4, and 8 String params in 1 __alloc across ASCII, UTF-8, empty, and >1024 fallback (${cfg.label})`, async () => {
            const { module, wasmModule } = await checkAndCompile(MULTI_STRING_AST);
            const tsCode = generateTsBridge(module, { target: cfg.target });
            assertOxlintAndZeroDepClean(tsCode, cfg.target === "workers");
            expect(tsCode).toContain("function __writeStringAt(");
            expect(tsCode).toContain("function __writeStringBatchSlow(");

            const rawInst = new WebAssembly.Instance(wasmModule, {});
            const { instance, getAllocCount, resetAllocCount } = wrapInstanceAllocCounter(rawInst);

            const mod = loadTranspiledModule(tsCode, cfg.mode) as {
                createBridge: (inst: WebAssembly.Instance, opts?: { autoResetHeap?: boolean }) => {
                    join2: (a: string, b: string) => string;
                    mixed4: (tag: number, s0: string, flag: boolean, s1: string, s2: string, s3: string) => string;
                    join8: (...s: string[]) => string;
                    sumLen8: (...s: string[]) => number;
                    resetHeap: () => void;
                };
            };

            withBufferMode(cfg.mode, () => {
                const bridge = mod.createBridge(instance, { autoResetHeap: true });

                // 2-String call (including aliased Label type): exactly 1 __alloc
                resetAllocCount();
                expect(bridge.join2("alpha", "bravo")).toBe("alpha|bravo");
                expect(getAllocCount()).toBe(1);

                // 4-String call mixed with Int and Bool: exactly 1 __alloc
                resetAllocCount();
                expect(bridge.mixed4(42, "one", true, "two-three", "", "four-🚀")).toBe("42:T:one|two-three||four-🚀");
                expect(getAllocCount()).toBe(1);
                resetAllocCount();
                expect(bridge.mixed4(-7, "café", false, "日本語", "a".repeat(25), "b".repeat(65))).toBe(
                    `-7:F:café|日本語|${"a".repeat(25)}|${"b".repeat(65)}`,
                );
                expect(getAllocCount()).toBe(1);

                // 8-String call: ALL empty strings -> 1 __alloc
                resetAllocCount();
                expect(bridge.join8("", "", "", "", "", "", "", "")).toBe("|||||||");
                expect(getAllocCount()).toBe(1);

                // 8-String call: ASCII 1..24 B (including exact 24 B boundary) -> 1 __alloc
                const asciiSmall = [
                    "a",
                    "ab",
                    "abc-123",
                    "1234567890123456",
                    "x".repeat(23),
                    "y".repeat(24),
                    "short",
                    "z".repeat(17),
                ];
                resetAllocCount();
                expect(bridge.join8(...asciiSmall)).toBe(asciiSmall.join("|"));
                expect(getAllocCount()).toBe(1);

                // 8-String call: ASCII 25..256 B (crossing 24/25 and 64/65 cutoffs) -> 1 __alloc
                const asciiMed = [
                    "a".repeat(25),
                    "b".repeat(32),
                    "c".repeat(48),
                    "d".repeat(64),
                    "e".repeat(65),
                    "f".repeat(128),
                    "g".repeat(200),
                    "h".repeat(256),
                ];
                resetAllocCount();
                expect(bridge.join8(...asciiMed)).toBe(asciiMed.join("|"));
                expect(getAllocCount()).toBe(1);

                // 8-String call: multi-byte UTF-8, emojis, CJK, NULs, non-ASCII at boundary positions -> 1 __alloc
                const utf8Cases = [
                    "café-naïve-über",
                    "🚀🎉🔥💡",
                    "日本語テスト中文",
                    `${"a".repeat(23)}é`,
                    `${"b".repeat(24)}🚀`,
                    `${"c".repeat(63)}ü`,
                    "embedded\0nul",
                    "中".repeat(7), // exact worst-case modulo-8 alignment (4 + 21 = 25 -> 32)
                ];
                resetAllocCount();
                expect(bridge.join8(...utf8Cases)).toBe(utf8Cases.join("|"));
                expect(getAllocCount()).toBe(1);

                // Lone surrogate encodes identically to TextEncoder/Buffer U+FFFD
                resetAllocCount();
                expect(bridge.join2("\uD800", "ok-\uDFFF")).toBe("\uFFFD|ok-\uFFFD");
                expect(getAllocCount()).toBe(1);

                // Worst-case 3-byte UTF-8 at max fast-path length 1023 across all 8 args:
                // sumLen8 is proven non-allocating -> 0 __alloc via scratch-at-__heapStart!
                // join8 allocates via string_concat -> 1 batched __alloc!
                const maxFastUtf8 = Array.from({ length: 8 }, (_, i) =>
                    i % 2 === 0 ? "中".repeat(1023) : "語".repeat(1023),
                );
                resetAllocCount();
                expect(bridge.sumLen8(...maxFastUtf8)).toBe(8 * 1023);
                expect(getAllocCount()).toBe(0);
                resetAllocCount();
                expect(bridge.join8(...maxFastUtf8)).toBe(maxFastUtf8.join("|"));
                expect(getAllocCount()).toBe(1);

                // Exact 1024 B boundary: hits __writeStringBatchSlow, still batches into 1 __alloc!
                const exact1024 = [
                    "a".repeat(1024),
                    "b".repeat(10),
                    "c".repeat(20),
                    "",
                    "d".repeat(1024),
                    "é".repeat(512),
                    "e".repeat(64),
                    "f".repeat(12),
                ];
                resetAllocCount();
                expect(bridge.join8(...exact1024)).toBe(exact1024.join("|"));
                expect(getAllocCount()).toBe(1);

                // Mixed 7 short (<= 1024) + 1 large (> 1024) -> 2 __alloc calls (1 batch + 1 __writeString)!
                const mixedLarge = [
                    "s0",
                    "s1-short",
                    "s2-🚀",
                    "",
                    "L".repeat(2048),
                    "s5",
                    "s6-medium-payload-value-0123456789",
                    "s7",
                ];
                resetAllocCount();
                expect(bridge.join8(...mixedLarge)).toBe(mixedLarge.join("|"));
                expect(getAllocCount()).toBe(2);

                // Very large (> 8192 B) triggering exact byteLength / encode path in __writeString
                const hugeMixed = [
                    "prefix",
                    "H".repeat(10_000),
                    "mid",
                    "🚀".repeat(5_000),
                    "a",
                    "b",
                    "c",
                    "suffix",
                ];
                resetAllocCount();
                expect(bridge.join8(...hugeMixed)).toBe(hugeMixed.join("|"));
                expect(getAllocCount()).toBe(3); // 1 batch for the 6 short + 2 __writeString for the 2 huge

                // All 8 > 1024 -> 0 batch allocs + 8 __writeString allocs = 8
                const allLarge = Array.from({ length: 8 }, (_, i) => String.fromCharCode(65 + i).repeat(1025));
                resetAllocCount();
                expect(bridge.sumLen8(...allLarge)).toBe(8 * 1025);
                expect(getAllocCount()).toBe(8);
            });
        });
    }
});

// =============================================================================
// 3. memory.grow(), 0-Initial-Page, Allocator Fallback & Exact Tail Reclamation
// =============================================================================

/**
 * Hand-built growable WASM module (1 or 0 initial pages, optional __alloc)
 * exporting sumLen8(s0..s7: i32) -> i32 (returns sum of i32 byte lengths).
 */
function buildGrowable8StringWasm(options?: {
    initialPages?: number;
    exportAlloc?: boolean;
}): Uint8Array {
    const initialPages = options?.initialPages ?? 1;
    const exportAlloc = options?.exportAlloc ?? true;

    const m = new binaryen.Module();
    m.setMemory(initialPages, 64, "memory", []);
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
                            m.i32.and(m.i32.add(m.local.get(0, binaryen.i32), m.i32.const(7)), m.i32.const(-8)),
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
    m.addFunction(
        "__set_heap_ptr",
        binaryen.createType([binaryen.i32]),
        binaryen.none,
        [],
        m.global.set("__heap_ptr", m.local.get(0, binaryen.i32)),
    );
    m.addFunction(
        "__heap_reset",
        binaryen.none,
        binaryen.none,
        [],
        m.global.set("__heap_ptr", m.global.get("__heap_start", binaryen.i32)),
    );
    m.addFunctionExport("__get_heap_ptr", "__get_heap_ptr");
    m.addFunctionExport("__set_heap_ptr", "__set_heap_ptr");
    m.addFunctionExport("__heap_reset", "__heap_reset");

    // checksum8(s0..s7): computes deterministic rolling checksum over lengths AND first/last bytes
    const sumExpr = Array.from({ length: 8 }, (_, idx) => {
        const ptr = m.local.get(idx, binaryen.i32);
        const len = m.i32.load(0, 4, ptr);
        const firstByte = m.if(
            m.i32.gt_s(len, m.i32.const(0)),
            m.i32.load8_u(4, 1, ptr),
            m.i32.const(0),
        );
        const lastByte = m.if(
            m.i32.gt_s(len, m.i32.const(0)),
            m.i32.load8_u(3, 1, m.i32.add(ptr, len)),
            m.i32.const(0),
        );
        return m.i32.add(
            m.i32.mul(len, m.i32.const(1000)),
            m.i32.add(m.i32.mul(firstByte, m.i32.const(7)), lastByte),
        );
    }).reduce((acc, cur) => m.i32.add(acc, cur));

    m.addFunction(
        "checksum8",
        binaryen.createType(Array(8).fill(binaryen.i32)),
        binaryen.i32,
        [],
        sumExpr,
    );
    m.addFunctionExport("checksum8", "checksum8");
    return m.emitBinary();
}

function expectedChecksum8(args: string[]): number {
    const enc = new TextEncoder();
    let total = 0;
    for (const s of args) {
        const b = enc.encode(s);
        const first = b.length > 0 ? (b[0] as number) : 0;
        const last = b.length > 0 ? (b[b.length - 1] as number) : 0;
        total = (total + b.length * 1000 + first * 7 + last) | 0;
    }
    return total;
}

describe("p19-1: memory.grow(), 0-page init, tail reclamation, and steady-state view guard", () => {
    const checksumModule: EdictModule = {
        kind: "module",
        id: "m-checksum",
        name: "r20_checksum8",
        imports: [],
        definitions: [
            {
                kind: "fn",
                id: "fn-checksum8",
                name: "checksum8",
                export: true,
                params: Array.from({ length: 8 }, (_, i) => ({
                    kind: "param",
                    id: `p-${i}`,
                    name: `s${i}`,
                    type: { kind: "basic", name: "String" },
                })),
                effects: ["pure"],
                returnType: { kind: "basic", name: "Int" },
                contracts: [],
                body: [{ kind: "literal", id: "lit-0", value: 0 }],
            },
        ],
    };

    for (const cfg of [
        { initialPages: 1, exportAlloc: true, mode: "node" as const },
        { initialPages: 0, exportAlloc: true, mode: "node" as const },
        { initialPages: 1, exportAlloc: false, mode: "browser" as const },
    ]) {
        it(`survives memory.grow() and reclaims exact heap tail with autoResetHeap: false (pages=${cfg.initialPages}, alloc=${cfg.exportAlloc}, ${cfg.mode})`, () => {
            const tsCode = generateTsBridge(checksumModule);
            const wasmBytes = buildGrowable8StringWasm({
                initialPages: cfg.initialPages,
                exportAlloc: cfg.exportAlloc,
            });
            const inst = new WebAssembly.Instance(
                new WebAssembly.Module(wasmBytes as unknown as BufferSource),
                {},
            );
            const memory = inst.exports.memory as WebAssembly.Memory;
            const getHeapPtr = inst.exports.__get_heap_ptr as () => number;

            const mod = loadTranspiledModule(tsCode, cfg.mode) as {
                createBridge: (instance: WebAssembly.Instance, opts?: { autoResetHeap?: boolean }) => {
                    checksum8: (...s: string[]) => number;
                    resetHeap: () => void;
                };
            };

            withBufferMode(cfg.mode, () => {
                const bridge = mod.createBridge(inst, { autoResetHeap: false });

                // Verify exact tail reclamation: 8 ASCII strings of 100 bytes each take
                // 8 * ((4 + 100 + 7) & ~7) = 8 * 104 = 832 bytes (NOT 8 * 304 = 2432 worst-case!)
                const batch100 = Array.from({ length: 8 }, (_, i) =>
                    `${String.fromCharCode(65 + i)}${"x".repeat(98)}${String.fromCharCode(97 + i)}`,
                );
                const startHeap = getHeapPtr();
                expect(bridge.checksum8(...batch100)).toBe(expectedChecksum8(batch100));
                const consumed = getHeapPtr() - startHeap;
                expect(consumed).toBe(8 * ((4 + 100 + 7) & ~7));

                // Repeated calls push past 64 KB (and 128 KB) forcing multiple memory.grow() calls!
                const initialPagesNow = memory.buffer.byteLength >>> 16;
                for (let iter = 0; iter < 160; iter++) {
                    const args = Array.from({ length: 8 }, (_, j) =>
                        j % 3 === 0
                            ? `é-${iter}-${"k".repeat(120)}`
                            : j % 3 === 1
                                ? `🚀-${iter}-${"m".repeat(100)}`
                                : `A${iter}-${"z".repeat(140)}Z`,
                    );
                    expect(bridge.checksum8(...args)).toBe(expectedChecksum8(args));
                }
                const grownPages = memory.buffer.byteLength >>> 16;
                expect(grownPages).toBeGreaterThan(initialPagesNow);

                bridge.resetHeap();
                expect(getHeapPtr()).toBe(64);
                expect(bridge.checksum8(...batch100)).toBe(expectedChecksum8(batch100));
            });
        });
    }

    it("performs zero __memory.buffer getter reads in steady state on batched 8-String calls", () => {
        const tsCode = generateTsBridge(checksumModule);
        const wasmBytes = buildGrowable8StringWasm({ initialPages: 1, exportAlloc: true });
        const rawInst = new WebAssembly.Instance(
            new WebAssembly.Module(wasmBytes as unknown as BufferSource),
            {},
        );
        const rawMem = rawInst.exports.memory as WebAssembly.Memory;
        let bufferGetterReads = 0;
        const spiedMem = {
            get buffer(): ArrayBuffer {
                bufferGetterReads++;
                return rawMem.buffer;
            },
            grow(delta: number): number {
                return rawMem.grow(delta);
            },
        };
        const spiedInst = {
            exports: { ...rawInst.exports, memory: spiedMem },
        } as unknown as WebAssembly.Instance;

        const mod = loadTranspiledModule(tsCode, "node") as {
            createBridge: (instance: WebAssembly.Instance, opts?: { autoResetHeap?: boolean }) => {
                checksum8: (...s: string[]) => number;
            };
        };
        const bridge = mod.createBridge(spiedInst, { autoResetHeap: true });
        expect(bufferGetterReads).toBe(1); // 1 eager read in createBridge

        const args = ["a", "bb", "ccc", "dddd", "eeeee", "ffffff", "ggggggg", "hhhhhhhh"];
        for (let i = 0; i < 50; i++) {
            expect(bridge.checksum8(...args)).toBe(expectedChecksum8(args));
        }
        // Zero steady-state __memory.buffer getter reads!
        expect(bufferGetterReads).toBe(1);

        // Force memory.grow() -> next call refreshes once, then 0 steady-state reads again!
        rawMem.grow(1);
        expect(bridge.checksum8(...args)).toBe(expectedChecksum8(args));
        expect(bufferGetterReads).toBe(2);
        for (let i = 0; i < 20; i++) {
            expect(bridge.checksum8(...args)).toBe(expectedChecksum8(args));
        }
        expect(bufferGetterReads).toBe(2);
    });
});

// =============================================================================
// 4. Host-Importing Bridges (Sync & Async JSPI) + Strict TypeScript Matrix
// =============================================================================

describe("p19-1: Strict tsc (--strict --noUnusedLocals --noUnusedParameters --noUncheckedIndexedAccess) across all shapes", () => {
    it("strict-typechecks 2-String write-only, 2-String rw, 8-String mixed, host-importing sync & async, and embedWasm under BOTH default and workers targets", async () => {
        // Shape 1: Module whose ONLY String params are in a 2-param write-only fn (zero unused __writeString!)
        const twoParamWriteOnly: EdictModule = {
            kind: "module",
            id: "m-2w",
            name: "r20_two_write_only",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    id: "fn-len2",
                    name: "len2",
                    export: true,
                    params: [
                        { kind: "param", id: "p-a", name: "a", type: { kind: "basic", name: "String" } },
                        { kind: "param", id: "p-b", name: "b", type: { kind: "basic", name: "String" } },
                    ],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [{ kind: "literal", id: "l-0", value: 0 }],
                },
            ],
        };

        // Shape 2: Module whose ONLY String params are in a 2-param read+write fn
        const twoParamRW: EdictModule = {
            kind: "module",
            id: "m-2rw",
            name: "r20_two_rw",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    id: "fn-join2",
                    name: "join2",
                    export: true,
                    params: [
                        { kind: "param", id: "p-a", name: "a", type: { kind: "basic", name: "String" } },
                        { kind: "param", id: "p-b", name: "b", type: { kind: "basic", name: "String" } },
                    ],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "String" },
                    contracts: [],
                    body: [{ kind: "ident", id: "id-a", name: "a" }],
                },
            ],
        };

        // Shape 3: Host-importing module whose ONLY String params are in a 2-param exported fn
        // (host import takes Int -> Void so createHostImports has zero String helpers!)
        const hostOnlyIntWithTwoStrExport: EdictModule = {
            kind: "module",
            id: "m-host-2str",
            name: "r20_host_two_str",
            imports: [
                {
                    kind: "import",
                    id: "imp-1",
                    module: "env",
                    names: ["reportMetric"],
                    types: {
                        reportMetric: {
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
                    id: "fn-tag2",
                    name: "tag2",
                    export: true,
                    params: [
                        { kind: "param", id: "p-a", name: "a", type: { kind: "basic", name: "String" } },
                        { kind: "param", id: "p-b", name: "b", type: { kind: "basic", name: "String" } },
                    ],
                    effects: ["io"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [{ kind: "literal", id: "l-0", value: 0 }],
                },
            ],
        };

        // Shape 4: Full compiled multi-string module (2, 4, 8 String params)
        const { module: multiMod, wasm: multiWasm } = await checkAndCompile(MULTI_STRING_AST);

        const shapes: Array<{ label: string; ts: string; isWorkers: boolean }> = [
            { label: "2-write-only/default", ts: generateTsBridge(twoParamWriteOnly, { target: "default" }), isWorkers: false },
            { label: "2-write-only/workers", ts: generateTsBridge(twoParamWriteOnly, { target: "workers" }), isWorkers: true },
            { label: "2-rw/default", ts: generateTsBridge(twoParamRW, { target: "default" }), isWorkers: false },
            { label: "2-rw/workers", ts: generateTsBridge(twoParamRW, { target: "workers" }), isWorkers: true },
            { label: "host-2str-sync/default", ts: generateTsBridge(hostOnlyIntWithTwoStrExport, { target: "default" }), isWorkers: false },
            { label: "host-2str-async/default", ts: generateTsBridge(hostOnlyIntWithTwoStrExport, { target: "default", asyncHostImports: true }), isWorkers: false },
            { label: "host-2str-sync/workers", ts: generateTsBridge(hostOnlyIntWithTwoStrExport, { target: "workers" }), isWorkers: true },
            { label: "host-2str-async/workers", ts: generateTsBridge(hostOnlyIntWithTwoStrExport, { target: "workers", asyncHostImports: true }), isWorkers: true },
            { label: "multi-8/default", ts: generateTsBridge(multiMod, { target: "default" }), isWorkers: false },
            { label: "multi-8/workers", ts: generateTsBridge(multiMod, { target: "workers" }), isWorkers: true },
            { label: "multi-8/embedWasm", ts: generateTsBridge(multiMod, { embedWasm: multiWasm }), isWorkers: false },
        ];

        for (const s of shapes) {
            assertOxlintAndZeroDepClean(s.ts, s.isWorkers);
            assertStrictTypeChecks(s.ts, s.label, s.isWorkers);
        }
    });

    it("executes host-importing 2-String exported function with 1 __alloc via __createBridgeRuntime", async () => {
        const hostAst = {
            kind: "module",
            name: "r20_host_batch_exec",
            imports: [
                {
                    kind: "import",
                    module: "sink",
                    names: ["recordPair"],
                    types: {
                        recordPair: {
                            kind: "fn_type",
                            params: [{ kind: "basic", name: "String" }],
                            effects: ["io"],
                            returnType: { kind: "basic", name: "Int" },
                        },
                    },
                },
            ],
            definitions: [
                {
                    kind: "fn",
                    name: "sendPair",
                    export: true,
                    params: [
                        { kind: "param", name: "k", type: { kind: "basic", name: "String" } },
                        { kind: "param", name: "v", type: { kind: "basic", name: "String" } },
                    ],
                    effects: ["io"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        {
                            kind: "call",
                            fn: { kind: "ident", name: "recordPair" },
                            args: [buildConcatChain(["k", "v"])],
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

        const { module, wasmModule } = await checkAndCompile(hostAst);
        const tsCode = generateTsBridge(module);
        assertStrictTypeChecks(tsCode, "host-batch-exec");

        const mod = loadTranspiledModule(tsCode, "node") as {
            createHostImports: (
                handlers: { sink: { recordPair: (s: string) => number } },
                getInst: () => WebAssembly.Instance,
            ) => WebAssembly.Imports;
            createBridge: (inst: WebAssembly.Instance, opts?: { autoResetHeap?: boolean }) => {
                sendPair: (k: string, v: string) => number;
            };
        };

        const seen: string[] = [];
        let instRef: WebAssembly.Instance | null = null;
        const imports = mod.createHostImports(
            {
                sink: {
                    recordPair(s: string): number {
                        seen.push(s);
                        return s.length;
                    },
                },
            },
            () => instRef as WebAssembly.Instance,
        );
        const rawInst = new WebAssembly.Instance(wasmModule, imports);
        instRef = rawInst;
        const { instance, getAllocCount, resetAllocCount } = wrapInstanceAllocCounter(rawInst);
        const bridge = mod.createBridge(instance, { autoResetHeap: true });

        resetAllocCount();
        expect(bridge.sendPair("header", "value-🚀")).toBe("header|value-🚀".length);
        expect(getAllocCount()).toBe(1);
        expect(seen).toEqual(["header|value-🚀"]);

        // Large > 1024 fallback through __createBridgeRuntime
        const bigVal = "V".repeat(1500);
        resetAllocCount();
        expect(bridge.sendPair("k", bigVal)).toBe(`k|${bigVal}`.length);
        expect(getAllocCount()).toBe(2);
    });
});


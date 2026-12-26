// =============================================================================
// Round 7 - TypeScript Bridge Upgrades (p7-4 a/b/c & p7-5)
// =============================================================================
// Verifies:
// 1. Precompiled WebAssembly.Module support in loadBridge / loadBridgeSync /
//    loadAsyncBridge and lazy-cached getEmbeddedWasmModule() (=== identity).
// 2. Named parameters (`paramNames`) in HostImports / AsyncHostImports, plus
//    `Void` return type in exports, HostImports, AsyncHostImports, and AbiManifest.
// 3. `Bytes` (`Uint8Array`) bidirectional linear-memory marshalling across
//    exports, HostImports, Record, Enum, Option<Bytes>, Result<Bytes, String>,
//    Array<Bytes>, and Tuple (preserving binary 0x00/0xFF/invalid UTF-8 and
//    surviving autoResetHeap: true).
// 4. Deduplicated `__createBridgeRuntime` helper factory for host-importing
//    modules (zero duplicate __alloc / __readString / __writeString / __readBytes
//    / __writeBytes / __syncViews / record / enum helpers).
// 5. Live WebAssembly JSPI (`asyncHostImports: true`) end-to-end execution with
//    real Edict-compiled WASM suspending on real Promises, resuming with async
//    results, propagating rejections, and resetting the WASM heap.
// 6. Strict `tsc --noEmit --strict --noUnusedLocals --noUnusedParameters
//    --noUncheckedIndexedAccess` + zero-`!` / zero-import / zero-em-dash hygiene
//    on every generated bridge.

import { describe, it, expect } from "vitest";
import * as esbuild from "esbuild";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
    buildAbiManifest,
    generateTsBridge,
} from "../../src/codegen/ts-bridge.js";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import * as binaryen from "../../src/codegen/wasm-encoder.js";
import type { EdictModule } from "../../src/ast/nodes.js";

// =============================================================================
// Shared Test Helpers
// =============================================================================

const HAS_JSPI =
    typeof (WebAssembly as unknown as { Suspending?: unknown }).Suspending === "function"
    && typeof (WebAssembly as unknown as { promising?: unknown }).promising === "function";

function loadTranspiledModule(tsCode: string): Record<string, unknown> {
    const { code } = esbuild.transformSync(tsCode, {
        loader: "ts",
        format: "cjs",
        target: "es2022",
    });
    const mod = { exports: {} as Record<string, unknown> };
    const fn = new Function("exports", "module", code);
    fn(mod.exports, mod);
    return mod.exports;
}

function assertStrictTypeChecks(tsCode: string): void {
    const dir = mkdtempSync(join(tmpdir(), "edict-r7-bridge-"));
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
}

async function checkAndCompile(rawAst: unknown): Promise<{ module: EdictModule; wasm: Uint8Array }> {
    const checked = await check(rawAst);
    expect(checked.errors).toEqual([]);
    expect(checked.ok).toBe(true);
    const mod = checked.module!;

    const compiled = compile(mod, { backend: "typescript", typeInfo: checked.typeInfo });
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) {
        throw new Error(`compile failed: ${JSON.stringify(compiled.errors)}`);
    }
    return { module: mod, wasm: compiled.wasm };
}

function countOccurrences(haystack: string, pattern: RegExp): number {
    return (haystack.match(pattern) ?? []).length;
}

/**
 * Add standard Edict bump allocator (__alloc, __get_heap_ptr, __set_heap_ptr,
 * __heap_reset) and linear memory to a hand-assembled WASM test module.
 */
function addStandardHeapRuntime(m: binaryen.Module): void {
    m.setMemory(1, 16, "memory", []);
    m.addGlobal("__heap_start", binaryen.i32, false, m.i32.const(64));
    m.addGlobal("__heap_ptr", binaryen.i32, true, m.i32.const(64));

    m.addFunction(
        "__alloc",
        binaryen.createType([binaryen.i32]),
        binaryen.i32,
        [binaryen.i32],
        m.block(
            null,
            [
                m.local.set(1, m.global.get("__heap_ptr", binaryen.i32)),
                m.global.set(
                    "__heap_ptr",
                    m.i32.add(
                        m.local.get(1, binaryen.i32),
                        m.i32.and(
                            m.i32.add(m.local.get(0, binaryen.i32), m.i32.const(7)),
                            m.i32.const(-8),
                        ),
                    ),
                ),
                m.local.get(1, binaryen.i32),
            ],
            binaryen.i32,
        ),
    );
    m.addFunctionExport("__alloc", "__alloc");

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
}

// =============================================================================
// 1. Precompiled WebAssembly.Module & Cached getEmbeddedWasmModule() (p7-4a)
// =============================================================================

describe("p7-4 (a): Precompiled WebAssembly.Module & cached getEmbeddedWasmModule()", () => {
    const pureMathAst = {
        kind: "module",
        name: "module_cache_pure",
        imports: [],
        definitions: [
            {
                kind: "fn",
                name: "mulAdd",
                export: true,
                params: [
                    { kind: "param", name: "a", type: { kind: "basic", name: "Int" } },
                    { kind: "param", name: "b", type: { kind: "basic", name: "Int" } },
                    { kind: "param", name: "c", type: { kind: "basic", name: "Int" } },
                ],
                effects: ["pure"],
                returnType: { kind: "basic", name: "Int" },
                contracts: [],
                body: [
                    {
                        kind: "binop",
                        op: "+",
                        left: {
                            kind: "binop",
                            op: "*",
                            left: { kind: "ident", name: "a" },
                            right: { kind: "ident", name: "b" },
                        },
                        right: { kind: "ident", name: "c" },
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
                body: [{ kind: "literal", value: 7 }],
            },
        ],
    };

    const hostImportAst = {
        kind: "module",
        name: "module_cache_host",
        imports: [
            {
                kind: "import",
                module: "kv",
                names: ["lookup"],
                types: {
                    lookup: {
                        kind: "fn_type",
                        params: [{ kind: "basic", name: "String" }],
                        effects: ["reads"],
                        returnType: { kind: "basic", name: "String" },
                    },
                },
            },
        ],
        definitions: [
            {
                kind: "fn",
                name: "resolveKey",
                export: true,
                params: [{ kind: "param", name: "k", type: { kind: "basic", name: "String" } }],
                effects: ["reads"],
                returnType: { kind: "basic", name: "String" },
                contracts: [],
                body: [
                    {
                        kind: "call",
                        fn: { kind: "ident", name: "lookup" },
                        args: [{ kind: "ident", name: "k" }],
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

    it("caches getEmbeddedWasmModule() across calls and reuses precompiled WebAssembly.Module without recompiling (pure module)", async () => {
        const { module, wasm } = await checkAndCompile(pureMathAst);

        // Standalone (non-embedded) bridge accepts Uint8Array | WebAssembly.Module
        const standaloneTs = generateTsBridge(module);
        assertOxlintAndZeroDepClean(standaloneTs);
        assertStrictTypeChecks([
            standaloneTs,
            `export async function __checkMod(m: WebAssembly.Module, b: Uint8Array): Promise<number> {`,
            `    const a1 = await loadBridge(m);`,
            `    const a2 = loadBridgeSync(m);`,
            `    const a3 = await loadBridge(b);`,
            `    const a4 = loadBridgeSync(b);`,
            `    return a1.mulAdd(2, 3, 4) + a2.main() + a3.main() + a4.main();`,
            `}`,
        ].join("\n"));

        const precompiled = new WebAssembly.Module(wasm as unknown as BufferSource);
        const standaloneMod = loadTranspiledModule(standaloneTs) as {
            loadBridge: (src: Uint8Array | WebAssembly.Module) => Promise<{ mulAdd: (a: number, b: number, c: number) => number; main: () => number }>;
            loadBridgeSync: (src: Uint8Array | WebAssembly.Module) => { mulAdd: (a: number, b: number, c: number) => number; main: () => number };
        };

        const bAsync = await standaloneMod.loadBridge(precompiled);
        const bSync = standaloneMod.loadBridgeSync(precompiled);
        expect(bAsync.mulAdd(6, 7, 0)).toBe(42);
        expect(bSync.mulAdd(3, 10, 12)).toBe(42);

        // Embedded bridge caches WebAssembly.Module and compiles ONLY ONCE
        const embeddedTs = generateTsBridge(module, { embedWasm: wasm });
        assertOxlintAndZeroDepClean(embeddedTs);
        expect(embeddedTs).toContain("export function getEmbeddedWasmModule(): WebAssembly.Module");
        assertStrictTypeChecks([
            embeddedTs,
            `export async function __checkEmbeddedMod(): Promise<number> {`,
            `    const m = getEmbeddedWasmModule();`,
            `    const a1 = await loadBridge();`,
            `    const a2 = loadBridgeSync();`,
            `    const a3 = await loadBridge(m);`,
            `    const a4 = loadBridgeSync(m);`,
            `    return a1.main() + a2.main() + a3.main() + a4.main();`,
            `}`,
        ].join("\n"));

        const embeddedMod = loadTranspiledModule(embeddedTs) as {
            getEmbeddedWasmModule: () => WebAssembly.Module;
            loadBridge: (src?: Uint8Array | WebAssembly.Module) => Promise<{ mulAdd: (a: number, b: number, c: number) => number }>;
            loadBridgeSync: (src?: Uint8Array | WebAssembly.Module) => { mulAdd: (a: number, b: number, c: number) => number };
        };

        const mod1 = embeddedMod.getEmbeddedWasmModule();
        const mod2 = embeddedMod.getEmbeddedWasmModule();
        expect(mod1).toBeInstanceOf(WebAssembly.Module);
        expect(mod1).toBe(mod2);

        // Proxy WebAssembly.Module constructor to prove repeated loadBridgeSync/loadBridge do ZERO recompilations
        const origModuleCtor = WebAssembly.Module;
        let compileCount = 0;
        const wa = WebAssembly as unknown as { Module: typeof WebAssembly.Module };
        wa.Module = new Proxy(origModuleCtor, {
            construct(target, args, newTarget) {
                compileCount += 1;
                return Reflect.construct(target, args, newTarget);
            },
        });
        try {
            const freshEmbedded = loadTranspiledModule(embeddedTs) as typeof embeddedMod;
            const first = freshEmbedded.loadBridgeSync();
            const second = freshEmbedded.loadBridgeSync();
            const third = await freshEmbedded.loadBridge();
            const fourth = freshEmbedded.loadBridgeSync(freshEmbedded.getEmbeddedWasmModule());
            expect(first.mulAdd(4, 5, 6)).toBe(26);
            expect(second.mulAdd(4, 5, 6)).toBe(26);
            expect(third.mulAdd(4, 5, 6)).toBe(26);
            expect(fourth.mulAdd(4, 5, 6)).toBe(26);
            expect(compileCount).toBe(1);
        } finally {
            wa.Module = origModuleCtor;
        }
    });

    it("caches getEmbeddedWasmModule() and accepts precompiled WebAssembly.Module for host-importing modules", async () => {
        const { module, wasm } = await checkAndCompile(hostImportAst);
        const precompiled = new WebAssembly.Module(wasm as unknown as BufferSource);

        const standaloneTs = generateTsBridge(module);
        assertOxlintAndZeroDepClean(standaloneTs);
        assertStrictTypeChecks(standaloneTs);

        const embeddedTs = generateTsBridge(module, { embedWasm: wasm });
        assertOxlintAndZeroDepClean(embeddedTs);
        assertStrictTypeChecks(embeddedTs);

        const handlers = { kv: { lookup: (k: string) => `val:${k}` } };

        const sMod = loadTranspiledModule(standaloneTs) as {
            loadBridge: (src: Uint8Array | WebAssembly.Module, h: typeof handlers) => Promise<{ resolveKey: (k: string) => string }>;
            loadBridgeSync: (src: Uint8Array | WebAssembly.Module, h: typeof handlers) => { resolveKey: (k: string) => string };
        };
        expect((await sMod.loadBridge(precompiled, handlers)).resolveKey("alpha")).toBe("val:alpha");
        expect(sMod.loadBridgeSync(precompiled, handlers).resolveKey("beta")).toBe("val:beta");

        const eMod = loadTranspiledModule(embeddedTs) as {
            getEmbeddedWasmModule: () => WebAssembly.Module;
            loadBridge: (h: typeof handlers, opts?: unknown, src?: Uint8Array | WebAssembly.Module) => Promise<{ resolveKey: (k: string) => string }>;
            loadBridgeSync: (h: typeof handlers, opts?: unknown, src?: Uint8Array | WebAssembly.Module) => { resolveKey: (k: string) => string };
        };
        const m1 = eMod.getEmbeddedWasmModule();
        const m2 = eMod.getEmbeddedWasmModule();
        expect(m1).toBe(m2);
        expect((await eMod.loadBridge(handlers)).resolveKey("one")).toBe("val:one");
        expect(eMod.loadBridgeSync(handlers).resolveKey("two")).toBe("val:two");
        expect(eMod.loadBridgeSync(handlers, undefined, precompiled).resolveKey("three")).toBe("val:three");
    });
});

// =============================================================================
// 2. paramNames & Void Return Type (p7-4b)
// =============================================================================

describe("p7-4 (b): paramNames in HostImports and Void return type", () => {
    it("emits named parameters from paramNames (with safe reserved-word escaping and argN fallback) and Void return types for exports & host imports", async () => {
        // Construct AST using runtime shape for Void & paramNames (forward-compatible with R7-3)
        const mod = {
            kind: "module",
            id: "mod-void-params",
            name: "void_and_names",
            imports: [
                {
                    kind: "import",
                    id: "imp-1",
                    module: "logger",
                    names: ["emitEvent", "partialNames", "unnamed"],
                    types: {
                        emitEvent: {
                            kind: "fn_type",
                            params: [
                                { kind: "basic", name: "Int" },
                                { kind: "basic", name: "String" },
                                { kind: "basic", name: "Bool" },
                            ],
                            paramNames: ["level", "message", "default"],
                            effects: ["io"],
                            returnType: { kind: "basic", name: "Void" },
                        },
                        partialNames: {
                            kind: "fn_type",
                            params: [
                                { kind: "basic", name: "String" },
                                { kind: "basic", name: "Int" },
                            ],
                            paramNames: ["topic"],
                            effects: ["io"],
                            returnType: { kind: "basic", name: "Void" },
                        },
                        unnamed: {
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
                    id: "fn-notify",
                    name: "notify",
                    export: true,
                    params: [
                        { kind: "param", id: "p-1", name: "level", type: { kind: "basic", name: "Int" } },
                        { kind: "param", id: "p-2", name: "msg", type: { kind: "basic", name: "String" } },
                        { kind: "param", id: "p-3", name: "urgent", type: { kind: "basic", name: "Bool" } },
                    ],
                    effects: ["io"],
                    returnType: { kind: "basic", name: "Void" },
                    contracts: [],
                    body: [{ kind: "literal", id: "l-1", value: 0 }],
                },
                {
                    kind: "fn",
                    id: "fn-ping",
                    name: "ping",
                    export: true,
                    params: [{ kind: "param", id: "p-4", name: "code", type: { kind: "basic", name: "Int" } }],
                    effects: ["io"],
                    returnType: { kind: "basic", name: "Void" },
                    contracts: [],
                    body: [{ kind: "literal", id: "l-2", value: 0 }],
                },
            ],
        } as unknown as EdictModule;

        // ABI manifest marks Void exports as "void"
        const manifest = buildAbiManifest(mod);
        expect(manifest.exports).toEqual([
            { name: "notify", params: ["i32", "i32", "i32"], returnType: "void" },
            { name: "ping", params: ["i32"], returnType: "void" },
        ]);

        // Hand-assemble matching WASM module with real void imports & void exports
        const m = new binaryen.Module();
        addStandardHeapRuntime(m);
        m.addFunctionImport(
            "emitEvent",
            "logger",
            "emitEvent",
            binaryen.createType([binaryen.i32, binaryen.i32, binaryen.i32]),
            binaryen.none,
        );
        m.addFunctionImport(
            "partialNames",
            "logger",
            "partialNames",
            binaryen.createType([binaryen.i32, binaryen.i32]),
            binaryen.none,
        );
        m.addFunctionImport(
            "unnamed",
            "logger",
            "unnamed",
            binaryen.createType([binaryen.i32]),
            binaryen.none,
        );
        m.addFunction(
            "notify",
            binaryen.createType([binaryen.i32, binaryen.i32, binaryen.i32]),
            binaryen.none,
            [],
            m.block(null, [
                m.call(
                    "emitEvent",
                    [
                        m.local.get(0, binaryen.i32),
                        m.local.get(1, binaryen.i32),
                        m.local.get(2, binaryen.i32),
                    ],
                    binaryen.none,
                ),
                m.call(
                    "partialNames",
                    [m.local.get(1, binaryen.i32), m.local.get(0, binaryen.i32)],
                    binaryen.none,
                ),
            ]),
        );
        m.addFunctionExport("notify", "notify");

        m.addFunction(
            "ping",
            binaryen.createType([binaryen.i32]),
            binaryen.none,
            [],
            m.call("unnamed", [m.local.get(0, binaryen.i32)], binaryen.none),
        );
        m.addFunctionExport("ping", "ping");

        m.addFunction("__abi_hash", binaryen.none, binaryen.i32, [], m.i32.const(manifest.abiHash));
        m.addFunctionExport("__abi_hash", "__abi_hash");

        expect(m.validate()).toBe(true);
        const wasm = m.emitBinary();
        m.dispose();

        const tsCode = generateTsBridge(mod, { embedWasm: wasm, asyncHostImports: true });
        assertOxlintAndZeroDepClean(tsCode);
        assertStrictTypeChecks(tsCode);

        // Verify named parameters in HostImports & AsyncHostImports
        expect(tsCode).toContain("emitEvent(level: number, message: string, _default: boolean): void;");
        expect(tsCode).toContain("partialNames(topic: string, arg1: number): void;");
        expect(tsCode).toContain("unnamed(arg0: number): void;");
        expect(tsCode).toContain("emitEvent(level: number, message: string, _default: boolean): void | Promise<void>;");
        expect(tsCode).toContain("notify(level: number, msg: string, urgent: boolean): void;");
        expect(tsCode).toContain("ping(code: number): void;");
        expect(tsCode).toContain("notify(level: number, msg: string, urgent: boolean): Promise<void>;");

        // Execute synchronously
        const events: unknown[] = [];
        const loaded = loadTranspiledModule(tsCode) as {
            loadBridgeSync: (h: {
                logger: {
                    emitEvent: (l: number, msg: string, d: boolean) => void;
                    partialNames: (topic: string, code: number) => void;
                    unnamed: (code: number) => void;
                };
            }) => {
                notify: (l: number, msg: string, u: boolean) => void;
                ping: (code: number) => void;
            };
            loadAsyncBridge: (h: {
                logger: {
                    emitEvent: (l: number, msg: string, d: boolean) => void | Promise<void>;
                    partialNames: (topic: string, code: number) => void | Promise<void>;
                    unnamed: (code: number) => void | Promise<void>;
                };
            }) => Promise<{
                notify: (l: number, msg: string, u: boolean) => Promise<void>;
                ping: (code: number) => Promise<void>;
            }>;
        };

        const bridge = loaded.loadBridgeSync({
            logger: {
                emitEvent: (l, msg, d) => {
                    events.push(["emit", l, msg, d]);
                },
                partialNames: (topic, code) => {
                    events.push(["partial", topic, code]);
                },
                unnamed: (code) => {
                    events.push(["unnamed", code]);
                },
            },
        });

        expect(bridge.notify(2, "booted", true)).toBeUndefined();
        expect(bridge.ping(204)).toBeUndefined();
        expect(events).toEqual([
            ["emit", 2, "booted", true],
            ["partial", "booted", 2],
            ["unnamed", 204],
        ]);

        // Execute asynchronously via JSPI with Void Promise-returning host handlers (Node 24+/JSPI runtimes)
        if (HAS_JSPI) {
            const asyncEvents: unknown[] = [];
            const asyncBridge = await loaded.loadAsyncBridge({
                logger: {
                    emitEvent: async (l, msg, d) => {
                        await new Promise((r) => setTimeout(r, 5));
                        asyncEvents.push(["async-emit", l, msg, d]);
                    },
                    partialNames: async (topic, code) => {
                        await new Promise((r) => setTimeout(r, 5));
                        asyncEvents.push(["async-partial", topic, code]);
                    },
                    unnamed: (code) => {
                        asyncEvents.push(["sync-unnamed", code]);
                    },
                },
            });
            expect(await asyncBridge.notify(3, "ready", false)).toBeUndefined();
            expect(await asyncBridge.ping(200)).toBeUndefined();
            expect(asyncEvents).toEqual([
                ["async-emit", 3, "ready", false],
                ["async-partial", "ready", 3],
                ["sync-unnamed", 200],
            ]);
        } else {
            await expect(
                loaded.loadAsyncBridge({
                    logger: {
                        emitEvent: () => undefined,
                        partialNames: () => undefined,
                        unnamed: () => undefined,
                    },
                }),
            ).rejects.toThrow(/WebAssembly JSPI \(WebAssembly\.Suspending\) is required/);
        }
    });
});

// =============================================================================
// 3. Bytes (Uint8Array) Bidirectional ABI Marshalling (p7-4b)
// =============================================================================

describe("p7-4 (b): Bytes (Uint8Array) bidirectional ABI marshalling", () => {
    it("marshals Bytes across exports, HostImports, Record, Enum, Option<Bytes>, Result<Bytes, String>, Array<Bytes>, and Tuple, preserving binary data & surviving autoResetHeap", async () => {
        const BYTES = { kind: "basic", name: "Bytes" };
        const STR = { kind: "basic", name: "String" };
        const INT = { kind: "basic", name: "Int" };

        const mod = {
            kind: "module",
            id: "mod-bytes-full",
            name: "bytes_codec",
            imports: [
                {
                    kind: "import",
                    id: "imp-codec",
                    module: "codec",
                    names: ["transformBytes", "transformPacket", "transformFrame", "transformBatch"],
                    types: {
                        transformBytes: {
                            kind: "fn_type",
                            params: [BYTES],
                            paramNames: ["input"],
                            effects: ["reads"],
                            returnType: BYTES,
                        },
                        transformPacket: {
                            kind: "fn_type",
                            params: [{ kind: "named", name: "Packet" }],
                            paramNames: ["pkt"],
                            effects: ["reads"],
                            returnType: { kind: "named", name: "Packet" },
                        },
                        transformFrame: {
                            kind: "fn_type",
                            params: [
                                { kind: "named", name: "Frame" },
                                { kind: "option", inner: BYTES },
                                { kind: "result", ok: BYTES, err: STR },
                            ],
                            paramNames: ["frame", "opt", "res"],
                            effects: ["reads"],
                            returnType: {
                                kind: "tuple",
                                elements: [
                                    { kind: "named", name: "Frame" },
                                    { kind: "option", inner: BYTES },
                                    { kind: "result", ok: BYTES, err: STR },
                                ],
                            },
                        },
                        transformBatch: {
                            kind: "fn_type",
                            params: [{ kind: "array", element: BYTES }],
                            paramNames: ["chunks"],
                            effects: ["reads"],
                            returnType: { kind: "array", element: BYTES },
                        },
                    },
                },
            ],
            definitions: [
                {
                    kind: "record",
                    id: "rec-pkt",
                    name: "Packet",
                    fields: [
                        { kind: "field", id: "f-id", name: "seq", type: INT },
                        { kind: "field", id: "f-data", name: "payload", type: BYTES },
                        { kind: "field", id: "f-tag", name: "label", type: STR },
                    ],
                },
                {
                    kind: "enum",
                    id: "en-frame",
                    name: "Frame",
                    variants: [
                        { kind: "variant", id: "v-empty", name: "Empty", fields: [] },
                        {
                            kind: "variant",
                            id: "v-bin",
                            name: "Binary",
                            fields: [
                                { kind: "field", id: "vf-1", name: "body", type: BYTES },
                                { kind: "field", id: "vf-2", name: "flags", type: INT },
                            ],
                        },
                    ],
                },
                {
                    kind: "fn",
                    id: "fn-raw",
                    name: "roundtripBytes",
                    export: true,
                    params: [{ kind: "param", id: "p-b", name: "raw", type: BYTES }],
                    effects: ["reads"],
                    returnType: BYTES,
                    contracts: [],
                    body: [{ kind: "ident", id: "i-b", name: "raw" }],
                },
                {
                    kind: "fn",
                    id: "fn-pkt",
                    name: "roundtripPacket",
                    export: true,
                    params: [{ kind: "param", id: "p-p", name: "pkt", type: { kind: "named", name: "Packet" } }],
                    effects: ["reads"],
                    returnType: { kind: "named", name: "Packet" },
                    contracts: [],
                    body: [{ kind: "ident", id: "i-p", name: "pkt" }],
                },
                {
                    kind: "fn",
                    id: "fn-frame",
                    name: "roundtripComplex",
                    export: true,
                    params: [
                        { kind: "param", id: "p-f", name: "frame", type: { kind: "named", name: "Frame" } },
                        { kind: "param", id: "p-o", name: "opt", type: { kind: "option", inner: BYTES } },
                        { kind: "param", id: "p-r", name: "res", type: { kind: "result", ok: BYTES, err: STR } },
                    ],
                    effects: ["reads"],
                    returnType: {
                        kind: "tuple",
                        elements: [
                            { kind: "named", name: "Frame" },
                            { kind: "option", inner: BYTES },
                            { kind: "result", ok: BYTES, err: STR },
                        ],
                    },
                    contracts: [],
                    body: [{ kind: "literal", id: "l-0", value: 0 }],
                },
                {
                    kind: "fn",
                    id: "fn-batch",
                    name: "roundtripBatch",
                    export: true,
                    params: [{ kind: "param", id: "p-a", name: "chunks", type: { kind: "array", element: BYTES } }],
                    effects: ["reads"],
                    returnType: { kind: "array", element: BYTES },
                    contracts: [],
                    body: [{ kind: "ident", id: "i-a", name: "chunks" }],
                },
            ],
        } as unknown as EdictModule;

        const manifest = buildAbiManifest(mod);

        // Build matching WASM module that forwards every export through its corresponding host import
        const m = new binaryen.Module();
        addStandardHeapRuntime(m);
        m.addFunctionImport("transformBytes", "codec", "transformBytes", binaryen.createType([binaryen.i32]), binaryen.i32);
        m.addFunctionImport("transformPacket", "codec", "transformPacket", binaryen.createType([binaryen.i32]), binaryen.i32);
        m.addFunctionImport(
            "transformFrame",
            "codec",
            "transformFrame",
            binaryen.createType([binaryen.i32, binaryen.i32, binaryen.i32]),
            binaryen.i32,
        );
        m.addFunctionImport("transformBatch", "codec", "transformBatch", binaryen.createType([binaryen.i32]), binaryen.i32);

        m.addFunction(
            "roundtripBytes",
            binaryen.createType([binaryen.i32]),
            binaryen.i32,
            [],
            m.call("transformBytes", [m.local.get(0, binaryen.i32)], binaryen.i32),
        );
        m.addFunctionExport("roundtripBytes", "roundtripBytes");

        m.addFunction(
            "roundtripPacket",
            binaryen.createType([binaryen.i32]),
            binaryen.i32,
            [],
            m.call("transformPacket", [m.local.get(0, binaryen.i32)], binaryen.i32),
        );
        m.addFunctionExport("roundtripPacket", "roundtripPacket");

        m.addFunction(
            "roundtripComplex",
            binaryen.createType([binaryen.i32, binaryen.i32, binaryen.i32]),
            binaryen.i32,
            [],
            m.call(
                "transformFrame",
                [
                    m.local.get(0, binaryen.i32),
                    m.local.get(1, binaryen.i32),
                    m.local.get(2, binaryen.i32),
                ],
                binaryen.i32,
            ),
        );
        m.addFunctionExport("roundtripComplex", "roundtripComplex");

        m.addFunction(
            "roundtripBatch",
            binaryen.createType([binaryen.i32]),
            binaryen.i32,
            [],
            m.call("transformBatch", [m.local.get(0, binaryen.i32)], binaryen.i32),
        );
        m.addFunctionExport("roundtripBatch", "roundtripBatch");

        m.addFunction("__abi_hash", binaryen.none, binaryen.i32, [], m.i32.const(manifest.abiHash));
        m.addFunctionExport("__abi_hash", "__abi_hash");

        expect(m.validate()).toBe(true);
        const wasm = m.emitBinary();
        m.dispose();

        const tsCode = generateTsBridge(mod, { embedWasm: wasm });
        assertOxlintAndZeroDepClean(tsCode);
        assertStrictTypeChecks(tsCode);

        // Verify exact generated types & deduplication
        expect(tsCode).toContain("payload: Uint8Array;");
        expect(tsCode).toContain("transformBytes(input: Uint8Array): Uint8Array;");
        expect(tsCode).toContain("roundtripBatch(chunks: Array<Uint8Array>): Array<Uint8Array>;");
        expect(countOccurrences(tsCode, /\bfunction __readBytes\b/g)).toBe(1);
        expect(countOccurrences(tsCode, /\bfunction __writeBytes\b/g)).toBe(1);
        expect(countOccurrences(tsCode, /\bfunction __alloc\b/g)).toBe(1);

        type Packet = { seq: number; payload: Uint8Array; label: string };
        type Frame = { tag: "Empty" } | { tag: "Binary"; body: Uint8Array; flags: number };
        type Res<T, E> = { ok: true; value: T } | { ok: false; error: E };

        const invertBytes = (b: Uint8Array): Uint8Array => {
            const out = new Uint8Array(b.byteLength);
            for (let i = 0; i < b.byteLength; i++) out[i] = (b[i] ?? 0) ^ 0xff;
            return out;
        };

        const loaded = loadTranspiledModule(tsCode) as {
            loadBridgeSync: (
                h: {
                    codec: {
                        transformBytes: (input: Uint8Array) => Uint8Array;
                        transformPacket: (pkt: Packet) => Packet;
                        transformFrame: (
                            frame: Frame,
                            opt: Uint8Array | null,
                            res: Res<Uint8Array, string>,
                        ) => [Frame, Uint8Array | null, Res<Uint8Array, string>];
                        transformBatch: (chunks: Uint8Array[]) => Uint8Array[];
                    };
                },
                opts?: { autoResetHeap?: boolean },
            ) => {
                roundtripBytes: (raw: Uint8Array) => Uint8Array;
                roundtripPacket: (pkt: Packet) => Packet;
                roundtripComplex: (
                    frame: Frame,
                    opt: Uint8Array | null,
                    res: Res<Uint8Array, string>,
                ) => [Frame, Uint8Array | null, Res<Uint8Array, string>];
                roundtripBatch: (chunks: Uint8Array[]) => Uint8Array[];
            };
        };

        const bridge = loaded.loadBridgeSync(
            {
                codec: {
                    transformBytes: (input) => new Uint8Array([...input, 0x00, 0xff]),
                    transformPacket: (pkt) => ({
                        seq: pkt.seq + 1,
                        payload: invertBytes(pkt.payload),
                        label: `ack:${pkt.label}`,
                    }),
                    transformFrame: (frame, opt, res) => [
                        frame.tag === "Binary"
                            ? { tag: "Binary", body: invertBytes(frame.body), flags: frame.flags | 1 }
                            : { tag: "Empty" },
                        opt ? invertBytes(opt) : null,
                        res.ok ? { ok: true, value: invertBytes(res.value) } : { ok: false, error: `err:${res.error}` },
                    ],
                    transformBatch: (chunks) => chunks.map((c) => new Uint8Array(c).reverse()),
                },
            },
            { autoResetHeap: true },
        );

        // Raw binary with 0x00, 0xFF, and invalid UTF-8 sequences
        const tricky = new Uint8Array([0x00, 0x80, 0xc0, 0xaf, 0xfe, 0xff, 0x01]);
        const firstResult = bridge.roundtripBytes(tricky);
        expect(firstResult).toBeInstanceOf(Uint8Array);
        expect(Array.from(firstResult)).toEqual([0x00, 0x80, 0xc0, 0xaf, 0xfe, 0xff, 0x01, 0x00, 0xff]);

        // Overwrite WASM heap with a completely different call — firstResult MUST remain untouched (copied via slice!)
        const secondResult = bridge.roundtripBytes(new Uint8Array([0x41, 0x42, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48]));
        expect(Array.from(secondResult)).toEqual([0x41, 0x42, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x00, 0xff]);
        expect(Array.from(firstResult)).toEqual([0x00, 0x80, 0xc0, 0xaf, 0xfe, 0xff, 0x01, 0x00, 0xff]);

        // Empty Uint8Array
        expect(Array.from(bridge.roundtripBytes(new Uint8Array(0)))).toEqual([0x00, 0xff]);

        // Subarray view with non-zero byteOffset
        const parentBuf = new Uint8Array([0x11, 0x22, 0x00, 0xff, 0xee, 0x33]);
        const sliceView = parentBuf.subarray(2, 5);
        expect(Array.from(bridge.roundtripBytes(sliceView))).toEqual([0x00, 0xff, 0xee, 0x00, 0xff]);

        // Record containing Bytes
        const pktRes = bridge.roundtripPacket({
            seq: 10,
            payload: new Uint8Array([0x00, 0xaa, 0xff]),
            label: "bin",
        });
        expect(pktRes.seq).toBe(11);
        expect(pktRes.label).toBe("ack:bin");
        expect(Array.from(pktRes.payload)).toEqual([0xff, 0x55, 0x00]);

        // Enum + Option<Bytes> + Result<Bytes, String> + Tuple
        const [f1, o1, r1] = bridge.roundtripComplex(
            { tag: "Binary", body: new Uint8Array([0x00, 0x0f, 0xf0, 0xff]), flags: 4 },
            new Uint8Array([0x12, 0x00, 0xfe]),
            { ok: true, value: new Uint8Array([0xff, 0x00]) },
        );
        expect(f1.tag).toBe("Binary");
        if (f1.tag === "Binary") {
            expect(f1.flags).toBe(5);
            expect(Array.from(f1.body)).toEqual([0xff, 0xf0, 0x0f, 0x00]);
        }
        expect(o1).not.toBeNull();
        expect(Array.from(o1!)).toEqual([0xed, 0xff, 0x01]);
        expect(r1.ok).toBe(true);
        if (r1.ok) {
            expect(Array.from(r1.value)).toEqual([0x00, 0xff]);
        }

        // Empty enum + None + Err
        const [f2, o2, r2] = bridge.roundtripComplex(
            { tag: "Empty" },
            null,
            { ok: false, error: "corrupt" },
        );
        expect(f2).toEqual({ tag: "Empty" });
        expect(o2).toBeNull();
        expect(r2).toEqual({ ok: false, error: "err:corrupt" });

        // Array<Bytes>
        const batchRes = bridge.roundtripBatch([
            new Uint8Array([0x00, 0x01, 0xff]),
            new Uint8Array(0),
            new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
        ]);
        expect(batchRes.map((b) => Array.from(b))).toEqual([
            [0xff, 0x01, 0x00],
            [],
            [0xef, 0xbe, 0xad, 0xde],
        ]);
    });

    it("emits zero __readBytes/__writeBytes helpers for modules that do not use Bytes", async () => {
        const nonBytesAst = {
            kind: "module",
            name: "no_bytes_overhead",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    name: "echo",
                    export: true,
                    params: [{ kind: "param", name: "s", type: { kind: "basic", name: "String" } }],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "String" },
                    contracts: [],
                    body: [{ kind: "ident", name: "s" }],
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
        const { module } = await checkAndCompile(nonBytesAst);
        const tsCode = generateTsBridge(module);
        assertOxlintAndZeroDepClean(tsCode);
        assertStrictTypeChecks(tsCode);
        expect(tsCode).not.toContain("__readBytes");
        expect(tsCode).not.toContain("__writeBytes");
    });
});

// =============================================================================
// 4. Runtime Helper Deduplication (p7-4c)
// =============================================================================

describe("p7-4 (c): Runtime helper deduplication in host-importing bridges", () => {
    it("emits __alloc, __syncViews, __readString, __writeString, and record/enum helpers AT MOST ONCE across createHostImports, createBridge, createAsyncHostImports, and createAsyncBridge", async () => {
        const ast = {
            kind: "module",
            name: "dedup_check",
            imports: [
                {
                    kind: "import",
                    module: "svc",
                    names: ["processEntry"],
                    types: {
                        processEntry: {
                            kind: "fn_type",
                            params: [
                                { kind: "basic", name: "String" },
                                { kind: "named", name: "Entry" },
                                { kind: "named", name: "Kind" },
                            ],
                            effects: ["io"],
                            returnType: { kind: "named", name: "Entry" },
                        },
                    },
                },
            ],
            definitions: [
                {
                    kind: "record",
                    name: "Entry",
                    fields: [
                        { kind: "field", name: "title", type: { kind: "basic", name: "String" } },
                        { kind: "field", name: "score", type: { kind: "basic", name: "Int" } },
                    ],
                },
                {
                    kind: "enum",
                    name: "Kind",
                    variants: [
                        { kind: "variant", name: "Fast", fields: [] },
                        { kind: "variant", name: "Tagged", fields: [{ kind: "field", name: "note", type: { kind: "basic", name: "String" } }] },
                    ],
                },
                {
                    kind: "fn",
                    name: "handle",
                    export: true,
                    params: [
                        { kind: "param", name: "name", type: { kind: "basic", name: "String" } },
                        { kind: "param", name: "entry", type: { kind: "named", name: "Entry" } },
                        { kind: "param", name: "k", type: { kind: "named", name: "Kind" } },
                    ],
                    effects: ["io"],
                    returnType: { kind: "named", name: "Entry" },
                    contracts: [],
                    body: [
                        {
                            kind: "call",
                            fn: { kind: "ident", name: "processEntry" },
                            args: [
                                { kind: "ident", name: "name" },
                                { kind: "ident", name: "entry" },
                                { kind: "ident", name: "k" },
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

        const { module, wasm } = await checkAndCompile(ast);

        for (const asyncHostImports of [false, true]) {
            const tsCode = generateTsBridge(module, { embedWasm: wasm, asyncHostImports });
            assertOxlintAndZeroDepClean(tsCode);
            assertStrictTypeChecks(tsCode);

            expect(countOccurrences(tsCode, /\bfunction __createBridgeRuntime\b/g)).toBe(1);
            expect(countOccurrences(tsCode, /\bfunction __syncViews\b/g)).toBe(1);
            expect(countOccurrences(tsCode, /\bfunction __alloc\b/g)).toBe(1);
            expect(countOccurrences(tsCode, /\bfunction __readString\b/g)).toBe(1);
            expect(countOccurrences(tsCode, /\bfunction __writeString\b/g)).toBe(1);
            expect(countOccurrences(tsCode, /\bfunction __readRecord_Entry\b/g)).toBe(1);
            expect(countOccurrences(tsCode, /\bfunction __writeRecord_Entry\b/g)).toBe(1);
            expect(countOccurrences(tsCode, /\bfunction __readEnum_Kind\b/g)).toBe(1);
            expect(countOccurrences(tsCode, /\bfunction __writeEnum_Kind\b/g)).toBe(1);
        }
    });
});

// =============================================================================
// 5. Live WebAssembly JSPI End-to-End Execution (p7-5)
// =============================================================================

describe("p7-5 [P2]: Async / Promise host imports via WebAssembly JSPI (asyncHostImports)", () => {
    const asyncWorkflowAst = {
        kind: "module",
        name: "async_pipeline",
        imports: [
            {
                kind: "import",
                module: "http",
                names: ["fetch"],
                types: {
                    fetch: {
                        kind: "fn_type",
                        params: [{ kind: "basic", name: "String" }],
                        effects: ["io"],
                        returnType: { kind: "basic", name: "String" },
                    },
                },
            },
            {
                kind: "import",
                module: "store",
                names: ["put"],
                types: {
                    put: {
                        kind: "fn_type",
                        params: [
                            { kind: "basic", name: "String" },
                            { kind: "basic", name: "String" },
                        ],
                        effects: ["io"],
                        returnType: { kind: "basic", name: "Int" },
                    },
                },
            },
        ],
        definitions: [
            {
                kind: "fn",
                name: "fetchAndSave",
                export: true,
                params: [
                    { kind: "param", name: "key", type: { kind: "basic", name: "String" } },
                    { kind: "param", name: "url", type: { kind: "basic", name: "String" } },
                ],
                effects: ["io"],
                returnType: { kind: "basic", name: "String" },
                contracts: [],
                body: [
                    {
                        kind: "let",
                        name: "body",
                        value: {
                            kind: "call",
                            fn: { kind: "ident", name: "fetch" },
                            args: [{ kind: "ident", name: "url" }],
                        },
                    },
                    {
                        kind: "let",
                        name: "written",
                        value: {
                            kind: "call",
                            fn: { kind: "ident", name: "put" },
                            args: [
                                { kind: "ident", name: "key" },
                                { kind: "ident", name: "body" },
                            ],
                        },
                    },
                    {
                        kind: "string_interp",
                        parts: [
                            { kind: "ident", name: "body" },
                            { kind: "literal", value: "#len=" },
                            { kind: "ident", name: "written" },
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
                body: [{ kind: "literal", value: 99 }],
            },
        ],
    };

    it("suspends real Edict-compiled WASM on real Promises, resumes with async results, resets heap, and supports sync handlers + standalone mode", async () => {
        const { module, wasm } = await checkAndCompile(asyncWorkflowAst);

        // Embedded + asyncHostImports
        const embeddedTs = generateTsBridge(module, {
            embedWasm: wasm,
            asyncHostImports: true,
        });
        assertOxlintAndZeroDepClean(embeddedTs);
        expect(embeddedTs).toContain("export interface AsyncHostImports {");
        expect(embeddedTs).toContain("export interface AsyncEdictBridge {");
        expect(embeddedTs).toContain("export function createAsyncHostImports(");
        expect(embeddedTs).toContain("export function createAsyncBridge(");
        expect(embeddedTs).toContain("export async function loadAsyncBridge(");

        assertStrictTypeChecks([
            embeddedTs,
            `export async function __checkAsyncTypes(h: AsyncHostImports): Promise<string> {`,
            `    const b1: AsyncEdictBridge = await loadAsyncBridge(h);`,
            `    const b2: AsyncEdictBridge = await loadAsyncBridge(h, { autoResetHeap: true }, getEmbeddedWasmModule());`,
            `    const n: number = await b1.main();`,
            `    b2.resetHeap();`,
            `    return (await b1.fetchAndSave("k", "u")) + String(n);`,
            `}`,
        ].join("\n"));

        const mod = loadTranspiledModule(embeddedTs) as {
            createAsyncHostImports: (
                h: {
                    http: { fetch: (url: string) => string | Promise<string> };
                    store: { put: (key: string, val: string) => number | Promise<number> };
                },
                getInst: () => WebAssembly.Instance,
            ) => WebAssembly.Imports;
            createAsyncBridge: (
                inst: WebAssembly.Instance,
                opts?: { autoResetHeap?: boolean },
            ) => {
                fetchAndSave: (key: string, url: string) => Promise<string>;
                main: () => Promise<number>;
                resetHeap: () => void;
            };
            loadAsyncBridge: (
                h: {
                    http: { fetch: (url: string) => string | Promise<string> };
                    store: { put: (key: string, val: string) => number | Promise<number> };
                },
                opts?: { autoResetHeap?: boolean },
                src?: Uint8Array | WebAssembly.Module,
            ) => Promise<{
                fetchAndSave: (key: string, url: string) => Promise<string>;
                main: () => Promise<number>;
                resetHeap: () => void;
            }>;
            getEmbeddedWasmModule: () => WebAssembly.Module;
        };

        // 1. Live JSPI via loadAsyncBridge() with REAL async setTimeout Promises (Node 24+/JSPI runtimes)
        if (HAS_JSPI) {
            const saved = new Map<string, string>();
            const trace: string[] = [];
            const asyncBridge = await mod.loadAsyncBridge({
                http: {
                    fetch: async (url) => {
                        trace.push(`fetch:start:${url}`);
                        await new Promise((r) => setTimeout(r, 5));
                        trace.push(`fetch:done:${url}`);
                        return `async:${url}`;
                    },
                },
                store: {
                    put: async (key, val) => {
                        trace.push(`put:start:${key}`);
                        await new Promise((r) => setTimeout(r, 5));
                        saved.set(key, val);
                        trace.push(`put:done:${key}`);
                        return val.length;
                    },
                },
            });

            const res = await asyncBridge.fetchAndSave("item-1", "https://example.test/data");
            expect(res).toBe("async:https://example.test/data#len=31");
            expect(saved.get("item-1")).toBe("async:https://example.test/data");
            expect(trace).toEqual([
                "fetch:start:https://example.test/data",
                "fetch:done:https://example.test/data",
                "put:start:item-1",
                "put:done:item-1",
            ]);
            expect(await asyncBridge.main()).toBe(99);

            // 2. Verify heap is cleanly reset after every async JSPI call AND after rejection
            let rawInst: WebAssembly.Instance | null = null;
            let shouldFail = false;
            const jspiImports = mod.createAsyncHostImports(
                {
                    http: {
                        fetch: async (url) => {
                            await new Promise((r) => setTimeout(r, 2));
                            if (shouldFail) throw new Error(`network_down:${url}`);
                            return `fetched:${url}:${"z".repeat(128)}`;
                        },
                    },
                    store: {
                        put: (_key, val) => val.length, // synchronous handler also accepted!
                    },
                },
                () => {
                    if (!rawInst) throw new Error("not ready");
                    return rawInst;
                },
            );
            rawInst = await WebAssembly.instantiate(mod.getEmbeddedWasmModule(), jspiImports);
            const getHeapPtr = rawInst.exports.__get_heap_ptr as () => number;
            const initialHeap = getHeapPtr();

            const inspectedBridge = mod.createAsyncBridge(rawInst, { autoResetHeap: true });
            for (let i = 0; i < 10; i++) {
                const out = await inspectedBridge.fetchAndSave(`k-${i}`, `https://example.test/${i}`);
                expect(out).toBe(`fetched:https://example.test/${i}:${"z".repeat(128)}#len=${`fetched:https://example.test/${i}:${"z".repeat(128)}`.length}`);
                expect(getHeapPtr()).toBe(initialHeap);
            }

            // Rejection resets heap via finally and propagates the host error
            shouldFail = true;
            await expect(inspectedBridge.fetchAndSave("k-err", "https://bad.test")).rejects.toThrow("network_down:https://bad.test");
            expect(getHeapPtr()).toBe(initialHeap);
        } else {
            await expect(
                mod.loadAsyncBridge({
                    http: { fetch: (u) => u },
                    store: { put: (_k, v) => v.length },
                }),
            ).rejects.toThrow(/WebAssembly JSPI \(WebAssembly\.Suspending\) is required/);
        }

        // 3. Standalone (non-embedded) loadAsyncBridge with custom interface names
        const standaloneAsyncTs = generateTsBridge(module, {
            bridgeInterfaceName: "PipelineBridge",
            hostImportsInterfaceName: "PipelineEnv",
            asyncHostImports: true,
        });
        assertOxlintAndZeroDepClean(standaloneAsyncTs);
        expect(standaloneAsyncTs).toContain("export interface AsyncPipelineEnv {");
        expect(standaloneAsyncTs).toContain("export interface AsyncPipelineBridge {");
        assertStrictTypeChecks(standaloneAsyncTs);

        if (HAS_JSPI) {
            const standaloneAsyncMod = loadTranspiledModule(standaloneAsyncTs) as {
                loadAsyncBridge: (
                    src: Uint8Array | WebAssembly.Module,
                    h: {
                        http: { fetch: (url: string) => string | Promise<string> };
                        store: { put: (key: string, val: string) => number | Promise<number> };
                    },
                ) => Promise<{ fetchAndSave: (k: string, u: string) => Promise<string> }>;
            };
            const bFromBytes = await standaloneAsyncMod.loadAsyncBridge(wasm, {
                http: { fetch: async (u) => `s:${u}` },
                store: { put: async (_k, v) => v.length },
            });
            expect(await bFromBytes.fetchAndSave("a", "b")).toBe("s:b#len=3");

            const bFromMod = await standaloneAsyncMod.loadAsyncBridge(
                new WebAssembly.Module(wasm as unknown as BufferSource),
                {
                    http: { fetch: (u) => `sync:${u}` },
                    store: { put: (_k, v) => v.length },
                },
            );
            expect(await bFromMod.fetchAndSave("a", "c")).toBe("sync:c#len=6");
        }
    });

    it("throws clear runtime errors when WebAssembly.Suspending or WebAssembly.promising is unavailable", async () => {
        const { module, wasm } = await checkAndCompile(asyncWorkflowAst);
        const tsCode = generateTsBridge(module, { embedWasm: wasm, asyncHostImports: true });
        const mod = loadTranspiledModule(tsCode) as {
            createAsyncHostImports: (h: unknown, getInst: () => WebAssembly.Instance) => WebAssembly.Imports;
            createAsyncBridge: (inst: WebAssembly.Instance) => unknown;
        };

        const wa = WebAssembly as unknown as Record<string, unknown>;
        const origSuspending = wa.Suspending;
        const origPromising = wa.promising;
        try {
            wa.Suspending = undefined;
            expect(() => mod.createAsyncHostImports({}, () => ({ exports: {} } as WebAssembly.Instance))).toThrow(
                /WebAssembly JSPI \(WebAssembly\.Suspending\) is required/,
            );

            wa.promising = undefined;
            expect(() => mod.createAsyncBridge({ exports: {} } as WebAssembly.Instance)).toThrow(
                /WebAssembly JSPI \(WebAssembly\.promising\) is required/,
            );
        } finally {
            wa.Suspending = origSuspending;
            wa.promising = origPromising;
        }
    });

    it("does not emit async host adapters when asyncHostImports is true on a pure zero-import module", async () => {
        const pureAst = {
            kind: "module",
            name: "pure_with_async_flag",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    name: "main",
                    params: [],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [{ kind: "literal", value: 1 }],
                },
            ],
        };
        const { module } = await checkAndCompile(pureAst);
        const tsCode = generateTsBridge(module, { asyncHostImports: true });
        assertOxlintAndZeroDepClean(tsCode);
        assertStrictTypeChecks(tsCode);
        expect(tsCode).not.toContain("AsyncHostImports");
        expect(tsCode).not.toContain("createAsyncHostImports");
        expect(tsCode).not.toContain("createAsyncBridge");
        expect(tsCode).not.toContain("loadAsyncBridge");
    });
});

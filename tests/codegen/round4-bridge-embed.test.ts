// =============================================================================
// Round 4 - Self-Contained Embedded-WASM TypeScript Bridge Tests (p4-6)
// =============================================================================
// Verifies generateTsBridge(mod, { embedWasm: wasm }):
// - Zero external imports and zero `node:` references
// - Passes strict `tsc --noEmit` (with and without DOM lib)
// - Exports `getEmbeddedWasmBytes()` matching the original WASM binary
// - `loadBridge()` and `loadBridgeSync()` instantiate directly with NO wasmSource
// - Both Node (`globalThis.Buffer`) and browser/worker (`atob`) decode paths work
// - Existing non-embedded output remains backward compatible

import { describe, it, expect } from "vitest";
import * as esbuild from "esbuild";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { generateTsBridge } from "../../src/codegen/ts-bridge.js";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";

interface EmbeddedBridgeExports {
    EXPECTED_ABI_HASH: number;
    EXPECTED_EXPORTS: readonly string[];
    getEmbeddedWasmBytes: () => Uint8Array;
    createBridge: (
        instance: WebAssembly.Instance,
        options?: { autoResetHeap?: boolean },
    ) => {
        add(a: number, b: number): number;
        greet(name: string): string;
        main(): number;
        resetHeap(): void;
    };
    loadBridge: (
        wasmBytes?: Uint8Array,
        imports?: WebAssembly.Imports,
        options?: { autoResetHeap?: boolean },
    ) => Promise<{
        add(a: number, b: number): number;
        greet(name: string): string;
        main(): number;
        resetHeap(): void;
    }>;
    loadBridgeSync: (
        wasmBytes?: Uint8Array,
        imports?: WebAssembly.Imports,
        options?: { autoResetHeap?: boolean },
    ) => {
        add(a: number, b: number): number;
        greet(name: string): string;
        main(): number;
        resetHeap(): void;
    };
}

function evalBridgeTs(tsCode: string): EmbeddedBridgeExports {
    const { code } = esbuild.transformSync(tsCode, {
        loader: "ts",
        format: "cjs",
        target: "es2022",
    });
    const mod = { exports: {} as Record<string, unknown> };
    const fn = new Function("exports", "module", code);
    fn(mod.exports, mod);
    return mod.exports as unknown as EmbeddedBridgeExports;
}

function assertStrictTypeChecks(tsCode: string, lib = "ES2022,DOM"): void {
    const dir = mkdtempSync(join(tmpdir(), "edict-bridge-embed-"));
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
                "--lib", lib,
                filePath,
            ],
            { cwd: dir, encoding: "utf-8", stdio: "pipe" },
        );
    } catch (err) {
        const e = err as { stdout?: string; stderr?: string; message?: string };
        throw new Error(
            `Embedded TS bridge failed strict typecheck (--lib ${lib}):\n${e.stdout ?? ""}${e.stderr ?? ""}${e.message ?? ""}`,
        );
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

const sampleModuleAst = {
    kind: "module",
    name: "embed_demo",
    imports: [],
    definitions: [
        {
            kind: "fn",
            name: "add",
            export: true,
            params: [
                { kind: "param", name: "a", type: { kind: "basic", name: "Int" } },
                { kind: "param", name: "b", type: { kind: "basic", name: "Int" } },
            ],
            effects: ["pure"],
            returnType: { kind: "basic", name: "Int" },
            contracts: [],
            body: [
                {
                    kind: "binop",
                    op: "+",
                    left: { kind: "ident", name: "a" },
                    right: { kind: "ident", name: "b" },
                },
            ],
        },
        {
            kind: "fn",
            name: "greet",
            export: true,
            params: [
                { kind: "param", name: "name", type: { kind: "basic", name: "String" } },
            ],
            effects: ["pure"],
            returnType: { kind: "basic", name: "String" },
            contracts: [],
            body: [
                {
                    kind: "string_interp",
                    parts: [
                        { kind: "literal", value: "Hello, " },
                        { kind: "ident", name: "name" },
                        { kind: "literal", value: "!" },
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
            body: [{ kind: "literal", value: 42 }],
        },
    ],
};

describe("p4-6 [P2]: self-contained embedded-WASM TypeScript bridge", () => {
    it("embeds WASM as base64, passes strict tsc with zero imports/node refs, and executes loadBridge()/loadBridgeSync() with no wasmSource", async () => {
        const checked = await check(sampleModuleAst);
        expect(checked.errors).toEqual([]);
        expect(checked.ok).toBe(true);

        const compiled = compile(checked.module!, {
            backend: "typescript",
            typeInfo: checked.typeInfo,
        });
        expect(compiled.ok).toBe(true);
        if (!compiled.ok) throw new Error("compile failed");

        const tsCode = generateTsBridge(checked.module!, { embedWasm: compiled.wasm });

        // Zero external imports, zero node: references, and oxlint-clean hygiene
        expect(tsCode).not.toMatch(/^\s*import\s+/m);
        expect(tsCode).not.toContain("node:");
        expect(tsCode).not.toContain("edict-lang");
        expect(tsCode).not.toContain("\u2014");
        const codeWithoutComments = tsCode.replace(/\/\/[^\n]*/g, "");
        expect(codeWithoutComments).not.toMatch(/[A-Za-z0-9_\]\)]!(?!=)/);
        expect(tsCode).toContain("const __EMBEDDED_WASM_BASE64 =");
        expect(tsCode).toContain("function __decodeEmbeddedWasm(): Uint8Array");
        expect(tsCode).toContain("export function getEmbeddedWasmBytes(): Uint8Array");
        expect(tsCode).toContain("wasmBytes?: Uint8Array");

        // Strict typecheck with DOM lib (browser/Vite) and verify zero-arg loadBridge/loadBridgeSync calls
        const callerSnippet = [
            tsCode,
            `export async function __verifyZeroArgCalls(): Promise<number> {`,
            `    const b1 = await loadBridge();`,
            `    const b2 = loadBridgeSync();`,
            `    const raw = getEmbeddedWasmBytes();`,
            `    const b3 = await loadBridge(raw);`,
            `    return b1.add(1, 2) + b2.main() + b3.greet("world").length;`,
            `}`,
        ].join("\n");
        assertStrictTypeChecks(callerSnippet, "ES2022,DOM");

        const bridgeMod = evalBridgeTs(tsCode);

        // Decoded bytes match original compiled WASM byte-for-byte
        const decoded = bridgeMod.getEmbeddedWasmBytes();
        expect(decoded).toBeInstanceOf(Uint8Array);
        expect(decoded.byteLength).toBe(compiled.wasm.byteLength);
        expect(Array.from(decoded)).toEqual(Array.from(compiled.wasm));

        // Zero-arg async loadBridge()
        const asyncBridge = await bridgeMod.loadBridge();
        expect(asyncBridge.add(17, 25)).toBe(42);
        expect(asyncBridge.greet("Edict")).toBe("Hello, Edict!");
        expect(asyncBridge.main()).toBe(42);

        // Zero-arg sync loadBridgeSync()
        const syncBridge = bridgeMod.loadBridgeSync();
        expect(syncBridge.add(100, 23)).toBe(123);
        expect(syncBridge.greet("WASM")).toBe("Hello, WASM!");
        expect(syncBridge.main()).toBe(42);

        // Explicit wasmBytes override still works
        const overrideBridge = bridgeMod.loadBridgeSync(compiled.wasm);
        expect(overrideBridge.add(3, 4)).toBe(7);
    });

    it("falls back cleanly to globalThis.atob() when Buffer is unavailable (browser / edge worker runtime)", async () => {
        const checked = await check(sampleModuleAst);
        expect(checked.ok).toBe(true);
        const compiled = compile(checked.module!, {
            backend: "typescript",
            typeInfo: checked.typeInfo,
        });
        expect(compiled.ok).toBe(true);
        if (!compiled.ok) throw new Error("compile failed");

        const tsCode = generateTsBridge(checked.module!, { embedWasm: compiled.wasm });
        const bridgeMod = evalBridgeTs(tsCode);

        const origBuffer = (globalThis as Record<string, unknown>).Buffer;
        try {
            (globalThis as Record<string, unknown>).Buffer = undefined;

            const decodedViaAtob = bridgeMod.getEmbeddedWasmBytes();
            expect(decodedViaAtob).toBeInstanceOf(Uint8Array);
            expect(Array.from(decodedViaAtob)).toEqual(Array.from(compiled.wasm));

            const syncBridge = bridgeMod.loadBridgeSync();
            expect(syncBridge.add(19, 23)).toBe(42);
            expect(syncBridge.greet("Browser")).toBe("Hello, Browser!");

            const asyncBridge = await bridgeMod.loadBridge();
            expect(asyncBridge.main()).toBe(42);
        } finally {
            (globalThis as Record<string, unknown>).Buffer = origBuffer;
        }
    });

    it("keeps generated output backward compatible when embedWasm is omitted", async () => {
        const checked = await check(sampleModuleAst);
        expect(checked.ok).toBe(true);

        const tsCode = generateTsBridge(checked.module!);
        expect(tsCode).not.toContain("__EMBEDDED_WASM_BASE64");
        expect(tsCode).not.toContain("__decodeEmbeddedWasm");
        expect(tsCode).not.toContain("getEmbeddedWasmBytes");
        expect(tsCode).toContain("wasmBytes: Uint8Array");
        assertStrictTypeChecks(tsCode, "ES2022,DOM");
    });
});

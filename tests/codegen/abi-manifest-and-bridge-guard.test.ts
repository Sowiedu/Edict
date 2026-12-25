// =============================================================================
// ABI Manifest & Silent ABI Drift Guard Tests
// =============================================================================

import { describe, it, expect } from "vitest";
import * as esbuild from "esbuild";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
    buildAbiManifest,
    computeAbiHash,
    generateTsBridge,
    type AbiManifest,
} from "../../src/codegen/ts-bridge.js";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import type { EdictModule } from "../../src/ast/nodes.js";

interface LoadedBridgeMod {
    EXPECTED_ABI_HASH: number;
    EXPECTED_EXPORTS: readonly string[];
    createBridge: (
        instance: WebAssembly.Instance,
        options?: { autoResetHeap?: boolean },
    ) => Record<string, (...args: unknown[]) => unknown>;
    loadBridge: (
        wasmBytes: Uint8Array,
        imports?: WebAssembly.Imports,
        options?: { autoResetHeap?: boolean },
    ) => Promise<Record<string, (...args: unknown[]) => unknown>>;
}

function loadBridgeFromTs(tsCode: string): LoadedBridgeMod {
    const { code } = esbuild.transformSync(tsCode, {
        loader: "ts",
        format: "cjs",
        target: "es2022",
    });
    const mod = { exports: {} as Record<string, unknown> };
    const fn = new Function("exports", "module", code);
    fn(mod.exports, mod);
    return mod.exports as unknown as LoadedBridgeMod;
}

function assertStrictTypeChecks(tsCode: string): void {
    const dir = mkdtempSync(join(tmpdir(), "edict-abi-guard-"));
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
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

const baseModuleAst = {
    kind: "module",
    id: "mod-abi-1",
    name: "abi_demo",
    imports: [],
    definitions: [
        {
            kind: "fn",
            id: "fn-helper",
            name: "internal_helper",
            params: [{ kind: "param", id: "p-h", name: "x", type: { kind: "basic", name: "Int" } }],
            effects: ["pure"],
            returnType: { kind: "basic", name: "Int" },
            contracts: [],
            body: [{ kind: "ident", id: "id-h", name: "x" }],
        },
        {
            kind: "fn",
            id: "fn-add",
            name: "add",
            export: true,
            params: [
                { kind: "param", id: "p-a", name: "a", type: { kind: "basic", name: "Int" } },
                { kind: "param", id: "p-b", name: "b", type: { kind: "basic", name: "Int" } },
            ],
            effects: ["pure"],
            returnType: { kind: "basic", name: "Int" },
            contracts: [],
            body: [
                {
                    kind: "binop",
                    id: "bin-1",
                    op: "+",
                    left: { kind: "ident", id: "id-a", name: "a" },
                    right: { kind: "ident", id: "id-b", name: "b" },
                },
            ],
        },
        {
            kind: "fn",
            id: "fn-scale",
            name: "scale",
            export: true,
            params: [
                { kind: "param", id: "p-s", name: "x", type: { kind: "basic", name: "Float" } },
            ],
            effects: ["pure"],
            returnType: { kind: "basic", name: "Float" },
            contracts: [],
            body: [
                {
                    kind: "binop",
                    id: "bin-2",
                    op: "*",
                    left: { kind: "ident", id: "id-s", name: "x" },
                    right: { kind: "literal", id: "lit-2", value: 2.5 },
                },
            ],
        },
        {
            kind: "fn",
            id: "fn-main",
            name: "main",
            params: [],
            effects: ["pure"],
            returnType: { kind: "basic", name: "Int" },
            contracts: [],
            body: [{ kind: "literal", id: "lit-main", value: 42 }],
        },
    ],
};

describe("buildAbiManifest & computeAbiHash", () => {
    it("produces a deterministic version-2 manifest with signed 32-bit FNV-1a hash", () => {
        const mod = baseModuleAst as unknown as EdictModule;
        const m1 = buildAbiManifest(mod);
        const m2 = buildAbiManifest(mod);

        expect(m1).toEqual(m2);
        expect(m1.abiVersion).toBe(2);
        expect(Number.isInteger(m1.abiHash)).toBe(true);
        expect(m1.abiHash).toBe(m1.abiHash | 0);
        expect(m1.exports).toEqual([
            { name: "add", params: ["i32", "i32"], returnType: "i32" },
            { name: "main", params: [], returnType: "i32" },
            { name: "scale", params: ["f64"], returnType: "f64" },
        ]);
        expect(computeAbiHash({ abiVersion: 2, exports: m1.exports })).toBe(m1.abiHash);
    });

    it("ignores non-exported functions and definition reordering", () => {
        const mod = baseModuleAst as unknown as EdictModule;
        const reordered: EdictModule = {
            ...mod,
            definitions: [...mod.definitions].reverse(),
        };
        const m1 = buildAbiManifest(mod);
        const m2 = buildAbiManifest(reordered);
        expect(m1.abiHash).toBe(m2.abiHash);
        expect(m1.exports).toEqual(m2.exports);
    });

    it("changes abiHash when export name, param wasm type, or return wasm type changes", () => {
        const base: Omit<AbiManifest, "abiHash"> = {
            abiVersion: 2,
            exports: [{ name: "compute", params: ["i32", "f64"], returnType: "i32" }],
        };
        const hBase = computeAbiHash(base);
        const hRenamed = computeAbiHash({
            abiVersion: 2,
            exports: [{ name: "compute2", params: ["i32", "f64"], returnType: "i32" }],
        });
        const hParamChanged = computeAbiHash({
            abiVersion: 2,
            exports: [{ name: "compute", params: ["i64", "f64"], returnType: "i32" }],
        });
        const hReturnChanged = computeAbiHash({
            abiVersion: 2,
            exports: [{ name: "compute", params: ["i32", "f64"], returnType: "f64" }],
        });
        const hVoidReturn = computeAbiHash({
            abiVersion: 2,
            exports: [{ name: "compute", params: ["i32", "f64"], returnType: "void" }],
        });

        expect(new Set([hBase, hRenamed, hParamChanged, hReturnChanged, hVoidReturn]).size).toBe(5);
    });
});

describe("WASM __abi_hash export & TypeScript bridge drift guard", () => {
    it("emits __abi_hash in Stage 0 WASM matching CompileSuccess.abiManifest and bridge EXPECTED_ABI_HASH", async () => {
        const checked = await check(baseModuleAst);
        expect(checked.ok).toBe(true);
        const mod = checked.module!;

        const compiled = compile(mod, { backend: "typescript", typeInfo: checked.typeInfo });
        expect(compiled.ok).toBe(true);
        if (!compiled.ok) throw new Error("compile failed");

        expect(compiled.abiManifest).toBeDefined();
        const manifest = compiled.abiManifest!;
        expect(manifest.abiVersion).toBe(2);

        // Also verify default backend (self-hosted or TS) attaches abiManifest
        const defaultCompiled = compile(mod, { typeInfo: checked.typeInfo });
        expect(defaultCompiled.ok).toBe(true);
        if (defaultCompiled.ok) {
            expect(defaultCompiled.abiManifest).toEqual(manifest);
        }

        // Instantiate Stage 0 WASM and verify __abi_hash() returns exact manifest hash
        const { instance } = await WebAssembly.instantiate(
            compiled.wasm as unknown as BufferSource,
            {},
        );
        expect(typeof instance.exports.__abi_hash).toBe("function");
        const runtimeHash = (instance.exports.__abi_hash as () => number)();
        expect(runtimeHash).toBe(manifest.abiHash);

        // Generate TypeScript bridge, strict-typecheck it, and run against WASM
        const bridgeTs = generateTsBridge(mod);
        assertStrictTypeChecks(bridgeTs);

        const bridgeMod = loadBridgeFromTs(bridgeTs);
        expect(bridgeMod.EXPECTED_ABI_HASH).toBe(manifest.abiHash);
        expect(bridgeMod.EXPECTED_EXPORTS).toEqual(["add", "main", "scale"]);

        const bridge = await bridgeMod.loadBridge(compiled.wasm);
        expect(bridge.add!(20, 22)).toBe(42);
        expect(bridge.scale!(3.0)).toBe(7.5);
        expect(bridge.main!()).toBe(42);
    });

    it("throws a loud Error with expected vs actual hash when WASM __abi_hash drifts", async () => {
        const checkedV1 = await check(baseModuleAst);
        expect(checkedV1.ok).toBe(true);
        const bridgeTsV1 = generateTsBridge(checkedV1.module!);
        const bridgeModV1 = loadBridgeFromTs(bridgeTsV1);

        // Drift V2: change `add` signature from (Int, Int) -> Int to (Int, Int, Int) -> Int
        const v2Ast = structuredClone(baseModuleAst);
        const addFn = v2Ast.definitions.find((d) => d.name === "add")!;
        addFn.params.push({
            kind: "param",
            id: "p-c",
            name: "c",
            type: { kind: "basic", name: "Int" },
        });

        const checkedV2 = await check(v2Ast);
        expect(checkedV2.ok).toBe(true);
        const compiledV2 = compile(checkedV2.module!, {
            backend: "typescript",
            typeInfo: checkedV2.typeInfo,
        });
        expect(compiledV2.ok).toBe(true);
        if (!compiledV2.ok) throw new Error("v2 compile failed");

        expect(compiledV2.abiManifest!.abiHash).not.toBe(bridgeModV1.EXPECTED_ABI_HASH);

        await expect(bridgeModV1.loadBridge(compiledV2.wasm)).rejects.toThrow(
            new RegExp(
                `ABI hash mismatch.*expected ${bridgeModV1.EXPECTED_ABI_HASH}.*got ${compiledV2.abiManifest!.abiHash}`,
            ),
        );
    });

    it("throws a loud Error when a required WASM export is missing", async () => {
        const checked = await check(baseModuleAst);
        expect(checked.ok).toBe(true);
        const bridgeTs = generateTsBridge(checked.module!);
        const bridgeMod = loadBridgeFromTs(bridgeTs);

        // Synthetic instance without __abi_hash and missing `scale`
        const fakeInstance = {
            exports: {
                add: (a: number, b: number) => a + b,
                main: () => 42,
            },
        } as unknown as WebAssembly.Instance;

        expect(() => bridgeMod.createBridge(fakeInstance)).toThrow(
            /missing required WASM export "scale"/,
        );
    });
});

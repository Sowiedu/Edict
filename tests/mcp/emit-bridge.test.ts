// =============================================================================
// edict_emit_bridge MCP Tool & Handler Tests
// =============================================================================

import { describe, it, expect } from "vitest";
import * as esbuild from "esbuild";

import { emitBridgeTool } from "../../src/mcp/tools/emit_bridge.js";
import { handleEmitBridge } from "../../src/mcp/handlers/bridge.js";
import { ALL_TOOLS } from "../../src/mcp/tools/index.js";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";

const validCompactAst = {
    k: "mod",
    n: "greeter",
    ds: [
        {
            k: "fn",
            n: "add",
            ex: true,
            ps: [
                { k: "p", n: "a", t: { k: "b", n: "Int" } },
                { k: "p", n: "b", t: { k: "b", n: "Int" } },
            ],
            fx: ["pure"],
            rt: { k: "b", n: "Int" },
            b: [
                {
                    k: "bin",
                    op: "+",
                    l: { k: "id", n: "a" },
                    r: { k: "id", n: "b" },
                },
            ],
        },
        {
            k: "fn",
            n: "main",
            fx: ["pure"],
            rt: { k: "b", n: "Int" },
            b: [{ k: "lit", v: 1 }],
        },
    ],
};

describe("edict_emit_bridge MCP tool & handler", () => {
    it("is registered in ALL_TOOLS", () => {
        expect(ALL_TOOLS.some((t) => t.name === "edict_emit_bridge")).toBe(true);
    });

    it("returns bridgeTs and abiManifest for a valid compact AST and executes E2E against compiled WASM", async () => {
        const res = await handleEmitBridge(validCompactAst, {
            bridgeInterfaceName: "GreeterApi",
            defaultAutoResetHeap: false,
        });

        expect(res.ok).toBe(true);
        expect(res.bridgeTs).toBeDefined();
        expect(res.abiManifest).toBeDefined();

        expect(res.abiManifest!.abiVersion).toBe(2);
        expect(res.abiManifest!.exports).toEqual([
            { name: "add", params: ["i32", "i32"], returnType: "i32" },
            { name: "main", params: [], returnType: "i32" },
        ]);
        expect(res.bridgeTs).toContain("export interface GreeterApi");
        expect(res.bridgeTs).toContain(`EXPECTED_ABI_HASH: number = ${res.abiManifest!.abiHash}`);
        expect(res.bridgeTs).not.toMatch(/^\s*import\s+/m);

        // Compile the AST and load it through the emitted bridge
        const checked = await check(validCompactAst);
        expect(checked.ok).toBe(true);
        const compiled = compile(checked.module!, {
            backend: "typescript",
            typeInfo: checked.typeInfo,
        });
        expect(compiled.ok).toBe(true);
        if (!compiled.ok) throw new Error("compile failed");

        const { code } = esbuild.transformSync(res.bridgeTs!, {
            loader: "ts",
            format: "cjs",
            target: "es2022",
        });
        const mod = { exports: {} as Record<string, unknown> };
        new Function("exports", "module", code)(mod.exports, mod);
        const loadBridge = mod.exports.loadBridge as (
            wasm: Uint8Array,
        ) => Promise<{ add: (a: number, b: number) => number; main: () => number }>;

        const bridge = await loadBridge(compiled.wasm);
        expect(bridge.add(15, 27)).toBe(42);
        expect(bridge.main()).toBe(1);
    });

    it("tool wrapper returns ok JSON payload on success", async () => {
        const toolRes = await emitBridgeTool.handler({
            ast: validCompactAst,
            bridgeInterfaceName: "MyBridge",
        });

        expect(toolRes.isError).toBeUndefined();
        const parsed = JSON.parse((toolRes.content[0] as { text: string }).text);
        expect(parsed.ok).toBe(true);
        expect(typeof parsed.bridgeTs).toBe("string");
        expect(parsed.bridgeTs).toContain("export interface MyBridge");
        expect(parsed.abiManifest.abiVersion).toBe(2);
    });

    it("returns structured errors and isError=true for an invalid AST", async () => {
        const badAst = {
            k: "mod",
            n: "broken",
            ds: [
                {
                    k: "fn",
                    n: "main",
                    fx: ["pure"],
                    rt: { k: "b", n: "Bool" },
                    b: [{ k: "lit", v: 123 }], // Int literal vs Bool returnType
                },
            ],
        };

        const handlerRes = await handleEmitBridge(badAst);
        expect(handlerRes.ok).toBe(false);
        expect(handlerRes.errors?.length).toBeGreaterThan(0);

        const toolRes = await emitBridgeTool.handler({ ast: badAst });
        expect(toolRes.isError).toBe(true);
        const parsed = JSON.parse((toolRes.content[0] as { text: string }).text);
        expect(Array.isArray(parsed.errors)).toBe(true);
        expect(parsed.errors.length).toBeGreaterThan(0);
    });
});

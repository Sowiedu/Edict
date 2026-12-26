// =============================================================================
// QuickJS Check-Only Tests - phases 1-3 pure-JS checking inside QuickJS-WASM
// =============================================================================
// Verifies that the Edict check pipeline (phases 1-3) runs cleanly inside
// QuickJS-WASM via `dist/edict-quickjs-check.js`, and that `createFull()`
// clearly reports retirement of the legacy Stage 0 full bundle in v2.0.0.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { EdictQuickJS } from "../../src/quickjs/edict-quickjs.js";

const CHECK_BUNDLE_PATH = resolve("dist/edict-quickjs-check.js");
const checkBundleExists = existsSync(CHECK_BUNDLE_PATH);

let checkEdict: EdictQuickJS;

describe.skipIf(!checkBundleExists)("QuickJS self-hosting check pipeline (phases 1-3)", () => {
    beforeAll(async () => {
        checkEdict = await EdictQuickJS.create();
    }, 30_000);

    afterAll(() => {
        checkEdict?.dispose();
    });

    it("checks fibonacci.edict.json (recursive fn with contracts)", () => {
        const ast = loadExample("fibonacci.edict.json");
        const result = checkEdict.check(ast);
        expect(result.ok).toBe(true);
        expect(result.errors).toHaveLength(0);
        expect(result.module).toBeDefined();
        expect(result.module.kind).toBe("module");
        expect(result.typeInfo).toBeDefined();
    });

    it("checks hello.edict.json (basic IO)", () => {
        const ast = loadExample("hello.edict.json");
        const result = checkEdict.check(ast);
        expect(result.ok).toBe(true);
        expect(result.errors).toHaveLength(0);
        expect(result.module).toBeDefined();
    });

    it("checks arithmetic.edict.json (binops and let bindings)", () => {
        const ast = loadExample("arithmetic.edict.json");
        const result = checkEdict.check(ast);
        expect(result.ok).toBe(true);
        expect(result.errors).toHaveLength(0);
        expect(result.module).toBeDefined();
    });

    it("returns structured errors for invalid AST", () => {
        const invalidAst = {
            kind: "module",
            name: "test",
            definitions: [{ kind: "function", id: "fn-001", name: "main" }],
        };
        const result = checkEdict.check(invalidAst);
        expect(result.ok).toBe(false);
        expect(result.errors.length).toBeGreaterThan(0);
    });

    it("returns type error for mismatched return type", () => {
        const ast = {
            kind: "module",
            id: "mod-err",
            name: "test",
            imports: [],
            definitions: [{
                kind: "fn",
                id: "fn-main-err",
                name: "main",
                params: [],
                effects: ["pure"],
                returnType: { kind: "basic", name: "Int" },
                contracts: [],
                body: [{ kind: "literal", id: "lit-err", value: "hello" }],
            }],
        };
        const result = checkEdict.check(ast);
        expect(result.ok).toBe(false);
        expect(result.errors.some(e => e.error === "type_mismatch")).toBe(true);
    });

    it("compile() and run() return structured errors on check-only instances", () => {
        const compRes = checkEdict.compile({ kind: "module", name: "test", definitions: [] });
        expect(compRes.ok).toBe(false);
        expect(compRes.errors[0]).toHaveProperty("error", "quickjs_runtime_error");

        const runRes = checkEdict.run(new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]));
        expect(runRes.ok).toBe(false);
        expect(runRes.errors[0]).toHaveProperty("error", "quickjs_runtime_error");
    });

    it("throws after dispose", async () => {
        const temp = await EdictQuickJS.create();
        temp.dispose();
        expect(() => temp.check({ kind: "module" })).toThrow("disposed");
    }, 30_000);
});

describe("QuickJS error paths and v2.0.0 createFull retirement", () => {
    it("EdictQuickJS.createFull() throws a clear v2.0.0 retirement error", async () => {
        await expect(EdictQuickJS.createFull()).rejects.toThrow("retired in v2.0.0");
    });

    it("throws on invalid bundleSource", async () => {
        await expect(
            EdictQuickJS.create({ bundleSource: "invalid javascript {{{" }),
        ).rejects.toThrow("Failed to load compiler bundle");
    }, 30_000);

    it("returns quickjs_runtime_error when Edict global is missing", async () => {
        const instance = await EdictQuickJS.create({
            bundleSource: "var x = 1;",
        });
        try {
            const result = instance.check({ kind: "module", name: "test", definitions: [] });
            expect(result.ok).toBe(false);
            expect(result.errors).toHaveLength(1);
            expect((result.errors[0] as { error: string }).error).toBe("quickjs_runtime_error");
        } finally {
            instance.dispose();
        }
    }, 30_000);

    it("throws on polyfill failure with tiny memory limit", async () => {
        await expect(
            EdictQuickJS.create({ memoryLimit: 1024, bundleSource: "var x = 1;" }),
        ).rejects.toThrow();
    }, 30_000);

    it("dispose() is idempotent (no double-free)", async () => {
        const instance = await EdictQuickJS.create({ bundleSource: "var x = 1;" });
        instance.dispose();
        expect(() => instance.dispose()).not.toThrow();
    }, 30_000);
});

function loadExample(filename: string): unknown {
    const path = resolve("examples", filename);
    return JSON.parse(readFileSync(path, "utf-8"));
}

// =============================================================================
// Name-Addressed Module Patch Tests — upsert_def & delete_def
// =============================================================================

import { describe, it, expect } from "vitest";
import { applyPatches } from "../../src/patch/apply.js";
import { handlePatch } from "../../src/mcp/handlers/patch.js";
import { patchTool } from "../../src/mcp/tools/patch.js";
import { expandCompact, isCompactAst } from "../../src/compact/expand.js";
import { validate } from "../../src/validator/validate.js";
import { check } from "../../src/check.js";

function collectAllIds(node: unknown, out: string[] = []): string[] {
    if (node === null || node === undefined || typeof node !== "object") return out;
    if (Array.isArray(node)) {
        for (const item of node) collectAllIds(item, out);
        return out;
    }
    const obj = node as Record<string, unknown>;
    if (typeof obj.id === "string") out.push(obj.id);
    for (const val of Object.values(obj)) collectAllIds(val, out);
    return out;
}

function makeAutoIdModule() {
    // Module expanded with auto-IDs (auto_0, auto_1, ...) so collisions would happen
    // if upsert_def didn't assign collision-free IDs.
    return expandCompact({
        k: "mod",
        n: "math_mod",
        ds: [
            {
                k: "fn",
                n: "double",
                ex: true,
                ps: [{ k: "p", n: "x", t: { k: "b", n: "Int" } }],
                fx: ["pure"],
                rt: { k: "b", n: "Int" },
                b: [
                    {
                        k: "bin",
                        op: "*",
                        l: { k: "id", n: "x" },
                        r: { k: "lit", v: 2 },
                    },
                ],
            },
            {
                k: "fn",
                n: "main",
                fx: ["pure"],
                rt: { k: "b", n: "Int" },
                b: [
                    {
                        k: "c",
                        fn: { k: "id", n: "double" },
                        as: [{ k: "lit", v: 21 }],
                    },
                ],
            },
        ],
    }) as Record<string, unknown>;
}

describe("applyPatches — upsert_def & delete_def", () => {
    it("appends a new compact definition with collision-free auto-IDs", () => {
        const base = makeAutoIdModule();
        const baseSnapshot = JSON.stringify(base);
        const origMainRef = (base.definitions as unknown[])[1];

        const compactTriple = {
            k: "fn",
            n: "triple",
            ex: true,
            ps: [{ k: "p", n: "x", t: { k: "b", n: "Int" } }],
            fx: ["pure"],
            rt: { k: "b", n: "Int" },
            b: [
                {
                    k: "bin",
                    op: "*",
                    l: { k: "id", n: "x" },
                    r: { k: "lit", v: 3 },
                },
            ],
        };

        const res = applyPatches(base, [
            { op: "upsert_def", name: "triple", value: compactTriple },
        ]);
        expect(res.ok).toBe(true);
        // Original AST not mutated
        expect(JSON.stringify(base)).toBe(baseSnapshot);

        const patched = res.ast as Record<string, unknown>;
        const defs = patched.definitions as Record<string, unknown>[];
        expect(defs.map((d) => d.name)).toEqual(["double", "main", "triple"]);
        // Untouched sibling retains reference identity for incremental diffing
        expect(defs[1]).toBe(origMainRef);

        // Zero duplicate IDs anywhere in the module
        const allIds = collectAllIds(patched);
        expect(new Set(allIds).size).toBe(allIds.length);
        expect(validate(patched).ok).toBe(true);
    });

    it("replaces an existing definition by name in place without colliding IDs", () => {
        const base = makeAutoIdModule();
        const origMainRef = (base.definitions as unknown[])[1];

        // Even if the incoming definition contains colliding IDs (auto_0, auto_1),
        // upsert_def resolves collisions cleanly.
        const replacementDouble = {
            k: "fn",
            i: "auto_0", // collides with module root id!
            n: "double",
            ex: true,
            ps: [{ k: "p", n: "x", t: { k: "b", n: "Int" } }],
            fx: ["pure"],
            rt: { k: "b", n: "Int" },
            b: [
                {
                    k: "bin",
                    op: "+",
                    l: { k: "id", n: "x" },
                    r: { k: "id", n: "x" },
                },
            ],
        };

        const res = applyPatches(base, [
            { op: "upsert_def", name: "double", value: replacementDouble },
        ]);
        expect(res.ok).toBe(true);

        const patched = res.ast as Record<string, unknown>;
        const defs = patched.definitions as Record<string, unknown>[];
        expect(defs.map((d) => d.name)).toEqual(["double", "main"]);
        expect(defs[1]).toBe(origMainRef);
        expect((defs[0]!.body as Record<string, unknown>[])[0]!.op).toBe("+");

        const allIds = collectAllIds(patched);
        expect(new Set(allIds).size).toBe(allIds.length);
        expect(validate(patched).ok).toBe(true);
    });

    it("deletes an existing definition by name via delete_def", () => {
        const base = makeAutoIdModule();
        const res = applyPatches(base, [
            { op: "delete_def", name: "double" },
        ]);
        expect(res.ok).toBe(true);
        const defs = (res.ast as Record<string, unknown>).definitions as Record<string, unknown>[];
        expect(defs.map((d) => d.name)).toEqual(["main"]);
    });

    it("returns structured patch_node_not_found when delete_def target is absent", () => {
        const base = makeAutoIdModule();
        const res = applyPatches(base, [
            { op: "delete_def", name: "does_not_exist" },
        ]);
        expect(res.ok).toBe(false);
        expect(res.errors[0]!.error).toBe("patch_node_not_found");
        expect((res.errors[0] as { nodeId?: string }).nodeId).toBe("does_not_exist");
    });

    it("supports chaining upsert_def with subsequent nodeId replace and delete_def", () => {
        const base = makeAutoIdModule();
        const res = applyPatches(base, [
            {
                op: "upsert_def",
                name: "helper",
                value: {
                    k: "fn",
                    i: "fn-helper-explicit",
                    n: "helper",
                    fx: ["pure"],
                    rt: { k: "b", n: "Int" },
                    b: [{ k: "lit", i: "lit-helper", v: 10 }],
                },
            },
            {
                op: "replace",
                nodeId: "lit-helper",
                field: "value",
                value: 99,
            },
            {
                op: "delete_def",
                name: "helper",
            },
        ]);
        expect(res.ok).toBe(true);
        const defs = (res.ast as Record<string, unknown>).definitions as Record<string, unknown>[];
        expect(defs.map((d) => d.name)).toEqual(["double", "main"]);
    });
});

describe("handlePatch & edict_patch MCP tool — upsert_def, delete_def, format", () => {
    it("upserts a compact function, runs incremental check, and supports compact output format", async () => {
        const base = makeAutoIdModule();

        const resCompact = await handlePatch(
            base,
            [
                {
                    op: "upsert_def",
                    name: "square",
                    value: {
                        k: "fn",
                        n: "square",
                        ex: true,
                        ps: [{ k: "p", n: "n", t: { k: "b", n: "Int" } }],
                        fx: ["pure"],
                        rt: { k: "b", n: "Int" },
                        b: [
                            {
                                k: "bin",
                                op: "*",
                                l: { k: "id", n: "n" },
                                r: { k: "id", n: "n" },
                            },
                        ],
                    },
                },
            ],
            true,
            "compact",
        );

        expect(resCompact.ok).toBe(true);
        expect(resCompact.patchedAst).toBeDefined();
        expect(isCompactAst(resCompact.patchedAst)).toBe(true);

        // Compact output round-trips cleanly back through check()
        const rechecked = await check(resCompact.patchedAst);
        expect(rechecked.ok).toBe(true);
    });

    it("wires upsert_def, delete_def, and format='compact' through patchTool.handler", async () => {
        const base = makeAutoIdModule();
        const toolRes = await patchTool.handler({
            ast: base,
            patches: [
                {
                    op: "upsert_def",
                    name: "inc",
                    value: {
                        k: "fn",
                        n: "inc",
                        ps: [{ k: "p", n: "x", t: { k: "b", n: "Int" } }],
                        fx: ["pure"],
                        rt: { k: "b", n: "Int" },
                        b: [
                            {
                                k: "bin",
                                op: "+",
                                l: { k: "id", n: "x" },
                                r: { k: "lit", v: 1 },
                            },
                        ],
                    },
                },
            ],
            returnAst: true,
            format: "compact",
        });

        expect(toolRes.isError).toBeUndefined();
        const parsed = JSON.parse((toolRes.content[0] as { text: string }).text);
        expect(parsed.ok).toBe(true);
        expect(isCompactAst(parsed.patchedAst)).toBe(true);

        // Now delete `inc` via tool wrapper
        const delRes = await patchTool.handler({
            ast: parsed.patchedAst,
            patches: [{ op: "delete_def", name: "inc" }],
            returnAst: true,
            format: "full",
        });
        expect(delRes.isError).toBeUndefined();
        const delParsed = JSON.parse((delRes.content[0] as { text: string }).text);
        expect(delParsed.ok).toBe(true);
        expect(isCompactAst(delParsed.patchedAst)).toBe(false);
        expect((delParsed.patchedAst.definitions as { name: string }[]).map((d) => d.name)).toEqual([
            "double",
            "main",
        ]);
    });
});

// =============================================================================
// Compact AST (`ex` → `export`) & Deterministic Auto-ID Assignment Tests
// =============================================================================

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import {
    expandCompact,
    assignMissingIds,
    KEY_MAP,
    compactSchemaReference,
} from "../../src/compact/expand.js";
import { check } from "../../src/check.js";
import { validate, validateFragmentAst } from "../../src/validator/validate.js";
import { compile } from "../../src/codegen/codegen.js";
import { runDirect } from "../../src/codegen/runner.js";
import type { EdictModule } from "../../src/ast/nodes.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const examplesDir = resolve(__dirname, "..", "..", "examples");

function loadExample(name: string): unknown {
    return JSON.parse(readFileSync(resolve(examplesDir, `${name}.edict.json`), "utf-8"));
}

/** Collect all string `id` values across an expanded AST for uniqueness checks. */
function collectAllIds(node: unknown, out: string[] = []): string[] {
    if (node === null || node === undefined || typeof node !== "object") return out;
    if (Array.isArray(node)) {
        for (const item of node) collectAllIds(item, out);
        return out;
    }
    const obj = node as Record<string, unknown>;
    if (typeof obj.id === "string") {
        out.push(obj.id);
    }
    for (const val of Object.values(obj)) {
        collectAllIds(val, out);
    }
    return out;
}

// =============================================================================
// KEY_MAP: `ex` → `export`
// =============================================================================

describe("compact KEY_MAP export abbreviation", () => {
    it("maps 'ex' to 'export' in KEY_MAP and compactSchemaReference()", () => {
        expect(KEY_MAP.ex).toBe("export");
        expect(compactSchemaReference().keyMap.ex).toBe("export");
    });

    it("expands compact function with ex: true to export: true", () => {
        const compactFn = {
            k: "fn",
            i: "fn-add",
            n: "add",
            ex: true,
            ps: [
                { k: "p", i: "p-a", n: "a", t: { k: "b", n: "Int" } },
                { k: "p", i: "p-b", n: "b", t: { k: "b", n: "Int" } },
            ],
            fx: ["pure"],
            rt: { k: "b", n: "Int" },
            ct: [],
            b: [
                {
                    k: "bin",
                    i: "b-1",
                    op: "+",
                    l: { k: "id", i: "id-a", n: "a" },
                    r: { k: "id", i: "id-b", n: "b" },
                },
            ],
        };

        const expanded = expandCompact(compactFn) as Record<string, unknown>;
        expect(expanded.kind).toBe("fn");
        expect(expanded.export).toBe(true);
        expect("ex" in expanded).toBe(false);
    });

    it("expands ex: false cleanly", () => {
        const compactFn = {
            k: "fn",
            i: "fn-helper",
            n: "helper",
            ex: false,
            ps: [],
            fx: ["pure"],
            rt: { k: "b", n: "Int" },
            ct: [],
            b: [{ k: "lit", i: "l-1", v: 1 }],
        };
        const expanded = expandCompact(compactFn) as Record<string, unknown>;
        expect(expanded.export).toBe(false);
    });
});

// =============================================================================
// assignMissingIds — unit & edge-case behavior
// =============================================================================

describe("assignMissingIds", () => {
    it("is 100% idempotent on canonical ASTs that already have IDs", () => {
        const hello = loadExample("hello");
        const snapshot = structuredClone(hello);

        const afterAssign = assignMissingIds(hello);
        expect(afterAssign).toEqual(snapshot);
        expect(afterAssign).toBe(hello); // zero unnecessary clones when nothing changed

        const afterExpand = expandCompact(hello);
        expect(afterExpand).toEqual(snapshot);
    });

    it("is deterministic and does not mutate the original input", () => {
        const input = {
            kind: "module",
            name: "det",
            imports: [],
            definitions: [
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
        const inputSnapshot = structuredClone(input);

        const first = assignMissingIds(input);
        const second = assignMissingIds(input);

        expect(input).toEqual(inputSnapshot);
        expect(first).toEqual(second);

        const ids = collectAllIds(first);
        expect(ids).toEqual(["auto_0", "auto_1", "auto_2"]);
    });

    it("assigns IDs to ArrayExpr (elements) but NOT ArrayType (element)", () => {
        const ast = {
            kind: "module",
            name: "arrays",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    name: "make",
                    params: [
                        {
                            kind: "param",
                            name: "xs",
                            type: { kind: "array", element: { kind: "basic", name: "Int" } },
                        },
                    ],
                    effects: ["pure"],
                    returnType: { kind: "array", element: { kind: "basic", name: "Int" } },
                    contracts: [],
                    body: [
                        {
                            kind: "array",
                            elements: [{ kind: "literal", value: 1 }, { kind: "literal", value: 2 }],
                        },
                    ],
                },
            ],
        };

        const expanded = assignMissingIds(ast) as Record<string, unknown>;
        const defs = expanded.definitions as Record<string, unknown>[];
        const fn = defs[0]!;
        const param = (fn.params as Record<string, unknown>[])[0]!;
        const paramType = param.type as Record<string, unknown>;
        const retType = fn.returnType as Record<string, unknown>;
        const bodyArr = (fn.body as Record<string, unknown>[])[0]!;

        // ArrayType must NOT receive an id
        expect(paramType.id).toBeUndefined();
        expect(retType.id).toBeUndefined();
        // ArrayExpr MUST receive an id
        expect(typeof bodyArr.id).toBe("string");
        expect(bodyArr.id).toMatch(/^auto_\d+$/);
    });

    it("does not assign IDs to patterns or field_init nodes", () => {
        const ast = {
            kind: "module",
            name: "no_id_nodes",
            imports: [],
            definitions: [
                {
                    kind: "record",
                    name: "Pair",
                    fields: [
                        { kind: "field", name: "a", type: { kind: "basic", name: "Int" } },
                        { kind: "field", name: "b", type: { kind: "basic", name: "Int" } },
                    ],
                },
                {
                    kind: "fn",
                    name: "main",
                    params: [],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        {
                            kind: "let",
                            name: "p",
                            value: {
                                kind: "record_expr",
                                name: "Pair",
                                fields: [
                                    { kind: "field_init", name: "a", value: { kind: "literal", value: 10 } },
                                    { kind: "field_init", name: "b", value: { kind: "literal", value: 32 } },
                                ],
                            },
                        },
                        {
                            kind: "match",
                            target: { kind: "access", target: { kind: "ident", name: "p" }, field: "a" },
                            arms: [
                                {
                                    kind: "arm",
                                    pattern: { kind: "literal_pattern", value: 10 },
                                    body: [{ kind: "access", target: { kind: "ident", name: "p" }, field: "b" }],
                                },
                                {
                                    kind: "arm",
                                    pattern: { kind: "wildcard" },
                                    body: [{ kind: "literal", value: 0 }],
                                },
                            ],
                        },
                    ],
                },
            ],
        };

        const expanded = expandCompact(ast) as Record<string, unknown>;
        const defs = expanded.definitions as Record<string, unknown>[];
        const mainFn = defs[1]!;
        const body = mainFn.body as Record<string, unknown>[];
        const recExpr = (body[0] as Record<string, unknown>).value as Record<string, unknown>;
        const fieldInits = recExpr.fields as Record<string, unknown>[];
        expect(fieldInits[0]!.id).toBeUndefined();
        expect(fieldInits[1]!.id).toBeUndefined();

        const matchExpr = body[1] as Record<string, unknown>;
        const arms = matchExpr.arms as Record<string, unknown>[];
        expect((arms[0]!.pattern as Record<string, unknown>).id).toBeUndefined();
        expect((arms[1]!.pattern as Record<string, unknown>).id).toBeUndefined();

        const validation = validate(expanded);
        expect(validation.ok).toBe(true);
    });
});

// =============================================================================
// Collision avoidance on mixed ASTs
// =============================================================================

describe("collision avoidance on mixed ASTs", () => {
    it("never collides when user provides 'auto_0' on a nested node and omits other IDs", async () => {
        const mixedCanonical = {
            kind: "module",
            name: "mixed_collision",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    name: "main",
                    params: [],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        {
                            kind: "binop",
                            id: "auto_1",
                            op: "+",
                            left: { kind: "literal", id: "auto_0", value: 19 },
                            right: { kind: "literal", value: 23 },
                        },
                    ],
                },
            ],
        };

        const expanded = expandCompact(mixedCanonical);
        const ids = collectAllIds(expanded);
        // Every ID must be globally unique
        expect(new Set(ids).size).toBe(ids.length);
        // User IDs preserved verbatim
        expect(ids).toContain("auto_0");
        expect(ids).toContain("auto_1");
        // Missing IDs skip auto_0 and auto_1
        expect((expanded as Record<string, unknown>).id).toBe("auto_2");

        const checked = await check(mixedCanonical);
        expect(checked.ok).toBe(true);
        const compiled = compile(checked.module!, { backend: "typescript", typeInfo: checked.typeInfo });
        expect(compiled.ok).toBe(true);
        if (compiled.ok) {
            const ran = await runDirect(compiled.wasm);
            expect(ran.exitCode).toBe(0);
            expect(ran.returnValue).toBe(42);
        }
    });

    it("never collides in compact ASTs mixing explicit 'i: auto_0' and omitted IDs", async () => {
        const mixedCompact = {
            k: "mod",
            n: "mixed_compact",
            im: [],
            ds: [
                {
                    k: "fn",
                    n: "main",
                    ex: true,
                    ps: [],
                    fx: ["pure"],
                    rt: { k: "b", n: "Int" },
                    ct: [],
                    b: [
                        {
                            k: "bin",
                            op: "*",
                            l: { k: "lit", i: "auto_0", v: 6 },
                            r: { k: "lit", i: "auto_2", v: 7 },
                        },
                    ],
                },
            ],
        };

        const expanded = expandCompact(mixedCompact);
        const ids = collectAllIds(expanded);
        expect(new Set(ids).size).toBe(ids.length);
        expect(ids).toContain("auto_0");
        expect(ids).toContain("auto_2");

        const checked = await check(mixedCompact);
        expect(checked.ok).toBe(true);
        const compiled = compile(checked.module!, { backend: "typescript", typeInfo: checked.typeInfo });
        expect(compiled.ok).toBe(true);
        if (compiled.ok) {
            const ran = await runDirect(compiled.wasm);
            expect(ran.exitCode).toBe(0);
            expect(ran.returnValue).toBe(42);
        }
    });
});

// =============================================================================
// End-to-End: ZERO manual IDs (compact & canonical) through check + compile + run
// =============================================================================

describe("E2E — ASTs with zero manual IDs", () => {
    it("compact AST with ZERO manual IDs passes check(), compiles, and runs", async () => {
        const compactProgram = {
            k: "mod",
            n: "zero_ids_compact",
            im: [],
            ds: [
                {
                    k: "rec",
                    n: "Box",
                    fs: [
                        { k: "f", n: "x", t: { k: "b", n: "Int" } },
                        { k: "f", n: "y", t: { k: "b", n: "Int" } },
                    ],
                },
                {
                    k: "en",
                    n: "Op",
                    vs: [
                        { k: "var", n: "Add", fs: [] },
                        { k: "var", n: "Mul", fs: [] },
                    ],
                },
                {
                    k: "fn",
                    n: "applyOp",
                    ex: true,
                    ps: [
                        { k: "p", n: "box", t: { k: "n", n: "Box" } },
                        { k: "p", n: "op", t: { k: "n", n: "Op" } },
                    ],
                    fx: ["pure"],
                    rt: { k: "b", n: "Int" },
                    ct: [],
                    b: [
                        {
                            k: "m",
                            tg: { k: "id", n: "op" },
                            am: [
                                {
                                    k: "a",
                                    pt: { k: "ct", n: "Add", fs: [] },
                                    b: [
                                        {
                                            k: "bin",
                                            op: "+",
                                            l: { k: "acc", tg: { k: "id", n: "box" }, fd: "x" },
                                            r: { k: "acc", tg: { k: "id", n: "box" }, fd: "y" },
                                        },
                                    ],
                                },
                                {
                                    k: "a",
                                    pt: { k: "ct", n: "Mul", fs: [] },
                                    b: [
                                        {
                                            k: "bin",
                                            op: "*",
                                            l: { k: "acc", tg: { k: "id", n: "box" }, fd: "x" },
                                            r: { k: "acc", tg: { k: "id", n: "box" }, fd: "y" },
                                        },
                                    ],
                                },
                            ],
                        },
                    ],
                },
                {
                    k: "fn",
                    n: "main",
                    ps: [],
                    fx: ["pure"],
                    rt: { k: "b", n: "Int" },
                    ct: [],
                    b: [
                        {
                            k: "let",
                            n: "b",
                            v: {
                                k: "rexp",
                                n: "Box",
                                fs: [
                                    { k: "fi", n: "x", v: { k: "lit", v: 6 } },
                                    { k: "fi", n: "y", v: { k: "lit", v: 7 } },
                                ],
                            },
                        },
                        {
                            k: "c",
                            fn: { k: "id", n: "applyOp" },
                            as: [
                                { k: "id", n: "b" },
                                { k: "ec", en: "Op", vr: "Mul", fs: [] },
                            ],
                        },
                    ],
                },
            ],
        };

        const checked = await check(compactProgram);
        expect(checked.errors).toEqual([]);
        expect(checked.ok).toBe(true);
        expect(checked.module).toBeDefined();

        // Confirm `ex: true` survived expansion into checked.module
        const applyOp = checked.module!.definitions.find(
            (d) => d.kind === "fn" && d.name === "applyOp",
        ) as unknown as { export?: boolean };
        expect(applyOp.export).toBe(true);

        // Confirm all auto-assigned IDs are unique
        const ids = collectAllIds(checked.module);
        expect(ids.length).toBeGreaterThan(15);
        expect(new Set(ids).size).toBe(ids.length);

        const compiled = compile(checked.module as EdictModule, {
            backend: "typescript",
            typeInfo: checked.typeInfo,
        });
        expect(compiled.ok).toBe(true);
        if (compiled.ok) {
            const ran = await runDirect(compiled.wasm);
            expect(ran.exitCode).toBe(0);
            expect(ran.returnValue).toBe(42);
        }
    });

    it("canonical AST with ALL IDs omitted passes check(), compiles, and runs", async () => {
        const canonicalNoIds = {
            kind: "module",
            name: "canonical_no_ids",
            imports: [],
            definitions: [
                {
                    kind: "const",
                    name: "BASE",
                    type: { kind: "basic", name: "Int" },
                    value: { kind: "literal", value: 10 },
                },
                {
                    kind: "fn",
                    name: "addBase",
                    params: [
                        { kind: "param", name: "n", type: { kind: "basic", name: "Int" } },
                    ],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [
                        {
                            kind: "pre",
                            condition: {
                                kind: "binop",
                                op: ">=",
                                left: { kind: "ident", name: "n" },
                                right: { kind: "literal", value: 0 },
                            },
                        },
                        {
                            kind: "post",
                            condition: {
                                kind: "binop",
                                op: ">=",
                                left: { kind: "ident", name: "result" },
                                right: { kind: "literal", value: 10 },
                            },
                        },
                    ],
                    body: [
                        {
                            kind: "binop",
                            op: "+",
                            left: { kind: "ident", name: "n" },
                            right: { kind: "literal", value: 10 },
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
                    body: [
                        {
                            kind: "binop",
                            op: "+",
                            left: {
                                kind: "call",
                                fn: { kind: "ident", name: "addBase" },
                                args: [{ kind: "literal", value: 22 }],
                            },
                            right: { kind: "ident", name: "BASE" },
                        },
                    ],
                },
            ],
        };

        const checked = await check(canonicalNoIds);
        expect(checked.errors).toEqual([]);
        expect(checked.ok).toBe(true);

        const compiled = compile(checked.module!, {
            backend: "typescript",
            typeInfo: checked.typeInfo,
        });
        expect(compiled.ok).toBe(true);
        if (compiled.ok) {
            const ran = await runDirect(compiled.wasm);
            expect(ran.exitCode).toBe(0);
            expect(ran.returnValue).toBe(42);
        }
    });

    it("fragment with zero manual IDs validates cleanly", () => {
        const frag = {
            kind: "fragment",
            provides: ["inc"],
            requires: [],
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    name: "inc",
                    params: [{ kind: "param", name: "x", type: { kind: "basic", name: "Int" } }],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        {
                            kind: "binop",
                            op: "+",
                            left: { kind: "ident", name: "x" },
                            right: { kind: "literal", value: 1 },
                        },
                    ],
                },
            ],
        };

        const res = validateFragmentAst(frag);
        expect(res.ok).toBe(true);
    });
});

// =============================================================================
// Compact bare child nodes (compact keys without `k` inside known parent fields)
// =============================================================================

describe("compact bare child nodes with compact keys", () => {
    it("expands bare enum variants using compact key 'n' into valid VariantDef with auto-ID", () => {
        const compactEnum = {
            k: "en",
            n: "St",
            vs: [
                { n: "Ok" },
                { n: "Err", fs: [{ n: "msg", t: { k: "b", n: "String" } }] },
            ],
        };

        const expanded = expandCompact(compactEnum) as Record<string, unknown>;
        expect(expanded.kind).toBe("enum");
        expect(expanded.name).toBe("St");
        const variants = expanded.variants as Record<string, unknown>[];
        expect(variants).toHaveLength(2);
        expect(variants[0]).toMatchObject({ kind: "variant", name: "Ok", fields: [] });
        expect(variants[0]!.id).toMatch(/^auto-variant-/);
        expect(variants[1]).toMatchObject({ kind: "variant", name: "Err" });
        expect(variants[1]!.id).toMatch(/^auto-variant-/);
        const errFields = variants[1]!.fields as Record<string, unknown>[];
        expect(errFields[0]).toMatchObject({
            kind: "field",
            name: "msg",
            type: { kind: "basic", name: "String" },
        });
        expect(errFields[0]!.id).toMatch(/^auto-field-/);
    });

    it("expands bare record fields, field_init, params, arms, and contracts end-to-end through check + compile + run", async () => {
        const compactMod = {
            k: "mod",
            n: "bare_compact_e2e",
            ds: [
                {
                    k: "rec",
                    n: "Pair",
                    fs: [
                        { n: "a", t: { k: "b", n: "Int" } },
                        { n: "b", t: { k: "b", n: "Int" } },
                    ],
                },
                {
                    k: "en",
                    n: "St",
                    vs: [{ n: "Ok" }, { n: "Fail" }],
                },
                {
                    k: "fn",
                    n: "score",
                    ps: [
                        { n: "p", t: { k: "n", n: "Pair" } },
                        { n: "s", t: { k: "n", n: "St" } },
                    ],
                    fx: ["pure"],
                    rt: { k: "b", n: "Int" },
                    b: [
                        {
                            k: "m",
                            tg: { k: "id", n: "s" },
                            am: [
                                {
                                    pt: { k: "ct", n: "Ok", fs: [] },
                                    b: [
                                        {
                                            k: "bin",
                                            op: "+",
                                            l: { k: "acc", tg: { k: "id", n: "p" }, fd: "a" },
                                            r: { k: "acc", tg: { k: "id", n: "p" }, fd: "b" },
                                        },
                                    ],
                                },
                                {
                                    b: [{ k: "lit", v: 0 }],
                                },
                            ],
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
                            fn: { k: "id", n: "score" },
                            as: [
                                {
                                    k: "rexp",
                                    n: "Pair",
                                    fs: [
                                        { n: "a", v: { k: "lit", v: 19 } },
                                        { n: "b", v: { k: "lit", v: 23 } },
                                    ],
                                },
                                { k: "ec", en: "St", vr: "Ok" },
                            ],
                        },
                    ],
                },
            ],
        };

        const checked = await check(compactMod);
        expect(checked.errors).toEqual([]);
        expect(checked.ok).toBe(true);

        const compiled = compile(checked.module!, {
            backend: "typescript",
            typeInfo: checked.typeInfo,
        });
        expect(compiled.ok).toBe(true);
        if (compiled.ok) {
            const ran = await runDirect(compiled.wasm);
            expect(ran.exitCode).toBe(0);
            expect(ran.returnValue).toBe(42);
        }
    });

    it("expands compact 'cd' key inside bare contract objects under 'ct'", () => {
        const compactFn = {
            k: "fn",
            n: "f",
            ps: [{ n: "x", t: { k: "b", n: "Int" } }],
            fx: ["pure"],
            rt: { k: "b", n: "Int" },
            ct: [
                { cd: { k: "bin", op: ">", l: { k: "id", n: "x" }, r: { k: "lit", v: 0 } } },
            ],
            b: [{ k: "id", n: "x" }],
        };
        const expanded = expandCompact(compactFn) as Record<string, unknown>;
        const contracts = expanded.contracts as Record<string, unknown>[];
        expect(contracts[0]).toHaveProperty("condition");
        expect((contracts[0]!.condition as Record<string, unknown>).kind).toBe("binop");
    });
});

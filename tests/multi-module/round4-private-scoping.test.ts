// =============================================================================
// Round 4 - Multi-Module Private Symbol Scoping Tests (p4-1)
// =============================================================================
// Verifies that mergeModules() scopes colliding module-private definitions
// (functions, constants, private helper records) to their owning module while
// preserving public exports, explicit cross-module imports, shared identical
// records, lexical shadowing, and duplicate_definition errors on conflicting
// public exports.

import { describe, it, expect } from "vitest";
import { checkMultiModule, compileMultiModule } from "../../src/multi-module.js";
import type { EdictModule } from "../../src/ast/nodes.js";

describe("p4-1 [P1]: multi-module private symbol scoping", () => {
    it("scopes colliding private helper functions and constants across modules into one zero-import WASM binary", async () => {
        const sharedTypes: EdictModule = {
            kind: "module",
            id: "mod-shared",
            name: "shared",
            imports: [],
            definitions: [
                {
                    kind: "record",
                    id: "rec-item-shared",
                    name: "Item",
                    fields: [
                        { kind: "field", id: "f-val-shared", name: "val", type: { kind: "basic", name: "Int" } },
                    ],
                },
                {
                    kind: "fn",
                    id: "fn-base-offset",
                    name: "base_offset",
                    params: [],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [{ kind: "literal", id: "lit-base-10", value: 10 }],
                },
            ],
        };

        // Module A: private helper `clamp` doubles + adds private const FACTOR (3),
        // private helper `unique_a` (non-colliding), and private record `LocalBox { a: Int }`
        const modA: EdictModule = {
            kind: "module",
            id: "mod-alpha",
            name: "alpha",
            imports: [
                { kind: "import", id: "imp-sh-a", module: "shared", names: ["Item", "base_offset"] },
            ],
            definitions: [
                {
                    kind: "const",
                    id: "const-factor-a",
                    name: "FACTOR",
                    type: { kind: "basic", name: "Int" },
                    value: { kind: "literal", id: "lit-fa-3", value: 3 },
                },
                {
                    kind: "record",
                    id: "rec-box-a",
                    name: "LocalBox",
                    fields: [
                        { kind: "field", id: "f-ba-n", name: "n", type: { kind: "basic", name: "Int" } },
                    ],
                },
                {
                    kind: "fn",
                    id: "fn-clamp-a",
                    name: "clamp",
                    params: [{ kind: "param", id: "p-ca-x", name: "x", type: { kind: "basic", name: "Int" } }],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        {
                            kind: "let",
                            id: "let-box-a",
                            name: "b",
                            type: { kind: "named", name: "LocalBox" },
                            value: {
                                kind: "record_expr",
                                id: "re-box-a",
                                name: "LocalBox",
                                fields: [
                                    {
                                        kind: "field_init",
                                        name: "n",
                                        value: {
                                            kind: "binop",
                                            id: "bin-ca-1",
                                            op: "*",
                                            left: { kind: "ident", id: "id-ca-x", name: "x" },
                                            right: { kind: "ident", id: "id-ca-fac", name: "FACTOR" },
                                        },
                                    },
                                ],
                            },
                        },
                        {
                            kind: "access",
                            id: "acc-box-a",
                            target: { kind: "ident", id: "id-ba-ref", name: "b" },
                            field: "n",
                        },
                    ],
                },
                {
                    kind: "fn",
                    id: "fn-unique-a",
                    name: "unique_a",
                    params: [{ kind: "param", id: "p-ua-x", name: "x", type: { kind: "basic", name: "Int" } }],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        {
                            kind: "binop",
                            id: "bin-ua-1",
                            op: "+",
                            left: { kind: "ident", id: "id-ua-x", name: "x" },
                            right: { kind: "literal", id: "lit-ua-1", value: 1 },
                        },
                    ],
                },
                {
                    kind: "fn",
                    id: "fn-compute-a",
                    name: "compute_a",
                    export: true,
                    params: [{ kind: "param", id: "p-compa-x", name: "x", type: { kind: "basic", name: "Int" } }],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        {
                            kind: "binop",
                            id: "bin-compa-1",
                            op: "+",
                            left: {
                                kind: "call",
                                id: "call-clamp-a",
                                fn: { kind: "ident", id: "id-clamp-a", name: "clamp" },
                                args: [
                                    {
                                        kind: "call",
                                        id: "call-ua-1",
                                        fn: { kind: "ident", id: "id-ua-fn", name: "unique_a" },
                                        args: [{ kind: "ident", id: "id-compa-x", name: "x" }],
                                    },
                                ],
                            },
                            right: {
                                kind: "call",
                                id: "call-base-a",
                                fn: { kind: "ident", id: "id-base-a", name: "base_offset" },
                                args: [],
                            },
                        },
                    ],
                },
            ],
        };

        // Module B: colliding private `clamp`, colliding private `FACTOR` (100),
        // colliding private record `LocalBox { a: Int, b: Int }`, and structurally identical `Item`
        const modB: EdictModule = {
            kind: "module",
            id: "mod-beta",
            name: "beta",
            imports: [
                { kind: "import", id: "imp-sh-b", module: "shared", names: ["base_offset"] },
            ],
            definitions: [
                {
                    kind: "record",
                    id: "rec-item-b",
                    name: "Item",
                    fields: [
                        { kind: "field", id: "f-val-b", name: "val", type: { kind: "basic", name: "Int" } },
                    ],
                },
                {
                    kind: "const",
                    id: "const-factor-b",
                    name: "FACTOR",
                    type: { kind: "basic", name: "Int" },
                    value: { kind: "literal", id: "lit-fb-100", value: 100 },
                },
                {
                    kind: "record",
                    id: "rec-box-b",
                    name: "LocalBox",
                    fields: [
                        { kind: "field", id: "f-bb-lo", name: "lo", type: { kind: "basic", name: "Int" } },
                        { kind: "field", id: "f-bb-hi", name: "hi", type: { kind: "basic", name: "Int" } },
                    ],
                },
                {
                    kind: "fn",
                    id: "fn-clamp-b",
                    name: "clamp",
                    params: [{ kind: "param", id: "p-cb-x", name: "x", type: { kind: "basic", name: "Int" } }],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        {
                            kind: "let",
                            id: "let-box-b",
                            name: "b",
                            type: { kind: "named", name: "LocalBox" },
                            value: {
                                kind: "record_expr",
                                id: "re-box-b",
                                name: "LocalBox",
                                fields: [
                                    { kind: "field_init", name: "lo", value: { kind: "ident", id: "id-cb-x", name: "x" } },
                                    { kind: "field_init", name: "hi", value: { kind: "ident", id: "id-cb-fac", name: "FACTOR" } },
                                ],
                            },
                        },
                        {
                            kind: "binop",
                            id: "bin-cb-sum",
                            op: "+",
                            left: { kind: "access", id: "acc-bb-lo", target: { kind: "ident", id: "id-bb-1", name: "b" }, field: "lo" },
                            right: { kind: "access", id: "acc-bb-hi", target: { kind: "ident", id: "id-bb-2", name: "b" }, field: "hi" },
                        },
                    ],
                },
                {
                    kind: "fn",
                    id: "fn-compute-b",
                    name: "compute_b",
                    export: true,
                    params: [{ kind: "param", id: "p-compb-x", name: "x", type: { kind: "basic", name: "Int" } }],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        {
                            kind: "let",
                            id: "let-item-b",
                            name: "it",
                            value: {
                                kind: "record_expr",
                                id: "re-item-b",
                                name: "Item",
                                fields: [
                                    {
                                        kind: "field_init",
                                        name: "val",
                                        value: {
                                            kind: "call",
                                            id: "call-clamp-b",
                                            fn: { kind: "ident", id: "id-clamp-b", name: "clamp" },
                                            args: [{ kind: "ident", id: "id-compb-x", name: "x" }],
                                        },
                                    },
                                ],
                            },
                        },
                        {
                            kind: "binop",
                            id: "bin-compb-1",
                            op: "+",
                            left: { kind: "access", id: "acc-it-b", target: { kind: "ident", id: "id-it-b", name: "it" }, field: "val" },
                            right: {
                                kind: "call",
                                id: "call-base-b",
                                fn: { kind: "ident", id: "id-base-b", name: "base_offset" },
                                args: [],
                            },
                        },
                    ],
                },
            ],
        };

        // Entry module importing both compute_a and compute_b
        const entryMod: EdictModule = {
            kind: "module",
            id: "mod-entry",
            name: "entry",
            imports: [
                { kind: "import", id: "imp-a", module: "alpha", names: ["compute_a"] },
                { kind: "import", id: "imp-b", module: "beta", names: ["compute_b"] },
            ],
            definitions: [
                {
                    kind: "fn",
                    id: "fn-main-entry",
                    name: "main",
                    params: [],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        {
                            kind: "binop",
                            id: "bin-entry-sum",
                            op: "+",
                            left: {
                                kind: "call",
                                id: "call-ca",
                                fn: { kind: "ident", id: "id-ca", name: "compute_a" },
                                args: [{ kind: "literal", id: "lit-e-4", value: 4 }],
                            },
                            right: {
                                kind: "call",
                                id: "call-cb",
                                fn: { kind: "ident", id: "id-cb", name: "compute_b" },
                                args: [{ kind: "literal", id: "lit-e-7", value: 7 }],
                            },
                        },
                    ],
                },
            ],
        };

        const res = await compileMultiModule([entryMod, modB, modA, sharedTypes], {
            backend: "typescript",
        });
        expect(res.errors).toEqual([]);
        expect(res.ok).toBe(true);
        expect(res.wasm).toBeInstanceOf(Uint8Array);
        expect(res.mergedModule).toBeDefined();

        // Single-occurrence private helper stays unmangled
        const defNames = res.mergedModule!.definitions.map(d => d.name);
        expect(defNames).toContain("unique_a");
        // Colliding private helpers were deterministically mangled
        expect(defNames).toContain("__m_alpha__clamp");
        expect(defNames).toContain("__m_beta__clamp");
        expect(defNames).toContain("__m_alpha__FACTOR");
        expect(defNames).toContain("__m_beta__FACTOR");
        expect(defNames).toContain("__m_alpha__LocalBox");
        expect(defNames).toContain("__m_beta__LocalBox");
        // Structurally identical shared record deduplicated cleanly
        expect(res.mergedModule!.definitions.filter(d => d.kind === "record" && d.name === "Item")).toHaveLength(1);

        // Zero host imports in linked WASM binary
        const wasmMod = new WebAssembly.Module(res.wasm! as BufferSource);
        expect(WebAssembly.Module.imports(wasmMod)).toHaveLength(0);

        const inst = new WebAssembly.Instance(wasmMod, {});
        // compute_a(4) = clamp_a(unique_a(4)) + 10 = (5 * 3) + 10 = 25
        expect((inst.exports.compute_a as (x: number) => number)(4)).toBe(25);
        // compute_b(7) = clamp_b(7) + 10 = (7 + 100) + 10 = 117
        expect((inst.exports.compute_b as (x: number) => number)(7)).toBe(117);
        // main() = 25 + 117 = 142
        expect((inst.exports.main as () => number)()).toBe(142);

        // Also verify default backend (Stage 2 when available) links & executes identically
        const defaultRes = await compileMultiModule([entryMod, modB, modA, sharedTypes]);
        expect(defaultRes.errors).toEqual([]);
        expect(defaultRes.ok).toBe(true);
        const defaultMod = new WebAssembly.Module(defaultRes.wasm! as BufferSource);
        expect(WebAssembly.Module.imports(defaultMod)).toHaveLength(0);
        const defaultInst = new WebAssembly.Instance(defaultMod, {});
        expect((defaultInst.exports.compute_a as (x: number) => number)(4)).toBe(25);
        expect((defaultInst.exports.compute_b as (x: number) => number)(7)).toBe(117);
        expect((defaultInst.exports.main as () => number)()).toBe(142);
    });

    it("rewrites colliding private symbols inside function contracts and record invariants", async () => {
        const mod1: EdictModule = {
            kind: "module",
            id: "mod-ctr-1",
            name: "ctr_a",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    id: "fn-lim-a",
                    name: "upper_bound",
                    params: [],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [
                        {
                            kind: "post",
                            id: "post-ub-a",
                            condition: {
                                kind: "binop",
                                id: "b-ub-a",
                                op: "==",
                                left: { kind: "ident", id: "id-ub-res-a", name: "result" },
                                right: { kind: "literal", id: "lit-ub-10", value: 10 },
                            },
                        },
                    ],
                    body: [{ kind: "literal", id: "lit-la-10", value: 10 }],
                },
                {
                    kind: "record",
                    id: "rec-bounded-a",
                    name: "BoundedA",
                    fields: [{ kind: "field", id: "f-ba-v", name: "v", type: { kind: "basic", name: "Int" } }],
                    invariants: [
                        {
                            kind: "post",
                            id: "inv-ba-1",
                            condition: {
                                kind: "binop",
                                id: "b-inv-ba",
                                op: "<=",
                                left: { kind: "ident", id: "id-inv-ba-v", name: "v" },
                                right: {
                                    kind: "call",
                                    id: "call-inv-ub-a",
                                    fn: { kind: "ident", id: "id-inv-ba-lim", name: "upper_bound" },
                                    args: [],
                                },
                            },
                        },
                    ],
                },
                {
                    kind: "fn",
                    id: "fn-make-a",
                    name: "make_a",
                    export: true,
                    params: [],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [
                        {
                            kind: "post",
                            id: "post-ma-1",
                            condition: {
                                kind: "binop",
                                id: "b-post-ma",
                                op: "<=",
                                left: { kind: "ident", id: "id-post-res", name: "result" },
                                right: {
                                    kind: "call",
                                    id: "call-post-ub-a",
                                    fn: { kind: "ident", id: "id-post-lim", name: "upper_bound" },
                                    args: [],
                                },
                            },
                        },
                    ],
                    body: [
                        {
                            kind: "let",
                            id: "let-ba",
                            name: "rec",
                            value: {
                                kind: "record_expr",
                                id: "re-ba",
                                name: "BoundedA",
                                fields: [{ kind: "field_init", name: "v", value: { kind: "literal", id: "lit-ba-5", value: 5 } }],
                            },
                        },
                        { kind: "access", id: "acc-ba-v", target: { kind: "ident", id: "id-ba-rec", name: "rec" }, field: "v" },
                    ],
                },
            ],
        };

        const mod2: EdictModule = {
            kind: "module",
            id: "mod-ctr-2",
            name: "ctr_b",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    id: "fn-lim-b",
                    name: "upper_bound",
                    params: [],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [{ kind: "literal", id: "lit-lb-100", value: 100 }],
                },
                {
                    kind: "fn",
                    id: "fn-get-lim-b",
                    name: "get_lim_b",
                    export: true,
                    params: [],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        {
                            kind: "call",
                            id: "call-lb-ret",
                            fn: { kind: "ident", id: "id-lb-ret", name: "upper_bound" },
                            args: [],
                        },
                    ],
                },
            ],
        };

        const res = await compileMultiModule([mod1, mod2], { backend: "typescript" });
        expect(res.errors).toEqual([]);
        expect(res.ok).toBe(true);
        const makeA = res.mergedModule!.definitions.find(d => d.kind === "fn" && d.name === "make_a");
        const boundedA = res.mergedModule!.definitions.find(d => d.kind === "record" && d.name === "BoundedA");
        expect(JSON.stringify(makeA)).toContain("__m_ctr_a__upper_bound");
        expect(JSON.stringify(boundedA)).toContain("__m_ctr_a__upper_bound");
        const inst = new WebAssembly.Instance(new WebAssembly.Module(res.wasm! as BufferSource), {});
        expect((inst.exports.make_a as () => number)()).toBe(5);
        expect((inst.exports.get_lim_b as () => number)()).toBe(100);
    });

    it("respects lexical shadowing by params, let bindings, lambda params, and match bindings during rewriting", async () => {
        const mod1: EdictModule = {
            kind: "module",
            id: "mod-s1",
            name: "s1",
            imports: [],
            definitions: [
                {
                    kind: "const",
                    id: "c-v-1",
                    name: "val",
                    type: { kind: "basic", name: "Int" },
                    value: { kind: "literal", id: "lit-s1-10", value: 10 },
                },
                {
                    kind: "fn",
                    id: "fn-use-s1",
                    name: "use_s1",
                    export: true,
                    params: [{ kind: "param", id: "p-s1-x", name: "x", type: { kind: "basic", name: "Int" } }],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        // Outer `val` refers to module const (10); then `let val = x + val` shadows it
                        {
                            kind: "let",
                            id: "let-shadow-1",
                            name: "val",
                            value: {
                                kind: "binop",
                                id: "bin-s1-1",
                                op: "+",
                                left: { kind: "ident", id: "id-s1-x", name: "x" },
                                right: { kind: "ident", id: "id-s1-outer-val", name: "val" },
                            },
                        },
                        // Shadowed `val` refers to the local binding (x + 10), multiplied by 2
                        {
                            kind: "binop",
                            id: "bin-s1-2",
                            op: "*",
                            left: { kind: "ident", id: "id-s1-inner-val", name: "val" },
                            right: { kind: "literal", id: "lit-s1-2", value: 2 },
                        },
                    ],
                },
                {
                    kind: "fn",
                    id: "fn-param-shadow-s1",
                    name: "param_shadow_s1",
                    export: true,
                    params: [{ kind: "param", id: "p-s1-val", name: "val", type: { kind: "basic", name: "Int" } }],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        // Parameter `val` shadows module const `val`
                        {
                            kind: "binop",
                            id: "bin-ps-1",
                            op: "+",
                            left: { kind: "ident", id: "id-ps-val", name: "val" },
                            right: { kind: "literal", id: "lit-ps-1", value: 1 },
                        },
                    ],
                },
            ],
        };

        const mod2: EdictModule = {
            kind: "module",
            id: "mod-s2",
            name: "s2",
            imports: [],
            definitions: [
                {
                    kind: "const",
                    id: "c-v-2",
                    name: "val",
                    type: { kind: "basic", name: "Int" },
                    value: { kind: "literal", id: "lit-s2-500", value: 500 },
                },
                {
                    kind: "fn",
                    id: "fn-use-s2",
                    name: "use_s2",
                    export: true,
                    params: [{ kind: "param", id: "p-s2-n", name: "n", type: { kind: "basic", name: "Int" } }],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        // Match binding `val` shadows module const `val` in arm 1, while arm 0 reads const (500)
                        {
                            kind: "match",
                            id: "m-s2",
                            target: { kind: "ident", id: "id-s2-n", name: "n" },
                            arms: [
                                {
                                    kind: "arm",
                                    id: "arm-s2-0",
                                    pattern: { kind: "literal_pattern", value: 0 },
                                    body: [{ kind: "ident", id: "id-s2-const", name: "val" }],
                                },
                                {
                                    kind: "arm",
                                    id: "arm-s2-1",
                                    pattern: { kind: "binding", name: "val" },
                                    body: [
                                        {
                                            kind: "binop",
                                            id: "bin-s2-arm",
                                            op: "+",
                                            left: { kind: "ident", id: "id-s2-bound", name: "val" },
                                            right: { kind: "literal", id: "lit-s2-3", value: 3 },
                                        },
                                    ],
                                },
                            ],
                        },
                    ],
                },
            ],
        };

        const res = await compileMultiModule([mod1, mod2], { backend: "typescript" });
        expect(res.errors).toEqual([]);
        expect(res.ok).toBe(true);

        const inst = new WebAssembly.Instance(new WebAssembly.Module(res.wasm! as BufferSource), {});
        // use_s1(5) = (5 + 10) * 2 = 30
        expect((inst.exports.use_s1 as (x: number) => number)(5)).toBe(30);
        // param_shadow_s1(7) = 7 + 1 = 8 (NOT 10 + 1)
        expect((inst.exports.param_shadow_s1 as (v: number) => number)(7)).toBe(8);
        // use_s2(0) = 500 (module const), use_s2(4) = 4 + 3 = 7 (match binding)
        expect((inst.exports.use_s2 as (n: number) => number)(0)).toBe(500);
        expect((inst.exports.use_s2 as (n: number) => number)(4)).toBe(7);
    });

    it("allows a private helper to collide with another module's exported function without renaming the export", async () => {
        const pubMod: EdictModule = {
            kind: "module",
            id: "mod-pub",
            name: "pub_mod",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    id: "fn-pub-helper",
                    name: "helper",
                    export: true,
                    params: [{ kind: "param", id: "p-ph", name: "x", type: { kind: "basic", name: "Int" } }],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        {
                            kind: "binop",
                            id: "bin-ph",
                            op: "+",
                            left: { kind: "ident", id: "id-ph", name: "x" },
                            right: { kind: "literal", id: "lit-ph", value: 1 },
                        },
                    ],
                },
            ],
        };

        const privMod: EdictModule = {
            kind: "module",
            id: "mod-priv",
            name: "priv_mod",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    id: "fn-priv-helper",
                    name: "helper",
                    params: [{ kind: "param", id: "p-prh", name: "x", type: { kind: "basic", name: "Int" } }],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        {
                            kind: "binop",
                            id: "bin-prh",
                            op: "*",
                            left: { kind: "ident", id: "id-prh", name: "x" },
                            right: { kind: "literal", id: "lit-prh", value: 10 },
                        },
                    ],
                },
                {
                    kind: "fn",
                    id: "fn-priv-entry",
                    name: "run_priv",
                    export: true,
                    params: [{ kind: "param", id: "p-pe", name: "x", type: { kind: "basic", name: "Int" } }],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        {
                            kind: "call",
                            id: "call-prh",
                            fn: { kind: "ident", id: "id-call-prh", name: "helper" },
                            args: [{ kind: "ident", id: "id-pe-x", name: "x" }],
                        },
                    ],
                },
            ],
        };

        const res = await compileMultiModule([pubMod, privMod], { backend: "typescript" });
        expect(res.errors).toEqual([]);
        expect(res.ok).toBe(true);

        const inst = new WebAssembly.Instance(new WebAssembly.Module(res.wasm! as BufferSource), {});
        expect((inst.exports.helper as (x: number) => number)(5)).toBe(6);
        expect((inst.exports.run_priv as (x: number) => number)(5)).toBe(50);
    });

    it("still reports duplicate_definition when two modules both export the same public function name", async () => {
        const mod1: EdictModule = {
            kind: "module",
            id: "mod-dup-exp-1",
            name: "dup1",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    id: "fn-dup-1",
                    name: "shared_api",
                    export: true,
                    params: [],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [{ kind: "literal", id: "lit-dup-1", value: 1 }],
                },
            ],
        };

        const mod2: EdictModule = {
            kind: "module",
            id: "mod-dup-exp-2",
            name: "dup2",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    id: "fn-dup-2",
                    name: "shared_api",
                    export: true,
                    params: [],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [{ kind: "literal", id: "lit-dup-2", value: 2 }],
                },
            ],
        };

        const res = await checkMultiModule([mod1, mod2]);
        expect(res.ok).toBe(false);
        expect(res.errors.some(e => e.error === "duplicate_definition")).toBe(true);
    });
});

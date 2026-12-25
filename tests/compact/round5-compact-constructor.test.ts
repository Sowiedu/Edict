// =============================================================================
// Round 5 - compactAst() & expandCompact() Prototype Collision & Constructor Pattern Tests (p5-1)
// =============================================================================

import { describe, it, expect } from "vitest";
import {
    compactAst,
    expandCompact,
    isCompactAst,
} from "../../src/compact/expand.js";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import { runDirect } from "../../src/codegen/runner.js";
import type { EdictModule } from "../../src/ast/nodes.js";

describe("p5-1 [P1]: compactAst() constructor patterns & Object.prototype collision safety", () => {
    it("round-trips match constructor patterns (None with fields:[], Some, Ok, Err, and user enums)", async () => {
        const mod: EdictModule = {
            kind: "module",
            id: "mod-ct-rt",
            name: "ctor_roundtrip",
            imports: [],
            definitions: [
                {
                    kind: "enum",
                    id: "en-shape",
                    name: "Shape",
                    variants: [
                        { kind: "variant", id: "v-empty", name: "Empty", fields: [] },
                        {
                            kind: "variant",
                            id: "v-rect",
                            name: "Rect",
                            fields: [
                                { kind: "field", id: "f-w", name: "w", type: { kind: "basic", name: "Int" } },
                                { kind: "field", id: "f-h", name: "h", type: { kind: "basic", name: "Int" } },
                            ],
                        },
                    ],
                },
                {
                    kind: "fn",
                    id: "fn-opt",
                    name: "unwrap_opt",
                    params: [
                        { kind: "param", id: "p-o", name: "o", type: { kind: "option", inner: { kind: "basic", name: "Int" } } },
                    ],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        {
                            kind: "match",
                            id: "m-opt",
                            target: { kind: "ident", id: "id-o", name: "o" },
                            arms: [
                                {
                                    kind: "arm",
                                    id: "arm-some",
                                    pattern: { kind: "constructor", name: "Some", fields: [{ kind: "binding", name: "v" }] },
                                    body: [{ kind: "ident", id: "id-v", name: "v" }],
                                },
                                {
                                    kind: "arm",
                                    id: "arm-none",
                                    pattern: { kind: "constructor", name: "None", fields: [] },
                                    body: [{ kind: "literal", id: "lit-0", value: 0 }],
                                },
                            ],
                        },
                    ],
                },
                {
                    kind: "fn",
                    id: "fn-res",
                    name: "unwrap_res",
                    params: [
                        {
                            kind: "param",
                            id: "p-r",
                            name: "r",
                            type: { kind: "result", ok: { kind: "basic", name: "Int" }, err: { kind: "basic", name: "Int" } },
                        },
                    ],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        {
                            kind: "match",
                            id: "m-res",
                            target: { kind: "ident", id: "id-r", name: "r" },
                            arms: [
                                {
                                    kind: "arm",
                                    id: "arm-ok",
                                    pattern: { kind: "constructor", name: "Ok", fields: [{ kind: "binding", name: "x" }] },
                                    body: [{ kind: "ident", id: "id-x", name: "x" }],
                                },
                                {
                                    kind: "arm",
                                    id: "arm-err",
                                    pattern: { kind: "constructor", name: "Err", fields: [{ kind: "binding", name: "e" }] },
                                    body: [{ kind: "unop", id: "un-e", op: "-", operand: { kind: "ident", id: "id-e", name: "e" } }],
                                },
                            ],
                        },
                    ],
                },
                {
                    kind: "fn",
                    id: "fn-area",
                    name: "area",
                    params: [
                        { kind: "param", id: "p-s", name: "s", type: { kind: "named", name: "Shape" } },
                    ],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        {
                            kind: "match",
                            id: "m-shape",
                            target: { kind: "ident", id: "id-s", name: "s" },
                            arms: [
                                {
                                    kind: "arm",
                                    id: "arm-empty",
                                    pattern: { kind: "constructor", name: "Empty", fields: [] },
                                    body: [{ kind: "literal", id: "lit-empty", value: 0 }],
                                },
                                {
                                    kind: "arm",
                                    id: "arm-rect",
                                    pattern: {
                                        kind: "constructor",
                                        name: "Rect",
                                        fields: [
                                            { kind: "binding", name: "w" },
                                            { kind: "binding", name: "h" },
                                        ],
                                    },
                                    body: [
                                        {
                                            kind: "binop",
                                            id: "bin-mul",
                                            op: "*",
                                            left: { kind: "ident", id: "id-w", name: "w" },
                                            right: { kind: "ident", id: "id-h", name: "h" },
                                        },
                                    ],
                                },
                            ],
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
                    body: [
                        {
                            kind: "let",
                            id: "let-a",
                            name: "a",
                            value: {
                                kind: "call",
                                id: "c-opt",
                                fn: { kind: "ident", id: "id-uopt", name: "unwrap_opt" },
                                args: [{ kind: "enum_constructor", id: "ec-some", enumName: "Option", variant: "Some", fields: [{ kind: "field_init", name: "value", value: { kind: "literal", id: "l-10", value: 10 } }] }],
                            },
                        },
                        {
                            kind: "let",
                            id: "let-b",
                            name: "b",
                            value: {
                                kind: "call",
                                id: "c-res",
                                fn: { kind: "ident", id: "id-ures", name: "unwrap_res" },
                                args: [{ kind: "enum_constructor", id: "ec-ok", enumName: "Result", variant: "Ok", fields: [{ kind: "field_init", name: "value", value: { kind: "literal", id: "l-20", value: 20 } }] }],
                            },
                        },
                        {
                            kind: "let",
                            id: "let-c",
                            name: "c",
                            value: {
                                kind: "call",
                                id: "c-area",
                                fn: { kind: "ident", id: "id-area", name: "area" },
                                args: [
                                    {
                                        kind: "enum_constructor",
                                        id: "ec-rect",
                                        enumName: "Shape",
                                        variant: "Rect",
                                        fields: [
                                            { kind: "field_init", name: "w", value: { kind: "literal", id: "l-3", value: 3 } },
                                            { kind: "field_init", name: "h", value: { kind: "literal", id: "l-4", value: 4 } },
                                        ],
                                    },
                                ],
                            },
                        },
                        {
                            kind: "binop",
                            id: "bin-sum1",
                            op: "+",
                            left: {
                                kind: "binop",
                                id: "bin-sum0",
                                op: "+",
                                left: { kind: "ident", id: "id-a", name: "a" },
                                right: { kind: "ident", id: "id-b", name: "b" },
                            },
                            right: { kind: "ident", id: "id-c", name: "c" },
                        },
                    ],
                },
            ],
        };

        // Must NOT throw TypeError: omittable?.has is not a function
        const compact = compactAst(mod) as Record<string, unknown>;
        expect(isCompactAst(compact)).toBe(true);

        // Verify constructor patterns were properly abbreviated to k: "ct"
        const jsonStr = JSON.stringify(compact);
        expect(jsonStr).toContain('"k":"ct"');
        expect(jsonStr).not.toContain('"k":"constructor"');

        // Idempotent on already-compact AST
        expect(compactAst(compact)).toEqual(compact);

        // Round-trip expandCompact → check → compile → runDirect
        const expanded = expandCompact(compact);
        const [origCk, rtCk] = await Promise.all([check(mod), check(expanded)]);
        expect(origCk.ok).toBe(true);
        expect(rtCk.ok).toBe(true);

        const origComp = compile(origCk.module!, { typeInfo: origCk.typeInfo, backend: "typescript" });
        const rtComp = compile(rtCk.module!, { typeInfo: rtCk.typeInfo, backend: "typescript" });
        expect(origComp.ok).toBe(true);
        expect(rtComp.ok).toBe(true);
        if (!origComp.ok || !rtComp.ok) return;

        const [origRun, rtRun] = await Promise.all([
            runDirect(origComp.wasm, "main"),
            runDirect(rtComp.wasm, "main"),
        ]);
        expect(origRun.returnValue).toBe(42);
        expect(rtRun.returnValue).toBe(42);
    });

    it("handles Object.prototype property names ('constructor', 'toString', 'valueOf', '__proto__') safely in record fields and import.types", async () => {
        const mod: EdictModule = {
            kind: "module",
            id: "mod-proto-safe",
            name: "proto_safe",
            imports: [],
            definitions: [
                {
                    kind: "record",
                    id: "rec-proto",
                    name: "ProtoNames",
                    fields: [
                        { kind: "field", id: "f-ctor", name: "constructor", type: { kind: "basic", name: "Int" } },
                        { kind: "field", id: "f-tostr", name: "toString", type: { kind: "basic", name: "Int" } },
                        { kind: "field", id: "f-valof", name: "valueOf", type: { kind: "basic", name: "Int" } },
                    ],
                },
                {
                    kind: "fn",
                    id: "fn-main-proto",
                    name: "main",
                    params: [],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        {
                            kind: "let",
                            id: "let-p",
                            name: "p",
                            value: {
                                kind: "record_expr",
                                id: "re-p",
                                name: "ProtoNames",
                                fields: [
                                    { kind: "field_init", name: "constructor", value: { kind: "literal", id: "l-1", value: 10 } },
                                    { kind: "field_init", name: "toString", value: { kind: "literal", id: "l-2", value: 20 } },
                                    { kind: "field_init", name: "valueOf", value: { kind: "literal", id: "l-3", value: 12 } },
                                ],
                            },
                        },
                        {
                            kind: "binop",
                            id: "b-p1",
                            op: "+",
                            left: {
                                kind: "binop",
                                id: "b-p0",
                                op: "+",
                                left: { kind: "access", id: "a-ctor", target: { kind: "ident", id: "i-p1", name: "p" }, field: "constructor" },
                                right: { kind: "access", id: "a-tostr", target: { kind: "ident", id: "i-p2", name: "p" }, field: "toString" },
                            },
                            right: { kind: "access", id: "a-valof", target: { kind: "ident", id: "i-p3", name: "p" }, field: "valueOf" },
                        },
                    ],
                },
            ],
        };

        const compact = compactAst(mod);
        const expanded = expandCompact(compact);
        const ck = await check(expanded);
        expect(ck.ok).toBe(true);
        const comp = compile(ck.module!, { typeInfo: ck.typeInfo, backend: "typescript" });
        expect(comp.ok).toBe(true);
        if (comp.ok) {
            const run = await runDirect(comp.wasm, "main");
            expect(run.returnValue).toBe(42);
        }

        // Plain dictionary keys with Object.prototype names in import.types
        const typesDict = Object.create(null) as Record<string, unknown>;
        typesDict["constructor"] = { kind: "fn_type", params: [], effects: ["io"], returnType: { kind: "basic", name: "Int" } };
        typesDict["toString"] = { kind: "fn_type", params: [], effects: ["io"], returnType: { kind: "basic", name: "String" } };
        typesDict["valueOf"] = { kind: "fn_type", params: [], effects: ["io"], returnType: { kind: "basic", name: "Int" } };
        typesDict["__proto__"] = { kind: "fn_type", params: [], effects: ["io"], returnType: { kind: "basic", name: "Bool" } };

        const modWithDict = {
            kind: "module",
            id: "mod-dict-proto",
            name: "dict_proto",
            imports: [
                {
                    kind: "import",
                    id: "imp-dict",
                    module: "host",
                    names: ["constructor", "toString", "valueOf", "__proto__"],
                    types: typesDict,
                },
            ],
            definitions: [],
        };

        const compactDict = compactAst(modWithDict) as Record<string, unknown>;
        const expDict = expandCompact(compactDict) as Record<string, unknown>;
        const expImp = (expDict.imports as Record<string, unknown>[])[0]!;
        const expTypes = expImp.types as Record<string, Record<string, unknown>>;
        expect(Object.hasOwn(expTypes, "constructor")).toBe(true);
        expect(Object.hasOwn(expTypes, "toString")).toBe(true);
        expect(Object.hasOwn(expTypes, "valueOf")).toBe(true);
        expect(Object.hasOwn(expTypes, "__proto__")).toBe(true);
        expect(expTypes["constructor"]!.kind).toBe("fn_type");
        expect(expTypes["toString"]!.kind).toBe("fn_type");
        expect(expTypes["__proto__"]!.kind).toBe("fn_type");

        // Bare object inside a constructor pattern's fields array must NOT receive kind: Object
        const bareInCtor = expandCompact({
            kind: "constructor",
            name: "Some",
            fields: [{ name: "x" }],
        }) as Record<string, unknown>;
        const firstField = (bareInCtor.fields as Record<string, unknown>[])[0]!;
        expect(typeof firstField.kind).not.toBe("function");
        expect(firstField.kind).toBeUndefined();
    });
});

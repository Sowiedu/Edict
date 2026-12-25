// =============================================================================
// Void & Bytes Basic Types + FunctionType.paramNames Tests (p7-4b, p7-5)
// =============================================================================

import { describe, it, expect } from "vitest";
import { validate } from "../../src/validator/validate.js";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import { VOID_TYPE, BYTES_TYPE } from "../../src/ast/type-constants.js";
import type { EdictModule } from "../../src/ast/nodes.js";

describe("p7-4b & p7-5: Void and Bytes basic types + FunctionType.paramNames", () => {
    it("exports VOID_TYPE and BYTES_TYPE constants", () => {
        expect(VOID_TYPE).toEqual({ kind: "basic", name: "Void" });
        expect(BYTES_TYPE).toEqual({ kind: "basic", name: "Bytes" });
    });

    it("validates FunctionType.paramNames against the generated JSON schema and rejects non-string entries", async () => {
        const validMod: EdictModule = {
            kind: "module",
            id: "mod-pnames-ok",
            name: "pnames_ok",
            imports: [
                {
                    kind: "import",
                    id: "imp-log",
                    module: "logger",
                    names: ["emit_event"],
                    types: {
                        emit_event: {
                            kind: "fn_type",
                            params: [
                                { kind: "basic", name: "Int" },
                                { kind: "basic", name: "String" },
                            ],
                            paramNames: ["level", "message"],
                            effects: ["io"],
                            returnType: { kind: "basic", name: "Void" },
                        },
                    },
                },
            ],
            definitions: [
                {
                    kind: "fn",
                    id: "fn-log-ok",
                    name: "log_ok",
                    export: true,
                    params: [],
                    effects: ["io"],
                    returnType: { kind: "basic", name: "Void" },
                    contracts: [],
                    body: [
                        {
                            kind: "call",
                            id: "c-emit",
                            fn: { kind: "ident", id: "i-emit", name: "emit_event" },
                            args: [
                                { kind: "literal", id: "l-lvl", value: 1 },
                                { kind: "literal", id: "l-msg", value: "ready" },
                            ],
                        },
                    ],
                },
            ],
        };

        expect(validate(validMod)).toEqual({ ok: true });
        const ck = await check(validMod);
        expect(ck.errors).toEqual([]);
        expect(ck.ok).toBe(true);

        // Non-string entry in paramNames must fail schema validation
        const badMod = structuredClone(validMod) as unknown as Record<string, unknown>;
        const imp = (badMod.imports as Array<Record<string, unknown>>)[0]!;
        const typesMap = imp.types as Record<string, Record<string, unknown>>;
        typesMap.emit_event!.paramNames = ["level", 123];

        const badVal = validate(badMod);
        expect(badVal.ok).toBe(false);
        if (!badVal.ok) {
            expect(badVal.errors.some((e) => e.error === "invalid_field_type")).toBe(true);
        }
    });

    it("compiles Void-returning imports and user functions to valid WASM (binaryen.none) and executes with real host callbacks", async () => {
        const mod: EdictModule = {
            kind: "module",
            id: "mod-void-run",
            name: "void_run",
            imports: [
                {
                    kind: "import",
                    id: "imp-sink",
                    module: "sink",
                    names: ["record_num"],
                    types: {
                        record_num: {
                            kind: "fn_type",
                            params: [{ kind: "basic", name: "Int" }],
                            paramNames: ["n"],
                            effects: ["io"],
                            returnType: { kind: "basic", name: "Void" },
                        },
                    },
                },
            ],
            definitions: [
                // Empty-body Void function
                {
                    kind: "fn",
                    id: "fn-noop",
                    name: "noop",
                    export: true,
                    params: [],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Void" },
                    contracts: [],
                    body: [],
                },
                // Void-returning user function ending in a Void import call
                {
                    kind: "fn",
                    id: "fn-write-double",
                    name: "write_double",
                    export: true,
                    params: [{ kind: "param", id: "p-x", name: "x", type: { kind: "basic", name: "Int" } }],
                    effects: ["io"],
                    returnType: { kind: "basic", name: "Void" },
                    contracts: [],
                    body: [
                        {
                            kind: "call",
                            id: "c-rec-1",
                            fn: { kind: "ident", id: "i-rec-1", name: "record_num" },
                            args: [{ kind: "ident", id: "i-x1", name: "x" }],
                        },
                        {
                            kind: "call",
                            id: "c-rec-2",
                            fn: { kind: "ident", id: "i-rec-2", name: "record_num" },
                            args: [
                                {
                                    kind: "binop",
                                    id: "b-mul2",
                                    op: "*",
                                    left: { kind: "ident", id: "i-x2", name: "x" },
                                    right: { kind: "literal", id: "l-2", value: 2 },
                                },
                            ],
                        },
                    ],
                },
                // Value-returning function calling Void import & Void user fn as non-final statements
                // inside fn body, block, if/else, and match arms
                {
                    kind: "fn",
                    id: "fn-trace-and-compute",
                    name: "trace_and_compute",
                    export: true,
                    params: [
                        { kind: "param", id: "p-flag", name: "flag", type: { kind: "basic", name: "Bool" } },
                        { kind: "param", id: "p-v", name: "v", type: { kind: "basic", name: "Int" } },
                    ],
                    effects: ["io"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        // Non-final Void user call in fn body
                        {
                            kind: "call",
                            id: "c-noop",
                            fn: { kind: "ident", id: "i-noop", name: "noop" },
                            args: [],
                        },
                        // Non-final Void block
                        {
                            kind: "block",
                            id: "blk-void",
                            body: [
                                {
                                    kind: "call",
                                    id: "c-blk-rec",
                                    fn: { kind: "ident", id: "i-blk-rec", name: "record_num" },
                                    args: [{ kind: "literal", id: "l-100", value: 100 }],
                                },
                                {
                                    kind: "call",
                                    id: "c-blk-wd",
                                    fn: { kind: "ident", id: "i-blk-wd", name: "write_double" },
                                    args: [{ kind: "ident", id: "i-v1", name: "v" }],
                                },
                            ],
                        },
                        // Non-final Void if/else
                        {
                            kind: "if",
                            id: "if-void",
                            condition: { kind: "ident", id: "i-flag", name: "flag" },
                            then: [
                                {
                                    kind: "call",
                                    id: "c-then-rec",
                                    fn: { kind: "ident", id: "i-then-rec", name: "record_num" },
                                    args: [{ kind: "literal", id: "l-1", value: 1 }],
                                },
                            ],
                            else: [
                                {
                                    kind: "call",
                                    id: "c-else-rec",
                                    fn: { kind: "ident", id: "i-else-rec", name: "record_num" },
                                    args: [{ kind: "literal", id: "l-0", value: 0 }],
                                },
                            ],
                        },
                        // Match whose arms execute a non-final Void call before returning an Int
                        {
                            kind: "match",
                            id: "m-side",
                            target: { kind: "ident", id: "i-v2", name: "v" },
                            arms: [
                                {
                                    kind: "arm",
                                    id: "arm-0",
                                    pattern: { kind: "literal_pattern", value: 0 },
                                    body: [
                                        {
                                            kind: "call",
                                            id: "c-arm-0",
                                            fn: { kind: "ident", id: "i-arm-0", name: "record_num" },
                                            args: [{ kind: "literal", id: "l-neg1", value: -1 }],
                                        },
                                        { kind: "literal", id: "l-ret0", value: 10 },
                                    ],
                                },
                                {
                                    kind: "arm",
                                    id: "arm-any",
                                    pattern: { kind: "wildcard" },
                                    body: [
                                        {
                                            kind: "call",
                                            id: "c-arm-any",
                                            fn: { kind: "ident", id: "i-arm-any", name: "record_num" },
                                            args: [{ kind: "literal", id: "l-999", value: 999 }],
                                        },
                                        {
                                            kind: "binop",
                                            id: "b-v-plus-1",
                                            op: "+",
                                            left: { kind: "ident", id: "i-v3", name: "v" },
                                            right: { kind: "literal", id: "l-add1", value: 1 },
                                        },
                                    ],
                                },
                            ],
                        },
                    ],
                },
            ],
        };

        const checked = await check(mod);
        expect(checked.errors).toEqual([]);
        expect(checked.ok).toBe(true);

        // Compile with both default backend (auto-fallback for Void) and explicit TS backend
        for (const opts of [
            { typeInfo: checked.typeInfo },
            { backend: "typescript" as const, typeInfo: checked.typeInfo, emitWat: true },
        ]) {
            const compiled = compile(checked.module!, opts);
            expect(compiled.ok).toBe(true);
            if (!compiled.ok) return;

            expect(WebAssembly.validate(compiled.wasm as BufferSource)).toBe(true);
            if (compiled.wat) {
                // Exported Void functions must NOT declare (result i32)
                expect(compiled.wat).toMatch(/\(func \$__export_write_double \(param i32\)\n/);
                expect(compiled.wat).toMatch(/\(func \$__export_noop\n/);
            }

            const logged: number[] = [];
            const wasmMod = new WebAssembly.Module(compiled.wasm as BufferSource);
            const inst = new WebAssembly.Instance(wasmMod, {
                sink: {
                    record_num: (n: number): void => {
                        logged.push(n);
                    },
                },
            });

            expect((inst.exports.noop as () => unknown)()).toBeUndefined();
            expect((inst.exports.write_double as (x: number) => unknown)(7)).toBeUndefined();
            expect(logged).toEqual([7, 14]);

            logged.length = 0;
            const out = (inst.exports.trace_and_compute as (flag: number, v: number) => number)(1, 5);
            expect(out).toBe(6);
            expect(logged).toEqual([100, 5, 10, 1, 999]);
        }
    });

    it("rejects non-Void return in Void function, Void in binops, and Void in let bindings", async () => {
        const badReturnMod: EdictModule = {
            kind: "module",
            id: "mod-bad-void-ret",
            name: "bad_void_ret",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    id: "fn-bad-ret",
                    name: "bad_ret",
                    params: [],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Void" },
                    contracts: [],
                    body: [{ kind: "literal", id: "l-42", value: 42 }],
                },
            ],
        };
        const r1 = await check(badReturnMod);
        expect(r1.ok).toBe(false);
        expect(r1.errors.some((e) =>
            e.error === "type_mismatch"
            && e.nodeId === "fn-bad-ret"
            && e.expected.kind === "basic" && e.expected.name === "Void"
            && e.actual.kind === "basic" && e.actual.name === "Int",
        )).toBe(true);

        const badVoidOpsMod: EdictModule = {
            kind: "module",
            id: "mod-bad-void-ops",
            name: "bad_void_ops",
            imports: [
                {
                    kind: "import",
                    id: "imp-v",
                    module: "host",
                    names: ["ping"],
                    types: {
                        ping: {
                            kind: "fn_type",
                            params: [],
                            effects: ["io"],
                            returnType: { kind: "basic", name: "Void" },
                        },
                    },
                },
            ],
            definitions: [
                {
                    kind: "fn",
                    id: "fn-bad-let",
                    name: "bad_let",
                    params: [],
                    effects: ["io"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        {
                            kind: "let",
                            id: "let-v",
                            name: "x",
                            value: {
                                kind: "call",
                                id: "c-p1",
                                fn: { kind: "ident", id: "i-p1", name: "ping" },
                                args: [],
                            },
                        },
                        { kind: "literal", id: "l-1", value: 1 },
                    ],
                },
                {
                    kind: "fn",
                    id: "fn-bad-eq",
                    name: "bad_eq",
                    params: [],
                    effects: ["io"],
                    returnType: { kind: "basic", name: "Bool" },
                    contracts: [],
                    body: [
                        {
                            kind: "binop",
                            id: "b-veq",
                            op: "==",
                            left: {
                                kind: "call",
                                id: "c-p2",
                                fn: { kind: "ident", id: "i-p2", name: "ping" },
                                args: [],
                            },
                            right: {
                                kind: "call",
                                id: "c-p3",
                                fn: { kind: "ident", id: "i-p3", name: "ping" },
                                args: [],
                            },
                        },
                    ],
                },
                {
                    kind: "fn",
                    id: "fn-bad-add",
                    name: "bad_add",
                    params: [],
                    effects: ["io"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        {
                            kind: "binop",
                            id: "b-vadd",
                            op: "+",
                            left: {
                                kind: "call",
                                id: "c-p4",
                                fn: { kind: "ident", id: "i-p4", name: "ping" },
                                args: [],
                            },
                            right: { kind: "literal", id: "l-2", value: 2 },
                        },
                    ],
                },
            ],
        };

        const r2 = await check(badVoidOpsMod);
        expect(r2.ok).toBe(false);
        expect(r2.errors.some((e) => e.error === "type_mismatch" && e.nodeId === "let-v")).toBe(true);
        expect(r2.errors.some((e) => e.error === "type_mismatch" && e.nodeId === "b-veq")).toBe(true);
        expect(r2.errors.some((e) => e.error === "type_mismatch" && e.nodeId === "b-vadd")).toBe(true);
    });

    it("supports Bytes across params, returns, Records, Enums, Option<Bytes>, Result<Bytes, String>, Array<Bytes>, and Tuples, and compiles to valid WASM", async () => {
        const mod: EdictModule = {
            kind: "module",
            id: "mod-bytes-full",
            name: "bytes_full",
            imports: [],
            definitions: [
                {
                    kind: "record",
                    id: "rec-packet",
                    name: "Packet",
                    fields: [
                        { kind: "field", id: "f-tag", name: "tag", type: { kind: "basic", name: "Int" } },
                        { kind: "field", id: "f-body", name: "body", type: { kind: "basic", name: "Bytes" } },
                    ],
                },
                {
                    kind: "enum",
                    id: "enum-frame",
                    name: "Frame",
                    variants: [
                        { kind: "variant", id: "v-empty", name: "Empty", fields: [] },
                        {
                            kind: "variant",
                            id: "v-data",
                            name: "Data",
                            fields: [{ kind: "field", id: "f-buf", name: "buf", type: { kind: "basic", name: "Bytes" } }],
                        },
                    ],
                },
                {
                    kind: "fn",
                    id: "fn-roundtrip",
                    name: "roundtrip_bytes",
                    export: true,
                    params: [
                        { kind: "param", id: "p-raw", name: "raw", type: { kind: "basic", name: "Bytes" } },
                    ],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Bytes" },
                    contracts: [],
                    body: [
                        {
                            kind: "let",
                            id: "let-pkt",
                            name: "pkt",
                            type: { kind: "named", name: "Packet" },
                            value: {
                                kind: "record_expr",
                                id: "re-pkt",
                                name: "Packet",
                                fields: [
                                    { kind: "field_init", name: "tag", value: { kind: "literal", id: "l-t", value: 1 } },
                                    { kind: "field_init", name: "body", value: { kind: "ident", id: "i-raw1", name: "raw" } },
                                ],
                            },
                        },
                        {
                            kind: "let",
                            id: "let-arr",
                            name: "chunks",
                            type: { kind: "array", element: { kind: "basic", name: "Bytes" } },
                            value: {
                                kind: "array",
                                id: "arr-b",
                                elements: [
                                    {
                                        kind: "access",
                                        id: "acc-body",
                                        target: { kind: "ident", id: "i-pkt", name: "pkt" },
                                        field: "body",
                                    },
                                ],
                            },
                        },
                        {
                            kind: "let",
                            id: "let-tup",
                            name: "pair",
                            type: {
                                kind: "tuple",
                                elements: [{ kind: "basic", name: "Int" }, { kind: "basic", name: "Bytes" }],
                            },
                            value: {
                                kind: "tuple_expr",
                                id: "tup-b",
                                elements: [
                                    { kind: "literal", id: "l-0", value: 0 },
                                    {
                                        kind: "call",
                                        id: "c-aget",
                                        fn: { kind: "ident", id: "i-aget", name: "array_get" },
                                        args: [
                                            { kind: "ident", id: "i-chunks", name: "chunks" },
                                            { kind: "literal", id: "l-idx", value: 0 },
                                        ],
                                    },
                                ],
                            },
                        },
                        {
                            kind: "access",
                            id: "acc-tup1",
                            target: { kind: "ident", id: "i-pair", name: "pair" },
                            field: "1",
                        },
                    ],
                },
                {
                    kind: "fn",
                    id: "fn-opt-bytes",
                    name: "opt_bytes",
                    export: true,
                    params: [
                        { kind: "param", id: "p-ok", name: "ok", type: { kind: "basic", name: "Bool" } },
                        { kind: "param", id: "p-b", name: "b", type: { kind: "basic", name: "Bytes" } },
                    ],
                    effects: ["pure"],
                    returnType: { kind: "option", inner: { kind: "basic", name: "Bytes" } },
                    contracts: [],
                    body: [
                        {
                            kind: "if",
                            id: "if-ob",
                            condition: { kind: "ident", id: "i-ok", name: "ok" },
                            then: [{ kind: "ident", id: "i-b", name: "b" }],
                        },
                    ],
                },
                {
                    kind: "fn",
                    id: "fn-res-bytes",
                    name: "res_bytes",
                    export: true,
                    params: [
                        {
                            kind: "param",
                            id: "p-rb-res",
                            name: "res",
                            type: {
                                kind: "result",
                                ok: { kind: "basic", name: "Bytes" },
                                err: { kind: "basic", name: "String" },
                            },
                        },
                        { kind: "param", id: "p-rb-fb", name: "fallback", type: { kind: "basic", name: "Bytes" } },
                    ],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Bytes" },
                    contracts: [],
                    body: [
                        {
                            kind: "match",
                            id: "m-res-b",
                            target: { kind: "ident", id: "i-rb-res", name: "res" },
                            arms: [
                                {
                                    kind: "arm",
                                    id: "arm-ok-b",
                                    pattern: { kind: "constructor", name: "Ok", fields: [{ kind: "binding", name: "val" }] },
                                    body: [{ kind: "ident", id: "i-ok-val", name: "val" }],
                                },
                                {
                                    kind: "arm",
                                    id: "arm-err-b",
                                    pattern: { kind: "constructor", name: "Err", fields: [{ kind: "wildcard" }] },
                                    body: [{ kind: "ident", id: "i-rb-fb", name: "fallback" }],
                                },
                            ],
                        },
                    ],
                },
                {
                    kind: "fn",
                    id: "fn-id-res-bytes",
                    name: "id_res_bytes",
                    export: true,
                    params: [
                        {
                            kind: "param",
                            id: "p-irb",
                            name: "res",
                            type: {
                                kind: "result",
                                ok: { kind: "basic", name: "Bytes" },
                                err: { kind: "basic", name: "String" },
                            },
                        },
                    ],
                    effects: ["pure"],
                    returnType: {
                        kind: "result",
                        ok: { kind: "basic", name: "Bytes" },
                        err: { kind: "basic", name: "String" },
                    },
                    contracts: [],
                    body: [{ kind: "ident", id: "i-irb", name: "res" }],
                },
                {
                    kind: "fn",
                    id: "fn-unwrap-frame",
                    name: "unwrap_frame",
                    export: true,
                    params: [
                        { kind: "param", id: "p-fb", name: "b", type: { kind: "basic", name: "Bytes" } },
                    ],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Bytes" },
                    contracts: [],
                    body: [
                        {
                            kind: "let",
                            id: "let-fr",
                            name: "fr",
                            type: { kind: "named", name: "Frame" },
                            value: {
                                kind: "enum_constructor",
                                id: "ec-data",
                                enumName: "Frame",
                                variant: "Data",
                                fields: [{ kind: "field_init", name: "buf", value: { kind: "ident", id: "i-fb", name: "b" } }],
                            },
                        },
                        {
                            kind: "match",
                            id: "m-fr",
                            target: { kind: "ident", id: "i-fr", name: "fr" },
                            arms: [
                                {
                                    kind: "arm",
                                    id: "arm-data",
                                    pattern: { kind: "constructor", name: "Data", fields: [{ kind: "binding", name: "inner" }] },
                                    body: [{ kind: "ident", id: "i-inner", name: "inner" }],
                                },
                                {
                                    kind: "arm",
                                    id: "arm-empty",
                                    pattern: { kind: "constructor", name: "Empty", fields: [] },
                                    body: [{ kind: "ident", id: "i-fb2", name: "b" }],
                                },
                            ],
                        },
                    ],
                },
            ],
        };

        expect(validate(mod)).toEqual({ ok: true });
        const checked = await check(mod);
        expect(checked.errors).toEqual([]);
        expect(checked.ok).toBe(true);

        for (const opts of [
            { typeInfo: checked.typeInfo },
            { backend: "typescript" as const, typeInfo: checked.typeInfo },
        ]) {
            const compiled = compile(checked.module!, opts);
            if (!compiled.ok) {
                expect(compiled.errors).toEqual([]);
            }
            expect(compiled.ok).toBe(true);
            if (!compiled.ok) return;

            expect(WebAssembly.validate(compiled.wasm as BufferSource)).toBe(true);
            const inst = new WebAssembly.Instance(new WebAssembly.Module(compiled.wasm as BufferSource), {});
            // Bytes compiles to i32 handle/pointer; round-tripping an opaque handle preserves it
            expect((inst.exports.roundtrip_bytes as (b: number) => number)(1234)).toBe(1234);
            expect((inst.exports.unwrap_frame as (b: number) => number)(5678)).toBe(5678);
        }
    });

    it("rejects ordering (<, >) and arithmetic (+) operators on Bytes", async () => {
        const mod: EdictModule = {
            kind: "module",
            id: "mod-bad-bytes-ops",
            name: "bad_bytes_ops",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    id: "fn-bytes-add",
                    name: "bytes_add",
                    params: [
                        { kind: "param", id: "p-a", name: "a", type: { kind: "basic", name: "Bytes" } },
                        { kind: "param", id: "p-b", name: "b", type: { kind: "basic", name: "Bytes" } },
                    ],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Bytes" },
                    contracts: [],
                    body: [
                        {
                            kind: "binop",
                            id: "b-badd",
                            op: "+",
                            left: { kind: "ident", id: "i-a1", name: "a" },
                            right: { kind: "ident", id: "i-b1", name: "b" },
                        },
                    ],
                },
                {
                    kind: "fn",
                    id: "fn-bytes-lt",
                    name: "bytes_lt",
                    params: [
                        { kind: "param", id: "p-c", name: "a", type: { kind: "basic", name: "Bytes" } },
                        { kind: "param", id: "p-d", name: "b", type: { kind: "basic", name: "Bytes" } },
                    ],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Bool" },
                    contracts: [],
                    body: [
                        {
                            kind: "binop",
                            id: "b-blt",
                            op: "<",
                            left: { kind: "ident", id: "i-a2", name: "a" },
                            right: { kind: "ident", id: "i-b2", name: "b" },
                        },
                    ],
                },
            ],
        };

        const res = await check(mod);
        expect(res.ok).toBe(false);
        expect(res.errors.some((e) => e.error === "type_mismatch" && e.nodeId === "b-badd")).toBe(true);
        expect(res.errors.some((e) => e.error === "type_mismatch" && e.nodeId === "b-blt")).toBe(true);
    });
});

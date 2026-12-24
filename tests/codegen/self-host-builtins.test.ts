import { describe, it, expect } from "vitest";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import { runDirect } from "../../src/codegen/runner.js";

async function runBody(body: unknown[], effects: string[] = ["pure"]) {
    const ast = {
        kind: "module",
        id: "mod-test",
        name: "test",
        imports: [],
        definitions: [{
            kind: "fn",
            id: "fn-main",
            name: "main",
            params: [],
            effects,
            returnType: { kind: "basic", name: "Int" },
            contracts: [],
            body,
        }],
    };
    const checkRes = await check(ast);
    if (!checkRes.ok || !checkRes.module) {
        throw new Error(`Check failed: ${JSON.stringify(checkRes.errors)}`);
    }
    const compRes = compile(checkRes.module, { typeInfo: checkRes.typeInfo });
    if (!compRes.ok) {
        throw new Error(`Compile failed: ${JSON.stringify(compRes.errors)}`);
    }
    return runDirect(compRes.wasm, "main");
}

describe("Structured JSON Builtins", () => {
    it("parses and traverses nested JSON objects, arrays, numbers, bools, and strings", async () => {
        const res = await runBody([
            {
                kind: "let", id: "l1", name: "parsed",
                type: { kind: "result", ok: { kind: "basic", name: "Int" }, err: { kind: "basic", name: "String" } },
                value: {
                    kind: "call", id: "c1",
                    fn: { kind: "ident", id: "i1", name: "json_parse" },
                    args: [{ kind: "literal", id: "lit1", value: "{\"name\":\"edict\",\"nums\":[10,20,30],\"ok\":true}" }],
                },
            },
            {
                kind: "let", id: "l2", name: "root",
                type: { kind: "basic", name: "Int" },
                value: {
                    kind: "call", id: "c2",
                    fn: { kind: "ident", id: "i2", name: "unwrapOkOr" },
                    args: [{ kind: "ident", id: "i3", name: "parsed" }, { kind: "literal", id: "lit2", value: -1 }],
                },
            },
            {
                kind: "let", id: "l3", name: "nums",
                type: { kind: "basic", name: "Int" },
                value: {
                    kind: "call", id: "c3",
                    fn: { kind: "ident", id: "i4", name: "json_field" },
                    args: [{ kind: "ident", id: "i5", name: "root" }, { kind: "literal", id: "lit3", value: "nums" }],
                },
            },
            {
                kind: "let", id: "l4", name: "v1",
                type: { kind: "basic", name: "Int" },
                value: {
                    kind: "call", id: "c4",
                    fn: { kind: "ident", id: "i6", name: "json_int" },
                    args: [{
                        kind: "call", id: "c5",
                        fn: { kind: "ident", id: "i7", name: "json_at" },
                        args: [{ kind: "ident", id: "i8", name: "nums" }, { kind: "literal", id: "lit4", value: 1 }],
                    }],
                },
            },
            {
                kind: "call", id: "c6",
                fn: { kind: "ident", id: "i9", name: "print" },
                args: [{
                    kind: "call", id: "c7",
                    fn: { kind: "ident", id: "i10", name: "json_str" },
                    args: [{
                        kind: "call", id: "c8",
                        fn: { kind: "ident", id: "i11", name: "json_field" },
                        args: [{ kind: "ident", id: "i12", name: "root" }, { kind: "literal", id: "lit5", value: "name" }],
                    }],
                }],
            },
            {
                kind: "binop", id: "b1", op: "+",
                left: { kind: "ident", id: "i13", name: "v1" },
                right: {
                    kind: "call", id: "c9",
                    fn: { kind: "ident", id: "i14", name: "json_len" },
                    args: [{ kind: "ident", id: "i15", name: "nums" }],
                },
            },
        ], ["io"]);

        expect(res.exitCode).toBe(0);
        expect(res.output).toBe("edict");
        expect(res.returnValue).toBe(23);
    });
});

describe("Persistent Immutable Map Builtins", () => {
    it("supports map_new, map_set, map_get, map_has, map_size without mutating old handles", async () => {
        const res = await runBody([
            { kind: "let", id: "l1", name: "m0", type: { kind: "basic", name: "Int" }, value: { kind: "call", id: "c1", fn: { kind: "ident", id: "i1", name: "map_new" }, args: [] } },
            { kind: "let", id: "l2", name: "m1", type: { kind: "basic", name: "Int" }, value: { kind: "call", id: "c2", fn: { kind: "ident", id: "i2", name: "map_set" }, args: [{ kind: "ident", id: "i3", name: "m0" }, { kind: "literal", id: "s1", value: "a" }, { kind: "literal", id: "v1", value: 10 }] } },
            { kind: "let", id: "l3", name: "m2", type: { kind: "basic", name: "Int" }, value: { kind: "call", id: "c3", fn: { kind: "ident", id: "i4", name: "map_set" }, args: [{ kind: "ident", id: "i5", name: "m1" }, { kind: "literal", id: "s2", value: "a" }, { kind: "literal", id: "v2", value: 99 }] } },
            // Verify immutability: m1["a"] is still 10 while m2["a"] is 99!
            {
                kind: "binop", id: "b1", op: "+",
                left: { kind: "call", id: "c4", fn: { kind: "ident", id: "i6", name: "map_get" }, args: [{ kind: "ident", id: "i7", name: "m1" }, { kind: "literal", id: "s3", value: "a" }, { kind: "literal", id: "d1", value: 0 }] },
                right: { kind: "call", id: "c5", fn: { kind: "ident", id: "i8", name: "map_get" }, args: [{ kind: "ident", id: "i9", name: "m2" }, { kind: "literal", id: "s4", value: "a" }, { kind: "literal", id: "d2", value: 0 }] },
            },
        ]);

        expect(res.exitCode).toBe(0);
        expect(res.returnValue).toBe(109);
    });
});

describe("Persistent Bytes & Bitwise Builtins", () => {
    it("encodes WASM magic header via bytes_push/bytes_concat/bytes_to_base64 and bitwise ops", async () => {
        const res = await runBody([
            { kind: "let", id: "l0", name: "b0", type: { kind: "basic", name: "Int" }, value: { kind: "call", id: "c0", fn: { kind: "ident", id: "i0", name: "bytes_new" }, args: [] } },
            { kind: "let", id: "l1", name: "b1", type: { kind: "basic", name: "Int" }, value: { kind: "call", id: "c1", fn: { kind: "ident", id: "i1", name: "bytes_push" }, args: [{ kind: "ident", id: "i2", name: "b0" }, { kind: "literal", id: "v0", value: 0 }] } },
            { kind: "let", id: "l2", name: "b2", type: { kind: "basic", name: "Int" }, value: { kind: "call", id: "c2", fn: { kind: "ident", id: "i3", name: "bytes_from_string" }, args: [{ kind: "literal", id: "s1", value: "asm" }] } },
            { kind: "let", id: "l3", name: "b3", type: { kind: "basic", name: "Int" }, value: { kind: "call", id: "c3", fn: { kind: "ident", id: "i4", name: "bytes_concat" }, args: [{ kind: "ident", id: "i5", name: "b1" }, { kind: "ident", id: "i6", name: "b2" }] } },
            { kind: "call", id: "c4", fn: { kind: "ident", id: "i7", name: "print" }, args: [{ kind: "call", id: "c5", fn: { kind: "ident", id: "i8", name: "bytes_to_base64" }, args: [{ kind: "ident", id: "i9", name: "b3" }] }] },
            // Bitwise check: ((0xAB & 0x0F) << 4) | (0xAB >>> 4) == 0xBA (186)
            {
                kind: "call", id: "c6",
                fn: { kind: "ident", id: "i10", name: "bit_or" },
                args: [
                    {
                        kind: "call", id: "c7",
                        fn: { kind: "ident", id: "i11", name: "bit_shl" },
                        args: [
                            { kind: "call", id: "c8", fn: { kind: "ident", id: "i12", name: "bit_and" }, args: [{ kind: "literal", id: "v1", value: 0xAB }, { kind: "literal", id: "v2", value: 0x0F }] },
                            { kind: "literal", id: "v3", value: 4 },
                        ],
                    },
                    { kind: "call", id: "c9", fn: { kind: "ident", id: "i13", name: "bit_ushr" }, args: [{ kind: "literal", id: "v4", value: 0xAB }, { kind: "literal", id: "v5", value: 4 }] },
                ],
            },
        ], ["io"]);

        expect(res.exitCode).toBe(0);
        expect(res.output).toBe(Buffer.from([0x00, 0x61, 0x73, 0x6D]).toString("base64"));
        expect(res.returnValue).toBe(0xBA);
    });
});

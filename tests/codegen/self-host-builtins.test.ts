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

    it("covers edge cases across json, map, bytes, bitwise, and string char builtins", async () => {
        const { createHostImports } = await import("../../src/builtins/registry.js");
        const { wasmInstantiate } = await import("../../src/codegen/wasm-interpreter.js");
        const { allocateHeap, writeStringResult, readString } = await import("../../src/builtins/host-helpers.js");
        const { Module, i32, createType } = await import("../../src/codegen/wasm-encoder.js");

        // Build minimal WASM module exposing memory + heap pointer helpers so we can invoke all host builtins directly
        const mod = new Module();
        mod.setMemory(1, 4, "memory", []);
        mod.addGlobal("__heap_ptr", i32, true, mod.i32.const(64));
        mod.addFunction("__get_heap_ptr", 0x40, i32, [], mod.global.get("__heap_ptr", i32));
        mod.addFunctionExport("__get_heap_ptr", "__get_heap_ptr");
        mod.addFunction("__set_heap_ptr", createType([i32]), 0x40, [], mod.global.set("__heap_ptr", mod.local.get(0, i32)));
        mod.addFunctionExport("__set_heap_ptr", "__set_heap_ptr");
        // Also exercise wasm-encoder & wasm-interpreter memory.size, memory.grow, xor, shl, shr_s, shr_u
        mod.addFunction(
            "ops",
            createType([i32, i32]),
            i32,
            [],
            mod.i32.xor(
                mod.i32.shl(mod.local.get(0, i32), mod.i32.const(1)),
                mod.i32.or(
                    mod.i32.shr_s(mod.local.get(1, i32), mod.i32.const(1)),
                    mod.i32.shr_u(mod.local.get(1, i32), mod.i32.const(2)),
                ),
            ),
        );
        mod.addFunctionExport("ops", "ops");
        mod.addFunction("mem_grow", createType([i32]), i32, [], mod.mem.grow(mod.local.get(0, i32)));
        mod.addFunctionExport("mem_grow", "mem_grow");
        mod.addFunction("mem_size", 0x40, i32, [], mod.mem.size());
        mod.addFunctionExport("mem_size", "mem_size");

        const wasmBytes = mod.emitBinary();
        const interp = wasmInstantiate(wasmBytes);
        const iOps = interp.instance.exports.ops as (a: number, b: number) => number;
        const iMemSize = interp.instance.exports.mem_size as () => number;
        const iMemGrow = interp.instance.exports.mem_grow as (d: number) => number;
        expect(iOps(5, 8)).toBe((5 << 1) ^ ((8 >> 1) | (8 >>> 2)));
        expect(iMemSize()).toBe(1);
        expect(iMemGrow(1)).toBe(1);
        expect(iMemSize()).toBe(2);
        expect(iMemGrow(0)).toBe(2);
        expect(iMemGrow(100)).toBe(-1); // exceeds max 4

        // Now test all host builtin edge cases against a live WebAssembly instance
        const state = { outputParts: [] as string[], instance: null as any };
        const host = createHostImports(state).host as Record<string, (...args: number[]) => number>;
        const { instance } = await WebAssembly.instantiate(wasmBytes);
        state.instance = instance;

        const enc = new TextEncoder();
        const dec = new TextDecoder();
        const mkStr = (s: string) => writeStringResult(state, s, enc);
        const rdStr = (p: number) => readString(state, p, dec);

        // JSON edge cases: all kinds, invalid handles, invalid JSON, non-object/non-array/OOB
        const badRes = host.json_parse!(mkStr("{bad"));
        expect(host.isErr!(badRes)).toBe(1);
        const okRes = host.json_parse!(mkStr('{"n":null,"t":true,"f":false,"i":7,"fl":1.5,"s":"hi","a":[1],"o":{"x":2}}'));
        expect(host.isOk!(okRes)).toBe(1);
        const root = host.unwrapOk!(okRes);

        expect(rdStr(host.json_kind!(-1))).toBe("invalid");
        expect(rdStr(host.json_kind!(root))).toBe("object");
        expect(rdStr(host.json_kind!(host.json_field!(root, mkStr("n"))))).toBe("null");
        expect(rdStr(host.json_kind!(host.json_field!(root, mkStr("t"))))).toBe("bool");
        expect(rdStr(host.json_kind!(host.json_field!(root, mkStr("i"))))).toBe("number");
        expect(rdStr(host.json_kind!(host.json_field!(root, mkStr("s"))))).toBe("string");
        expect(rdStr(host.json_kind!(host.json_field!(root, mkStr("a"))))).toBe("array");

        const hNull = host.json_field!(root, mkStr("n"));
        const hTrue = host.json_field!(root, mkStr("t"));
        const hFalse = host.json_field!(root, mkStr("f"));
        const hInt = host.json_field!(root, mkStr("i"));
        const hFloat = host.json_field!(root, mkStr("fl"));
        const hStr = host.json_field!(root, mkStr("s"));
        const hArr = host.json_field!(root, mkStr("a"));

        expect(host.json_bool!(hTrue)).toBe(1);
        expect(host.json_bool!(hFalse)).toBe(0);
        expect(host.json_bool!(hStr)).toBe(0);
        expect(host.json_int!(hInt)).toBe(7);
        expect(host.json_int!(hStr)).toBe(0);
        expect(host.json_float!(hFloat)).toBe(1.5);
        expect(host.json_float!(hStr)).toBe(0);
        expect(host.json_is_int!(hInt)).toBe(1);
        expect(host.json_is_int!(hFloat)).toBe(0);
        expect(host.json_is_int!(hStr)).toBe(0);
        expect(rdStr(host.json_str!(hStr))).toBe("hi");
        expect(rdStr(host.json_str!(hInt))).toBe("");
        expect(host.json_len!(root)).toBe(8);
        expect(host.json_len!(hArr)).toBe(1);
        expect(host.json_len!(hNull)).toBe(0);
        expect(host.json_len!(hInt)).toBe(0);
        expect(host.json_len!(-1)).toBe(0);
        expect(host.json_at!(hArr, -1)).toBe(-1);
        expect(host.json_at!(hArr, 99)).toBe(-1);
        expect(host.json_at!(root, 0)).toBe(-1);
        expect(host.json_has!(root, mkStr("n"))).toBe(1);
        expect(host.json_has!(root, mkStr("missing"))).toBe(0);
        expect(host.json_has!(root, mkStr("constructor"))).toBe(0);
        expect(host.json_has!(hArr, mkStr("0"))).toBe(0);
        expect(host.json_has!(-1, mkStr("x"))).toBe(0);
        expect(host.json_field!(root, mkStr("missing"))).toBe(-1);
        expect(host.json_field!(hArr, mkStr("0"))).toBe(-1);
        expect(host.json_field!(-1, mkStr("x"))).toBe(-1);
        expect(host.array_length!(host.json_keys!(root))).toBe(8);
        expect(host.array_length!(host.json_keys!(hArr))).toBe(0);
        expect(host.array_length!(host.json_keys!(-1))).toBe(0);

        // Map edge cases: invalid handles, missing keys, delta & snapshot materialization (> 16 writes)
        expect(host.map_get!(-1, mkStr("k"), 42)).toBe(42);
        expect(host.map_has!(-1, mkStr("k"))).toBe(0);
        expect(host.map_size!(-1)).toBe(0);
        expect(host.array_length!(host.map_keys!(-1))).toBe(0);

        let m = host.map_set!(-1, mkStr("k0"), 100);
        expect(host.map_has!(m, mkStr("k0"))).toBe(1);
        expect(host.map_has!(m, mkStr("nope"))).toBe(0);
        expect(host.map_get!(m, mkStr("nope"), -7)).toBe(-7);
        expect(host.map_size!(m)).toBe(1);
        expect(host.array_length!(host.map_keys!(m))).toBe(1);

        // Push 20 entries to cross SNAPSHOT_DEPTH (16) and exercise both base and delta paths
        for (let i = 1; i <= 20; i++) {
            m = host.map_set!(m, mkStr(`k${i}`), i * 10);
        }
        expect(host.map_size!(m)).toBe(21);
        expect(host.map_get!(m, mkStr("k0"), -1)).toBe(100);
        expect(host.map_get!(m, mkStr("k16"), -1)).toBe(160);
        expect(host.map_get!(m, mkStr("k20"), -1)).toBe(200);
        expect(host.array_length!(host.map_keys!(m))).toBe(21);

        // Bytes edge cases: empty concat, get in/out of bounds, f64, base64 0/1/2/3 byte padding roundtrips
        const empty = host.bytes_new!();
        expect(host.bytes_len!(-1)).toBe(0);
        expect(host.bytes_get!(empty, 0)).toBe(-1);
        expect(host.bytes_get!(empty, -1)).toBe(-1);
        expect(rdStr(host.bytes_to_base64!(empty))).toBe("");

        const one = host.bytes_push!(empty, 0x41); // "A" -> "QQ=="
        expect(host.bytes_len!(host.bytes_concat!(empty, one))).toBe(1);
        expect(host.bytes_len!(host.bytes_concat!(one, empty))).toBe(1);
        expect(host.bytes_get!(one, 0)).toBe(0x41);
        expect(rdStr(host.bytes_to_base64!(one))).toBe("QQ==");
        const two = host.bytes_push!(one, 0x42); // "AB" -> "QUI="
        expect(rdStr(host.bytes_to_base64!(two))).toBe("QUI=");
        const three = host.bytes_push!(two, 0x43); // "ABC" -> "QUJD"
        expect(rdStr(host.bytes_to_base64!(three))).toBe("QUJD");

        // Roundtrip base64 decode for all padding lengths + invalid chars
        expect(host.bytes_len!(host.bytes_from_base64!(mkStr("QQ==")))).toBe(1);
        expect(host.bytes_get!(host.bytes_from_base64!(mkStr("QUI=")), 1)).toBe(0x42);
        expect(host.bytes_get!(host.bytes_from_base64!(mkStr("QUJD")), 2)).toBe(0x43);
        expect(host.bytes_len!(host.bytes_from_base64!(mkStr("")))).toBe(0);

        // f64 little-endian encoding
        const fBytes = host.bytes_from_f64_le!(1.5);
        expect(host.bytes_len!(fBytes)).toBe(8);
        expect(host.bytes_get!(fBytes, 7)).toBe(0x3F);

        // Bitwise + string char helpers edge cases
        expect(host.bit_xor!(0b1100, 0b1010)).toBe(0b0110);
        expect(host.bit_not!(0)).toBe(-1);
        expect(host.bit_shr!(-8, 1)).toBe(-4);
        expect(host.string_charCodeAt!(mkStr("AZ"), 0)).toBe(65);
        expect(host.string_charCodeAt!(mkStr("AZ"), -1)).toBe(-1);
        expect(host.string_charCodeAt!(mkStr("AZ"), 5)).toBe(-1);
        expect(rdStr(host.string_fromCharCode!(65))).toBe("A");

        // Exercise allocateHeap dynamic memory.grow path across page boundary
        const bigPtr = allocateHeap(state, 70_000);
        expect(bigPtr).toBeGreaterThanOrEqual(64);
    });
});

// =============================================================================
// Stage 2 Self-Hosted Compiler Parity Tests for Void & Bytes (p8-1)
// =============================================================================
// Verifies full Stage 2 parity (checkAndCompileWithSelfHosted, compileWithSelfHosted,
// and default compile() with no Stage 0 fallback) against Stage 0 (backend: "typescript")
// for Void and Bytes basic types, typed host imports referencing local Record/Enum/Type
// definitions, pure-WASM Bytes builtins, __abi_hash parity, and negative diagnostics.

import { describe, it, expect } from "vitest";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import {
    compileWithSelfHosted,
    checkAndCompileWithSelfHosted,
} from "../../src/codegen/self-hosted-compiler.js";
import { buildAbiManifest } from "../../src/codegen/ts-bridge.js";
import type { EdictModule } from "../../src/ast/nodes.js";

// ---------------------------------------------------------------------------
// WASM linear-memory marshalling helpers for Strings and Bytes ([len:i32][data])
// ---------------------------------------------------------------------------

function readLenPrefixedBytes(memory: WebAssembly.Memory, ptr: number): Uint8Array {
    const view = new DataView(memory.buffer);
    const len = view.getInt32(ptr, true);
    return new Uint8Array(memory.buffer.slice(ptr + 4, ptr + 4 + len));
}

function readEdictString(memory: WebAssembly.Memory, ptr: number): string {
    return new TextDecoder().decode(readLenPrefixedBytes(memory, ptr));
}

function writeLenPrefixedBytes(instance: WebAssembly.Instance, data: Uint8Array): number {
    const alloc = instance.exports.__alloc as (size: number) => number;
    const ptr = alloc(4 + data.length);
    const memory = instance.exports.memory as WebAssembly.Memory;
    const view = new DataView(memory.buffer);
    view.setInt32(ptr, data.length, true);
    new Uint8Array(memory.buffer, ptr + 4, data.length).set(data);
    return ptr;
}

function writeEdictString(instance: WebAssembly.Instance, text: string): number {
    return writeLenPrefixedBytes(instance, new TextEncoder().encode(text));
}

describe("p8-1: Stage 2 self-hosted Void & Bytes parity (no Stage 0 fallback)", () => {
    it("achieves full Stage 0 / Stage 2 parity on Void host imports, Void exports (empty & tail-call), Void control flow, and typed imports referencing local TypeDef/RecordDef/EnumDef", async () => {
        const mod: EdictModule = {
            kind: "module",
            id: "mod-s2-void-kv",
            name: "s2_void_kv",
            imports: [
                {
                    kind: "import",
                    id: "imp-kv",
                    module: "kv",
                    names: ["kv_set", "kv_get_entry"],
                    types: {
                        kv_set: {
                            kind: "fn_type",
                            params: [
                                { kind: "basic", name: "String" },
                                { kind: "named", name: "Payload" },
                            ],
                            paramNames: ["key", "val"],
                            effects: ["io"],
                            returnType: { kind: "basic", name: "Void" },
                        },
                        kv_get_entry: {
                            kind: "fn_type",
                            params: [{ kind: "basic", name: "String" }],
                            paramNames: ["key"],
                            effects: ["io"],
                            returnType: { kind: "named", name: "KvEntry" },
                        },
                    },
                },
            ],
            definitions: [
                {
                    kind: "type",
                    id: "td-payload",
                    name: "Payload",
                    definition: { kind: "basic", name: "Bytes" },
                },
                {
                    kind: "record",
                    id: "rec-kventry",
                    name: "KvEntry",
                    fields: [
                        { kind: "field", id: "f-ver", name: "version", type: { kind: "basic", name: "Int" } },
                        { kind: "field", id: "f-data", name: "data", type: { kind: "named", name: "Payload" } },
                    ],
                },
                {
                    kind: "enum",
                    id: "enum-write-mode",
                    name: "WriteMode",
                    variants: [
                        { kind: "variant", id: "v-skip", name: "Skip", fields: [] },
                        {
                            kind: "variant",
                            id: "v-put",
                            name: "Put",
                            fields: [{ kind: "field", id: "f-wm-p", name: "payload", type: { kind: "basic", name: "Bytes" } }],
                        },
                    ],
                },
                // Empty-body Void exported function
                {
                    kind: "fn",
                    id: "fn-empty-void",
                    name: "empty_void",
                    export: true,
                    params: [],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Void" },
                    contracts: [],
                    body: [],
                },
                // Exported Void function tail-calling a Void host import
                {
                    kind: "fn",
                    id: "fn-put-item",
                    name: "put_item",
                    export: true,
                    params: [
                        { kind: "param", id: "p-pi-k", name: "key", type: { kind: "basic", name: "String" } },
                        { kind: "param", id: "p-pi-v", name: "val", type: { kind: "basic", name: "Bytes" } },
                    ],
                    effects: ["io"],
                    returnType: { kind: "basic", name: "Void" },
                    contracts: [],
                    body: [
                        {
                            kind: "call",
                            id: "c-pi-set",
                            fn: { kind: "ident", id: "i-pi-set", name: "kv_set" },
                            args: [
                                { kind: "ident", id: "i-pi-k", name: "key" },
                                { kind: "ident", id: "i-pi-v", name: "val" },
                            ],
                        },
                    ],
                },
                // Non-final Void calls (empty user fn, import, block, if/else, if-no-else, match) returning Int
                {
                    kind: "fn",
                    id: "fn-write-and-version",
                    name: "write_and_version",
                    export: true,
                    params: [
                        { kind: "param", id: "p-wv-k", name: "key", type: { kind: "basic", name: "String" } },
                        { kind: "param", id: "p-wv-v", name: "val", type: { kind: "basic", name: "Bytes" } },
                        { kind: "param", id: "p-wv-extra", name: "extra", type: { kind: "basic", name: "Bool" } },
                    ],
                    effects: ["io"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        {
                            kind: "call",
                            id: "c-wv-empty",
                            fn: { kind: "ident", id: "i-wv-empty", name: "empty_void" },
                            args: [],
                        },
                        {
                            kind: "block",
                            id: "blk-wv",
                            body: [
                                {
                                    kind: "call",
                                    id: "c-wv-put",
                                    fn: { kind: "ident", id: "i-wv-put", name: "put_item" },
                                    args: [
                                        { kind: "ident", id: "i-wv-k1", name: "key" },
                                        { kind: "ident", id: "i-wv-v1", name: "val" },
                                    ],
                                },
                            ],
                        },
                        {
                            kind: "if",
                            id: "if-wv-noelse",
                            condition: { kind: "ident", id: "i-wv-ex1", name: "extra" },
                            then: [
                                {
                                    kind: "call",
                                    id: "c-wv-set-extra",
                                    fn: { kind: "ident", id: "i-wv-se", name: "kv_set" },
                                    args: [
                                        { kind: "ident", id: "i-wv-k2", name: "key" },
                                        { kind: "ident", id: "i-wv-v2", name: "val" },
                                    ],
                                },
                            ],
                        },
                        {
                            kind: "if",
                            id: "if-wv-else",
                            condition: { kind: "ident", id: "i-wv-ex2", name: "extra" },
                            then: [
                                {
                                    kind: "call",
                                    id: "c-wv-e1",
                                    fn: { kind: "ident", id: "i-wv-e1", name: "empty_void" },
                                    args: [],
                                },
                            ],
                            else: [
                                {
                                    kind: "call",
                                    id: "c-wv-e2",
                                    fn: { kind: "ident", id: "i-wv-e2", name: "kv_set" },
                                    args: [
                                        { kind: "ident", id: "i-wv-k3", name: "key" },
                                        { kind: "ident", id: "i-wv-v3", name: "val" },
                                    ],
                                },
                            ],
                        },
                        {
                            kind: "let",
                            id: "let-wv-entry",
                            name: "entry",
                            value: {
                                kind: "call",
                                id: "c-wv-get",
                                fn: { kind: "ident", id: "i-wv-get", name: "kv_get_entry" },
                                args: [{ kind: "ident", id: "i-wv-k4", name: "key" }],
                            },
                        },
                        {
                            kind: "access",
                            id: "acc-wv-ver",
                            target: { kind: "ident", id: "i-wv-entry", name: "entry" },
                            field: "version",
                        },
                    ],
                },
                // Non-final Void call followed by Bytes return
                {
                    kind: "fn",
                    id: "fn-write-and-read-bytes",
                    name: "write_and_read_bytes",
                    export: true,
                    params: [
                        { kind: "param", id: "p-wr-k", name: "key", type: { kind: "basic", name: "String" } },
                        { kind: "param", id: "p-wr-v", name: "val", type: { kind: "basic", name: "Bytes" } },
                    ],
                    effects: ["io"],
                    returnType: { kind: "basic", name: "Bytes" },
                    contracts: [],
                    body: [
                        {
                            kind: "call",
                            id: "c-wr-set",
                            fn: { kind: "ident", id: "i-wr-set", name: "kv_set" },
                            args: [
                                { kind: "ident", id: "i-wr-k1", name: "key" },
                                { kind: "ident", id: "i-wr-v1", name: "val" },
                            ],
                        },
                        {
                            kind: "let",
                            id: "let-wr-entry",
                            name: "entry",
                            value: {
                                kind: "call",
                                id: "c-wr-get",
                                fn: { kind: "ident", id: "i-wr-get", name: "kv_get_entry" },
                                args: [{ kind: "ident", id: "i-wr-k2", name: "key" }],
                            },
                        },
                        {
                            kind: "access",
                            id: "acc-wr-data",
                            target: { kind: "ident", id: "i-wr-entry", name: "entry" },
                            field: "data",
                        },
                    ],
                },
            ],
        };

        const checked = await check(mod);
        expect(checked.errors).toEqual([]);
        expect(checked.ok).toBe(true);

        const expectedManifest = buildAbiManifest(mod);

        const st0 = compile(checked.module!, { backend: "typescript", typeInfo: checked.typeInfo });
        const stDefault = compile(checked.module!, { typeInfo: checked.typeInfo });
        const st2Compiled = compileWithSelfHosted(checked.module!);
        const st2Full = checkAndCompileWithSelfHosted(mod);

        expect(st0.ok).toBe(true);
        expect(stDefault.ok).toBe(true);
        expect(st2Compiled?.ok).toBe(true);
        expect(st2Full?.ok).toBe(true);
        if (!st0.ok || !stDefault.ok || !st2Compiled?.ok || !st2Full?.ok) return;

        // Default compile() MUST use Stage 2 (no Stage 0 fallback)
        expect(stDefault.wasm).toEqual(st2Compiled.wasm);

        const expectedImports = WebAssembly.Module.imports(new WebAssembly.Module(st0.wasm as BufferSource));

        for (const [label, wasmBytes] of [
            ["Stage 0", st0.wasm],
            ["Default (Stage 2)", stDefault.wasm],
            ["compileWithSelfHosted", st2Compiled.wasm],
            ["checkAndCompileWithSelfHosted", st2Full.wasm],
        ] as const) {
            expect(WebAssembly.validate(wasmBytes as BufferSource), label).toBe(true);

            const wasmMod = new WebAssembly.Module(wasmBytes as BufferSource);
            expect(WebAssembly.Module.imports(wasmMod), label).toEqual(expectedImports);

            const store = new Map<string, { version: number; data: Uint8Array }>();
            let instRef: WebAssembly.Instance | null = null;
            const inst = new WebAssembly.Instance(wasmMod, {
                kv: {
                    kv_set: (kPtr: number, vPtr: number): void => {
                        const mem = instRef!.exports.memory as WebAssembly.Memory;
                        const k = readEdictString(mem, kPtr);
                        const v = readLenPrefixedBytes(mem, vPtr);
                        const prev = store.get(k);
                        store.set(k, { version: (prev?.version ?? 0) + 1, data: v });
                    },
                    kv_get_entry: (kPtr: number): number => {
                        const mem = instRef!.exports.memory as WebAssembly.Memory;
                        const alloc = instRef!.exports.__alloc as (n: number) => number;
                        const k = readEdictString(mem, kPtr);
                        const entry = store.get(k) ?? { version: 0, data: new Uint8Array(0) };
                        const dataPtr = writeLenPrefixedBytes(instRef!, entry.data);
                        const recPtr = alloc(16);
                        const dv = new DataView((instRef!.exports.memory as WebAssembly.Memory).buffer);
                        dv.setInt32(recPtr, entry.version, true);
                        dv.setInt32(recPtr + 8, dataPtr, true);
                        return recPtr;
                    },
                },
            });
            instRef = inst;

            // Exact __abi_hash parity across Stage 0, Stage 2, and buildAbiManifest()
            expect((inst.exports.__abi_hash as () => number)(), label).toBe(expectedManifest.abiHash);

            // Empty Void export
            expect((inst.exports.empty_void as () => unknown)(), label).toBeUndefined();

            // Tail-calling Void export
            const k1 = writeEdictString(inst, "alpha");
            const b1 = writeLenPrefixedBytes(inst, new Uint8Array([10, 20, 30]));
            expect((inst.exports.put_item as (k: number, v: number) => unknown)(k1, b1), label).toBeUndefined();
            expect(store.get("alpha")).toEqual({ version: 1, data: new Uint8Array([10, 20, 30]) });

            // Non-final Void calls with extra=true: put_item (+1) + if-no-else kv_set (+1) => version 3
            const k2 = writeEdictString(inst, "alpha");
            const b2 = writeLenPrefixedBytes(inst, new Uint8Array([1, 2, 3, 4]));
            const verTrue = (inst.exports.write_and_version as (k: number, v: number, ex: number) => number)(k2, b2, 1);
            expect(verTrue, label).toBe(3);

            // Non-final Void calls with extra=false: put_item (+1) + if-else kv_set (+1) => version 5
            const k3 = writeEdictString(inst, "alpha");
            const b3 = writeLenPrefixedBytes(inst, new Uint8Array([9, 8]));
            const verFalse = (inst.exports.write_and_version as (k: number, v: number, ex: number) => number)(k3, b3, 0);
            expect(verFalse, label).toBe(5);

            // Non-final Void call followed by Bytes return
            const k4 = writeEdictString(inst, "beta");
            const b4 = writeLenPrefixedBytes(inst, new Uint8Array([0, 255, 42, 7]));
            const outPtr = (inst.exports.write_and_read_bytes as (k: number, v: number) => number)(k4, b4);
            expect(readLenPrefixedBytes(inst.exports.memory as WebAssembly.Memory, outPtr), label).toEqual(
                new Uint8Array([0, 255, 42, 7]),
            );
        }
    });

    it("compiles Void if-without-else as the final expression of a Void function in Stage 2 (0x04 0x40 ... 0x0B)", () => {
        const mod: EdictModule = {
            kind: "module",
            id: "mod-s2-void-if-noelse",
            name: "s2_void_if_noelse",
            imports: [
                {
                    kind: "import",
                    id: "imp-log",
                    module: "sink",
                    names: ["emit"],
                    types: {
                        emit: {
                            kind: "fn_type",
                            params: [{ kind: "basic", name: "Int" }],
                            effects: ["io"],
                            returnType: { kind: "basic", name: "Void" },
                        },
                    },
                },
            ],
            definitions: [
                {
                    kind: "fn",
                    id: "fn-maybe-emit",
                    name: "maybe_emit",
                    export: true,
                    params: [
                        { kind: "param", id: "p-flag", name: "flag", type: { kind: "basic", name: "Bool" } },
                        { kind: "param", id: "p-n", name: "n", type: { kind: "basic", name: "Int" } },
                    ],
                    effects: ["io"],
                    returnType: { kind: "basic", name: "Void" },
                    contracts: [],
                    body: [
                        {
                            kind: "if",
                            id: "if-only-then",
                            condition: { kind: "ident", id: "i-flag", name: "flag" },
                            then: [
                                {
                                    kind: "call",
                                    id: "c-emit",
                                    fn: { kind: "ident", id: "i-emit", name: "emit" },
                                    args: [{ kind: "ident", id: "i-n", name: "n" }],
                                },
                            ],
                        },
                    ],
                },
            ],
        };

        const full = checkAndCompileWithSelfHosted(mod);
        const fast = compileWithSelfHosted(mod);
        expect(full?.ok).toBe(true);
        expect(fast?.ok).toBe(true);
        if (!full?.ok || !fast?.ok) return;

        for (const wasmBytes of [full.wasm, fast.wasm]) {
            expect(WebAssembly.validate(wasmBytes as BufferSource)).toBe(true);
            const seen: number[] = [];
            const inst = new WebAssembly.Instance(new WebAssembly.Module(wasmBytes as BufferSource), {
                sink: { emit: (n: number): void => { seen.push(n); } },
            });
            expect((inst.exports.__abi_hash as () => number)()).toBe(buildAbiManifest(mod).abiHash);
            expect((inst.exports.maybe_emit as (f: number, n: number) => unknown)(0, 11)).toBeUndefined();
            expect(seen).toEqual([]);
            expect((inst.exports.maybe_emit as (f: number, n: number) => unknown)(1, 42)).toBeUndefined();
            expect(seen).toEqual([42]);
        }
    });

    it("achieves full Stage 0 / Stage 2 parity on Bytes across params, returns, Record, Option<Bytes>, Result<Bytes, String>, Array<Bytes>, and pure-WASM Bytes builtins (0 imports)", async () => {
        const mod: EdictModule = {
            kind: "module",
            id: "mod-s2-bytes-full",
            name: "s2_bytes_full",
            imports: [],
            definitions: [
                {
                    kind: "record",
                    id: "rec-pkt",
                    name: "Packet",
                    fields: [
                        { kind: "field", id: "f-id", name: "id", type: { kind: "basic", name: "Int" } },
                        { kind: "field", id: "f-body", name: "body", type: { kind: "basic", name: "Bytes" } },
                    ],
                },
                // Exercises Record<Bytes>, Array<Bytes>, string_to_bytes, bytes_append, bytes_slice, bytes_length, bytes_to_string
                {
                    kind: "fn",
                    id: "fn-bytes-pipeline",
                    name: "bytes_pipeline",
                    export: true,
                    params: [
                        { kind: "param", id: "p-bp-raw", name: "raw", type: { kind: "basic", name: "Bytes" } },
                        { kind: "param", id: "p-bp-suf", name: "suffix", type: { kind: "basic", name: "String" } },
                    ],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "String" },
                    contracts: [],
                    body: [
                        {
                            kind: "let",
                            id: "let-suf-b",
                            name: "sufBytes",
                            type: { kind: "basic", name: "Bytes" },
                            value: {
                                kind: "call",
                                id: "c-s2b",
                                fn: { kind: "ident", id: "i-s2b", name: "string_to_bytes" },
                                args: [{ kind: "ident", id: "i-bp-suf", name: "suffix" }],
                            },
                        },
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
                                    { kind: "field_init", name: "id", value: { kind: "literal", id: "l-id", value: 7 } },
                                    {
                                        kind: "field_init",
                                        name: "body",
                                        value: {
                                            kind: "call",
                                            id: "c-bapp",
                                            fn: { kind: "ident", id: "i-bapp", name: "bytes_append" },
                                            args: [
                                                { kind: "ident", id: "i-bp-raw", name: "raw" },
                                                { kind: "ident", id: "i-suf-b", name: "sufBytes" },
                                            ],
                                        },
                                    },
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
                                id: "arr-chunks",
                                elements: [
                                    {
                                        kind: "access",
                                        id: "acc-pkt-body",
                                        target: { kind: "ident", id: "i-pkt", name: "pkt" },
                                        field: "body",
                                    },
                                ],
                            },
                        },
                        {
                            kind: "let",
                            id: "let-first",
                            name: "first",
                            type: { kind: "basic", name: "Bytes" },
                            value: {
                                kind: "call",
                                id: "c-aget",
                                fn: { kind: "ident", id: "i-aget", name: "array_get" },
                                args: [
                                    { kind: "ident", id: "i-chunks", name: "chunks" },
                                    { kind: "literal", id: "l-0", value: 0 },
                                ],
                            },
                        },
                        {
                            kind: "let",
                            id: "let-len",
                            name: "totalLen",
                            type: { kind: "basic", name: "Int" },
                            value: {
                                kind: "call",
                                id: "c-blen",
                                fn: { kind: "ident", id: "i-blen", name: "bytes_length" },
                                args: [{ kind: "ident", id: "i-first1", name: "first" }],
                            },
                        },
                        {
                            kind: "let",
                            id: "let-sliced",
                            name: "sliced",
                            type: { kind: "basic", name: "Bytes" },
                            value: {
                                kind: "call",
                                id: "c-bslice",
                                fn: { kind: "ident", id: "i-bslice", name: "bytes_slice" },
                                args: [
                                    { kind: "ident", id: "i-first2", name: "first" },
                                    { kind: "literal", id: "l-1", value: 1 },
                                    { kind: "ident", id: "i-tlen", name: "totalLen" },
                                ],
                            },
                        },
                        {
                            kind: "call",
                            id: "c-b2s",
                            fn: { kind: "ident", id: "i-b2s", name: "bytes_to_string" },
                            args: [{ kind: "ident", id: "i-sliced", name: "sliced" }],
                        },
                    ],
                },
                // Option<Bytes> constructor & match
                {
                    kind: "fn",
                    id: "fn-opt-bytes-len",
                    name: "opt_bytes_len",
                    export: true,
                    params: [
                        { kind: "param", id: "p-ob-flag", name: "flag", type: { kind: "basic", name: "Bool" } },
                        { kind: "param", id: "p-ob-b", name: "b", type: { kind: "basic", name: "Bytes" } },
                    ],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        {
                            kind: "let",
                            id: "let-opt",
                            name: "opt",
                            type: { kind: "option", inner: { kind: "basic", name: "Bytes" } },
                            value: {
                                kind: "if",
                                id: "if-opt",
                                condition: { kind: "ident", id: "i-ob-flag", name: "flag" },
                                then: [{ kind: "ident", id: "i-ob-b", name: "b" }],
                            },
                        },
                        {
                            kind: "match",
                            id: "m-opt",
                            target: { kind: "ident", id: "i-opt", name: "opt" },
                            arms: [
                                {
                                    kind: "arm",
                                    id: "arm-some",
                                    pattern: { kind: "constructor", name: "Some", fields: [{ kind: "binding", name: "inner" }] },
                                    body: [
                                        {
                                            kind: "call",
                                            id: "c-some-len",
                                            fn: { kind: "ident", id: "i-some-len", name: "bytes_length" },
                                            args: [{ kind: "ident", id: "i-inner", name: "inner" }],
                                        },
                                    ],
                                },
                                {
                                    kind: "arm",
                                    id: "arm-none",
                                    pattern: { kind: "constructor", name: "None", fields: [] },
                                    body: [{ kind: "literal", id: "l-neg1", value: -1 }],
                                },
                            ],
                        },
                    ],
                },
                // Result<Bytes, String> param & match
                {
                    kind: "fn",
                    id: "fn-res-bytes-len",
                    name: "res_bytes_len",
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
                    ],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        {
                            kind: "match",
                            id: "m-res",
                            target: { kind: "ident", id: "i-rb-res", name: "res" },
                            arms: [
                                {
                                    kind: "arm",
                                    id: "arm-ok",
                                    pattern: { kind: "constructor", name: "Ok", fields: [{ kind: "binding", name: "val" }] },
                                    body: [
                                        {
                                            kind: "call",
                                            id: "c-ok-len",
                                            fn: { kind: "ident", id: "i-ok-len", name: "bytes_length" },
                                            args: [{ kind: "ident", id: "i-val", name: "val" }],
                                        },
                                    ],
                                },
                                {
                                    kind: "arm",
                                    id: "arm-err",
                                    pattern: { kind: "constructor", name: "Err", fields: [{ kind: "binding", name: "msg" }] },
                                    body: [
                                        {
                                            kind: "binop",
                                            id: "b-neg-err",
                                            op: "-",
                                            left: { kind: "literal", id: "l-z", value: 0 },
                                            right: {
                                                kind: "call",
                                                id: "c-err-len",
                                                fn: { kind: "ident", id: "i-err-len", name: "string_length" },
                                                args: [{ kind: "ident", id: "i-msg", name: "msg" }],
                                            },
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

        const expectedManifest = buildAbiManifest(mod);

        const st0 = compile(checked.module!, { backend: "typescript", typeInfo: checked.typeInfo });
        const stDefault = compile(checked.module!, { typeInfo: checked.typeInfo });
        const st2Compiled = compileWithSelfHosted(checked.module!);
        const st2Full = checkAndCompileWithSelfHosted(mod);

        expect(st0.ok).toBe(true);
        expect(stDefault.ok).toBe(true);
        expect(st2Compiled?.ok).toBe(true);
        expect(st2Full?.ok).toBe(true);
        if (!st0.ok || !stDefault.ok || !st2Compiled?.ok || !st2Full?.ok) return;

        // Default compile() MUST use Stage 2 (no Stage 0 fallback)
        expect(stDefault.wasm).toEqual(st2Compiled.wasm);

        for (const [label, wasmBytes] of [
            ["Stage 0", st0.wasm],
            ["Default (Stage 2)", stDefault.wasm],
            ["compileWithSelfHosted", st2Compiled.wasm],
            ["checkAndCompileWithSelfHosted", st2Full.wasm],
        ] as const) {
            expect(WebAssembly.validate(wasmBytes as BufferSource), label).toBe(true);
            const wasmMod = new WebAssembly.Module(wasmBytes as BufferSource);
            // Zero host imports: all Bytes primitives are pure WASM
            expect(WebAssembly.Module.imports(wasmMod), label).toEqual([]);

            const inst = new WebAssembly.Instance(wasmMod, {});
            expect((inst.exports.__abi_hash as () => number)(), label).toBe(expectedManifest.abiHash);

            // bytes_pipeline("hello", "-world") => slice(1, 11) => "ello-world"
            const rawPtr = writeLenPrefixedBytes(inst, new TextEncoder().encode("hello"));
            const sufPtr = writeEdictString(inst, "-world");
            const resPtr = (inst.exports.bytes_pipeline as (r: number, s: number) => number)(rawPtr, sufPtr);
            expect(readEdictString(inst.exports.memory as WebAssembly.Memory, resPtr), label).toBe("ello-world");

            // Option<Bytes>
            const samplePtr = writeLenPrefixedBytes(inst, new Uint8Array([1, 2, 3, 4, 5]));
            expect((inst.exports.opt_bytes_len as (f: number, b: number) => number)(1, samplePtr), label).toBe(5);
            expect((inst.exports.opt_bytes_len as (f: number, b: number) => number)(0, samplePtr), label).toBe(-1);

            // Result<Bytes, String>: Ok(tag=0, val at +8), Err(tag=1, msg at +8)
            const alloc = inst.exports.__alloc as (n: number) => number;
            const okPtr = alloc(16);
            {
                const dv = new DataView((inst.exports.memory as WebAssembly.Memory).buffer);
                dv.setInt32(okPtr, 0, true);
                dv.setInt32(okPtr + 8, samplePtr, true);
            }
            expect((inst.exports.res_bytes_len as (r: number) => number)(okPtr), label).toBe(5);

            const errMsgPtr = writeEdictString(inst, "boom");
            const errPtr = alloc(16);
            {
                const dv = new DataView((inst.exports.memory as WebAssembly.Memory).buffer);
                dv.setInt32(errPtr, 1, true);
                dv.setInt32(errPtr + 8, errMsgPtr, true);
            }
            expect((inst.exports.res_bytes_len as (r: number) => number)(errPtr), label).toBe(-4);
        }
    });

    it("rejects invalid Void and Bytes uses in Stage 2 checkAndCompileWithSelfHosted()", () => {
        const makeMod = (name: string, fnBody: EdictModule["definitions"]): EdictModule => ({
            kind: "module",
            id: `mod-bad-${name}`,
            name: `bad_${name}`,
            imports: [
                {
                    kind: "import",
                    id: `imp-v-${name}`,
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
            definitions: fnBody,
        });

        // 1. let x = voidFn() (binding Void import)
        const badLet = makeMod("let_void", [
            {
                kind: "fn",
                id: "fn-bad-let",
                name: "main",
                params: [],
                effects: ["io"],
                returnType: { kind: "basic", name: "Int" },
                contracts: [],
                body: [
                    {
                        kind: "let",
                        id: "let-v",
                        name: "x",
                        value: { kind: "call", id: "c-p1", fn: { kind: "ident", id: "i-p1", name: "ping" }, args: [] },
                    },
                    { kind: "literal", id: "l-1", value: 1 },
                ],
            },
        ]);
        const rLet = checkAndCompileWithSelfHosted(badLet);
        expect(rLet?.ok).toBe(false);
        if (rLet && !rLet.ok) {
            expect(rLet.errors.some((e) => e.error === "type_mismatch")).toBe(true);
        }

        // 2. voidFn() + 1 (Void in arithmetic binop)
        const badAdd = makeMod("add_void", [
            {
                kind: "fn",
                id: "fn-bad-add",
                name: "main",
                params: [],
                effects: ["io"],
                returnType: { kind: "basic", name: "Int" },
                contracts: [],
                body: [
                    {
                        kind: "binop",
                        id: "b-vadd",
                        op: "+",
                        left: { kind: "call", id: "c-p2", fn: { kind: "ident", id: "i-p2", name: "ping" }, args: [] },
                        right: { kind: "literal", id: "l-2", value: 1 },
                    },
                ],
            },
        ]);
        const rAdd = checkAndCompileWithSelfHosted(badAdd);
        expect(rAdd?.ok).toBe(false);
        if (rAdd && !rAdd.ok) {
            expect(rAdd.errors.some((e) => e.error === "type_mismatch")).toBe(true);
        }

        // 3. voidFn() == voidFn() (Void in equality binop)
        const badEq = makeMod("eq_void", [
            {
                kind: "fn",
                id: "fn-bad-eq",
                name: "main",
                params: [],
                effects: ["io"],
                returnType: { kind: "basic", name: "Bool" },
                contracts: [],
                body: [
                    {
                        kind: "binop",
                        id: "b-veq",
                        op: "==",
                        left: { kind: "call", id: "c-p3", fn: { kind: "ident", id: "i-p3", name: "ping" }, args: [] },
                        right: { kind: "call", id: "c-p4", fn: { kind: "ident", id: "i-p4", name: "ping" }, args: [] },
                    },
                ],
            },
        ]);
        const rEq = checkAndCompileWithSelfHosted(badEq);
        expect(rEq?.ok).toBe(false);
        if (rEq && !rEq.ok) {
            expect(rEq.errors.some((e) => e.error === "type_mismatch")).toBe(true);
        }

        // 4. Returning Int from a Void function
        const badVoidRet = makeMod("void_ret_int", [
            {
                kind: "fn",
                id: "fn-void-ret-int",
                name: "main",
                params: [],
                effects: ["pure"],
                returnType: { kind: "basic", name: "Void" },
                contracts: [],
                body: [{ kind: "literal", id: "l-42", value: 42 }],
            },
        ]);
        const rRet = checkAndCompileWithSelfHosted(badVoidRet);
        expect(rRet?.ok).toBe(false);
        if (rRet && !rRet.ok) {
            expect(rRet.errors.some((e) => e.error === "type_mismatch")).toBe(true);
        }

        // 5. Returning Void from an Int function
        const badIntRet = makeMod("int_ret_void", [
            {
                kind: "fn",
                id: "fn-int-ret-void",
                name: "main",
                params: [],
                effects: ["io"],
                returnType: { kind: "basic", name: "Int" },
                contracts: [],
                body: [{ kind: "call", id: "c-p5", fn: { kind: "ident", id: "i-p5", name: "ping" }, args: [] }],
            },
        ]);
        const rIntRet = checkAndCompileWithSelfHosted(badIntRet);
        expect(rIntRet?.ok).toBe(false);
        if (rIntRet && !rIntRet.ok) {
            expect(rIntRet.errors.some((e) => e.error === "type_mismatch")).toBe(true);
        }

        // 6. Bytes in arithmetic (+) and ordering (<) binops
        const badBytesAdd: EdictModule = {
            kind: "module",
            id: "mod-bad-bytes-add",
            name: "bad_bytes_add",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    id: "fn-badd",
                    name: "main",
                    params: [
                        { kind: "param", id: "p-ba", name: "a", type: { kind: "basic", name: "Bytes" } },
                        { kind: "param", id: "p-bb", name: "b", type: { kind: "basic", name: "Bytes" } },
                    ],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Bytes" },
                    contracts: [],
                    body: [
                        {
                            kind: "binop",
                            id: "b-badd",
                            op: "+",
                            left: { kind: "ident", id: "i-ba", name: "a" },
                            right: { kind: "ident", id: "i-bb", name: "b" },
                        },
                    ],
                },
            ],
        };
        const rBAdd = checkAndCompileWithSelfHosted(badBytesAdd);
        expect(rBAdd?.ok).toBe(false);
        if (rBAdd && !rBAdd.ok) {
            expect(rBAdd.errors.some((e) => e.error === "type_mismatch")).toBe(true);
        }

        const badBytesLt: EdictModule = {
            kind: "module",
            id: "mod-bad-bytes-lt",
            name: "bad_bytes_lt",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    id: "fn-blt",
                    name: "main",
                    params: [
                        { kind: "param", id: "p-la", name: "a", type: { kind: "basic", name: "Bytes" } },
                        { kind: "param", id: "p-lb", name: "b", type: { kind: "basic", name: "Bytes" } },
                    ],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Bool" },
                    contracts: [],
                    body: [
                        {
                            kind: "binop",
                            id: "b-blt",
                            op: "<",
                            left: { kind: "ident", id: "i-la", name: "a" },
                            right: { kind: "ident", id: "i-lb", name: "b" },
                        },
                    ],
                },
            ],
        };
        const rBLt = checkAndCompileWithSelfHosted(badBytesLt);
        expect(rBLt?.ok).toBe(false);
        if (rBLt && !rBLt.ok) {
            expect(rBLt.errors.some((e) => e.error === "type_mismatch")).toBe(true);
        }

        // 7. Calling an io Void import from a pure function
        const badPureIo = makeMod("pure_io_void", [
            {
                kind: "fn",
                id: "fn-pure-io",
                name: "main",
                params: [],
                effects: ["pure"],
                returnType: { kind: "basic", name: "Void" },
                contracts: [],
                body: [{ kind: "call", id: "c-p6", fn: { kind: "ident", id: "i-p6", name: "ping" }, args: [] }],
            },
        ]);
        const rPureIo = checkAndCompileWithSelfHosted(badPureIo);
        expect(rPureIo?.ok).toBe(false);
        if (rPureIo && !rPureIo.ok) {
            expect(rPureIo.errors.some((e) => e.error === "effect_in_pure")).toBe(true);
        }
    });
});

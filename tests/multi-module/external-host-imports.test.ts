// =============================================================================
// Multi-Module External Host Imports Tests (p7-3)
// =============================================================================
// Tests preserving typed external host imports through checkMultiModule() and
// compileMultiModule(), including deduplication, conflict detection, shared
// RecordDef references, private symbol scoping, explicit externalModules
// whitelisting, and both Stage 0 (TypeScript) and Stage 2 (self-hosted) parity.

import { describe, it, expect } from "vitest";
import { checkMultiModule, compileMultiModule } from "../../src/multi-module.js";
import type { EdictModule } from "../../src/ast/nodes.js";

// ---------------------------------------------------------------------------
// Helpers for WASM string marshalling in test host callbacks
// ---------------------------------------------------------------------------

function readEdictString(memory: WebAssembly.Memory, ptr: number): string {
    const view = new DataView(memory.buffer);
    const len = view.getInt32(ptr, true);
    return new TextDecoder().decode(new Uint8Array(memory.buffer, ptr + 4, len));
}

function writeEdictString(instance: WebAssembly.Instance, text: string): number {
    const alloc = instance.exports.__alloc as (size: number) => number;
    const memory = instance.exports.memory as WebAssembly.Memory;
    const bytes = new TextEncoder().encode(text);
    const ptr = alloc(4 + bytes.length);
    const view = new DataView(memory.buffer);
    view.setInt32(ptr, bytes.length, true);
    new Uint8Array(memory.buffer, ptr + 4, bytes.length).set(bytes);
    return ptr;
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const typesModule: EdictModule = {
    kind: "module",
    id: "mod-types-ext",
    name: "schema_types",
    imports: [],
    definitions: [
        {
            kind: "record",
            id: "rec-kv-entry",
            name: "KvEntry",
            fields: [
                { kind: "field", id: "f-ver", name: "version", type: { kind: "basic", name: "Int" } },
                { kind: "field", id: "f-val", name: "value", type: { kind: "basic", name: "String" } },
            ],
        },
    ],
};

const kvAccessModule: EdictModule = {
    kind: "module",
    id: "mod-kv-access",
    name: "kv_access",
    imports: [
        {
            kind: "import",
            id: "imp-schema-kv",
            module: "schema_types",
            names: ["KvEntry"],
        },
        {
            kind: "import",
            id: "imp-db-kv",
            module: "db",
            names: ["kv_get", "kv_set"],
            types: {
                kv_get: {
                    kind: "fn_type",
                    params: [{ kind: "basic", name: "String" }],
                    paramNames: ["key"],
                    effects: ["io"],
                    returnType: { kind: "named", name: "KvEntry" },
                },
                kv_set: {
                    kind: "fn_type",
                    params: [
                        { kind: "basic", name: "String" },
                        { kind: "basic", name: "String" },
                    ],
                    paramNames: ["key", "value"],
                    effects: ["io"],
                    returnType: { kind: "basic", name: "Void" },
                },
            },
        },
    ],
    definitions: [
        {
            kind: "fn",
            id: "fn-read-version",
            name: "read_version",
            export: true,
            params: [
                { kind: "param", id: "p-rv-k", name: "key", type: { kind: "basic", name: "String" } },
            ],
            effects: ["io"],
            returnType: { kind: "basic", name: "Int" },
            contracts: [],
            body: [
                {
                    kind: "let",
                    id: "let-entry",
                    name: "entry",
                    value: {
                        kind: "call",
                        id: "call-kv-get",
                        fn: { kind: "ident", id: "id-kv-get", name: "kv_get" },
                        args: [{ kind: "ident", id: "id-rv-k", name: "key" }],
                    },
                },
                {
                    kind: "access",
                    id: "acc-ver",
                    target: { kind: "ident", id: "id-entry", name: "entry" },
                    field: "version",
                },
            ],
        },
        {
            kind: "fn",
            id: "fn-save-value",
            name: "save_value",
            export: true,
            params: [
                { kind: "param", id: "p-sv-k", name: "key", type: { kind: "basic", name: "String" } },
                { kind: "param", id: "p-sv-v", name: "value", type: { kind: "basic", name: "String" } },
            ],
            effects: ["io"],
            returnType: { kind: "basic", name: "Void" },
            contracts: [],
            body: [
                {
                    kind: "call",
                    id: "call-kv-set",
                    fn: { kind: "ident", id: "id-kv-set", name: "kv_set" },
                    args: [
                        { kind: "ident", id: "id-sv-k", name: "key" },
                        { kind: "ident", id: "id-sv-v", name: "value" },
                    ],
                },
            ],
        },
    ],
};

const serviceModule: EdictModule = {
    kind: "module",
    id: "mod-service-ext",
    name: "service",
    imports: [
        {
            kind: "import",
            id: "imp-kv-access",
            module: "kv_access",
            names: ["read_version", "save_value"],
        },
        // Duplicate identical import of db.kv_set; should deduplicate cleanly
        {
            kind: "import",
            id: "imp-db-service",
            module: "db",
            names: ["kv_set"],
            types: {
                kv_set: {
                    kind: "fn_type",
                    params: [
                        { kind: "basic", name: "String" },
                        { kind: "basic", name: "String" },
                    ],
                    paramNames: ["key", "value"],
                    effects: ["io"],
                    returnType: { kind: "basic", name: "Void" },
                },
            },
        },
    ],
    definitions: [
        {
            kind: "fn",
            id: "fn-upsert-and-read",
            name: "upsert_and_read",
            export: true,
            params: [
                { kind: "param", id: "p-ur-k", name: "key", type: { kind: "basic", name: "String" } },
                { kind: "param", id: "p-ur-v", name: "val", type: { kind: "basic", name: "String" } },
            ],
            effects: ["io"],
            returnType: { kind: "basic", name: "Int" },
            contracts: [],
            body: [
                {
                    kind: "call",
                    id: "call-sv-direct",
                    fn: { kind: "ident", id: "id-kv-set-svc", name: "kv_set" },
                    args: [
                        { kind: "ident", id: "id-ur-k1", name: "key" },
                        { kind: "ident", id: "id-ur-v1", name: "val" },
                    ],
                },
                {
                    kind: "call",
                    id: "call-rv-svc",
                    fn: { kind: "ident", id: "id-rv-svc", name: "read_version" },
                    args: [{ kind: "ident", id: "id-ur-k2", name: "key" }],
                },
            ],
        },
    ],
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("p7-3: Preserve typed external host imports in checkMultiModule & compileMultiModule", () => {
    it("links sibling modules with typed external host imports (including Void, paramNames, and shared RecordDef), deduplicates identical imports, and runs against real host callbacks", async () => {
        const checked = await checkMultiModule([serviceModule, kvAccessModule, typesModule]);
        expect(checked.errors).toEqual([]);
        expect(checked.ok).toBe(true);
        expect(checked.moduleOrder).toEqual(["schema_types", "kv_access", "service"]);

        // Internal imports stripped; external "db" import preserved and deduplicated
        expect(checked.mergedModule!.imports).toHaveLength(1);
        const dbImport = checked.mergedModule!.imports[0]!;
        expect(dbImport.module).toBe("db");
        expect(dbImport.names).toEqual(["kv_get", "kv_set"]);
        expect(dbImport.types?.kv_get).toMatchObject({
            kind: "fn_type",
            paramNames: ["key"],
            returnType: { kind: "named", name: "KvEntry" },
        });
        expect(dbImport.types?.kv_set).toMatchObject({
            kind: "fn_type",
            paramNames: ["key", "value"],
            returnType: { kind: "basic", name: "Void" },
        });

        for (const opts of [undefined, { backend: "typescript" as const }]) {
            const compiled = await compileMultiModule([serviceModule, kvAccessModule, typesModule], opts);
            expect(compiled.errors).toEqual([]);
            expect(compiled.ok).toBe(true);
            expect(compiled.wasm).toBeInstanceOf(Uint8Array);
            expect(WebAssembly.validate(compiled.wasm! as BufferSource)).toBe(true);

            const wasmMod = new WebAssembly.Module(compiled.wasm! as BufferSource);
            const imports = WebAssembly.Module.imports(wasmMod);
            expect(imports).toEqual([
                { module: "db", name: "kv_get", kind: "function" },
                { module: "db", name: "kv_set", kind: "function" },
            ]);

            const exportNames = WebAssembly.Module.exports(wasmMod).map((e) => e.name);
            expect(exportNames).toContain("read_version");
            expect(exportNames).toContain("save_value");
            expect(exportNames).toContain("upsert_and_read");

            // Execute against real in-memory KV store host callbacks
            const store = new Map<string, { version: number; value: string }>();
            let instRef: WebAssembly.Instance | null = null;
            const instance = new WebAssembly.Instance(wasmMod, {
                db: {
                    kv_set: (kPtr: number, vPtr: number): void => {
                        const mem = instRef!.exports.memory as WebAssembly.Memory;
                        const k = readEdictString(mem, kPtr);
                        const v = readEdictString(mem, vPtr);
                        const prev = store.get(k);
                        store.set(k, { version: (prev?.version ?? 0) + 1, value: v });
                    },
                    kv_get: (kPtr: number): number => {
                        const mem = instRef!.exports.memory as WebAssembly.Memory;
                        const alloc = instRef!.exports.__alloc as (n: number) => number;
                        const k = readEdictString(mem, kPtr);
                        const rec = store.get(k) ?? { version: 0, value: "" };
                        const valPtr = writeEdictString(instRef!, rec.value);
                        // KvEntry record layout: 2 fields at 8-byte stride (offset 0: version i32, offset 8: value ptr i32)
                        const recPtr = alloc(16);
                        const dv = new DataView((instRef!.exports.memory as WebAssembly.Memory).buffer);
                        dv.setInt32(recPtr, rec.version, true);
                        dv.setInt32(recPtr + 8, valPtr, true);
                        return recPtr;
                    },
                },
            });
            instRef = instance;

            const kPtr = writeEdictString(instance, "greeting");
            const v1Ptr = writeEdictString(instance, "hello");
            const v2Ptr = writeEdictString(instance, "world");

            // Void export returns undefined and mutates host store
            const saveRes = (instance.exports.save_value as (k: number, v: number) => unknown)(kPtr, v1Ptr);
            expect(saveRes).toBeUndefined();
            expect(store.get("greeting")).toEqual({ version: 1, value: "hello" });

            // Cross-module upsert_and_read writes via db.kv_set then reads via kv_access.read_version
            const ver = (instance.exports.upsert_and_read as (k: number, v: number) => number)(kPtr, v2Ptr);
            expect(ver).toBe(2);
            expect(store.get("greeting")).toEqual({ version: 2, value: "world" });
        }
    });

    it("compiles typed external host imports identically on both Stage 0 (typescript) and Stage 2 (self-hosted) backends", async () => {
        const modA: EdictModule = {
            kind: "module",
            id: "mod-s2-a",
            name: "counters",
            imports: [
                {
                    kind: "import",
                    id: "imp-host-inc",
                    module: "metrics",
                    names: ["counter_add"],
                    types: {
                        counter_add: {
                            kind: "fn_type",
                            params: [{ kind: "basic", name: "Int" }],
                            paramNames: ["delta"],
                            effects: ["io"],
                            returnType: { kind: "basic", name: "Int" },
                        },
                    },
                },
            ],
            definitions: [
                {
                    kind: "fn",
                    id: "fn-bump",
                    name: "bump",
                    export: true,
                    params: [{ kind: "param", id: "p-d", name: "d", type: { kind: "basic", name: "Int" } }],
                    effects: ["io"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        {
                            kind: "call",
                            id: "call-add",
                            fn: { kind: "ident", id: "id-add", name: "counter_add" },
                            args: [{ kind: "ident", id: "id-d", name: "d" }],
                        },
                    ],
                },
            ],
        };

        const modB: EdictModule = {
            kind: "module",
            id: "mod-s2-b",
            name: "driver",
            imports: [
                { kind: "import", id: "imp-counters", module: "counters", names: ["bump"] },
            ],
            definitions: [
                {
                    kind: "fn",
                    id: "fn-bump-twice",
                    name: "bump_twice",
                    export: true,
                    params: [{ kind: "param", id: "p-n", name: "n", type: { kind: "basic", name: "Int" } }],
                    effects: ["io"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        {
                            kind: "binop",
                            id: "b-sum",
                            op: "+",
                            left: {
                                kind: "call",
                                id: "c-b1",
                                fn: { kind: "ident", id: "id-b1", name: "bump" },
                                args: [{ kind: "ident", id: "id-n1", name: "n" }],
                            },
                            right: {
                                kind: "call",
                                id: "c-b2",
                                fn: { kind: "ident", id: "id-b2", name: "bump" },
                                args: [{ kind: "ident", id: "id-n2", name: "n" }],
                            },
                        },
                    ],
                },
            ],
        };

        for (const opts of [{ backend: "self-hosted" as const }, { backend: "typescript" as const }]) {
            const res = await compileMultiModule([modB, modA], opts);
            expect(res.errors).toEqual([]);
            expect(res.ok).toBe(true);

            const wasmMod = new WebAssembly.Module(res.wasm! as BufferSource);
            expect(WebAssembly.Module.imports(wasmMod)).toEqual([
                { module: "metrics", name: "counter_add", kind: "function" },
            ]);

            let total = 0;
            const inst = new WebAssembly.Instance(wasmMod, {
                metrics: {
                    counter_add: (delta: number) => {
                        total += delta;
                        return total;
                    },
                },
            });

            // First call: total = 5; second call: total = 10 -> 5 + 10 = 15
            expect((inst.exports.bump_twice as (n: number) => number)(5)).toBe(15);
            expect((inst.exports.bump as (n: number) => number)(3)).toBe(13);
        }
    });

    it("rejects conflicting external host import signatures across sibling modules with duplicate_definition", async () => {
        const mod1: EdictModule = {
            kind: "module",
            id: "mod-conf-1",
            name: "reader_a",
            imports: [
                {
                    kind: "import",
                    id: "imp-conf-1",
                    module: "db",
                    names: ["kv_get"],
                    types: {
                        kv_get: {
                            kind: "fn_type",
                            params: [{ kind: "basic", name: "String" }],
                            effects: ["io"],
                            returnType: { kind: "basic", name: "Int" },
                        },
                    },
                },
            ],
            definitions: [],
        };

        const mod2: EdictModule = {
            kind: "module",
            id: "mod-conf-2",
            name: "reader_b",
            imports: [
                {
                    kind: "import",
                    id: "imp-conf-2",
                    module: "db",
                    names: ["kv_get"],
                    types: {
                        kv_get: {
                            kind: "fn_type",
                            params: [{ kind: "basic", name: "String" }],
                            effects: ["io"],
                            returnType: { kind: "basic", name: "String" },
                        },
                    },
                },
            ],
            definitions: [],
        };

        const res = await checkMultiModule([mod1, mod2]);
        expect(res.ok).toBe(false);
        expect(res.errors.some((e) => e.error === "duplicate_definition" && e.name === "kv_get")).toBe(true);
    });

    it("keeps local types referenced in external import types public and mangles unrelated sibling collisions", async () => {
        // Module A has a local RecordDef `Payload` used ONLY in its external host import
        // and an exported function; Module B has a private `Payload` with different fields
        // AND a private helper named `fetch_payload` colliding with A's external import.
        const modA: EdictModule = {
            kind: "module",
            id: "mod-priv-a",
            name: "mod_a",
            imports: [
                {
                    kind: "import",
                    id: "imp-ext-a",
                    module: "store",
                    names: ["fetch_payload"],
                    types: {
                        fetch_payload: {
                            kind: "fn_type",
                            params: [{ kind: "basic", name: "Int" }],
                            effects: ["io"],
                            returnType: { kind: "named", name: "Payload" },
                        },
                    },
                },
            ],
            definitions: [
                {
                    kind: "record",
                    id: "rec-pay-a",
                    name: "Payload",
                    fields: [
                        { kind: "field", id: "f-code", name: "code", type: { kind: "basic", name: "Int" } },
                    ],
                },
                {
                    kind: "fn",
                    id: "fn-get-code",
                    name: "get_code",
                    export: true,
                    params: [{ kind: "param", id: "p-id", name: "id", type: { kind: "basic", name: "Int" } }],
                    effects: ["io"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        {
                            kind: "access",
                            id: "acc-code",
                            target: {
                                kind: "call",
                                id: "call-fp-a",
                                fn: { kind: "ident", id: "id-fp-a", name: "fetch_payload" },
                                args: [{ kind: "ident", id: "id-p-id", name: "id" }],
                            },
                            field: "code",
                        },
                    ],
                },
            ],
        };

        const modB: EdictModule = {
            kind: "module",
            id: "mod-priv-b",
            name: "mod_b",
            imports: [],
            definitions: [
                {
                    kind: "record",
                    id: "rec-pay-b",
                    name: "Payload",
                    fields: [
                        { kind: "field", id: "f-flag", name: "flag", type: { kind: "basic", name: "Int" } },
                    ],
                },
                {
                    kind: "fn",
                    id: "fn-priv-fp",
                    name: "fetch_payload",
                    params: [],
                    effects: ["pure"],
                    returnType: { kind: "named", name: "Payload" },
                    contracts: [],
                    body: [
                        {
                            kind: "record_expr",
                            id: "re-pay-b",
                            name: "Payload",
                            fields: [{ kind: "field_init", name: "flag", value: { kind: "literal", id: "l-77", value: 77 } }],
                        },
                    ],
                },
                {
                    kind: "fn",
                    id: "fn-get-flag",
                    name: "get_flag",
                    export: true,
                    params: [],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        {
                            kind: "access",
                            id: "acc-flag",
                            target: {
                                kind: "call",
                                id: "call-fp-b",
                                fn: { kind: "ident", id: "id-fp-b", name: "fetch_payload" },
                                args: [],
                            },
                            field: "flag",
                        },
                    ],
                },
            ],
        };

        const res = await compileMultiModule([modA, modB], { backend: "typescript" });
        expect(res.errors).toEqual([]);
        expect(res.ok).toBe(true);

        // External import name stayed unmangled; mod_b's private colliding defs were mangled
        expect(res.mergedModule!.imports).toHaveLength(1);
        expect(res.mergedModule!.imports[0]!.names).toEqual(["fetch_payload"]);
        expect(res.mergedModule!.definitions.some((d) => d.name === "Payload")).toBe(true);
        expect(res.mergedModule!.definitions.some((d) => d.name === "__m_mod_b__Payload")).toBe(true);
        expect(res.mergedModule!.definitions.some((d) => d.name === "__m_mod_b__fetch_payload")).toBe(true);

        const wasmMod = new WebAssembly.Module(res.wasm! as BufferSource);
        let instRef: WebAssembly.Instance | null = null;
        const inst = new WebAssembly.Instance(wasmMod, {
            store: {
                fetch_payload: (id: number) => {
                    const alloc = instRef!.exports.__alloc as (n: number) => number;
                    const ptr = alloc(8);
                    new DataView((instRef!.exports.memory as WebAssembly.Memory).buffer).setInt32(ptr, id * 10, true);
                    return ptr;
                },
            },
        });
        instRef = inst;

        expect((inst.exports.get_code as (id: number) => number)(4)).toBe(40);
        expect((inst.exports.get_flag as () => number)()).toBe(77);
    });

    it("still emits unresolved_module for untyped or partially-typed missing sibling imports", async () => {
        const untypedMissing: EdictModule = {
            kind: "module",
            id: "mod-untyped-miss",
            name: "lonely",
            imports: [
                { kind: "import", id: "imp-miss", module: "unknown_sibling", names: ["helper"] },
            ],
            definitions: [],
        };

        const r1 = await checkMultiModule([untypedMissing]);
        expect(r1.ok).toBe(false);
        expect(r1.errors[0]).toMatchObject({
            error: "unresolved_module",
            moduleName: "unknown_sibling",
            importNodeId: "imp-miss",
        });

        // Partially typed (only 1 of 2 names has fn_type) must still error as unresolved_module
        const partiallyTyped: EdictModule = {
            kind: "module",
            id: "mod-partial",
            name: "partial",
            imports: [
                {
                    kind: "import",
                    id: "imp-partial",
                    module: "unknown_host",
                    names: ["a", "b"],
                    types: {
                        a: {
                            kind: "fn_type",
                            params: [],
                            effects: ["io"],
                            returnType: { kind: "basic", name: "Int" },
                        },
                    },
                },
            ],
            definitions: [],
        };

        const r2 = await checkMultiModule([partiallyTyped]);
        expect(r2.ok).toBe(false);
        expect(r2.errors[0]).toMatchObject({
            error: "unresolved_module",
            moduleName: "unknown_host",
            importNodeId: "imp-partial",
        });
    });

    it("supports explicit externalModules whitelist option on checkMultiModule and compileMultiModule", async () => {
        const mod: EdictModule = {
            kind: "module",
            id: "mod-wl",
            name: "whitelisted",
            imports: [
                { kind: "import", id: "imp-legacy", module: "legacy_host", names: ["ping"] },
            ],
            definitions: [
                {
                    kind: "fn",
                    id: "fn-main-wl",
                    name: "main",
                    params: [],
                    effects: ["io"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        {
                            kind: "call",
                            id: "call-ping",
                            fn: { kind: "ident", id: "id-ping", name: "ping" },
                            args: [],
                        },
                    ],
                },
            ],
        };

        const withoutOpt = await checkMultiModule([mod]);
        expect(withoutOpt.ok).toBe(false);
        expect(withoutOpt.errors[0]?.error).toBe("unresolved_module");

        const withOpt = await compileMultiModule([mod], {
            externalModules: ["legacy_host"],
            backend: "typescript",
        });
        expect(withOpt.errors).toEqual([]);
        expect(withOpt.ok).toBe(true);
        expect(withOpt.mergedModule!.imports).toHaveLength(1);
        expect(withOpt.mergedModule!.imports[0]!.module).toBe("legacy_host");
    });
});

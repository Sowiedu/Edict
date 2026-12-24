import { describe, it, expect } from "vitest";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import { runDirect } from "../../src/codegen/runner.js";
import { wasmInstantiate } from "../../src/codegen/wasm-interpreter.js";
import { createHostImports } from "../../src/builtins/registry.js";

async function compileAndRunDirect(ast: unknown, maxMemoryPages?: number) {
    const checkRes = await check(ast);
    if (!checkRes.ok || !checkRes.module) {
        throw new Error(`Check failed: ${JSON.stringify(checkRes.errors)}`);
    }
    const compRes = compile(checkRes.module, {
        typeInfo: checkRes.typeInfo,
        ...(maxMemoryPages !== undefined ? { maxMemoryPages } : {}),
    });
    if (!compRes.ok) {
        throw new Error(`Compile failed: ${JSON.stringify(compRes.errors)}`);
    }
    return { wasm: compRes.wasm, res: await runDirect(compRes.wasm, "main") };
}

describe("Self-Tail-Call Optimization (TCO)", () => {
    it("runs 100,000 recursive steps without stack overflow", async () => {
        const ast = {
            kind: "module",
            id: "mod-tco-sum",
            name: "tco_sum",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    id: "fn-sum",
                    name: "sum_to",
                    params: [
                        { kind: "param", id: "p-n", name: "n", type: { kind: "basic", name: "Int" } },
                        { kind: "param", id: "p-acc", name: "acc", type: { kind: "basic", name: "Int" } },
                    ],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [{
                        kind: "if",
                        id: "if-1",
                        condition: {
                            kind: "binop", id: "b-le", op: "<=",
                            left: { kind: "ident", id: "i-n1", name: "n" },
                            right: { kind: "literal", id: "l-0", value: 0 },
                        },
                        then: [{ kind: "ident", id: "i-acc1", name: "acc" }],
                        else: [{
                            kind: "call",
                            id: "c-rec",
                            fn: { kind: "ident", id: "i-sum", name: "sum_to" },
                            args: [
                                {
                                    kind: "binop", id: "b-sub", op: "-",
                                    left: { kind: "ident", id: "i-n2", name: "n" },
                                    right: { kind: "literal", id: "l-1", value: 1 },
                                },
                                {
                                    kind: "binop", id: "b-add", op: "+",
                                    left: { kind: "ident", id: "i-acc2", name: "acc" },
                                    right: { kind: "literal", id: "l-inc", value: 1 },
                                },
                            ],
                        }],
                    }],
                },
                {
                    kind: "fn",
                    id: "fn-main",
                    name: "main",
                    params: [],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [{
                        kind: "call",
                        id: "c-main",
                        fn: { kind: "ident", id: "i-sum-m", name: "sum_to" },
                        args: [
                            { kind: "literal", id: "l-100k", value: 100000 },
                            { kind: "literal", id: "l-init", value: 0 },
                        ],
                    }],
                },
            ],
        };

        const { wasm, res } = await compileAndRunDirect(ast);
        expect(res.exitCode).toBe(0);
        expect(res.returnValue).toBe(100000);

        // Also verify in pure-JS WASM interpreter (smaller step count via direct call)
        const state = { outputParts: [] as string[], instance: null as any };
        const { instance } = wasmInstantiate(wasm, createHostImports(state), { maxSteps: 5_000_000 });
        state.instance = instance;
        const sumFn = instance.exports.main as () => number;
        expect(sumFn()).toBe(100000);
    });

    it("evaluates arguments in parallel before overwriting parameters (gcd swap)", async () => {
        const ast = {
            kind: "module",
            id: "mod-tco-gcd",
            name: "tco_gcd",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    id: "fn-gcd",
                    name: "gcd",
                    params: [
                        { kind: "param", id: "p-a", name: "a", type: { kind: "basic", name: "Int" } },
                        { kind: "param", id: "p-b", name: "b", type: { kind: "basic", name: "Int" } },
                    ],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [{
                        kind: "if",
                        id: "if-1",
                        condition: {
                            kind: "binop", id: "b-eq", op: "==",
                            left: { kind: "ident", id: "i-b1", name: "b" },
                            right: { kind: "literal", id: "l-0", value: 0 },
                        },
                        then: [{ kind: "ident", id: "i-a1", name: "a" }],
                        else: [{
                            kind: "call",
                            id: "c-gcd",
                            fn: { kind: "ident", id: "i-gcd", name: "gcd" },
                            args: [
                                { kind: "ident", id: "i-b2", name: "b" },
                                {
                                    kind: "binop", id: "b-mod", op: "%",
                                    left: { kind: "ident", id: "i-a2", name: "a" },
                                    right: { kind: "ident", id: "i-b3", name: "b" },
                                },
                            ],
                        }],
                    }],
                },
                {
                    kind: "fn",
                    id: "fn-main",
                    name: "main",
                    params: [],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [{
                        kind: "call",
                        id: "c-m",
                        fn: { kind: "ident", id: "i-gm", name: "gcd" },
                        args: [
                            { kind: "literal", id: "l-48", value: 48 },
                            { kind: "literal", id: "l-18", value: 18 },
                        ],
                    }],
                },
            ],
        };

        const { res } = await compileAndRunDirect(ast);
        expect(res.exitCode).toBe(0);
        expect(res.returnValue).toBe(6);
    });
});

describe("Dynamic Heap Growth (memory.grow)", () => {
    it("grows WASM memory past initial 64KB page for large heap allocations", async () => {
        const ast = {
            kind: "module",
            id: "mod-grow",
            name: "grow",
            imports: [],
            definitions: [
                {
                    kind: "record",
                    id: "rec-box",
                    name: "Box",
                    fields: [
                        { kind: "field", id: "f-a", name: "a", type: { kind: "basic", name: "Int" } },
                        { kind: "field", id: "f-b", name: "b", type: { kind: "basic", name: "Int" } },
                        { kind: "field", id: "f-c", name: "c", type: { kind: "basic", name: "Int" } },
                        { kind: "field", id: "f-d", name: "d", type: { kind: "basic", name: "Int" } },
                    ],
                },
                {
                    kind: "fn",
                    id: "fn-alloc",
                    name: "alloc_many",
                    params: [
                        { kind: "param", id: "p-n", name: "n", type: { kind: "basic", name: "Int" } },
                        { kind: "param", id: "p-acc", name: "acc", type: { kind: "basic", name: "Int" } },
                    ],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [{
                        kind: "if",
                        id: "if-1",
                        condition: {
                            kind: "binop", id: "b-le", op: "<=",
                            left: { kind: "ident", id: "i-n1", name: "n" },
                            right: { kind: "literal", id: "l-0", value: 0 },
                        },
                        then: [{ kind: "ident", id: "i-acc1", name: "acc" }],
                        else: [
                            {
                                kind: "let",
                                id: "let-bx",
                                name: "bx",
                                type: { kind: "named", name: "Box" },
                                value: {
                                    kind: "record_expr",
                                    id: "re-1",
                                    name: "Box",
                                    fields: [
                                        { kind: "field_init", name: "a", value: { kind: "ident", id: "i-na", name: "n" } },
                                        { kind: "field_init", name: "b", value: { kind: "literal", id: "l-b", value: 1 } },
                                        { kind: "field_init", name: "c", value: { kind: "literal", id: "l-c", value: 2 } },
                                        { kind: "field_init", name: "d", value: { kind: "literal", id: "l-d", value: 3 } },
                                    ],
                                },
                            },
                            {
                                kind: "call",
                                id: "c-rec",
                                fn: { kind: "ident", id: "i-f", name: "alloc_many" },
                                args: [
                                    {
                                        kind: "binop", id: "b-sub", op: "-",
                                        left: { kind: "ident", id: "i-n2", name: "n" },
                                        right: { kind: "literal", id: "l-1", value: 1 },
                                    },
                                    {
                                        kind: "binop", id: "b-add", op: "+",
                                        left: { kind: "ident", id: "i-acc2", name: "acc" },
                                        right: {
                                            kind: "access", id: "acc-b",
                                            target: { kind: "ident", id: "i-bx", name: "bx" },
                                            field: "b",
                                        },
                                    },
                                ],
                            },
                        ],
                    }],
                },
                {
                    kind: "fn",
                    id: "fn-main",
                    name: "main",
                    params: [],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [{
                        kind: "call",
                        id: "c-main",
                        fn: { kind: "ident", id: "i-am", name: "alloc_many" },
                        args: [
                            // 5000 records * 32 bytes = 160 KB > 1 page (64 KB)
                            { kind: "literal", id: "l-5000", value: 5000 },
                            { kind: "literal", id: "l-init", value: 0 },
                        ],
                    }],
                },
            ],
        };

        const { res } = await compileAndRunDirect(ast, 16);
        expect(res.exitCode).toBe(0);
        expect(res.returnValue).toBe(5000);
        expect(res.heapUsed).toBeGreaterThan(150_000);
    });
});

describe("String Value Equality & Match Patterns", () => {
    it("compares dynamically constructed strings by value in ==, !=, and match", async () => {
        const ast = {
            kind: "module",
            id: "mod-streq",
            name: "streq",
            imports: [],
            definitions: [{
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
                        type: { kind: "basic", name: "String" },
                        value: {
                            kind: "call",
                            id: "c-cat",
                            fn: { kind: "ident", id: "i-cat", name: "string_concat" },
                            args: [
                                { kind: "literal", id: "l-h", value: "hel" },
                                { kind: "literal", id: "l-l", value: "lo" },
                            ],
                        },
                    },
                    {
                        kind: "let",
                        id: "let-eq",
                        name: "eq",
                        type: { kind: "basic", name: "Bool" },
                        value: {
                            kind: "binop", id: "b-eq", op: "==",
                            left: { kind: "ident", id: "i-a1", name: "a" },
                            right: { kind: "literal", id: "l-hello", value: "hello" },
                        },
                    },
                    {
                        kind: "let",
                        id: "let-ne",
                        name: "ne",
                        type: { kind: "basic", name: "Bool" },
                        value: {
                            kind: "binop", id: "b-ne", op: "!=",
                            left: { kind: "ident", id: "i-a2", name: "a" },
                            right: { kind: "literal", id: "l-world", value: "world" },
                        },
                    },
                    {
                        kind: "if",
                        id: "if-1",
                        condition: {
                            kind: "binop", id: "b-and", op: "and",
                            left: { kind: "ident", id: "i-eq", name: "eq" },
                            right: { kind: "ident", id: "i-ne", name: "ne" },
                        },
                        then: [{
                            kind: "match",
                            id: "m-1",
                            target: { kind: "ident", id: "i-a3", name: "a" },
                            arms: [
                                {
                                    kind: "arm", id: "arm-1",
                                    pattern: { kind: "literal_pattern", value: "nope" },
                                    body: [{ kind: "literal", id: "l-r1", value: 1 }],
                                },
                                {
                                    kind: "arm", id: "arm-2",
                                    pattern: { kind: "literal_pattern", value: "hello" },
                                    body: [{ kind: "literal", id: "l-r2", value: 42 }],
                                },
                                {
                                    kind: "arm", id: "arm-3",
                                    pattern: { kind: "wildcard" },
                                    body: [{ kind: "literal", id: "l-r3", value: 0 }],
                                },
                            ],
                        }],
                        else: [{ kind: "literal", id: "l-fail", value: -1 }],
                    },
                ],
            }],
        };

        const { res } = await compileAndRunDirect(ast);
        expect(res.exitCode).toBe(0);
        expect(res.returnValue).toBe(42);
    });
});

// =============================================================================
// Zero-Dependency TypeScript Bridge Generator Tests
// =============================================================================
// Tests generateTsBridge() code generation, standalone TypeScript compilation,
// zero external imports, and end-to-end execution against compiled WASM
// binaries across all Edict types (Int, Int64, Float, Bool, String, Record,
// Enum, Array, Option, Result, Tuple) plus heap reset & allocator fallback.

import { describe, it, expect } from "vitest";
import * as esbuild from "esbuild";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { generateTsBridge } from "../../src/codegen/ts-bridge.js";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import * as binaryen from "../../src/codegen/wasm-encoder.js";
import { createHostImports } from "../../src/builtins/registry.js";
import type { RuntimeState } from "../../src/builtins/host-helpers.js";
import type { EdictModule, FunctionDef } from "../../src/ast/nodes.js";

// =============================================================================
// Test Helpers
// =============================================================================

interface TranspiledBridgeModule {
    createBridge: (
        instance: WebAssembly.Instance,
        options?: { autoResetHeap?: boolean },
    ) => Record<string, (...args: unknown[]) => unknown>;
    loadBridge: (
        wasmBytes: Uint8Array,
        imports?: WebAssembly.Imports,
        options?: { autoResetHeap?: boolean },
    ) => Promise<Record<string, (...args: unknown[]) => unknown>>;
    loadBridgeSync: (
        wasmBytes: Uint8Array,
        imports?: WebAssembly.Imports,
        options?: { autoResetHeap?: boolean },
    ) => Record<string, (...args: unknown[]) => unknown>;
}

/**
 * Transpile generated TypeScript to JavaScript via esbuild and load its
 * exported `createBridge` and `loadBridge` functions dynamically.
 */
function loadGeneratedBridgeModule(tsCode: string): TranspiledBridgeModule {
    const { code } = esbuild.transformSync(tsCode, {
        loader: "ts",
        format: "cjs",
        target: "es2022",
    });
    const mod = { exports: {} as Record<string, unknown> };
    const fn = new Function("exports", "module", code);
    fn(mod.exports, mod);
    return mod.exports as unknown as TranspiledBridgeModule;
}

/**
 * Typecheck generated TypeScript source with strict compiler options
 * (strict, noUnusedLocals, noUnusedParameters, noUncheckedIndexedAccess)
 * using the repo's TypeScript compiler (`tsc --noEmit`).
 */
function assertStrictTypeChecks(tsCode: string): void {
    const dir = mkdtempSync(join(tmpdir(), "edict-ts-bridge-"));
    const filePath = join(dir, "bridge.ts");
    const tscBin = resolve(process.cwd(), "node_modules", ".bin", "tsc");
    try {
        writeFileSync(filePath, tsCode, "utf-8");
        execFileSync(
            tscBin,
            [
                "--noEmit",
                "--strict",
                "--noUnusedLocals",
                "--noUnusedParameters",
                "--noUncheckedIndexedAccess",
                "--target", "ES2022",
                "--module", "ESNext",
                "--lib", "ES2022,DOM",
                filePath,
            ],
            { cwd: dir, encoding: "utf-8", stdio: "pipe" },
        );
    } catch (err) {
        const e = err as { stdout?: string; stderr?: string; message?: string };
        throw new Error(
            `Generated TS bridge failed strict typecheck:\n${e.stdout ?? ""}${e.stderr ?? ""}${e.message ?? ""}\n\n--- CODE ---\n${tsCode}`,
        );
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

/**
 * Assert the generated TypeScript contains ZERO external imports.
 */
function assertZeroExternalImports(tsCode: string): void {
    expect(tsCode).not.toMatch(/^\s*import\s+/m);
    expect(tsCode).not.toContain("edict-lang");
    expect(tsCode).not.toContain("z3-solver");
    expect(tsCode).not.toContain("@modelcontextprotocol");
}

/**
 * Check, compile, and instantiate a real Edict module.
 *
 * Bridges both current codegen (where `main` has leading `__env` param) and
 * post-wrapper codegen (clean `__env`-free export) transparently: if an
 * exported WASM function's `.length` is `expectedUserParams + 1`, wraps it
 * to supply the leading `0` `__env` argument so tests validate the bridge's
 * exact clean `__env`-free calling convention against real compiled WASM.
 */
async function compileAndInstantiateEdictModule(
    rawAst: unknown,
    expectedParamCounts: Record<string, number>,
): Promise<{ module: EdictModule; instance: WebAssembly.Instance; wasm: Uint8Array }> {
    const checked = await check(rawAst);
    expect(checked.errors).toEqual([]);
    expect(checked.ok).toBe(true);
    const mod = checked.module!;

    const compiled = compile(mod, { backend: "typescript", typeInfo: checked.typeInfo });
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) {
        throw new Error("compile failed: " + JSON.stringify(compiled.errors));
    }

    const state: RuntimeState = { outputParts: [], instance: null };
    const imports = createHostImports(state) as unknown as WebAssembly.Imports;
    const { instance } = await WebAssembly.instantiate(
        compiled.wasm as unknown as BufferSource,
        imports,
    );
    state.instance = instance as unknown as RuntimeState["instance"];

    // Adapt raw __env exports if codegen still exposes (__env, ...params)
    const wrappedExports: Record<string, unknown> = { ...instance.exports };
    for (const [fnName, userArity] of Object.entries(expectedParamCounts)) {
        const rawFn = instance.exports[fnName];
        if (typeof rawFn === "function" && rawFn.length === userArity + 1) {
            wrappedExports[fnName] = (...args: unknown[]) =>
                (rawFn as (...a: unknown[]) => unknown)(0, ...args);
        }
    }
    const cleanInstance = { exports: wrappedExports } as unknown as WebAssembly.Instance;

    return { module: mod, instance: cleanInstance, wasm: compiled.wasm };
}

// =============================================================================
// Code generation structure, zero-imports, and strict typecheck tests
// =============================================================================

describe("generateTsBridge — code structure and zero dependencies", () => {
    it("emits zero imports, interfaces for records/enums, exported functions only, and passes strict tsc", () => {
        const mod: EdictModule = {
            kind: "module",
            id: "mod-1",
            name: "payments",
            imports: [],
            definitions: [
                {
                    kind: "type",
                    id: "ty-1",
                    name: "Cents",
                    definition: { kind: "basic", name: "Int" },
                },
                {
                    kind: "record",
                    id: "rec-1",
                    name: "Invoice",
                    fields: [
                        { kind: "field", id: "f-1", name: "id", type: { kind: "basic", name: "String" } },
                        { kind: "field", id: "f-2", name: "amount", type: { kind: "named", name: "Cents" } },
                        { kind: "field", id: "f-3", name: "paid", type: { kind: "basic", name: "Bool" } },
                    ],
                },
                {
                    kind: "enum",
                    id: "en-1",
                    name: "Status",
                    variants: [
                        { kind: "variant", id: "v-1", name: "Pending", fields: [] },
                        {
                            kind: "variant",
                            id: "v-2",
                            name: "Failed",
                            fields: [
                                { kind: "field", id: "f-4", name: "reason", type: { kind: "basic", name: "String" } },
                                { kind: "field", id: "f-5", name: "code", type: { kind: "basic", name: "Int" } },
                            ],
                        },
                    ],
                },
                {
                    kind: "fn",
                    id: "fn-internal",
                    name: "internalHelper",
                    params: [],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [{ kind: "literal", id: "l-0", value: 0 }],
                },
                {
                    kind: "fn",
                    id: "fn-check",
                    name: "checkStatus",
                    params: [
                        { kind: "param", id: "p-1", name: "inv", type: { kind: "named", name: "Invoice" } },
                    ],
                    effects: ["pure"],
                    returnType: { kind: "named", name: "Status" },
                    contracts: [],
                    body: [{ kind: "enum_constructor", id: "ec-1", enumName: "Status", variant: "Pending", fields: [] }],
                    export: true,
                } as FunctionDef,
                {
                    kind: "fn",
                    id: "fn-main",
                    name: "main",
                    params: [],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [{ kind: "literal", id: "l-1", value: 0 }],
                },
            ],
        };

        const code = generateTsBridge(mod, { bridgeInterfaceName: "PaymentsBridge" });

        assertZeroExternalImports(code);
        assertStrictTypeChecks(code);

        expect(code).toContain("export type Cents = number;");
        expect(code).toContain("export interface Invoice {");
        expect(code).toContain("export type Status =");
        expect(code).toContain('| { tag: "Pending" }');
        expect(code).toContain('| { tag: "Failed"; reason: string; code: number };');
        expect(code).toContain("export interface PaymentsBridge {");
        expect(code).toContain("checkStatus(inv: Invoice): Status;");
        expect(code).toContain("main(): number;");
        expect(code).toContain("resetHeap(): void;");
        expect(code).not.toContain("internalHelper");
        expect(code).toContain("export function createBridge(");
        expect(code).toContain("export async function loadBridge(");
    });

    it("passes strict tsc for modules with zero exported functions", () => {
        const mod: EdictModule = {
            kind: "module",
            id: "mod-empty",
            name: "empty",
            imports: [],
            definitions: [],
        };
        const code = generateTsBridge(mod);
        assertZeroExternalImports(code);
        assertStrictTypeChecks(code);
        expect(code).toContain("resetHeap(): void;");
    });
});

// =============================================================================
// End-to-End Execution against REAL Edict-Compiled WASM Binaries
// =============================================================================

describe("generateTsBridge — E2E against real Edict WASM binaries", () => {
    it("marshals String params and String returns (ASCII and multi-byte UTF-8)", async () => {
        const ast = {
            kind: "module",
            name: "greeter",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    name: "main",
                    params: [{ kind: "param", name: "name", type: { kind: "basic", name: "String" } }],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "String" },
                    contracts: [],
                    body: [
                        {
                            kind: "string_interp",
                            parts: [
                                { kind: "literal", value: "Hello, " },
                                { kind: "ident", name: "name" },
                                { kind: "literal", value: "!" },
                            ],
                        },
                    ],
                },
            ],
        };

        const { module, instance } = await compileAndInstantiateEdictModule(ast, { main: 1 });
        const tsCode = generateTsBridge(module);
        assertZeroExternalImports(tsCode);
        assertStrictTypeChecks(tsCode);

        const bridgeMod = loadGeneratedBridgeModule(tsCode);
        const bridge = bridgeMod.createBridge(instance);

        expect(bridge.main!("Edict")).toBe("Hello, Edict!");
        expect(bridge.main!("世界 🚀")).toBe("Hello, 世界 🚀!");
        expect(bridge.main!("")).toBe("Hello, !");
    });

    it("marshals Int, Bool, Float, and Int64 (bigint) params and returns", async () => {
        // Int + Bool
        const intBoolAst = {
            kind: "module",
            name: "int_bool",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    name: "main",
                    params: [
                        { kind: "param", name: "n", type: { kind: "basic", name: "Int" } },
                        { kind: "param", name: "doubleIt", type: { kind: "basic", name: "Bool" } },
                    ],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        {
                            kind: "if",
                            condition: { kind: "ident", name: "doubleIt" },
                            then: [
                                {
                                    kind: "binop",
                                    op: "*",
                                    left: { kind: "ident", name: "n" },
                                    right: { kind: "literal", value: 2 },
                                },
                            ],
                            else: [
                                {
                                    kind: "binop",
                                    op: "+",
                                    left: { kind: "ident", name: "n" },
                                    right: { kind: "literal", value: 1 },
                                },
                            ],
                        },
                    ],
                },
            ],
        };

        const ib = await compileAndInstantiateEdictModule(intBoolAst, { main: 2 });
        const ibCode = generateTsBridge(ib.module);
        assertStrictTypeChecks(ibCode);
        const ibBridge = loadGeneratedBridgeModule(ibCode).createBridge(ib.instance);
        expect(ibBridge.main!(21, true)).toBe(42);
        expect(ibBridge.main!(21, false)).toBe(22);

        // Float
        const floatAst = {
            kind: "module",
            name: "float_math",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    name: "main",
                    params: [{ kind: "param", name: "r", type: { kind: "basic", name: "Float" } }],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Float" },
                    contracts: [],
                    body: [
                        {
                            kind: "binop",
                            op: "*",
                            left: { kind: "literal", value: 2.5 },
                            right: { kind: "ident", name: "r" },
                        },
                    ],
                },
            ],
        };

        const fl = await compileAndInstantiateEdictModule(floatAst, { main: 1 });
        const flCode = generateTsBridge(fl.module);
        assertStrictTypeChecks(flCode);
        const flBridge = loadGeneratedBridgeModule(flCode).createBridge(fl.instance);
        expect(flBridge.main!(4.2)).toBeCloseTo(10.5, 10);

        // Int64 (bigint beyond 32-bit range)
        const i64Ast = {
            kind: "module",
            name: "i64_math",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    name: "main",
                    params: [{ kind: "param", name: "x", type: { kind: "basic", name: "Int64" } }],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int64" },
                    contracts: [],
                    body: [
                        {
                            kind: "binop",
                            op: "+",
                            left: { kind: "ident", name: "x" },
                            right: { kind: "literal", value: "5000000000", type: { kind: "basic", name: "Int64" } },
                        },
                    ],
                },
            ],
        };

        const i64 = await compileAndInstantiateEdictModule(i64Ast, { main: 1 });
        const i64Code = generateTsBridge(i64.module);
        assertStrictTypeChecks(i64Code);
        const i64Bridge = loadGeneratedBridgeModule(i64Code).createBridge(i64.instance);
        expect(i64Bridge.main!(1234567890n)).toBe(6234567890n);
    });

    it("marshals nested Record returns (Int, Float, Bool, String, nested Record) from real Edict WASM", async () => {
        const ast = {
            kind: "module",
            name: "records",
            imports: [],
            definitions: [
                {
                    kind: "record",
                    name: "Meta",
                    fields: [
                        { kind: "field", name: "tag", type: { kind: "basic", name: "String" } },
                        { kind: "field", name: "version", type: { kind: "basic", name: "Int" } },
                    ],
                },
                {
                    kind: "record",
                    name: "User",
                    fields: [
                        { kind: "field", name: "name", type: { kind: "basic", name: "String" } },
                        { kind: "field", name: "age", type: { kind: "basic", name: "Int" } },
                        { kind: "field", name: "score", type: { kind: "basic", name: "Float" } },
                        { kind: "field", name: "active", type: { kind: "basic", name: "Bool" } },
                        { kind: "field", name: "meta", type: { kind: "named", name: "Meta" } },
                    ],
                },
                {
                    kind: "fn",
                    name: "main",
                    params: [],
                    effects: ["pure"],
                    returnType: { kind: "named", name: "User" },
                    contracts: [],
                    body: [
                        {
                            kind: "record_expr",
                            name: "User",
                            fields: [
                                { kind: "field_init", name: "name", value: { kind: "literal", value: "Ada" } },
                                { kind: "field_init", name: "age", value: { kind: "literal", value: 36 } },
                                { kind: "field_init", name: "score", value: { kind: "literal", value: 98.75 } },
                                { kind: "field_init", name: "active", value: { kind: "literal", value: true } },
                                {
                                    kind: "field_init",
                                    name: "meta",
                                    value: {
                                        kind: "record_expr",
                                        name: "Meta",
                                        fields: [
                                            { kind: "field_init", name: "tag", value: { kind: "literal", value: "v1" } },
                                            { kind: "field_init", name: "version", value: { kind: "literal", value: 3 } },
                                        ],
                                    },
                                },
                            ],
                        },
                    ],
                },
            ],
        };

        const { module, instance } = await compileAndInstantiateEdictModule(ast, { main: 0 });
        const tsCode = generateTsBridge(module);
        assertZeroExternalImports(tsCode);
        assertStrictTypeChecks(tsCode);

        const bridge = loadGeneratedBridgeModule(tsCode).createBridge(instance);
        expect(bridge.main!()).toEqual({
            name: "Ada",
            age: 36,
            score: 98.75,
            active: true,
            meta: { tag: "v1", version: 3 },
        });
    });

    it("marshals Record params passed into real Edict WASM", async () => {
        const ast = {
            kind: "module",
            name: "record_param",
            imports: [],
            definitions: [
                {
                    kind: "record",
                    name: "Item",
                    fields: [
                        { kind: "field", name: "label", type: { kind: "basic", name: "String" } },
                        { kind: "field", name: "price", type: { kind: "basic", name: "Float" } },
                        { kind: "field", name: "qty", type: { kind: "basic", name: "Int" } },
                    ],
                },
                {
                    kind: "fn",
                    name: "main",
                    params: [{ kind: "param", name: "item", type: { kind: "named", name: "Item" } }],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "String" },
                    contracts: [],
                    body: [
                        {
                            kind: "string_interp",
                            parts: [
                                { kind: "access", target: { kind: "ident", name: "item" }, field: "label" },
                                { kind: "literal", value: ":" },
                                { kind: "access", target: { kind: "ident", name: "item" }, field: "qty" },
                            ],
                        },
                    ],
                },
            ],
        };

        const { module, instance } = await compileAndInstantiateEdictModule(ast, { main: 1 });
        const tsCode = generateTsBridge(module);
        assertStrictTypeChecks(tsCode);

        const bridge = loadGeneratedBridgeModule(tsCode).createBridge(instance);
        expect(bridge.main!({ label: "widget", price: 12.5, qty: 4 })).toBe("widget:4");
    });

    it("marshals Enum params and Enum returns (unit and payload variants) with real Edict WASM", async () => {
        const shapeEnum = {
            kind: "enum",
            name: "Shape",
            variants: [
                { kind: "variant", name: "Empty", fields: [] },
                {
                    kind: "variant",
                    name: "Circle",
                    fields: [{ kind: "field", name: "radius", type: { kind: "basic", name: "Float" } }],
                },
                {
                    kind: "variant",
                    name: "Rect",
                    fields: [
                        { kind: "field", name: "w", type: { kind: "basic", name: "Int" } },
                        { kind: "field", name: "h", type: { kind: "basic", name: "Int" } },
                        { kind: "field", name: "label", type: { kind: "basic", name: "String" } },
                    ],
                },
            ],
        };

        // Enum parameter → Int/String return
        const enumParamAst = {
            kind: "module",
            name: "enum_param",
            imports: [],
            definitions: [
                shapeEnum,
                {
                    kind: "fn",
                    name: "main",
                    params: [{ kind: "param", name: "s", type: { kind: "named", name: "Shape" } }],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "String" },
                    contracts: [],
                    body: [
                        {
                            kind: "match",
                            target: { kind: "ident", name: "s" },
                            arms: [
                                {
                                    kind: "arm",
                                    pattern: { kind: "constructor", name: "Empty", fields: [] },
                                    body: [{ kind: "literal", value: "empty" }],
                                },
                                {
                                    kind: "arm",
                                    pattern: { kind: "constructor", name: "Circle", fields: [{ kind: "binding", name: "r" }] },
                                    body: [
                                        {
                                            kind: "string_interp",
                                            parts: [
                                                { kind: "literal", value: "circle:" },
                                                { kind: "ident", name: "r" },
                                            ],
                                        },
                                    ],
                                },
                                {
                                    kind: "arm",
                                    pattern: {
                                        kind: "constructor",
                                        name: "Rect",
                                        fields: [
                                            { kind: "binding", name: "w" },
                                            { kind: "binding", name: "h" },
                                            { kind: "binding", name: "lbl" },
                                        ],
                                    },
                                    body: [
                                        {
                                            kind: "string_interp",
                                            parts: [
                                                { kind: "ident", name: "lbl" },
                                                { kind: "literal", value: "=" },
                                                {
                                                    kind: "binop",
                                                    op: "*",
                                                    left: { kind: "ident", name: "w" },
                                                    right: { kind: "ident", name: "h" },
                                                },
                                            ],
                                        },
                                    ],
                                },
                            ],
                        },
                    ],
                },
            ],
        };

        const ep = await compileAndInstantiateEdictModule(enumParamAst, { main: 1 });
        const epCode = generateTsBridge(ep.module);
        assertStrictTypeChecks(epCode);
        const epBridge = loadGeneratedBridgeModule(epCode).createBridge(ep.instance);

        expect(epBridge.main!({ tag: "Empty" })).toBe("empty");
        expect(epBridge.main!({ tag: "Circle", radius: 3.5 })).toBe("circle:3.5");
        expect(epBridge.main!({ tag: "Rect", w: 6, h: 7, label: "box" })).toBe("box=42");

        // Enum return
        const enumRetAst = {
            kind: "module",
            name: "enum_ret",
            imports: [],
            definitions: [
                shapeEnum,
                {
                    kind: "fn",
                    name: "main",
                    params: [{ kind: "param", name: "which", type: { kind: "basic", name: "Int" } }],
                    effects: ["pure"],
                    returnType: { kind: "named", name: "Shape" },
                    contracts: [],
                    body: [
                        {
                            kind: "if",
                            condition: {
                                kind: "binop",
                                op: "==",
                                left: { kind: "ident", name: "which" },
                                right: { kind: "literal", value: 0 },
                            },
                            then: [{ kind: "enum_constructor", enumName: "Shape", variant: "Empty", fields: [] }],
                            else: [
                                {
                                    kind: "if",
                                    condition: {
                                        kind: "binop",
                                        op: "==",
                                        left: { kind: "ident", name: "which" },
                                        right: { kind: "literal", value: 1 },
                                    },
                                    then: [
                                        {
                                            kind: "enum_constructor",
                                            enumName: "Shape",
                                            variant: "Circle",
                                            fields: [{ kind: "field_init", name: "radius", value: { kind: "literal", value: 5.25 } }],
                                        },
                                    ],
                                    else: [
                                        {
                                            kind: "enum_constructor",
                                            enumName: "Shape",
                                            variant: "Rect",
                                            fields: [
                                                { kind: "field_init", name: "w", value: { kind: "literal", value: 8 } },
                                                { kind: "field_init", name: "h", value: { kind: "literal", value: 9 } },
                                                { kind: "field_init", name: "label", value: { kind: "literal", value: "rect" } },
                                            ],
                                        },
                                    ],
                                },
                            ],
                        },
                    ],
                },
            ],
        };

        const er = await compileAndInstantiateEdictModule(enumRetAst, { main: 1 });
        const erCode = generateTsBridge(er.module);
        assertStrictTypeChecks(erCode);
        const erBridge = loadGeneratedBridgeModule(erCode).createBridge(er.instance);

        expect(erBridge.main!(0)).toEqual({ tag: "Empty" });
        expect(erBridge.main!(1)).toEqual({ tag: "Circle", radius: 5.25 });
        expect(erBridge.main!(2)).toEqual({ tag: "Rect", w: 8, h: 9, label: "rect" });
    });

    it("marshals Array<Int>, Array<String>, Option<T>, Result<T, E>, and Tuple with real Edict WASM", async () => {
        // Array<String> return
        const arrRetAst = {
            kind: "module",
            name: "arr_ret",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    name: "main",
                    params: [],
                    effects: ["pure"],
                    returnType: { kind: "array", element: { kind: "basic", name: "String" } },
                    contracts: [],
                    body: [
                        {
                            kind: "array",
                            elements: [
                                { kind: "literal", value: "one" },
                                { kind: "literal", value: "two" },
                                { kind: "literal", value: "three" },
                            ],
                        },
                    ],
                },
            ],
        };

        const ar = await compileAndInstantiateEdictModule(arrRetAst, { main: 0 });
        const arCode = generateTsBridge(ar.module);
        assertStrictTypeChecks(arCode);
        const arBridge = loadGeneratedBridgeModule(arCode).createBridge(ar.instance);
        expect(arBridge.main!()).toEqual(["one", "two", "three"]);

        // Array<Int> param (passed into WASM array_length + array_get)
        const arrParamAst = {
            kind: "module",
            name: "arr_param",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    name: "main",
                    params: [
                        { kind: "param", name: "xs", type: { kind: "array", element: { kind: "basic", name: "Int" } } },
                    ],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        {
                            kind: "binop",
                            op: "+",
                            left: {
                                kind: "call",
                                fn: { kind: "ident", name: "array_length" },
                                args: [{ kind: "ident", name: "xs" }],
                            },
                            right: {
                                kind: "call",
                                fn: { kind: "ident", name: "array_get" },
                                args: [{ kind: "ident", name: "xs" }, { kind: "literal", value: 1 }],
                            },
                        },
                    ],
                },
            ],
        };

        const ap = await compileAndInstantiateEdictModule(arrParamAst, { main: 1 });
        const apCode = generateTsBridge(ap.module);
        assertStrictTypeChecks(apCode);
        const apBridge = loadGeneratedBridgeModule(apCode).createBridge(ap.instance);
        expect(apBridge.main!([10, 39, 99])).toBe(42); // length 3 + elem[1] 39

        // Option<String> return (None & Some via branchless if)
        const optAst = {
            kind: "module",
            name: "opt_ret",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    name: "main",
                    params: [{ kind: "param", name: "flag", type: { kind: "basic", name: "Bool" } }],
                    effects: ["pure"],
                    returnType: { kind: "option", inner: { kind: "basic", name: "String" } },
                    contracts: [],
                    body: [
                        {
                            kind: "if",
                            condition: { kind: "ident", name: "flag" },
                            then: [{ kind: "literal", value: "found" }],
                        },
                    ],
                },
            ],
        };

        const op = await compileAndInstantiateEdictModule(optAst, { main: 1 });
        const opCode = generateTsBridge(op.module);
        assertStrictTypeChecks(opCode);
        const opBridge = loadGeneratedBridgeModule(opCode).createBridge(op.instance);
        expect(opBridge.main!(true)).toBe("found");
        expect(opBridge.main!(false)).toBeNull();

        // Option<Int> param (round-trip via unwrapOr)
        const optParamAst = {
            kind: "module",
            name: "opt_param",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    name: "main",
                    params: [{ kind: "param", name: "maybe", type: { kind: "option", inner: { kind: "basic", name: "Int" } } }],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        {
                            kind: "call",
                            fn: { kind: "ident", name: "unwrapOr" },
                            args: [{ kind: "ident", name: "maybe" }, { kind: "literal", value: -1 }],
                        },
                    ],
                },
            ],
        };

        const opp = await compileAndInstantiateEdictModule(optParamAst, { main: 1 });
        const oppCode = generateTsBridge(opp.module);
        assertStrictTypeChecks(oppCode);
        const oppBridge = loadGeneratedBridgeModule(oppCode).createBridge(opp.instance);
        expect(oppBridge.main!(42)).toBe(42);
        expect(oppBridge.main!(null)).toBe(-1);

        // Result<Int, Int> return (Ok & Err)
        const resAst = {
            kind: "module",
            name: "res_ret",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    name: "main",
                    params: [{ kind: "param", name: "ok", type: { kind: "basic", name: "Bool" } }],
                    effects: ["pure"],
                    returnType: {
                        kind: "result",
                        ok: { kind: "basic", name: "Int" },
                        err: { kind: "basic", name: "Int" },
                    },
                    contracts: [],
                    body: [
                        {
                            kind: "if",
                            condition: { kind: "ident", name: "ok" },
                            then: [
                                {
                                    kind: "enum_constructor",
                                    enumName: "Result",
                                    variant: "Ok",
                                    fields: [{ kind: "field_init", name: "value", value: { kind: "literal", value: 200 } }],
                                },
                            ],
                            else: [
                                {
                                    kind: "enum_constructor",
                                    enumName: "Result",
                                    variant: "Err",
                                    fields: [{ kind: "field_init", name: "error", value: { kind: "literal", value: 404 } }],
                                },
                            ],
                        },
                    ],
                },
            ],
        };

        const rs = await compileAndInstantiateEdictModule(resAst, { main: 1 });
        const rsCode = generateTsBridge(rs.module);
        assertStrictTypeChecks(rsCode);
        const rsBridge = loadGeneratedBridgeModule(rsCode).createBridge(rs.instance);
        expect(rsBridge.main!(true)).toEqual({ ok: true, value: 200 });
        expect(rsBridge.main!(false)).toEqual({ ok: false, error: 404 });

        // Result<Int, String> param (round-trip via unwrapOkOr)
        const resParamAst = {
            kind: "module",
            name: "res_param",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    name: "main",
                    params: [
                        {
                            kind: "param",
                            name: "res",
                            type: {
                                kind: "result",
                                ok: { kind: "basic", name: "Int" },
                                err: { kind: "basic", name: "String" },
                            },
                        },
                    ],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        {
                            kind: "call",
                            fn: { kind: "ident", name: "unwrapOkOr" },
                            args: [{ kind: "ident", name: "res" }, { kind: "literal", value: -1 }],
                        },
                    ],
                },
            ],
        };

        const rsp = await compileAndInstantiateEdictModule(resParamAst, { main: 1 });
        const rspCode = generateTsBridge(rsp.module);
        assertStrictTypeChecks(rspCode);
        const rspBridge = loadGeneratedBridgeModule(rspCode).createBridge(rsp.instance);
        expect(rspBridge.main!({ ok: true, value: 99 })).toBe(99);
        expect(rspBridge.main!({ ok: false, error: "bad_input" })).toBe(-1);

        // Tuple [Int, Float, String] return
        const tupAst = {
            kind: "module",
            name: "tup_ret",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    name: "main",
                    params: [],
                    effects: ["pure"],
                    returnType: {
                        kind: "tuple",
                        elements: [
                            { kind: "basic", name: "Int" },
                            { kind: "basic", name: "Float" },
                            { kind: "basic", name: "String" },
                        ],
                    },
                    contracts: [],
                    body: [
                        {
                            kind: "tuple_expr",
                            elements: [
                                { kind: "literal", value: 7 },
                                { kind: "literal", value: 3.5 },
                                { kind: "literal", value: "ok" },
                            ],
                        },
                    ],
                },
            ],
        };

        const tp = await compileAndInstantiateEdictModule(tupAst, { main: 0 });
        const tpCode = generateTsBridge(tp.module);
        assertStrictTypeChecks(tpCode);
        const tpBridge = loadGeneratedBridgeModule(tpCode).createBridge(tp.instance);
        expect(tpBridge.main!()).toEqual([7, 3.5, "ok"]);
    });
});

// =============================================================================
// Direct loadBridge(), clean __env-free multi-export WASM, __alloc fallback,
// memory.grow, autoResetHeap, and manual resetHeap()
// =============================================================================

describe("generateTsBridge — loadBridge, heap reset, and allocator fallback", () => {
    /**
     * Build a standalone clean __env-free WASM binary exporting:
     * - `add(a: i32, b: i32) -> i32`
     * - `echo(ptr: i32) -> i32` (returns string pointer unchanged)
     * - `strByteLen(ptr: i32) -> i32` (reads [len: i32] at ptr)
     * - optional `__alloc(size: i32) -> i32`
     * - `__get_heap_ptr`, `__set_heap_ptr`, `__heap_reset`, `memory`
     */
    function buildCleanMultiExportWasm(opts: { exportAlloc: boolean }): Uint8Array {
        const m = new binaryen.Module();
        m.setMemory(1, 16, "memory", []);
        m.addGlobal("__heap_start", binaryen.i32, false, m.i32.const(16));
        m.addGlobal("__heap_ptr", binaryen.i32, true, m.i32.const(16));

        // add(a, b) -> a + b
        m.addFunction(
            "add",
            binaryen.createType([binaryen.i32, binaryen.i32]),
            binaryen.i32,
            [],
            m.i32.add(m.local.get(0, binaryen.i32), m.local.get(1, binaryen.i32)),
        );
        m.addFunctionExport("add", "add");

        // echo(ptr) -> ptr
        m.addFunction(
            "echo",
            binaryen.createType([binaryen.i32]),
            binaryen.i32,
            [],
            m.local.get(0, binaryen.i32),
        );
        m.addFunctionExport("echo", "echo");

        // strByteLen(ptr) -> i32.load(ptr)
        m.addFunction(
            "strByteLen",
            binaryen.createType([binaryen.i32]),
            binaryen.i32,
            [],
            m.i32.load(0, 0, m.local.get(0, binaryen.i32)),
        );
        m.addFunctionExport("strByteLen", "strByteLen");

        if (opts.exportAlloc) {
            // Simple bump __alloc(size) -> ptr (8-byte aligned)
            m.addFunction(
                "__alloc",
                binaryen.createType([binaryen.i32]),
                binaryen.i32,
                [binaryen.i32], // local 1: ptr
                m.block(null, [
                    m.local.set(1, m.global.get("__heap_ptr", binaryen.i32)),
                    m.global.set(
                        "__heap_ptr",
                        m.i32.add(
                            m.local.get(1, binaryen.i32),
                            m.i32.and(
                                m.i32.add(m.local.get(0, binaryen.i32), m.i32.const(7)),
                                m.i32.const(-8),
                            ),
                        ),
                    ),
                    m.local.get(1, binaryen.i32),
                ], binaryen.i32),
            );
            m.addFunctionExport("__alloc", "__alloc");
        }

        m.addFunction(
            "__get_heap_ptr",
            binaryen.none,
            binaryen.i32,
            [],
            m.global.get("__heap_ptr", binaryen.i32),
        );
        m.addFunctionExport("__get_heap_ptr", "__get_heap_ptr");

        m.addFunction(
            "__set_heap_ptr",
            binaryen.createType([binaryen.i32]),
            binaryen.none,
            [],
            m.global.set("__heap_ptr", m.local.get(0, binaryen.i32)),
        );
        m.addFunctionExport("__set_heap_ptr", "__set_heap_ptr");

        m.addFunction(
            "__heap_reset",
            binaryen.none,
            binaryen.none,
            [],
            m.global.set("__heap_ptr", m.global.get("__heap_start", binaryen.i32)),
        );
        m.addFunctionExport("__heap_reset", "__heap_reset");

        if (!m.validate()) throw new Error("test WASM failed validation");
        const bytes = m.emitBinary();
        m.dispose();
        return bytes;
    }

    const multiExportModule: EdictModule = {
        kind: "module",
        id: "mod-multi",
        name: "multi",
        imports: [],
        definitions: [
            {
                kind: "fn",
                id: "fn-add",
                name: "add",
                params: [
                    { kind: "param", id: "p-a", name: "a", type: { kind: "basic", name: "Int" } },
                    { kind: "param", id: "p-b", name: "b", type: { kind: "basic", name: "Int" } },
                ],
                effects: ["pure"],
                returnType: { kind: "basic", name: "Int" },
                contracts: [],
                body: [{ kind: "literal", id: "l-1", value: 0 }],
                export: true,
            } as FunctionDef,
            {
                kind: "fn",
                id: "fn-echo",
                name: "echo",
                params: [
                    { kind: "param", id: "p-s", name: "s", type: { kind: "basic", name: "String" } },
                ],
                effects: ["pure"],
                returnType: { kind: "basic", name: "String" },
                contracts: [],
                body: [{ kind: "ident", id: "i-s", name: "s" }],
                export: true,
            } as FunctionDef,
            {
                kind: "fn",
                id: "fn-len",
                name: "strByteLen",
                params: [
                    { kind: "param", id: "p-s2", name: "s", type: { kind: "basic", name: "String" } },
                ],
                effects: ["pure"],
                returnType: { kind: "basic", name: "Int" },
                contracts: [],
                body: [{ kind: "literal", id: "l-2", value: 0 }],
                export: true,
            } as FunctionDef,
        ],
    };

    it("loadBridge() works directly on clean __env-free multi-export WASM with autoResetHeap and resetHeap()", async () => {
        const tsCode = generateTsBridge(multiExportModule);
        assertZeroExternalImports(tsCode);
        assertStrictTypeChecks(tsCode);

        const bridgeMod = loadGeneratedBridgeModule(tsCode);
        const wasmBytes = buildCleanMultiExportWasm({ exportAlloc: true });

        // 1. Default autoResetHeap: true
        const bridge = await bridgeMod.loadBridge(wasmBytes);
        expect(bridge.add!(19, 23)).toBe(42);
        expect(bridge.echo!("zero-dep bridge")).toBe("zero-dep bridge");
        expect(bridge.strByteLen!("héllo")).toBe(6); // é is 2 bytes in UTF-8

        // 2. autoResetHeap: false retains heap until manual resetHeap()
        const { instance } = await WebAssembly.instantiate(wasmBytes as unknown as BufferSource, {});
        const getHeapPtr = instance.exports.__get_heap_ptr as () => number;
        const manualBridge = bridgeMod.createBridge(instance, { autoResetHeap: false });

        expect(getHeapPtr()).toBe(16);
        expect(manualBridge.echo!("retain me")).toBe("retain me");
        expect(getHeapPtr()).toBeGreaterThan(16);

        manualBridge.resetHeap!();
        expect(getHeapPtr()).toBe(16);

        // 3. autoResetHeap: true resets heap after every call (zero leak across 50 calls)
        const autoBridge = bridgeMod.createBridge(instance, { autoResetHeap: true });
        for (let i = 0; i < 50; i++) {
            expect(autoBridge.echo!(`request-${i}`)).toBe(`request-${i}`);
            expect(getHeapPtr()).toBe(16);
        }
    });

    it("falls back to __get_heap_ptr/__set_heap_ptr + 8-byte alignment + memory.grow when __alloc is absent", async () => {
        const tsCode = generateTsBridge(multiExportModule);
        const bridgeMod = loadGeneratedBridgeModule(tsCode);
        const wasmBytes = buildCleanMultiExportWasm({ exportAlloc: false });

        const { instance } = await WebAssembly.instantiate(wasmBytes as unknown as BufferSource, {});
        const memory = instance.exports.memory as WebAssembly.Memory;
        const getHeapPtr = instance.exports.__get_heap_ptr as () => number;

        expect(memory.buffer.byteLength).toBe(65536); // starts at 1 page

        const bridge = bridgeMod.createBridge(instance, { autoResetHeap: false });
        // Allocate a >70KB string to force memory.grow() inside the fallback allocator
        const bigStr = "A".repeat(70_000);
        expect(bridge.echo!(bigStr)).toBe(bigStr);
        expect(bridge.strByteLen!(bigStr)).toBe(70_000);
        expect(memory.buffer.byteLength).toBeGreaterThanOrEqual(131072); // grew cleanly
        // Verify 8-byte alignment of __heap_ptr
        expect(getHeapPtr() % 8).toBe(0);
    });

    it("emits oxlint-clean code (zero non-null assertions, no useless assignment, no em dashes), hoisted lookups, scalar fast-path, and loadBridgeSync", () => {
        const tsCode = generateTsBridge(multiExportModule);
        assertZeroExternalImports(tsCode);
        assertStrictTypeChecks(tsCode);

        // (a) Zero non-null assertions (!) anywhere in generated TS output
        // Strip string literals and comments, then ensure `!` only appears as `!==`, `!=`, or prefix logical NOT `!ident`
        const codeWithoutComments = tsCode.replace(/\/\/[^\n]*/g, "");
        expect(codeWithoutComments).not.toMatch(/[A-Za-z0-9_\]\)]!(?!=)/);
        expect(tsCode).not.toContain("__cachedDV!");
        expect(tsCode).not.toContain("__cachedU8!");
        expect(tsCode).not.toContain("__rawElems[__i]!");

        // (b) No useless initial assignment `let prev = -1;`
        expect(tsCode).not.toContain("let prev = -1;");
        expect(tsCode).toContain("let prev: number;");

        // (c) No Unicode em dashes in generated output
        expect(tsCode).not.toContain("\u2014");

        // Eager view initialization (never null)
        expect(tsCode).toContain("let __cachedBuf = __memory.buffer;");
        expect(tsCode).toContain("let __cachedDV = new DataView(__cachedBuf);");
        expect(tsCode).toContain("let __cachedU8 = new Uint8Array(__cachedBuf);");

        // Hoisted function lookups in createBridge()
        expect(tsCode).toContain("const __fn_add = __exports[\"add\"]");
        expect(tsCode).toContain("const __fn_echo = __exports[\"echo\"]");
        expect(tsCode).toContain("const __fn_strByteLen = __exports[\"strByteLen\"]");

        // Pure scalar function `add` omits try/finally and __heapReset
        const addMethodMatch = tsCode.match(/add\(a: number, b: number\): number \{[\s\S]*?\n        \},/);
        expect(addMethodMatch).not.toBeNull();
        expect(addMethodMatch![0]).not.toContain("try {");
        expect(addMethodMatch![0]).not.toContain("finally");
        expect(addMethodMatch![0]).not.toContain("__heapReset");
        expect(addMethodMatch![0]).toContain("__fn_add((a | 0), (b | 0))");

        // Heap-using function `echo` still uses try/finally and __heapReset
        const echoMethodMatch = tsCode.match(/echo\(s: string\): string \{[\s\S]*?\n        \},/);
        expect(echoMethodMatch).not.toBeNull();
        expect(echoMethodMatch![0]).toContain("try {");
        expect(echoMethodMatch![0]).toContain("__heapReset()");

        // loadBridgeSync executes synchronously against compiled WASM
        expect(tsCode).toContain("export function loadBridgeSync(");
        const bridgeMod = loadGeneratedBridgeModule(tsCode);
        const wasmBytes = buildCleanMultiExportWasm({ exportAlloc: true });
        const syncBridge = bridgeMod.loadBridgeSync(wasmBytes);
        expect(syncBridge.add!(10, 32)).toBe(42);
        // Short ASCII fast-path (<= 64 bytes), boundary (64 bytes), long ASCII (> 64 bytes), and UTF-8
        expect(syncBridge.echo!("")).toBe("");
        expect(syncBridge.echo!("fast-ascii")).toBe("fast-ascii");
        const exact64 = "a".repeat(64);
        expect(syncBridge.echo!(exact64)).toBe(exact64);
        const over64 = "b".repeat(65);
        expect(syncBridge.echo!(over64)).toBe(over64);
        expect(syncBridge.echo!("café 日本語 🎉")).toBe("café 日本語 🎉");
    });

    it("marshals Array<Record> and Array<Enum> params and return values end-to-end against real WASM", async () => {
        // Array<Record> param & return
        const arrRecAst = {
            kind: "module",
            name: "arr_record_e2e",
            imports: [],
            definitions: [
                {
                    kind: "record",
                    name: "Metric",
                    fields: [
                        { kind: "field", name: "name", type: { kind: "basic", name: "String" } },
                        { kind: "field", name: "value", type: { kind: "basic", name: "Float" } },
                        { kind: "field", name: "ok", type: { kind: "basic", name: "Bool" } },
                    ],
                },
                {
                    kind: "fn",
                    name: "summarize",
                    export: true,
                    params: [
                        {
                            kind: "param",
                            name: "metrics",
                            type: { kind: "array", element: { kind: "named", name: "Metric" } },
                        },
                    ],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "String" },
                    contracts: [],
                    body: [
                        {
                            kind: "let",
                            name: "second",
                            value: {
                                kind: "call",
                                fn: { kind: "ident", name: "array_get" },
                                args: [{ kind: "ident", name: "metrics" }, { kind: "literal", value: 1 }],
                            },
                        },
                        {
                            kind: "string_interp",
                            parts: [
                                { kind: "access", target: { kind: "ident", name: "second" }, field: "name" },
                                { kind: "literal", value: "=" },
                                { kind: "access", target: { kind: "ident", name: "second" }, field: "value" },
                                { kind: "literal", value: ":" },
                                {
                                    kind: "call",
                                    fn: { kind: "ident", name: "array_length" },
                                    args: [{ kind: "ident", name: "metrics" }],
                                },
                            ],
                        },
                    ],
                },
                {
                    kind: "fn",
                    name: "main",
                    params: [],
                    effects: ["pure"],
                    returnType: { kind: "array", element: { kind: "named", name: "Metric" } },
                    contracts: [],
                    body: [
                        {
                            kind: "array",
                            elements: [
                                {
                                    kind: "record_expr",
                                    name: "Metric",
                                    fields: [
                                        { kind: "field_init", name: "name", value: { kind: "literal", value: "cpu" } },
                                        { kind: "field_init", name: "value", value: { kind: "literal", value: 42.5 } },
                                        { kind: "field_init", name: "ok", value: { kind: "literal", value: true } },
                                    ],
                                },
                                {
                                    kind: "record_expr",
                                    name: "Metric",
                                    fields: [
                                        { kind: "field_init", name: "name", value: { kind: "literal", value: "disk" } },
                                        { kind: "field_init", name: "value", value: { kind: "literal", value: 91.25 } },
                                        { kind: "field_init", name: "ok", value: { kind: "literal", value: false } },
                                    ],
                                },
                            ],
                        },
                    ],
                },
            ],
        };

        const ar = await compileAndInstantiateEdictModule(arrRecAst, { main: 0, summarize: 1 });
        const arCode = generateTsBridge(ar.module);
        assertZeroExternalImports(arCode);
        assertStrictTypeChecks(arCode);
        expect(arCode).not.toContain("__rawElems[__i]!");

        const arBridge = loadGeneratedBridgeModule(arCode).createBridge(ar.instance);
        const returnedMetrics = arBridge.main!();
        expect(returnedMetrics).toEqual([
            { name: "cpu", value: 42.5, ok: true },
            { name: "disk", value: 91.25, ok: false },
        ]);
        expect(
            arBridge.summarize!([
                { name: "mem", value: 55.5, ok: true },
                { name: "net", value: 12.25, ok: false },
            ]),
        ).toBe("net=12.25:2");

        // Array<Enum> param & return
        const arrEnumAst = {
            kind: "module",
            name: "arr_enum_e2e",
            imports: [],
            definitions: [
                {
                    kind: "enum",
                    name: "Event",
                    variants: [
                        { kind: "variant", name: "Ping", fields: [] },
                        {
                            kind: "variant",
                            name: "Alert",
                            fields: [
                                { kind: "field", name: "msg", type: { kind: "basic", name: "String" } },
                                { kind: "field", name: "sev", type: { kind: "basic", name: "Int" } },
                            ],
                        },
                    ],
                },
                {
                    kind: "fn",
                    name: "describeSecond",
                    export: true,
                    params: [
                        {
                            kind: "param",
                            name: "events",
                            type: { kind: "array", element: { kind: "named", name: "Event" } },
                        },
                    ],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "String" },
                    contracts: [],
                    body: [
                        {
                            kind: "let",
                            name: "ev",
                            value: {
                                kind: "call",
                                fn: { kind: "ident", name: "array_get" },
                                args: [{ kind: "ident", name: "events" }, { kind: "literal", value: 1 }],
                            },
                        },
                        {
                            kind: "match",
                            target: { kind: "ident", name: "ev" },
                            arms: [
                                {
                                    kind: "arm",
                                    pattern: { kind: "constructor", name: "Ping", fields: [] },
                                    body: [{ kind: "literal", value: "ping" }],
                                },
                                {
                                    kind: "arm",
                                    pattern: {
                                        kind: "constructor",
                                        name: "Alert",
                                        fields: [
                                            { kind: "binding", name: "msg" },
                                            { kind: "binding", name: "sev" },
                                        ],
                                    },
                                    body: [
                                        {
                                            kind: "string_interp",
                                            parts: [
                                                { kind: "ident", name: "msg" },
                                                { kind: "literal", value: "#" },
                                                { kind: "ident", name: "sev" },
                                            ],
                                        },
                                    ],
                                },
                            ],
                        },
                    ],
                },
                {
                    kind: "fn",
                    name: "main",
                    params: [],
                    effects: ["pure"],
                    returnType: { kind: "array", element: { kind: "named", name: "Event" } },
                    contracts: [],
                    body: [
                        {
                            kind: "array",
                            elements: [
                                { kind: "enum_constructor", enumName: "Event", variant: "Ping", fields: [] },
                                {
                                    kind: "enum_constructor",
                                    enumName: "Event",
                                    variant: "Alert",
                                    fields: [
                                        { kind: "field_init", name: "msg", value: { kind: "literal", value: "hot" } },
                                        { kind: "field_init", name: "sev", value: { kind: "literal", value: 3 } },
                                    ],
                                },
                            ],
                        },
                    ],
                },
            ],
        };

        const ae = await compileAndInstantiateEdictModule(arrEnumAst, { main: 0, describeSecond: 1 });
        const aeCode = generateTsBridge(ae.module);
        assertZeroExternalImports(aeCode);
        assertStrictTypeChecks(aeCode);

        const aeBridge = loadGeneratedBridgeModule(aeCode).createBridge(ae.instance);
        expect(aeBridge.main!()).toEqual([
            { tag: "Ping" },
            { tag: "Alert", msg: "hot", sev: 3 },
        ]);
        expect(
            aeBridge.describeSecond!([
                { tag: "Ping" },
                { tag: "Alert", msg: "disk-full", sev: 2 },
            ]),
        ).toBe("disk-full#2");
        expect(
            aeBridge.describeSecond!([
                { tag: "Alert", msg: "first", sev: 1 },
                { tag: "Ping" },
            ]),
        ).toBe("ping");
    });
});

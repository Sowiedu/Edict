// =============================================================================
// WASM ABI, Multi-Function Library Exports, and __alloc Export Tests
// =============================================================================

import { describe, it, expect } from "vitest";
import { compile } from "../../src/codegen/codegen.js";
import { runDebug, runDirect } from "../../src/codegen/runner.js";
import { check } from "../../src/check.js";
import { validate } from "../../src/validator/validate.js";
import { lowerModule } from "../../src/ir/lower.js";
import { createHostImports } from "../../src/builtins/registry.js";
import type { RuntimeState } from "../../src/builtins/host-helpers.js";
import type { EdictModule, FunctionDef, Expression } from "../../src/ast/nodes.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function mkLiteral(value: number | string | boolean, id: string): Expression {
    return { kind: "literal", id, value };
}

function mkFn(
    name: string,
    body: Expression[],
    overrides: Partial<FunctionDef> = {},
): FunctionDef {
    return {
        kind: "fn",
        id: `fn-${name}`,
        name,
        params: [],
        effects: ["pure"],
        returnType: { kind: "basic", name: "Int" },
        contracts: [],
        body,
        ...overrides,
    };
}

function mkModule(defs: EdictModule["definitions"]): EdictModule {
    return {
        kind: "module",
        id: "mod-abi-test",
        name: "abi_test",
        imports: [],
        definitions: defs,
    };
}

async function compileAndInstantiate(mod: EdictModule, emitWat = false) {
    const checked = await check(mod);
    if (!checked.ok || !checked.module) {
        throw new Error(`Check failed: ${JSON.stringify(checked.errors)}`);
    }
    const compiled = compile(checked.module, {
        backend: "typescript",
        typeInfo: checked.typeInfo,
        emitWat,
    });
    if (!compiled.ok) {
        throw new Error(`Compile failed: ${JSON.stringify(compiled.errors)}`);
    }
    const state: RuntimeState = { outputParts: [], instance: null };
    const importObject = createHostImports(state);
    const wasmModule = await WebAssembly.compile(compiled.wasm);
    const instance = await WebAssembly.instantiate(wasmModule, importObject);
    state.instance = instance as unknown as RuntimeState["instance"];
    return { instance, wasmModule, compiled, state };
}

/** Write a length-prefixed UTF-8 Edict string into WASM memory using exported __alloc. */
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

/** Read a length-prefixed UTF-8 Edict string from WASM memory. */
function readEdictString(instance: WebAssembly.Instance, ptr: number): string {
    const memory = instance.exports.memory as WebAssembly.Memory;
    const view = new DataView(memory.buffer);
    const len = view.getInt32(ptr, true);
    const bytes = new Uint8Array(memory.buffer, ptr + 4, len);
    return new TextDecoder().decode(bytes);
}

// ---------------------------------------------------------------------------
// 1. Clean WASM ABI — no hidden __env parameter on exported functions
// ---------------------------------------------------------------------------

describe("WASM export ABI (__env-free trampolines)", () => {
    it("parameterized main(a: Int, b: Int) -> Int returns a - b without arg shifting", async () => {
        const mod = mkModule([
            mkFn("main", [
                {
                    kind: "binop",
                    id: "b-sub",
                    op: "-",
                    left: { kind: "ident", id: "i-a", name: "a" },
                    right: { kind: "ident", id: "i-b", name: "b" },
                },
            ], {
                params: [
                    { kind: "param", id: "p-a", name: "a", type: { kind: "basic", name: "Int" } },
                    { kind: "param", id: "p-b", name: "b", type: { kind: "basic", name: "Int" } },
                ],
            }),
        ]);

        const { instance } = await compileAndInstantiate(mod);
        const mainFn = instance.exports.main as (a: number, b: number) => number;
        expect(mainFn(10, 3)).toBe(7);
        expect(mainFn(3, 10)).toBe(-7);
        expect(mainFn(100, 42)).toBe(58);
    });

    it("0-arg main exports clean () -> i32 signature with no hidden __env param", async () => {
        const mod = mkModule([
            mkFn("main", [mkLiteral(42, "l-42")]),
        ]);

        const { instance, compiled } = await compileAndInstantiate(mod, true);
        expect(compiled.wat).toContain('(export "main" (func $__export_main))');
        // Wrapper signature must have no (param ...) clause at all
        expect(compiled.wat).toMatch(/\(func \$__export_main \(result i32\)/);
        expect((instance.exports.main as () => number)()).toBe(42);
    });

    it("mixed-type exported function (Float, Int64, Int) preserves exact argument positions", async () => {
        const mod = mkModule([
            mkFn("compute", [
                {
                    kind: "binop",
                    id: "b-add-f",
                    op: "+",
                    left: { kind: "ident", id: "i-x", name: "x" },
                    right: {
                        kind: "call",
                        id: "c-i2f",
                        fn: { kind: "ident", id: "i-i2f", name: "intToFloat" },
                        args: [
                            {
                                kind: "binop",
                                id: "b-add-i",
                                op: "+",
                                left: {
                                    kind: "call",
                                    id: "c-i64",
                                    fn: { kind: "ident", id: "i-i64", name: "int64ToInt" },
                                    args: [{ kind: "ident", id: "i-y", name: "y" }],
                                },
                                right: { kind: "ident", id: "i-z", name: "z" },
                            },
                        ],
                    },
                },
            ], {
                export: true,
                params: [
                    { kind: "param", id: "p-x", name: "x", type: { kind: "basic", name: "Float" } },
                    { kind: "param", id: "p-y", name: "y", type: { kind: "basic", name: "Int64" } },
                    { kind: "param", id: "p-z", name: "z", type: { kind: "basic", name: "Int" } },
                ],
                returnType: { kind: "basic", name: "Float" },
            }),
        ]);

        const { instance } = await compileAndInstantiate(mod);
        const compute = instance.exports.compute as (x: number, y: bigint, z: number) => number;
        expect(compute(1.5, 20n, 3)).toBeCloseTo(24.5);
    });

    it("debugMode preserves fnMap and crash diagnostics through export trampoline", async () => {
        const mod = mkModule([
            mkFn("helper", [
                {
                    kind: "binop",
                    id: "b-add",
                    op: "+",
                    left: { kind: "ident", id: "i-n", name: "n" },
                    right: mkLiteral(1, "l-1"),
                },
            ], {
                params: [{ kind: "param", id: "p-n", name: "n", type: { kind: "basic", name: "Int" } }],
            }),
            mkFn("main", [
                {
                    kind: "call",
                    id: "c-h",
                    fn: { kind: "ident", id: "i-h", name: "helper" },
                    args: [mkLiteral(41, "l-41")],
                },
            ]),
        ]);

        const compiled = compile(mod, { backend: "typescript", debugMode: true });
        expect(compiled.ok).toBe(true);
        if (!compiled.ok) return;
        expect(compiled.debugMetadata?.fnMap).toEqual({
            helper: "fn-helper",
            main: "fn-main",
        });
        const debugRes = await runDebug(compiled.wasm, compiled.debugMetadata!);
        expect(debugRes.exitCode).toBe(0);
        expect(debugRes.returnValue).toBe(42);
        expect(debugRes.stepsExecuted).toBeGreaterThanOrEqual(2);
    });
});

// ---------------------------------------------------------------------------
// 2. Multi-function library export mode
// ---------------------------------------------------------------------------

describe("Multi-function library exports", () => {
    it("exports derive_opcon and format_banner in a library module with no main", async () => {
        const mod = mkModule([
            // Private helper (not exported)
            mkFn("clamp_level", [
                {
                    kind: "if",
                    id: "if-clamp",
                    condition: {
                        kind: "binop",
                        id: "b-gt",
                        op: ">",
                        left: { kind: "ident", id: "i-lvl", name: "level" },
                        right: mkLiteral(5, "l-5"),
                    },
                    then: [mkLiteral(5, "l-five")],
                    else: [{ kind: "ident", id: "i-lvl2", name: "level" }],
                },
            ], {
                params: [{ kind: "param", id: "p-lvl", name: "level", type: { kind: "basic", name: "Int" } }],
            }),
            // Exported numeric function: derive_opcon(threat, readiness) -> clamp_level(threat - readiness)
            mkFn("derive_opcon", [
                {
                    kind: "call",
                    id: "c-clamp",
                    fn: { kind: "ident", id: "i-clamp", name: "clamp_level" },
                    args: [
                        {
                            kind: "binop",
                            id: "b-diff",
                            op: "-",
                            left: { kind: "ident", id: "i-threat", name: "threat" },
                            right: { kind: "ident", id: "i-readiness", name: "readiness" },
                        },
                    ],
                },
            ], {
                export: true,
                params: [
                    { kind: "param", id: "p-threat", name: "threat", type: { kind: "basic", name: "Int" } },
                    { kind: "param", id: "p-readiness", name: "readiness", type: { kind: "basic", name: "Int" } },
                ],
            }),
            // Exported string function: format_banner(prefix, unit) -> prefix + ": " + unit
            mkFn("format_banner", [
                {
                    kind: "binop",
                    id: "b-cat2",
                    op: "+",
                    left: {
                        kind: "binop",
                        id: "b-cat1",
                        op: "+",
                        left: { kind: "ident", id: "i-prefix", name: "prefix" },
                        right: mkLiteral(": ", "l-sep"),
                    },
                    right: { kind: "ident", id: "i-unit", name: "unit" },
                },
            ], {
                export: true,
                params: [
                    { kind: "param", id: "p-prefix", name: "prefix", type: { kind: "basic", name: "String" } },
                    { kind: "param", id: "p-unit", name: "unit", type: { kind: "basic", name: "String" } },
                ],
                returnType: { kind: "basic", name: "String" },
            }),
            // Explicitly non-exported helper (export: false)
            mkFn("internal_secret", [mkLiteral(999, "l-999")], {
                export: false,
            }),
        ]);

        const { instance, wasmModule } = await compileAndInstantiate(mod);
        const exportNames = WebAssembly.Module.exports(wasmModule).map(e => e.name);

        expect(exportNames).toContain("derive_opcon");
        expect(exportNames).toContain("format_banner");
        expect(exportNames).not.toContain("main");
        expect(exportNames).not.toContain("clamp_level");
        expect(exportNames).not.toContain("internal_secret");

        // Direct call to derive_opcon — verifies zero __env shifting
        const deriveOpcon = instance.exports.derive_opcon as (threat: number, readiness: number) => number;
        expect(deriveOpcon(7, 4)).toBe(3);
        expect(deriveOpcon(10, 2)).toBe(5);

        // Direct call to format_banner with strings allocated via exported __alloc
        const formatBanner = instance.exports.format_banner as (prefixPtr: number, unitPtr: number) => number;
        const prefixPtr = writeEdictString(instance, "OPCON");
        const unitPtr = writeEdictString(instance, "15th MEU");
        const bannerPtr = formatBanner(prefixPtr, unitPtr);
        expect(readEdictString(instance, bannerPtr)).toBe("OPCON: 15th MEU");
    });

    it("does not duplicate export when main also has export: true", async () => {
        const mod = mkModule([
            mkFn("main", [mkLiteral(7, "l-7")], { export: true }),
            mkFn("double", [
                {
                    kind: "binop",
                    id: "b-mul",
                    op: "*",
                    left: { kind: "ident", id: "i-x", name: "x" },
                    right: mkLiteral(2, "l-2"),
                },
            ], {
                export: true,
                params: [{ kind: "param", id: "p-x", name: "x", type: { kind: "basic", name: "Int" } }],
            }),
        ]);

        const { instance, wasmModule } = await compileAndInstantiate(mod);
        const mainExports = WebAssembly.Module.exports(wasmModule).filter(e => e.name === "main");
        expect(mainExports).toHaveLength(1);

        expect((instance.exports.main as () => number)()).toBe(7);
        expect((instance.exports.double as (x: number) => number)(21)).toBe(42);
    });

    it("propagates export flag onto IRFunction during lowering", async () => {
        const mod = mkModule([
            mkFn("pub_fn", [mkLiteral(1, "l-1")], { export: true }),
            mkFn("priv_fn", [mkLiteral(2, "l-2")], { export: false }),
            mkFn("default_fn", [mkLiteral(3, "l-3")]),
        ]);
        const checked = await check(mod);
        expect(checked.ok).toBe(true);
        if (!checked.ok || !checked.module || !checked.typeInfo) return;

        const ir = lowerModule(checked.module, checked.typeInfo);
        expect(ir.functions.find(f => f.name === "pub_fn")?.export).toBe(true);
        expect(ir.functions.find(f => f.name === "priv_fn")?.export).toBe(false);
        expect(ir.functions.find(f => f.name === "default_fn")?.export).toBeUndefined();
    });
});

// ---------------------------------------------------------------------------
// 3. Exported __alloc bump allocator
// ---------------------------------------------------------------------------

describe("Exported __alloc helper", () => {
    it("is exported, returns 8-byte-aligned pointers, and grows memory cleanly", async () => {
        const mod = mkModule([
            mkFn("main", [mkLiteral(0, "l-0")]),
        ]);

        const { instance } = await compileAndInstantiate(mod);
        expect(typeof instance.exports.__alloc).toBe("function");

        const alloc = instance.exports.__alloc as (size: number) => number;
        const getHeapPtr = instance.exports.__get_heap_ptr as () => number;
        const memory = instance.exports.memory as WebAssembly.Memory;

        const startPtr = getHeapPtr();
        expect(startPtr % 8).toBe(0);

        // Allocate odd sizes and verify 8-byte alignment is maintained
        const p1 = alloc(1);
        expect(p1).toBe(startPtr);
        expect(p1 % 8).toBe(0);
        expect(getHeapPtr()).toBe(startPtr + 8);

        const p2 = alloc(13);
        expect(p2).toBe(startPtr + 8);
        expect(p2 % 8).toBe(0);
        expect(getHeapPtr()).toBe(startPtr + 8 + 16);

        // Allocate beyond initial 1 page (64 KiB) to verify memory.grow works cleanly
        const initialBytes = memory.buffer.byteLength;
        const bigSize = initialBytes + 4096;
        const pBig = alloc(bigSize);
        expect(pBig % 8).toBe(0);
        expect(memory.buffer.byteLength).toBeGreaterThanOrEqual(pBig + bigSize);

        // Verify allocated memory is writable and readable
        const view = new Uint8Array(memory.buffer, pBig, 16);
        view[0] = 0xab;
        view[15] = 0xcd;
        expect(new Uint8Array(memory.buffer, pBig, 16)[0]).toBe(0xab);
        expect(new Uint8Array(memory.buffer, pBig, 16)[15]).toBe(0xcd);
    });
});

// ---------------------------------------------------------------------------
// 4. Closures and indirect calls inside exported functions
// ---------------------------------------------------------------------------

describe("Closures and indirect calls inside exported functions", () => {
    it("capturing closure and call_indirect work inside parameterized exported functions", async () => {
        const mod = mkModule([
            mkFn("apply", [
                {
                    kind: "call",
                    id: "c-apply",
                    fn: { kind: "ident", id: "i-f", name: "f" },
                    args: [{ kind: "ident", id: "i-arg", name: "arg" }],
                },
            ], {
                params: [
                    {
                        kind: "param",
                        id: "p-f",
                        name: "f",
                        type: {
                            kind: "fn_type",
                            params: [{ kind: "basic", name: "Int" }],
                            effects: ["pure"],
                            returnType: { kind: "basic", name: "Int" },
                        },
                    },
                    { kind: "param", id: "p-arg", name: "arg", type: { kind: "basic", name: "Int" } },
                ],
            }),
            mkFn("add_with_closure", [
                {
                    kind: "let",
                    id: "let-fn",
                    name: "adder",
                    value: {
                        kind: "lambda",
                        id: "lam-add",
                        params: [{ kind: "param", id: "p-y", name: "y", type: { kind: "basic", name: "Int" } }],
                        body: [
                            {
                                kind: "binop",
                                id: "b-add",
                                op: "+",
                                left: { kind: "ident", id: "i-base", name: "base" },
                                right: { kind: "ident", id: "i-y", name: "y" },
                            },
                        ],
                    },
                },
                {
                    kind: "call",
                    id: "c-run",
                    fn: { kind: "ident", id: "i-apply", name: "apply" },
                    args: [
                        { kind: "ident", id: "i-adder", name: "adder" },
                        { kind: "ident", id: "i-delta", name: "delta" },
                    ],
                },
            ], {
                export: true,
                params: [
                    { kind: "param", id: "p-base", name: "base", type: { kind: "basic", name: "Int" } },
                    { kind: "param", id: "p-delta", name: "delta", type: { kind: "basic", name: "Int" } },
                ],
            }),
            mkFn("main", [
                {
                    kind: "call",
                    id: "c-direct",
                    fn: { kind: "ident", id: "i-awc", name: "add_with_closure" },
                    args: [mkLiteral(10, "l-10"), mkLiteral(25, "l-25")],
                },
            ]),
        ]);

        const { instance, compiled } = await compileAndInstantiate(mod);
        const addWithClosure = instance.exports.add_with_closure as (base: number, delta: number) => number;
        expect(addWithClosure(100, 23)).toBe(123);
        expect(addWithClosure(-5, 12)).toBe(7);

        // Internal direct call from main to exported function still passes __env cleanly
        const runRes = await runDirect(compiled.wasm, "main");
        expect(runRes.exitCode).toBe(0);
        expect(runRes.returnValue).toBe(35);
    });

    it("named exported function passed as a first-class value still works via __fn_table", async () => {
        const mod = mkModule([
            mkFn("sub", [
                {
                    kind: "binop",
                    id: "b-sub",
                    op: "-",
                    left: { kind: "ident", id: "i-a", name: "a" },
                    right: { kind: "ident", id: "i-b", name: "b" },
                },
            ], {
                export: true,
                params: [
                    { kind: "param", id: "p-a", name: "a", type: { kind: "basic", name: "Int" } },
                    { kind: "param", id: "p-b", name: "b", type: { kind: "basic", name: "Int" } },
                ],
            }),
            mkFn("apply2", [
                {
                    kind: "call",
                    id: "c-app2",
                    fn: { kind: "ident", id: "i-f", name: "f" },
                    args: [
                        { kind: "ident", id: "i-x", name: "x" },
                        { kind: "ident", id: "i-y", name: "y" },
                    ],
                },
            ], {
                params: [
                    {
                        kind: "param",
                        id: "p-f",
                        name: "f",
                        type: {
                            kind: "fn_type",
                            params: [{ kind: "basic", name: "Int" }, { kind: "basic", name: "Int" }],
                            effects: ["pure"],
                            returnType: { kind: "basic", name: "Int" },
                        },
                    },
                    { kind: "param", id: "p-x", name: "x", type: { kind: "basic", name: "Int" } },
                    { kind: "param", id: "p-y", name: "y", type: { kind: "basic", name: "Int" } },
                ],
            }),
            mkFn("main", [
                {
                    kind: "call",
                    id: "c-main",
                    fn: { kind: "ident", id: "i-apply2", name: "apply2" },
                    args: [
                        { kind: "ident", id: "i-sub", name: "sub" },
                        mkLiteral(20, "l-20"),
                        mkLiteral(6, "l-6"),
                    ],
                },
            ]),
        ]);

        const { instance } = await compileAndInstantiate(mod);
        expect((instance.exports.sub as (a: number, b: number) => number)(20, 6)).toBe(14);
        expect((instance.exports.main as () => number)()).toBe(14);
    });
});

// ---------------------------------------------------------------------------
// 5. Validator tests for FunctionDef.export
// ---------------------------------------------------------------------------

describe("Validator — FunctionDef.export field", () => {
    it("accepts export: true and export: false", () => {
        const modTrue = mkModule([mkFn("f", [mkLiteral(1, "l-1")], { export: true })]);
        const modFalse = mkModule([mkFn("f", [mkLiteral(1, "l-1")], { export: false })]);

        expect(validate(modTrue)).toEqual({ ok: true });
        expect(validate(modFalse)).toEqual({ ok: true });
    });

    it("rejects non-boolean export value ('yes') with invalid_field_type", () => {
        const invalidMod = {
            kind: "module",
            id: "mod-bad-export",
            name: "bad_export",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    id: "fn-bad",
                    name: "bad",
                    params: [],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    export: "yes",
                    body: [{ kind: "literal", id: "l-1", value: 1 }],
                },
            ],
        };

        const res = validate(invalidMod);
        expect(res.ok).toBe(false);
        if (res.ok) return;
        expect(res.errors).toHaveLength(1);
        expect(res.errors[0]).toMatchObject({
            error: "invalid_field_type",
            nodeId: "fn-bad",
            field: "export",
            expectedFormat: "boolean",
            actualFormat: "string",
        });
    });
});

// =============================================================================
// Stage 2 Self-Hosted Compiler - Native __debugMode, setCompilerWasmBytes, & WASI
// =============================================================================

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
    compileWithSelfHosted,
    checkAndCompileWithSelfHosted,
    isSelfHostedCompilerAvailable,
    setCompilerWasmBytes,
} from "../../src/codegen/self-hosted-compiler.js";
import { runDebug, runDirect } from "../../src/codegen/runner.js";
import { check } from "../../src/check.js";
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
        id: "mod-stage2-debug",
        name: "stage2_debug",
        imports: [],
        definitions: defs,
    };
}

// ---------------------------------------------------------------------------
// 1. Metadata & Zero-Overhead Non-Debug Compilation
// ---------------------------------------------------------------------------

describe("Stage 2 debugMode - metadata & zero overhead", () => {
    it("attaches debugMetadata.fnMap only when debugMode is true and adds 0 B overhead when off", async () => {
        const mod = mkModule([
            mkFn("helper", [mkLiteral(10, "l-h")]),
            mkFn("main", [
                {
                    kind: "call",
                    id: "c-h",
                    fn: { kind: "ident", id: "i-h", name: "helper" },
                    args: [],
                },
            ]),
        ]);

        const plainDefault = compileWithSelfHosted(mod);
        const plainFalse = compileWithSelfHosted(mod, { debugMode: false });
        const debugRes = compileWithSelfHosted(mod, { debugMode: true });

        expect(plainDefault?.ok).toBe(true);
        expect(plainFalse?.ok).toBe(true);
        expect(debugRes?.ok).toBe(true);
        if (!plainDefault?.ok || !plainFalse?.ok || !debugRes?.ok) return;

        // 0 B overhead when omitted or false: exact bit-for-bit identical bytes and zero debug imports
        expect(Buffer.compare(plainDefault.wasm, plainFalse.wasm)).toBe(0);
        expect(plainDefault.debugMetadata).toBeUndefined();
        expect(plainFalse.debugMetadata).toBeUndefined();

        const plainMod = await WebAssembly.compile(plainDefault.wasm);
        const plainImports = WebAssembly.Module.imports(plainMod);
        expect(plainImports.some(imp => imp.module === "debug")).toBe(false);

        // debugMode imports debug.__trace_enter and debug.__trace_exit and attaches fnMap
        expect(debugRes.debugMetadata).toEqual({
            fnMap: {
                helper: "fn-helper",
                main: "fn-main",
            },
        });
        const debugMod = await WebAssembly.compile(debugRes.wasm);
        const debugImports = WebAssembly.Module.imports(debugMod);
        expect(debugImports).toContainEqual({ module: "debug", name: "__trace_enter", kind: "function" });
        expect(debugImports).toContainEqual({ module: "debug", name: "__trace_exit", kind: "function" });
        expect(debugRes.wasm.length).toBeGreaterThan(plainDefault.wasm.length);
    });

    it("supports checkAndCompileWithSelfHosted with debugMode: true", async () => {
        const mod = mkModule([
            mkFn("main", [mkLiteral(77, "l-77")]),
        ]);

        const compiled = checkAndCompileWithSelfHosted(mod, { debugMode: true });
        expect(compiled?.ok).toBe(true);
        if (!compiled?.ok) return;

        expect(compiled.debugMetadata).toEqual({ fnMap: { main: "fn-main" } });
        const res = await runDebug(compiled.wasm, compiled.debugMetadata!);
        expect(res.exitCode).toBe(0);
        expect(res.returnValue).toBe(77);
        expect(res.stepsExecuted).toBe(1);
    });
});

// ---------------------------------------------------------------------------
// 2. Normal Execution, Nested Call Stacks, Non-Int Return Types, & Trampolines
// ---------------------------------------------------------------------------

describe("Stage 2 debugMode - execution & call stacks", () => {
    it("traces normal execution, nested call stacks, and pops exited helpers before a crash", async () => {
        const mod = mkModule([
            mkFn("ok_helper", [mkLiteral(5, "l-5")]),
            mkFn("inner_crash", [
                {
                    kind: "binop",
                    id: "b-div0",
                    op: "/",
                    left: mkLiteral(1, "l-1"),
                    right: mkLiteral(0, "l-0"),
                },
            ]),
            mkFn("outer", [
                {
                    kind: "call",
                    id: "c-inner",
                    fn: { kind: "ident", id: "i-inner", name: "inner_crash" },
                    args: [],
                },
            ]),
            mkFn("main", [
                {
                    kind: "let",
                    id: "let-ok",
                    name: "v",
                    type: { kind: "basic", name: "Int" },
                    value: {
                        kind: "call",
                        id: "c-ok",
                        fn: { kind: "ident", id: "i-ok", name: "ok_helper" },
                        args: [],
                    },
                },
                {
                    kind: "binop",
                    id: "b-add",
                    op: "+",
                    left: { kind: "ident", id: "i-v", name: "v" },
                    right: {
                        kind: "call",
                        id: "c-outer",
                        fn: { kind: "ident", id: "i-outer", name: "outer" },
                        args: [],
                    },
                },
            ]),
        ]);

        const compiled = compileWithSelfHosted(mod, { debugMode: true });
        expect(compiled?.ok).toBe(true);
        if (!compiled?.ok) return;

        const res = await runDebug(compiled.wasm, compiled.debugMetadata!);
        expect(res.exitCode).toBe(1);
        // ok_helper already exited cleanly, so callStack holds only active frames
        expect(res.callStack).toEqual(["main", "outer", "inner_crash"]);
        expect(res.crashLocation).toEqual({ fn: "inner_crash", nodeId: "fn-inner_crash" });
        expect(res.stepsExecuted).toBe(4); // main, ok_helper, outer, inner_crash
    });

    it("preserves return values across Int, Float, Int64, String, Void functions and export trampolines", async () => {
        const mod = mkModule([
            mkFn("ret_float", [mkLiteral(2.5, "l-f")], {
                export: true,
                returnType: { kind: "basic", name: "Float" },
            }),
            mkFn("ret_i64", [
                { kind: "literal", id: "l-i64", value: 900, type: { kind: "basic", name: "Int64" } },
            ], {
                export: true,
                returnType: { kind: "basic", name: "Int64" },
            }),
            mkFn("ret_str", [mkLiteral("dbg-ok", "l-str")], {
                returnType: { kind: "basic", name: "String" },
            }),
            mkFn("log_str", [
                {
                    kind: "call",
                    id: "c-p",
                    fn: { kind: "ident", id: "i-p", name: "print" },
                    args: [{ kind: "ident", id: "i-s", name: "s" }],
                },
            ], {
                params: [{ kind: "param", id: "p-s", name: "s", type: { kind: "basic", name: "String" } }],
                effects: ["io"],
                returnType: { kind: "basic", name: "String" },
            }),
            mkFn("empty_void", [], {
                returnType: { kind: "basic", name: "Void" },
            }),
            mkFn("call_void", [
                {
                    kind: "call",
                    id: "c-ev-inner",
                    fn: { kind: "ident", id: "i-ev-inner", name: "empty_void" },
                    args: [],
                },
            ], {
                returnType: { kind: "basic", name: "Void" },
            }),
            mkFn("main", [
                {
                    kind: "call",
                    id: "c-cv",
                    fn: { kind: "ident", id: "i-cv", name: "call_void" },
                    args: [],
                },
                {
                    kind: "call",
                    id: "c-ls",
                    fn: { kind: "ident", id: "i-ls", name: "log_str" },
                    args: [{
                        kind: "call",
                        id: "c-rs",
                        fn: { kind: "ident", id: "i-rs", name: "ret_str" },
                        args: [],
                    }],
                },
                {
                    kind: "binop",
                    id: "b-tot",
                    op: "+",
                    left: {
                        kind: "call",
                        id: "c-f2i",
                        fn: { kind: "ident", id: "i-f2i", name: "floatToInt" },
                        args: [{
                            kind: "binop",
                            id: "b-fmul",
                            op: "*",
                            left: { kind: "call", id: "c-rf", fn: { kind: "ident", id: "i-rf", name: "ret_float" }, args: [] },
                            right: mkLiteral(4.0, "l-4f"),
                        }],
                    },
                    right: {
                        kind: "call",
                        id: "c-i64",
                        fn: { kind: "ident", id: "i-i64", name: "int64ToInt" },
                        args: [{ kind: "call", id: "c-ri64", fn: { kind: "ident", id: "i-ri64", name: "ret_i64" }, args: [] }],
                    },
                },
            ], { effects: ["io"] }),
        ]);

        const ck = await check(mod);
        expect(ck.ok, JSON.stringify(ck.errors)).toBe(true);
        const compiled = compileWithSelfHosted(ck.module!, { debugMode: true });
        expect(compiled?.ok).toBe(true);
        if (!compiled?.ok) return;

        const res = await runDebug(compiled.wasm, compiled.debugMetadata!);
        expect(res.exitCode).toBe(0);
        expect(res.output).toBe("dbg-ok");
        expect(res.returnValue).toBe(910);
        // main + call_void + empty_void + ret_str + log_str + ret_float + ret_i64 = 7 entries
        expect(res.stepsExecuted).toBe(7);

        // Verify export trampolines (ret_float, ret_i64) also invoke trace enter/exit cleanly
        const traceLog: string[] = [];
        const decoder = new TextDecoder();
        let mem: WebAssembly.Memory | null = null;
        const readStr = (ptr: number) => {
            const view = new DataView(mem!.buffer);
            const len = view.getInt32(ptr, true);
            return decoder.decode(new Uint8Array(mem!.buffer, ptr + 4, len));
        };
        const { instance } = await WebAssembly.instantiate(compiled.wasm, {
            host: { print: () => 0 },
            debug: {
                __trace_enter: (p: number) => traceLog.push(`enter:${readStr(p)}`),
                __trace_exit: (p: number) => traceLog.push(`exit:${readStr(p)}`),
            },
        });
        mem = instance.exports.memory as WebAssembly.Memory;
        expect((instance.exports.ret_float as () => number)()).toBe(2.5);
        expect((instance.exports.ret_i64 as () => bigint)()).toBe(900n);
        expect(traceLog).toEqual([
            "enter:ret_float",
            "exit:ret_float",
            "enter:ret_i64",
            "exit:ret_i64",
        ]);
    });
});

// ---------------------------------------------------------------------------
// 3. Disabling Self-TCO & Leaf Pure-Helper Inlining under debugMode
// ---------------------------------------------------------------------------

describe("Stage 2 debugMode - disables TCO and leaf inlining", () => {
    it("disables self-TCO so recursive call depth is traced and respects maxSteps", async () => {
        const sumToFn = mkFn("sum_to", [
            {
                kind: "if",
                id: "if-base",
                condition: {
                    kind: "binop",
                    id: "b-le",
                    op: "<=",
                    left: { kind: "ident", id: "i-n0", name: "n" },
                    right: mkLiteral(0, "l-0"),
                },
                then: [{ kind: "ident", id: "i-acc0", name: "acc" }],
                else: [{
                    kind: "call",
                    id: "c-self",
                    fn: { kind: "ident", id: "i-self", name: "sum_to" },
                    args: [
                        {
                            kind: "binop",
                            id: "b-sub",
                            op: "-",
                            left: { kind: "ident", id: "i-n1", name: "n" },
                            right: mkLiteral(1, "l-1"),
                        },
                        {
                            kind: "binop",
                            id: "b-add",
                            op: "+",
                            left: { kind: "ident", id: "i-acc1", name: "acc" },
                            right: { kind: "ident", id: "i-n2", name: "n" },
                        },
                    ],
                }],
            },
        ], {
            params: [
                { kind: "param", id: "p-n", name: "n", type: { kind: "basic", name: "Int" } },
                { kind: "param", id: "p-acc", name: "acc", type: { kind: "basic", name: "Int" } },
            ],
        });

        const mod = mkModule([
            sumToFn,
            mkFn("main", [
                {
                    kind: "call",
                    id: "c-main",
                    fn: { kind: "ident", id: "i-sum", name: "sum_to" },
                    args: [mkLiteral(10, "l-10"), mkLiteral(0, "l-z")],
                },
            ]),
        ]);

        const compiled = compileWithSelfHosted(mod, { debugMode: true });
        expect(compiled?.ok).toBe(true);
        if (!compiled?.ok) return;

        // Full run: main (1) + sum_to(10..0) (11) = 12 steps
        const fullRun = await runDebug(compiled.wasm, compiled.debugMetadata!);
        expect(fullRun.exitCode).toBe(0);
        expect(fullRun.returnValue).toBe(55);
        expect(fullRun.stepsExecuted).toBe(12);

        // Step limit hit inside recursion: callStack reflects nested sum_to frames
        const limited = await runDebug(compiled.wasm, compiled.debugMetadata!, { maxSteps: 5 });
        expect(limited.exitCode).toBe(1);
        expect(limited.error).toBe("step_limit_exceeded");
        expect(limited.stepsExecuted).toBe(6); // throws when stepsExecuted > 5
        expect(limited.callStack).toEqual(["main", "sum_to", "sum_to", "sum_to", "sum_to"]);
        expect(limited.crashLocation).toEqual({ fn: "sum_to", nodeId: "fn-sum_to" });
    });

    it("does NOT inline tiny pure leaf helpers under debugMode", async () => {
        // Tiny 1-op pure scalar leaf helper that Stage 2 normally inlines
        const mod = mkModule([
            mkFn("tiny_inc", [
                {
                    kind: "binop",
                    id: "b-inc",
                    op: "+",
                    left: { kind: "ident", id: "i-x", name: "x" },
                    right: mkLiteral(1, "l-1"),
                },
            ], {
                params: [{ kind: "param", id: "p-x", name: "x", type: { kind: "basic", name: "Int" } }],
            }),
            mkFn("main", [
                {
                    kind: "call",
                    id: "c-1",
                    fn: { kind: "ident", id: "i-inc1", name: "tiny_inc" },
                    args: [{
                        kind: "call",
                        id: "c-2",
                        fn: { kind: "ident", id: "i-inc2", name: "tiny_inc" },
                        args: [mkLiteral(40, "l-40")],
                    }],
                },
            ]),
        ]);

        const compiled = compileWithSelfHosted(mod, { debugMode: true });
        expect(compiled?.ok).toBe(true);
        if (!compiled?.ok) return;

        const res = await runDebug(compiled.wasm, compiled.debugMetadata!);
        expect(res.exitCode).toBe(0);
        expect(res.returnValue).toBe(42);
        // If tiny_inc had been inlined, stepsExecuted would be 1 instead of 3
        expect(res.stepsExecuted).toBe(3);
    });
});

// ---------------------------------------------------------------------------
// 4. setCompilerWasmBytes() Preloading API
// ---------------------------------------------------------------------------

describe("setCompilerWasmBytes()", () => {
    it("compiles and caches supplied compiler.wasm bytes without disk lookups", async () => {
        const wasmPath = resolve(process.cwd(), "dist/compiler.wasm");
        const bytes = new Uint8Array(readFileSync(wasmPath));
        setCompilerWasmBytes(bytes);

        expect(isSelfHostedCompilerAvailable()).toBe(true);

        const mod = mkModule([
            mkFn("main", [mkLiteral(123, "l-123")]),
        ]);
        const res = compileWithSelfHosted(mod, { debugMode: true });
        expect(res?.ok).toBe(true);
        if (!res?.ok) return;

        const dbg = await runDebug(res.wasm, res.debugMetadata!);
        expect(dbg.exitCode).toBe(0);
        expect(dbg.returnValue).toBe(123);
        expect(dbg.stepsExecuted).toBe(1);

        // Reject invalid WASM bytes while leaving the cached module intact
        expect(() => setCompilerWasmBytes(new Uint8Array([0, 1, 2, 3]))).toThrow();
        const afterErr = compileWithSelfHosted(mod);
        expect(afterErr?.ok).toBe(true);
        if (!afterErr?.ok) return;
        const plainRun = await runDirect(afterErr.wasm, "main");
        expect(plainRun.returnValue).toBe(123);
    });
});

// ---------------------------------------------------------------------------
// 5. All 9 WASI Builtins Compile Cleanly via Stage 2 Importing host.<name>
// ---------------------------------------------------------------------------

describe("Stage 2 WASI builtins codegen", () => {
    it("compiles all 9 WASI builtins to valid WASM importing host.<name>", async () => {
        const mod: EdictModule = {
            kind: "module",
            id: "mod-wasi-all",
            name: "wasi_all",
            imports: [],
            definitions: [
                mkFn("main", [
                    {
                        kind: "let",
                        id: "l-out",
                        name: "n1",
                        type: { kind: "basic", name: "Int" },
                        value: {
                            kind: "call",
                            id: "c-stdout",
                            fn: { kind: "ident", id: "i-stdout", name: "stdout_write" },
                            args: [mkLiteral("out", "s-out")],
                        },
                    },
                    {
                        kind: "let",
                        id: "l-err",
                        name: "n2",
                        type: { kind: "basic", name: "Int" },
                        value: {
                            kind: "call",
                            id: "c-stderr",
                            fn: { kind: "ident", id: "i-stderr", name: "stderr_write" },
                            args: [mkLiteral("err", "s-err")],
                        },
                    },
                    {
                        kind: "let",
                        id: "l-in",
                        name: "sin",
                        type: { kind: "basic", name: "String" },
                        value: {
                            kind: "call",
                            id: "c-stdin",
                            fn: { kind: "ident", id: "i-stdin", name: "stdin_read_all" },
                            args: [],
                        },
                    },
                    {
                        kind: "let",
                        id: "l-args",
                        name: "args",
                        type: { kind: "array", element: { kind: "basic", name: "String" } },
                        value: {
                            kind: "call",
                            id: "c-args",
                            fn: { kind: "ident", id: "i-args", name: "cli_args" },
                            args: [],
                        },
                    },
                    {
                        kind: "let",
                        id: "l-env",
                        name: "ev",
                        type: { kind: "option", inner: { kind: "basic", name: "String" } },
                        value: {
                            kind: "call",
                            id: "c-env",
                            fn: { kind: "ident", id: "i-env", name: "env_get" },
                            args: [mkLiteral("HOME", "s-home")],
                        },
                    },
                    {
                        kind: "let",
                        id: "l-clk",
                        name: "now",
                        type: { kind: "basic", name: "Int64" },
                        value: {
                            kind: "call",
                            id: "c-clk",
                            fn: { kind: "ident", id: "i-clk", name: "clock_now_ms" },
                            args: [],
                        },
                    },
                    {
                        kind: "let",
                        id: "l-rf",
                        name: "rf",
                        type: { kind: "result", ok: { kind: "basic", name: "String" }, err: { kind: "basic", name: "String" } },
                        value: {
                            kind: "call",
                            id: "c-rf",
                            fn: { kind: "ident", id: "i-rf", name: "fs_read_file" },
                            args: [mkLiteral("in.txt", "s-rf")],
                        },
                    },
                    {
                        kind: "let",
                        id: "l-wf",
                        name: "wf",
                        type: { kind: "result", ok: { kind: "basic", name: "Int" }, err: { kind: "basic", name: "String" } },
                        value: {
                            kind: "call",
                            id: "c-wf",
                            fn: { kind: "ident", id: "i-wf", name: "fs_write_file" },
                            args: [mkLiteral("out.txt", "s-wf-p"), { kind: "ident", id: "i-sin", name: "sin" }],
                        },
                    },
                    {
                        kind: "call",
                        id: "c-exit",
                        fn: { kind: "ident", id: "i-exit", name: "proc_exit" },
                        args: [mkLiteral(0, "l-code")],
                    },
                    {
                        kind: "binop",
                        id: "b-ret",
                        op: "+",
                        left: { kind: "ident", id: "i-n1", name: "n1" },
                        right: { kind: "ident", id: "i-n2", name: "n2" },
                    },
                ], { effects: ["io", "reads", "writes"] }),
            ],
        };

        const ck = await check(mod);
        expect(ck.ok, JSON.stringify(ck.errors)).toBe(true);

        const expectedWasi = [
            "stdout_write",
            "stderr_write",
            "stdin_read_all",
            "cli_args",
            "env_get",
            "clock_now_ms",
            "fs_read_file",
            "fs_write_file",
            "proc_exit",
        ];

        for (const debugMode of [false, true]) {
            const compiled = compileWithSelfHosted(ck.module!, { debugMode });
            expect(compiled?.ok, `debugMode=${debugMode}`).toBe(true);
            if (!compiled?.ok) continue;

            const wasmMod = await WebAssembly.compile(compiled.wasm);
            const imports = WebAssembly.Module.imports(wasmMod);

            for (const name of expectedWasi) {
                expect(imports, `missing host.${name} (debugMode=${debugMode})`).toContainEqual({
                    module: "host",
                    name,
                    kind: "function",
                });
            }
            if (debugMode) {
                expect(imports).toContainEqual({ module: "debug", name: "__trace_enter", kind: "function" });
                expect(imports).toContainEqual({ module: "debug", name: "__trace_exit", kind: "function" });
            } else {
                expect(imports.some(i => i.module === "debug")).toBe(false);
            }
        }
    });
});

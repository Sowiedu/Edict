// =============================================================================
// End-to-End Tests: WASI Preview 1 Target, WASI I/O Builtins, Component
// Packaging & Cranelift AOT Native Compilation (live wasmtime + wasm-tools)
// =============================================================================

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import type { EdictModule, Expression, FunctionDef, Pattern } from "../../src/ast/nodes.js";
import type { TypeExpr } from "../../src/ast/types.js";
import {
    check,
    compile,
    compileToWasi,
    compileToNativeAot,
    packageWasiComponent,
    runWasi,
    runDirect,
    NodeHostAdapter,
} from "../../src/index.js";

// =============================================================================
// Compact AST Builders (unique deterministic node IDs per module)
// =============================================================================

function makeBuilder() {
    let seq = 0;
    const id = (prefix: string) => `${prefix}-${++seq}`;

    const T = {
        Int: { kind: "basic", name: "Int" } as TypeExpr,
        Int64: { kind: "basic", name: "Int64" } as TypeExpr,
        Float: { kind: "basic", name: "Float" } as TypeExpr,
        String: { kind: "basic", name: "String" } as TypeExpr,
        Bool: { kind: "basic", name: "Bool" } as TypeExpr,
        Void: { kind: "basic", name: "Void" } as TypeExpr,
        Array: (element: TypeExpr): TypeExpr => ({ kind: "array", element }),
        Option: (inner: TypeExpr): TypeExpr => ({ kind: "option", inner }),
        Result: (ok: TypeExpr, err: TypeExpr): TypeExpr => ({ kind: "result", ok, err }),
    };

    const lit = (value: number | string | boolean, type?: TypeExpr): Expression => ({
        kind: "literal",
        id: id("lit"),
        value,
        ...(type ? { type } : {}),
    });

    const ident = (name: string): Expression => ({
        kind: "ident",
        id: id("id"),
        name,
    });

    const call = (fnName: string, args: Expression[]): Expression => ({
        kind: "call",
        id: id("call"),
        fn: ident(fnName),
        args,
    });

    const binop = (
        op: "+" | "-" | "*" | "/" | "%" | "==" | "!=" | "<" | ">" | "<=" | ">=" | "and" | "or",
        left: Expression,
        right: Expression,
    ): Expression => ({
        kind: "binop",
        id: id("binop"),
        op,
        left,
        right,
    });

    const letExpr = (name: string, value: Expression, type?: TypeExpr): Expression => ({
        kind: "let",
        id: id("let"),
        name,
        value,
        ...(type ? { type } : {}),
    });

    const ifExpr = (condition: Expression, thenBody: Expression[], elseBody?: Expression[]): Expression => ({
        kind: "if",
        id: id("if"),
        condition,
        then: thenBody,
        ...(elseBody ? { else: elseBody } : {}),
    });

    const matchExpr = (
        target: Expression,
        arms: Array<{ pattern: Pattern; body: Expression[] }>,
    ): Expression => ({
        kind: "match",
        id: id("match"),
        target,
        arms: arms.map(a => ({
            kind: "arm",
            id: id("arm"),
            pattern: a.pattern,
            body: a.body,
        })),
    });

    const fn = (
        name: string,
        params: Array<{ name: string; type: TypeExpr }>,
        returnType: TypeExpr,
        effects: FunctionDef["effects"],
        body: Expression[],
    ): FunctionDef => ({
        kind: "fn",
        id: id(`fn-${name}`),
        name,
        params: params.map(p => ({ kind: "param", id: id(`param-${p.name}`), name: p.name, type: p.type })),
        effects,
        returnType,
        contracts: [],
        body,
    });

    const mod = (name: string, definitions: FunctionDef[]): EdictModule => ({
        kind: "module",
        id: id(`mod-${name}`),
        name,
        imports: [],
        definitions,
    });

    return { T, lit, ident, call, binop, letExpr, ifExpr, matchExpr, fn, mod };
}

async function assertChecked(m: EdictModule): Promise<void> {
    const res = await check(m);
    if (!res.ok) {
        throw new Error(`check() failed: ${JSON.stringify(res.errors, null, 2)}`);
    }
}

// =============================================================================
// 1. Pure Compute Module (Fibonacci + JSON Parsing + SHA-256)
// =============================================================================

describe("WASI Preview 1 target & live wasmtime execution", () => {
    it("compiles pure compute (Fibonacci + JSON + SHA-256) to valid standalone WASI with zero JS imports", async () => {
        const b = makeBuilder();
        const module = b.mod("pure_compute_wasi", [
            b.fn(
                "fib",
                [{ name: "n", type: b.T.Int }],
                b.T.Int,
                ["pure"],
                [
                    b.ifExpr(
                        b.binop("<=", b.ident("n"), b.lit(1)),
                        [b.ident("n")],
                        [
                            b.binop(
                                "+",
                                b.call("fib", [b.binop("-", b.ident("n"), b.lit(1))]),
                                b.call("fib", [b.binop("-", b.ident("n"), b.lit(2))]),
                            ),
                        ],
                    ),
                ],
            ),
            b.fn(
                "main",
                [],
                b.T.String,
                ["io"],
                [
                    b.letExpr("f", b.call("fib", [b.lit(20)]), b.T.Int),
                    b.letExpr(
                        "parsed",
                        b.call("json_parse", [b.lit('{"lang":"edict","year":2026}')]),
                        b.T.Result(b.T.Int, b.T.String),
                    ),
                    b.letExpr(
                        "lang",
                        b.matchExpr(b.ident("parsed"), [
                            {
                                pattern: {
                                    kind: "constructor",
                                    name: "Ok",
                                    fields: [{ kind: "binding", name: "root" }],
                                },
                                body: [b.call("json_field_str", [b.ident("root"), b.lit("lang")])],
                            },
                            {
                                pattern: { kind: "wildcard" },
                                body: [b.lit("err")],
                            },
                        ]),
                        b.T.String,
                    ),
                    b.letExpr("digest", b.call("sha256", [b.ident("lang")]), b.T.String),
                    b.call("println", [
                        b.binop(
                            "+",
                            b.binop(
                                "+",
                                b.binop("+", b.lit("fib="), b.call("intToString", [b.ident("f")])),
                                b.binop("+", b.lit(" lang="), b.ident("lang")),
                            ),
                            b.binop("+", b.lit(" sha256="), b.ident("digest")),
                        ),
                    ]),
                ],
            ),
        ]);

        await assertChecked(module);

        const compiled = compileToWasi(module);
        expect(compiled.ok).toBe(true);
        if (!compiled.ok) return;

        // Verify tree-shaken WASI imports: ONLY fd_write (zero host/env JS imports!)
        expect(compiled.wasiImports).toEqual(["fd_write"]);
        const wasmMod = new WebAssembly.Module(compiled.wasm as unknown as Uint8Array<ArrayBuffer>);
        const imports = WebAssembly.Module.imports(wasmMod);
        expect(imports.every(i => i.module === "wasi_snapshot_preview1")).toBe(true);
        expect(imports.map(i => i.name)).toEqual(["fd_write"]);

        // Validate via real wasm-tools validate
        const pkg = packageWasiComponent(compiled.wasm);
        expect(pkg.ok).toBe(true);
        if (pkg.ok) {
            expect(pkg.validated).toBe(true);
            expect(pkg.format).toBe("core");
        }

        // Execute live under wasmtime run
        const expectedHash = createHash("sha256").update("edict").digest("hex");
        const runRes = runWasi(compiled.wasm);
        expect(runRes.error).toBeUndefined();
        expect(runRes.exitCode).toBe(0);
        expect(runRes.stderr).toBe("");
        expect(runRes.stdout).toBe(`fib=6765 lang=edict sha256=${expectedHash}\n`);
    });

    it("emits zero WASI imports for a completely pure Void main()", async () => {
        const b = makeBuilder();
        const module = b.mod("zero_imports_wasi", [
            b.fn("main", [], b.T.Void, ["pure"], []),
        ]);
        await assertChecked(module);

        const compiled = compileToWasi(module);
        expect(compiled.ok).toBe(true);
        if (!compiled.ok) return;

        expect(compiled.wasiImports).toEqual([]);
        const wasmMod = new WebAssembly.Module(compiled.wasm as unknown as Uint8Array<ArrayBuffer>);
        expect(WebAssembly.Module.imports(wasmMod)).toEqual([]);

        const runRes = runWasi(compiled.wasm);
        expect(runRes.exitCode).toBe(0);
    });

    // =========================================================================
    // 2. Full WASI I/O Suite executed directly under live wasmtime
    // =========================================================================

    it("handles println, stdout_write, and stderr_write with exact UTF-8 byte counts", async () => {
        const b = makeBuilder();
        const module = b.mod("stdio_wasi", [
            b.fn("main", [], b.T.String, ["io"], [
                b.letExpr("n1", b.call("stdout_write", [b.lit("hello ")]), b.T.Int),
                b.letExpr("n2", b.call("stderr_write", [b.lit("warn: café\n")]), b.T.Int),
                b.call("println", [
                    b.binop(
                        "+",
                        b.binop("+", b.lit("world n1="), b.call("intToString", [b.ident("n1")])),
                        b.binop("+", b.lit(" n2="), b.call("intToString", [b.ident("n2")])),
                    ),
                ]),
            ]),
        ]);

        await assertChecked(module);
        const compiled = compileToWasi(module);
        expect(compiled.ok).toBe(true);
        if (!compiled.ok) return;

        expect(compiled.wasiImports).toEqual(["fd_write"]);
        const res = runWasi(compiled.wasm);
        expect(res.exitCode).toBe(0);
        // "warn: café\n" is 12 UTF-8 bytes ('é' = 2 bytes)
        expect(res.stdout).toBe("hello world n1=6 n2=12\n");
        expect(res.stderr).toBe("warn: café\n");
    });

    it("reads multi-KB UTF-8 stdin via stdin_read_all (exercising 64 KiB chunk growth) and transforms to stdout", async () => {
        const b = makeBuilder();
        const module = b.mod("stdin_wasi", [
            b.fn("main", [], b.T.String, ["io"], [
                b.letExpr("input", b.call("stdin_read_all", []), b.T.String),
                b.letExpr("byteLen", b.call("string_byte_length", [b.ident("input")]), b.T.Int),
                b.letExpr("hash", b.call("sha256", [b.ident("input")]), b.T.String),
                b.call("stdout_write", [
                    b.binop(
                        "+",
                        b.binop("+", b.lit("bytes="), b.call("intToString", [b.ident("byteLen")])),
                        b.binop("+", b.lit(" sha256="), b.ident("hash")),
                    ),
                ]),
                b.call("println", [b.lit("")]),
            ]),
        ]);

        await assertChecked(module);
        const compiled = compileToWasi(module);
        expect(compiled.ok).toBe(true);
        if (!compiled.ok) return;

        expect(compiled.wasiImports).toEqual(["fd_read", "fd_write"]);

        // > 140 KB UTF-8 input to exercise geometric buffer doubling (64K -> 128K -> 256K)
        const payload = "Edict-WASI-UTF8-héllo-世界-0123456789\n".repeat(4000);
        const expectedBytes = Buffer.byteLength(payload, "utf8");
        expect(expectedBytes).toBeGreaterThan(140_000);
        const expectedHash = createHash("sha256").update(payload, "utf8").digest("hex");

        const res = runWasi(compiled.wasm, { stdin: payload });
        expect(res.exitCode).toBe(0);
        expect(res.stderr).toBe("");
        expect(res.stdout).toBe(`bytes=${expectedBytes} sha256=${expectedHash}\n`);
    });

    it("reads CLI flags and positional arguments via cli_args() -> Array<String>", async () => {
        const b = makeBuilder();
        const module = b.mod("cli_args_wasi", [
            b.fn("main", [], b.T.String, ["io", "reads"], [
                b.letExpr("argv", b.call("cli_args", []), b.T.Array(b.T.String)),
                b.letExpr("n", b.call("array_length", [b.ident("argv")]), b.T.Int),
                b.call("println", [b.binop("+", b.lit("count="), b.call("intToString", [b.ident("n")]))]),
                b.call("println", [b.call("array_get", [b.ident("argv"), b.lit(0)])]),
                b.call("println", [b.call("array_get", [b.ident("argv"), b.lit(1)])]),
                b.call("println", [b.call("array_get", [b.ident("argv"), b.lit(2)])]),
                b.call("println", [b.call("array_get", [b.ident("argv"), b.lit(3)])]),
            ]),
        ]);

        await assertChecked(module);
        const compiled = compileToWasi(module);
        expect(compiled.ok).toBe(true);
        if (!compiled.ok) return;

        expect(compiled.wasiImports).toEqual(["args_get", "args_sizes_get", "fd_write"]);

        const res = runWasi(compiled.wasm, {
            args: ["--mode", "fast", "-v", "hello world"],
        });
        expect(res.exitCode).toBe(0);
        expect(res.stderr).toBe("");
        expect(res.stdout).toBe("count=4\n--mode\nfast\n-v\nhello world\n");

        // Also verify zero-arg invocation returns empty Array<String>
        const bEmpty = makeBuilder();
        const modEmpty = bEmpty.mod("cli_args_empty_wasi", [
            bEmpty.fn("main", [], bEmpty.T.String, ["io", "reads"], [
                bEmpty.letExpr("argv", bEmpty.call("cli_args", []), bEmpty.T.Array(bEmpty.T.String)),
                bEmpty.call("println", [bEmpty.call("intToString", [bEmpty.call("array_length", [bEmpty.ident("argv")])])]),
            ]),
        ]);
        await assertChecked(modEmpty);
        const cEmpty = compileToWasi(modEmpty);
        expect(cEmpty.ok).toBe(true);
        if (!cEmpty.ok) return;
        const rEmpty = runWasi(cEmpty.wasm);
        expect(rEmpty.exitCode).toBe(0);
        expect(rEmpty.stdout).toBe("0\n");
    });

    it("generates randomInt, randomFloat, and randomUuid via WASI random_get", async () => {
        const b = makeBuilder();
        const module = b.mod("random_wasi", [
            b.fn("main", [], b.T.String, ["io", "reads"], [
                b.letExpr("ri", b.call("randomInt", [b.lit(10), b.lit(20)]), b.T.Int),
                b.letExpr("rf", b.call("randomFloat", []), b.T.Float),
                b.letExpr("u", b.call("randomUuid", []), b.T.String),
                b.call("println", [
                    b.binop(
                        "+",
                        b.binop("+", b.call("intToString", [b.ident("ri")]), b.lit("|")),
                        b.binop("+", b.call("floatToString", [b.ident("rf")]), b.binop("+", b.lit("|"), b.ident("u"))),
                    ),
                ]),
            ]),
        ]);

        await assertChecked(module);
        const compiled = compileToWasi(module);
        expect(compiled.ok).toBe(true);
        if (!compiled.ok) return;

        expect(compiled.wasiImports).toEqual(["fd_write", "random_get"]);
        const res = runWasi(compiled.wasm);
        expect(res.exitCode).toBe(0);
        const [riStr, rfStr, uuid] = res.stdout.trim().split("|");
        const ri = Number(riStr);
        const rf = Number(rfStr);
        expect(ri).toBeGreaterThanOrEqual(10);
        expect(ri).toBeLessThanOrEqual(20);
        expect(rf).toBeGreaterThanOrEqual(0);
        expect(rf).toBeLessThan(1);
        expect(uuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    });

    it("reads environment variables via env_get() -> Option<String> (Some and None)", async () => {
        const b = makeBuilder();
        const unwrapOpt = (name: string) =>
            b.matchExpr(b.call("env_get", [b.lit(name)]), [
                {
                    pattern: {
                        kind: "constructor",
                        name: "Some",
                        fields: [{ kind: "binding", name: "v" }],
                    },
                    body: [b.binop("+", b.lit("Some:"), b.ident("v"))],
                },
                {
                    pattern: { kind: "constructor", name: "None", fields: [] },
                    body: [b.lit("None")],
                },
            ]);

        const module = b.mod("env_get_wasi", [
            b.fn("main", [], b.T.String, ["io", "reads"], [
                b.call("println", [unwrapOpt("FOO")]),
                b.call("println", [unwrapOpt("EMPTY_VAR")]),
                b.call("println", [unwrapOpt("MISSING_KEY_999")]),
            ]),
        ]);

        await assertChecked(module);
        const compiled = compileToWasi(module);
        expect(compiled.ok).toBe(true);
        if (!compiled.ok) return;

        expect(compiled.wasiImports).toEqual(["environ_get", "environ_sizes_get", "fd_write"]);

        const res = runWasi(compiled.wasm, {
            env: { FOO: "bar", EMPTY_VAR: "" },
        });
        expect(res.exitCode).toBe(0);
        expect(res.stdout).toBe("Some:bar\nSome:\nNone\n");
    });

    it("reads realistic Unix epoch milliseconds via clock_now_ms() -> Int64", async () => {
        const b = makeBuilder();
        const module = b.mod("clock_wasi", [
            b.fn("main", [], b.T.String, ["io", "reads"], [
                b.letExpr("ts", b.call("clock_now_ms", []), b.T.Int64),
                b.call("println", [b.call("int64ToString", [b.ident("ts")])]),
            ]),
        ]);

        await assertChecked(module);
        const compiled = compileToWasi(module);
        expect(compiled.ok).toBe(true);
        if (!compiled.ok) return;

        expect(compiled.wasiImports).toEqual(["clock_time_get", "fd_write"]);

        const before = BigInt(Date.now()) - 5000n;
        const res = runWasi(compiled.wasm);
        const after = BigInt(Date.now()) + 5000n;

        expect(res.exitCode).toBe(0);
        const ts = BigInt(res.stdout.trim());
        expect(ts).toBeGreaterThan(1_700_000_000_000n);
        expect(ts).toBeGreaterThanOrEqual(before);
        expect(ts).toBeLessThanOrEqual(after);
    });

    it("writes and reads UTF-8 files via fs_write_file + fs_read_file and returns Err for missing files", async () => {
        const b = makeBuilder();
        const payload = "Line 1: hello WASI\nLine 2: café 🚀\n";
        const expectedBytes = Buffer.byteLength(payload, "utf8");

        const module = b.mod("fs_wasi", [
            b.fn("main", [], b.T.String, ["io", "reads", "writes"], [
                b.letExpr(
                    "wr",
                    b.call("fs_write_file", [b.lit("greeting.txt"), b.lit(payload)]),
                    b.T.Result(b.T.Int, b.T.String),
                ),
                b.letExpr(
                    "wrOut",
                    b.matchExpr(b.ident("wr"), [
                        {
                            pattern: { kind: "constructor", name: "Ok", fields: [{ kind: "binding", name: "n" }] },
                            body: [b.binop("+", b.lit("wrote:"), b.call("intToString", [b.ident("n")]))],
                        },
                        {
                            pattern: { kind: "constructor", name: "Err", fields: [{ kind: "binding", name: "e" }] },
                            body: [b.binop("+", b.lit("wr_err:"), b.ident("e"))],
                        },
                    ]),
                    b.T.String,
                ),
                b.call("println", [b.ident("wrOut")]),
                b.letExpr(
                    "rd",
                    b.call("fs_read_file", [b.lit("greeting.txt")]),
                    b.T.Result(b.T.String, b.T.String),
                ),
                b.letExpr(
                    "rdOut",
                    b.matchExpr(b.ident("rd"), [
                        {
                            pattern: { kind: "constructor", name: "Ok", fields: [{ kind: "binding", name: "s" }] },
                            body: [b.binop("+", b.lit("read:"), b.ident("s"))],
                        },
                        {
                            pattern: { kind: "constructor", name: "Err", fields: [{ kind: "binding", name: "e" }] },
                            body: [b.binop("+", b.lit("rd_err:"), b.ident("e"))],
                        },
                    ]),
                    b.T.String,
                ),
                b.call("stdout_write", [b.ident("rdOut")]),
                b.letExpr(
                    "missing",
                    b.call("fs_read_file", [b.lit("does-not-exist.txt")]),
                    b.T.Result(b.T.String, b.T.String),
                ),
                b.letExpr(
                    "missOut",
                    b.matchExpr(b.ident("missing"), [
                        {
                            pattern: { kind: "constructor", name: "Ok", fields: [{ kind: "binding", name: "s" }] },
                            body: [b.binop("+", b.lit("unexpected:"), b.ident("s"))],
                        },
                        {
                            pattern: { kind: "constructor", name: "Err", fields: [{ kind: "binding", name: "e" }] },
                            body: [b.binop("+", b.lit("missing_err:"), b.ident("e"))],
                        },
                    ]),
                    b.T.String,
                ),
                b.call("println", [b.ident("missOut")]),
            ]),
        ]);

        await assertChecked(module);
        const compiled = compileToWasi(module);
        expect(compiled.ok).toBe(true);
        if (!compiled.ok) return;

        const dir = mkdtempSync(join(tmpdir(), "edict-wasi-fs-"));
        try {
            const res = runWasi(compiled.wasm, { dirs: [dir] });
            expect(res.exitCode).toBe(0);
            expect(res.stderr).toBe("");
            expect(res.stdout).toBe(
                `wrote:${expectedBytes}\nread:${payload}missing_err:ENOENT\n`,
            );
            // Verify host filesystem matches byte-for-byte
            expect(readFileSync(join(dir, "greeting.txt"), "utf-8")).toBe(payload);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it("exits with exact status code via proc_exit(42) and non-zero main() -> Int", async () => {
        const b1 = makeBuilder();
        const modExit = b1.mod("proc_exit_wasi", [
            b1.fn("main", [], b1.T.Void, ["io"], [
                b1.call("println", [b1.lit("exiting")]),
                b1.call("proc_exit", [b1.lit(42)]),
            ]),
        ]);
        await assertChecked(modExit);
        const c1 = compileToWasi(modExit);
        expect(c1.ok).toBe(true);
        if (!c1.ok) return;

        const r1 = runWasi(c1.wasm);
        expect(r1.exitCode).toBe(42);
        expect(r1.stdout).toBe("exiting\n");

        // Also test main() -> Int returning 7
        const b2 = makeBuilder();
        const modRet = b2.mod("ret_exit_wasi", [
            b2.fn("main", [], b2.T.Int, ["pure"], [b2.lit(7)]),
        ]);
        await assertChecked(modRet);
        const c2 = compileToWasi(modRet);
        expect(c2.ok).toBe(true);
        if (!c2.ok) return;

        const r2 = runWasi(c2.wasm);
        expect(r2.exitCode).toBe(7);
    });

    it("rejects unsupported host-only builtins cleanly instead of emitting host imports", async () => {
        const b = makeBuilder();
        const module = b.mod("unsupported_http_wasi", [
            b.fn("main", [], b.T.Result(b.T.String, b.T.String), ["io"], [
                b.call("httpGet", [b.lit("https://example.com")]),
            ]),
        ]);
        await assertChecked(module);

        const res = compileToWasi(module);
        expect(res.ok).toBe(false);
        if (!res.ok) {
            expect(res.errors[0]?.error).toBe("wasm_validation_error");
        }
    });
});

// =============================================================================
// 3. Cranelift AOT Native Compilation (wasmtime compile -> .cwasm + launcher)
// =============================================================================

describe("Cranelift AOT native compilation via wasmtime compile", () => {
    it("compiles Edict compute + I/O to native .cwasm and executes via --allow-precompiled and launcher", async () => {
        const b = makeBuilder();
        const module = b.mod("aot_fib_sha256", [
            b.fn(
                "fib",
                [{ name: "n", type: b.T.Int }],
                b.T.Int,
                ["pure"],
                [
                    b.ifExpr(
                        b.binop("<=", b.ident("n"), b.lit(1)),
                        [b.ident("n")],
                        [
                            b.binop(
                                "+",
                                b.call("fib", [b.binop("-", b.ident("n"), b.lit(1))]),
                                b.call("fib", [b.binop("-", b.ident("n"), b.lit(2))]),
                            ),
                        ],
                    ),
                ],
            ),
            b.fn("main", [], b.T.String, ["io"], [
                b.letExpr("v", b.call("fib", [b.lit(32)]), b.T.Int),
                b.letExpr("h", b.call("sha256", [b.call("intToString", [b.ident("v")])]), b.T.String),
                b.call("println", [
                    b.binop(
                        "+",
                        b.binop("+", b.lit("fib32="), b.call("intToString", [b.ident("v")])),
                        b.binop("+", b.lit(" sha256="), b.ident("h")),
                    ),
                ]),
            ]),
        ]);

        await assertChecked(module);

        const outDir = mkdtempSync(join(tmpdir(), "edict-aot-test-"));
        try {
            const cwasmPath = join(outDir, "fib.cwasm");
            const launcherPath = join(outDir, "fib-native");

            const aot = compileToNativeAot(module, {
                optLevel: "2",
                outputPath: cwasmPath,
                executablePath: launcherPath,
            });
            expect(aot.ok).toBe(true);
            if (!aot.ok) return;

            expect(aot.cwasm.byteLength).toBeGreaterThan(0);
            expect(aot.wasm.byteLength).toBeGreaterThan(0);
            expect(aot.outputPath).toBe(cwasmPath);
            expect(aot.executablePath).toBe(launcherPath);
            expect(aot.wasmtimeVersion).toContain("wasmtime");

            // Compare WASI JIT vs Cranelift AOT execution
            const jitRun = runWasi(aot.wasm);
            const aotRun = runWasi(aot.cwasm, { precompiled: true });

            const expectedHash = createHash("sha256").update("2178309").digest("hex");
            const expectedOut = `fib32=2178309 sha256=${expectedHash}\n`;

            expect(jitRun.exitCode).toBe(0);
            expect(jitRun.stdout).toBe(expectedOut);
            expect(aotRun.exitCode).toBe(0);
            expect(aotRun.stdout).toBe(expectedOut);

            // Execute the emitted chmod +x native launcher directly
            const launcherOut = execFileSync(launcherPath, [], { encoding: "utf-8" });
            expect(launcherOut).toBe(expectedOut);

            // Log live timing numbers for benchmark visibility
            console.log(
                `[WASI/AOT Benchmark] ${aot.wasmtimeVersion}: ` +
                `aot_compile=${aot.compileDurationMs.toFixed(1)}ms, ` +
                `wasi_jit_run=${jitRun.durationMs.toFixed(1)}ms, ` +
                `cranelift_aot_run=${aotRun.durationMs.toFixed(1)}ms, ` +
                `wasm=${aot.wasm.byteLength}B, cwasm=${aot.cwasm.byteLength}B`,
            );
        } finally {
            rmSync(outDir, { recursive: true, force: true });
        }
    });

    it("returns a clean structured error when wasmtime binary is missing", async () => {
        const b = makeBuilder();
        const module = b.mod("missing_wasmtime", [
            b.fn("main", [], b.T.Void, ["pure"], []),
        ]);
        await assertChecked(module);

        const aot = compileToNativeAot(module, { wasmtimeBin: "nonexistent-wasmtime-bin-xyz" });
        expect(aot.ok).toBe(false);
        if (!aot.ok) {
            expect(aot.error).toBe("wasmtime_not_found");
        }
    });
});

// =============================================================================
// 4. Node Host Adapter Parity for New WASI I/O Builtins
// =============================================================================

describe("NodeHostAdapter parity for WASI I/O builtins", () => {
    it("executes all new WASI I/O builtins seamlessly in Node runDirect()", async () => {
        const b = makeBuilder();
        const module = b.mod("node_wasi_parity", [
            b.fn("main", [], b.T.Void, ["io", "reads", "writes", "fails"], [
                b.letExpr("wOut", b.call("stdout_write", [b.lit("out:")]), b.T.Int),
                b.letExpr("wErr", b.call("stderr_write", [b.lit("err-msg")]), b.T.Int),
                b.letExpr("inText", b.call("stdin_read_all", []), b.T.String),
                b.letExpr("args", b.call("cli_args", []), b.T.Array(b.T.String)),
                b.letExpr("arg0", b.call("array_get", [b.ident("args"), b.lit(0)]), b.T.String),
                b.letExpr(
                    "envHit",
                    b.matchExpr(b.call("env_get", [b.lit("APP_MODE")]), [
                        {
                            pattern: { kind: "constructor", name: "Some", fields: [{ kind: "binding", name: "v" }] },
                            body: [b.ident("v")],
                        },
                        {
                            pattern: { kind: "constructor", name: "None", fields: [] },
                            body: [b.lit("none")],
                        },
                    ]),
                    b.T.String,
                ),
                b.letExpr(
                    "envMiss",
                    b.matchExpr(b.call("env_get", [b.lit("NO_SUCH_VAR")]), [
                        {
                            pattern: { kind: "constructor", name: "Some", fields: [{ kind: "binding", name: "v" }] },
                            body: [b.ident("v")],
                        },
                        {
                            pattern: { kind: "constructor", name: "None", fields: [] },
                            body: [b.lit("none")],
                        },
                    ]),
                    b.T.String,
                ),
                b.letExpr("ts", b.call("clock_now_ms", []), b.T.Int64),
                b.letExpr(
                    "wr",
                    b.call("fs_write_file", [b.lit("node.txt"), b.lit("node-data")]),
                    b.T.Result(b.T.Int, b.T.String),
                ),
                b.letExpr("wrBytes", b.call("unwrapOk", [b.ident("wr")]), b.T.Int),
                b.letExpr(
                    "rd",
                    b.call("fs_read_file", [b.lit("node.txt")]),
                    b.T.Result(b.T.String, b.T.String),
                ),
                b.letExpr("rdText", b.call("unwrapOk", [b.ident("rd")]), b.T.String),
                b.call("println", [
                    b.binop(
                        "+",
                        b.binop(
                            "+",
                            b.binop("+", b.call("intToString", [b.ident("wOut")]), b.lit("|")),
                            b.binop("+", b.call("intToString", [b.ident("wErr")]), b.lit("|")),
                        ),
                        b.binop(
                            "+",
                            b.binop("+", b.ident("inText"), b.binop("+", b.lit("|"), b.ident("arg0"))),
                            b.binop(
                                "+",
                                b.binop("+", b.lit("|"), b.binop("+", b.ident("envHit"), b.binop("+", b.lit("|"), b.ident("envMiss")))),
                                b.binop(
                                    "+",
                                    b.binop("+", b.lit("|"), b.call("intToString", [b.ident("wrBytes")])),
                                    b.binop(
                                        "+",
                                        b.binop("+", b.lit("|"), b.ident("rdText")),
                                        b.binop(
                                            "+",
                                            b.lit("|ts_ok="),
                                            b.call("boolToString", [
                                                b.binop(">", b.ident("ts"), b.lit(1_700_000_000_000, b.T.Int64)),
                                            ]),
                                        ),
                                    ),
                                ),
                            ),
                        ),
                    ),
                ]),
                b.call("proc_exit", [b.lit(9)]),
            ]),
        ]);

        await assertChecked(module);
        const compiled = compile(module);
        expect(compiled.ok).toBe(true);
        if (!compiled.ok) return;

        const dir = mkdtempSync(join(tmpdir(), "edict-node-wasi-"));
        try {
            const adapter = new NodeHostAdapter({
                sandboxDir: dir,
                stdin: "piped-in",
                args: ["--node-flag"],
                env: { APP_MODE: "prod" },
            });
            const res = await runDirect(compiled.wasm, "main", {
                sandboxDir: dir,
                adapter,
            });
            expect(res.exitCode).toBe(9);
            expect(res.output).toBe("out:4|7|piped-in|--node-flag|prod|none|9|node-data|ts_ok=true\n");
            expect(adapter.stderrParts.join("")).toBe("err-msg");
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

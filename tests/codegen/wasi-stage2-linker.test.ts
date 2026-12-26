// =============================================================================
// Stage 2 + Static WASI WASM Linker Tests
// =============================================================================
// Exercises complex Stage 2 compiler features through both WASI Preview 1
// (`compileToWasi`) and WASI Preview 2 HTTP components (`compileToWasiHttpServer`,
// `compileToWasiHttpClient`), proving:
//   1. Zero Stage 0 TypeScript compiler imports remain in WASI target files.
//   2. Function table & element segment remapping works for closures and HOFs.
//   3. Bulk-memory (`0xFC` memory.copy/fill), `i64`/`f64` immediates, `br_table`
//      multi-variant match expressions, JSON DOM, maps, and static/dynamic regex
//      all validate under `wasm-tools validate` and execute live under `wasmtime`.
//   4. Adapter static strings, scratch buffers, and user heap allocations never
//      collide across heavy multi-string + runtime allocation workloads.

import { execFileSync } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it, expect } from "vitest";
import type {
    Definition,
    EdictModule,
    EnumDef,
    Expression,
    FunctionDef,
    Pattern,
    RecordDef,
} from "../../src/ast/nodes.js";
import type { TypeExpr } from "../../src/ast/types.js";
import {
    check,
    compileToWasi,
    packageWasiComponent,
    runWasi,
    compileToWasiHttpServer,
    compileToWasiHttpClient,
    runWasiHttpClient,
    startWasiHttpServer,
} from "../../src/index.js";
import { compileWithSelfHosted } from "../../src/codegen/self-hosted-compiler.js";
import * as binaryen from "../../src/codegen/wasm-encoder.js";
import { inspectUserWasm, linkWasiAdapter } from "../../src/codegen/wasi-wasm-linker.js";

function detectWasmtimeAndTools(): boolean {
    try {
        execFileSync("wasmtime", ["--version"], { stdio: "ignore" });
        execFileSync("wasm-tools", ["--version"], { stdio: "ignore" });
        return true;
    } catch {
        return false;
    }
}

const canRunWasmtime = detectWasmtimeAndTools();

// =============================================================================
// Compact AST Builder Helpers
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
        Named: (name: string): TypeExpr => ({ kind: "named", name }),
        Array: (element: TypeExpr): TypeExpr => ({ kind: "array", element }),
        Option: (inner: TypeExpr): TypeExpr => ({ kind: "option", inner }),
        Result: (ok: TypeExpr, err: TypeExpr): TypeExpr => ({ kind: "result", ok, err }),
        Fn: (params: TypeExpr[], returnType: TypeExpr, effects: FunctionDef["effects"] = ["pure"]): TypeExpr => ({
            kind: "fn_type",
            params,
            effects,
            returnType,
        }),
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

    const call = (fnExpr: string | Expression, args: Expression[]): Expression => ({
        kind: "call",
        id: id("call"),
        fn: typeof fnExpr === "string" ? ident(fnExpr) : fnExpr,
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

    const lambda = (
        params: Array<{ name: string; type: TypeExpr }>,
        body: Expression[],
    ): Expression => ({
        kind: "lambda",
        id: id("lam"),
        params: params.map(p => ({ kind: "param", id: id(`lp-${p.name}`), name: p.name, type: p.type })),
        body,
    });

    const arrayExpr = (elements: Expression[]): Expression => ({
        kind: "array",
        id: id("arr"),
        elements,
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

    const enumExpr = (enumName: string, variant: string, fields: Record<string, Expression> = {}): Expression => ({
        kind: "enum_constructor",
        id: id("econs"),
        enumName,
        variant,
        fields: Object.entries(fields).map(([name, value]) => ({
            kind: "field_init",
            name,
            value,
        })),
    });

    const enumDef = (
        name: string,
        variants: Array<{ name: string; fields?: Array<{ name: string; type: TypeExpr }> }>,
    ): EnumDef => ({
        kind: "enum",
        id: id(`enum-${name}`),
        name,
        variants: variants.map(v => ({
            kind: "variant",
            id: id(`var-${v.name}`),
            name: v.name,
            fields: (v.fields ?? []).map(f => ({
                kind: "field",
                id: id(`ef-${f.name}`),
                name: f.name,
                type: f.type,
            })),
        })),
    });

    const recordExpr = (name: string, fields: Record<string, Expression>): Expression => ({
        kind: "record_expr",
        id: id("rec"),
        name,
        fields: Object.entries(fields).map(([fieldName, value]) => ({
            kind: "field_init",
            name: fieldName,
            value,
        })),
    });

    const recordDef = (name: string, fields: Array<{ name: string; type: TypeExpr }>): RecordDef => ({
        kind: "record",
        id: id(`recdef-${name}`),
        name,
        fields: fields.map(f => ({
            kind: "field",
            id: id(`field-${f.name}`),
            name: f.name,
            type: f.type,
        })),
    });

    const fn = (
        name: string,
        params: Array<{ name: string; type: TypeExpr }>,
        returnType: TypeExpr,
        effects: FunctionDef["effects"],
        body: Expression[],
        exported = false,
    ): FunctionDef => ({
        kind: "fn",
        id: id(`fn-${name}`),
        name,
        ...(exported ? { export: true } : {}),
        params: params.map(p => ({ kind: "param", id: id(`param-${p.name}`), name: p.name, type: p.type })),
        effects,
        returnType,
        contracts: [],
        body,
    });

    const mod = (name: string, definitions: Definition[]): EdictModule => ({
        kind: "module",
        id: id(`mod-${name}`),
        name,
        imports: [],
        definitions,
    });

    return {
        T,
        lit,
        ident,
        call,
        binop,
        letExpr,
        ifExpr,
        lambda,
        arrayExpr,
        matchExpr,
        enumExpr,
        enumDef,
        recordExpr,
        recordDef,
        fn,
        mod,
    };
}

async function assertChecked(m: EdictModule): Promise<void> {
    const res = await check(m);
    if (!res.ok) {
        throw new Error(`check() failed: ${JSON.stringify(res.errors, null, 2)}`);
    }
}

// =============================================================================
// 1. Static Guard: Zero Stage 0 Compiler Imports in WASI Target Modules
// =============================================================================

describe("Zero Stage 0 TypeScript compiler dependencies in WASI modules", () => {
    const forbiddenImportPatterns = [
        /from\s+["']\.\.\/ir\//,
        /from\s+["']\.\/compile-ir-/,
        /from\s+["']\.\/codegen\.js["']/,
        /from\s+["']\.\/string-table\.js["']/,
        /from\s+["']\.\/collect-strings\.js["']/,
        /from\s+["']\.\/wasm-runtime-builtins\.js["']/,
        /from\s+["']\.\/wasm-regex-builtins\.js["']/,
        /from\s+["']\.\/wasm-array64-builtins\.js["']/,
        /from\s+["']\.\.\/builtins\/registry\.js["']/,
        /\bgenerateWasmBuiltins\b/,
    ];

    const filesToCheck = [
        "src/codegen/wasi-wasm-linker.ts",
        "src/codegen/wasi-target.ts",
        "src/codegen/wasi-http-component.ts",
    ];

    for (const relPath of filesToCheck) {
        it(`contains zero Stage 0 compiler imports in ${relPath}`, () => {
            const source = readFileSync(resolve(process.cwd(), relPath), "utf-8");
            for (const pattern of forbiddenImportPatterns) {
                expect(source, `${relPath} must not match ${pattern}`).not.toMatch(pattern);
            }
        });
    }
});

// =============================================================================
// 2. Complex Stage 2 Features Linked Through WASI Preview 1 (live wasmtime)
// =============================================================================

describe("Stage 2 + static WASI linker: complex features (WASI Preview 1)", () => {
    it.skipIf(!canRunWasmtime)(
        "links closures, HOFs (table/element remapping), memory.copy strings/arrays, i64/f64, JSON, maps, regex, and match br_table",
        async () => {
            const b = makeBuilder();

            const module = b.mod("stage2_complex_wasi_p1", [
                // 6-variant enum to exercise multi-arm match / br_table rewriting
                b.enumDef("OpCode", [
                    { name: "Zero" },
                    { name: "One" },
                    { name: "Two" },
                    { name: "Three" },
                    { name: "Four" },
                    { name: "Five", fields: [{ name: "bonus", type: b.T.Int }] },
                ]),
                b.fn(
                    "eval_op",
                    [{ name: "op", type: b.T.Named("OpCode") }],
                    b.T.Int,
                    ["pure"],
                    [
                        b.matchExpr(b.ident("op"), [
                            { pattern: { kind: "constructor", name: "Zero", fields: [] }, body: [b.lit(10)] },
                            { pattern: { kind: "constructor", name: "One", fields: [] }, body: [b.lit(20)] },
                            { pattern: { kind: "constructor", name: "Two", fields: [] }, body: [b.lit(30)] },
                            { pattern: { kind: "constructor", name: "Three", fields: [] }, body: [b.lit(40)] },
                            { pattern: { kind: "constructor", name: "Four", fields: [] }, body: [b.lit(50)] },
                            {
                                pattern: {
                                    kind: "constructor",
                                    name: "Five",
                                    fields: [{ kind: "binding", name: "bonus" }],
                                },
                                body: [b.binop("+", b.lit(60), b.ident("bonus"))],
                            },
                        ]),
                    ],
                ),
                // Higher-order function invoking a closure indirectly via funcref table
                b.fn(
                    "apply_twice",
                    [
                        { name: "f", type: b.T.Fn([b.T.Int], b.T.Int) },
                        { name: "x", type: b.T.Int },
                    ],
                    b.T.Int,
                    ["pure"],
                    [b.call(b.ident("f"), [b.call(b.ident("f"), [b.ident("x")])])],
                ),
                b.fn("main", [], b.T.String, ["io", "reads"], [
                    // 1. Closure capturing `scale` and `offset` + HOF indirect call + array_map/array_reduce
                    b.letExpr("scale", b.lit(3), b.T.Int),
                    b.letExpr("offset", b.lit(2), b.T.Int),
                    b.letExpr(
                        "affine",
                        b.lambda(
                            [{ name: "v", type: b.T.Int }],
                            [b.binop("+", b.binop("*", b.ident("v"), b.ident("scale")), b.ident("offset"))],
                        ),
                        b.T.Fn([b.T.Int], b.T.Int),
                    ),
                    // apply_twice(v => v*3+2, 4) = ((4*3+2)*3+2) = 14*3+2 = 44
                    b.letExpr("hofRes", b.call("apply_twice", [b.ident("affine"), b.lit(4)]), b.T.Int),

                    // 2. Array map + filter + reduce (table elements + memory.copy!)
                    b.letExpr(
                        "nums",
                        b.arrayExpr([b.lit(1), b.lit(2), b.lit(3), b.lit(4), b.lit(5)]),
                        b.T.Array(b.T.Int),
                    ),
                    b.letExpr(
                        "mapped",
                        b.call("array_map", [b.ident("nums"), b.ident("affine")]),
                        b.T.Array(b.T.Int),
                    ),
                    // mapped = [5, 8, 11, 14, 17]; sum = 55
                    b.letExpr(
                        "sum",
                        b.call("array_reduce", [
                            b.ident("mapped"),
                            b.lit(0),
                            b.lambda(
                                [
                                    { name: "acc", type: b.T.Int },
                                    { name: "x", type: b.T.Int },
                                ],
                                [b.binop("+", b.ident("acc"), b.ident("x"))],
                            ),
                        ]),
                        b.T.Int,
                    ),

                    // 3. i64 (signed 64-bit LEB) and f64 (8-byte IEEE754 immediate)
                    b.letExpr(
                        "big64",
                        b.binop(
                            "+",
                            b.lit(5_000_000_000, b.T.Int64),
                            b.lit(-1_234_567_890, b.T.Int64),
                        ),
                        b.T.Int64,
                    ),
                    b.letExpr(
                        "flt",
                        b.binop("+", b.binop("*", b.lit(3.5), b.lit(2.0)), b.lit(0.25)),
                        b.T.Float,
                    ),

                    // 4. Multi-arm match (br_table) on 6-variant enum
                    b.letExpr(
                        "opSum",
                        b.binop(
                            "+",
                            b.call("eval_op", [b.enumExpr("OpCode", "Three")]),
                            b.call("eval_op", [b.enumExpr("OpCode", "Five", { bonus: b.lit(7) })]),
                        ),
                        b.T.Int,
                    ),

                    // 5. String repeat (memory.copy) + Regex (static NFA precompiled by Stage 2)
                    b.letExpr("rep", b.call("string_repeat", [b.lit("ab"), b.lit(3)]), b.T.String),
                    b.letExpr(
                        "rxHit",
                        b.call("regexTest", [b.lit("^[a-z]+-[0-9]{3}$"), b.lit("edict-202")]),
                        b.T.Bool,
                    ),
                    b.letExpr(
                        "rxRep",
                        b.call("regexReplace", [b.lit("v12-r34"), b.lit("[0-9]+"), b.lit("X")]),
                        b.T.String,
                    ),

                    // 6. Map + JSON DOM
                    b.letExpr("m0", b.call("map_new", []), b.T.Int),
                    b.letExpr("m1", b.call("map_set", [b.ident("m0"), b.lit("k"), b.lit("val")]), b.T.Int),
                    b.letExpr("mVal", b.call("map_get", [b.ident("m1"), b.lit("k"), b.lit("miss")]), b.T.String),
                    b.letExpr("j0", b.call("json_obj_new", []), b.T.Int),
                    b.letExpr("j1", b.call("json_obj_set", [b.ident("j0"), b.lit("m"), b.call("json_from_str", [b.ident("mVal")])]), b.T.Int),
                    b.letExpr("jStr", b.call("json_to_string", [b.ident("j1")]), b.T.String),

                    // 7. Mix multiple WASI imports (env_get + cli_args + fd_write) to shift func indices!
                    b.letExpr("envMode", b.call("unwrapOr", [b.call("env_get", [b.lit("TEST_TAG")]), b.lit("none")]), b.T.String),
                    b.letExpr("argv", b.call("cli_args", []), b.T.Array(b.T.String)),
                    b.letExpr("argc", b.call("array_length", [b.ident("argv")]), b.T.Int),

                    b.call("println", [
                        b.binop(
                            "+",
                            b.binop(
                                "+",
                                b.binop("+", b.lit("hof="), b.call("intToString", [b.ident("hofRes")])),
                                b.binop("+", b.lit(" sum="), b.call("intToString", [b.ident("sum")])),
                            ),
                            b.binop(
                                "+",
                                b.binop(
                                    "+",
                                    b.binop("+", b.lit(" i64="), b.call("int64ToString", [b.ident("big64")])),
                                    b.binop("+", b.lit(" f64="), b.call("floatToString", [b.ident("flt")])),
                                ),
                                b.binop(
                                    "+",
                                    b.binop(
                                        "+",
                                        b.binop("+", b.lit(" op="), b.call("intToString", [b.ident("opSum")])),
                                        b.binop("+", b.lit(" rep="), b.ident("rep")),
                                    ),
                                    b.binop(
                                        "+",
                                        b.binop(
                                            "+",
                                            b.binop("+", b.lit(" rx="), b.ifExpr(b.ident("rxHit"), [b.lit("true")], [b.lit("false")])),
                                            b.binop("+", b.lit(":"), b.ident("rxRep")),
                                        ),
                                        b.binop(
                                            "+",
                                            b.binop("+", b.lit(" json="), b.ident("jStr")),
                                            b.binop(
                                                "+",
                                                b.binop("+", b.lit(" env="), b.ident("envMode")),
                                                b.binop("+", b.lit(" argc="), b.call("intToString", [b.ident("argc")])),
                                            ),
                                        ),
                                    ),
                                ),
                            ),
                        ),
                    ]),
                ]),
            ]);

            await assertChecked(module);

            const compiled = compileToWasi(module, { emitWat: true });
            expect(compiled.ok).toBe(true);
            if (!compiled.ok) return;

            expect(compiled.wat).toContain("(export \"_start\"");
            expect(compiled.wasiImports).toEqual([
                "args_get",
                "args_sizes_get",
                "environ_get",
                "environ_sizes_get",
                "fd_write",
            ]);

            // Validate binary with wasm-tools validate
            const pkg = packageWasiComponent(compiled.wasm);
            expect(pkg.ok).toBe(true);

            // Execute live under wasmtime
            const res = runWasi(compiled.wasm, {
                env: { TEST_TAG: "stage2" },
                args: ["one", "two"],
            });
            expect(res.error).toBeUndefined();
            expect(res.stderr).toBe("");
            expect(res.exitCode).toBe(0);
            expect(res.stdout).toBe(
                'hof=44 sum=55 i64=3765432110 f64=7.25 op=107 rep=ababab rx=true:vX-rX json={"m":"val"} env=stage2 argc=2\n',
            );
        },
        30_000,
    );

    it.skipIf(!canRunWasmtime)(
        "keeps user static data, adapter errno strings, scratch buffer, and heap allocations strictly disjoint",
        async () => {
            const b = makeBuilder();
            // Create 40 distinct static strings in user module + fs_read_file (adds adapter static errno strings + scratch!)
            const concatParts: Expression[] = [];
            for (let i = 0; i < 40; i++) {
                concatParts.push(b.lit(`seg${i}_data_payload_#`));
            }
            let acc = concatParts[0]!;
            for (let i = 1; i < concatParts.length; i++) {
                acc = b.binop("+", acc, concatParts[i]!);
            }

            const module = b.mod("disjoint_memory_wasi", [
                b.fn("main", [], b.T.String, ["io", "reads", "fails"], [
                    b.letExpr("joined", acc, b.T.String),
                    b.letExpr(
                        "missing",
                        b.call("fs_read_file", [b.lit("definitely-missing.txt")]),
                        b.T.Result(b.T.String, b.T.String),
                    ),
                    b.letExpr("errStr", b.call("unwrapErr", [b.ident("missing")]), b.T.String),
                    b.call("println", [
                        b.binop(
                            "+",
                            b.call("intToString", [b.call("string_length", [b.ident("joined")])]),
                            b.binop("+", b.lit(":"), b.ident("errStr")),
                        ),
                    ]),
                ]),
            ]);

            await assertChecked(module);
            const compiled = compileToWasi(module, { preserveExports: false });
            expect(compiled.ok).toBe(true);
            if (!compiled.ok) return;

            // Verify preserveExports: false exports ONLY memory and _start
            const wm = new WebAssembly.Module(compiled.wasm as unknown as Uint8Array<ArrayBuffer>);
            expect(WebAssembly.Module.exports(wm).map(e => e.name).sort()).toEqual(["_start", "memory"]);

            const pkg = packageWasiComponent(compiled.wasm);
            expect(pkg.ok).toBe(true);

            const dir = mkdtempSync(join(tmpdir(), "edict-disjoint-"));
            try {
                const res = runWasi(compiled.wasm, { dirs: [dir] });
                expect(res.exitCode).toBe(0);
                // 10 segments of length 19 ("seg0_data_payload_#") + 30 segments of length 20 ("seg10_data_payload_#") = 190 + 600 = 790
                expect(res.stdout).toBe("790:ENOENT\n");
            } finally {
                rmSync(dir, { recursive: true, force: true });
            }
        },
        20_000,
    );
});

// =============================================================================
// 3. Complex Stage 2 Features Linked Through WASI Preview 2 HTTP (live wasmtime)
// =============================================================================

describe("Stage 2 + static WASI linker: complex features (WASI Preview 2 HTTP)", () => {
    it.skipIf(!canRunWasmtime)(
        "serves closures/HOFs, regex, JSON, and custom match br_table live via wasmtime serve",
        async () => {
            const b = makeBuilder();
            const Resp = b.T.Named("HttpResponse");
            const makeResp = (status: number, contentType: string, body: Expression) =>
                b.recordExpr("HttpResponse", {
                    status: b.lit(status),
                    contentType: b.lit(contentType),
                    body,
                });

            const module = b.mod("stage2_complex_http_server", [
                b.recordDef("HttpResponse", [
                    { name: "status", type: b.T.Int },
                    { name: "contentType", type: b.T.String },
                    { name: "body", type: b.T.String },
                ]),
                b.fn(
                    "transform_all",
                    [
                        { name: "arr", type: b.T.Array(b.T.Int) },
                        { name: "factor", type: b.T.Int },
                    ],
                    b.T.Int,
                    ["pure"],
                    [
                        b.letExpr(
                            "scaled",
                            b.call("array_map", [
                                b.ident("arr"),
                                b.lambda(
                                    [{ name: "x", type: b.T.Int }],
                                    [b.binop("*", b.ident("x"), b.ident("factor"))],
                                ),
                            ]),
                            b.T.Array(b.T.Int),
                        ),
                        b.call("array_reduce", [
                            b.ident("scaled"),
                            b.lit(0),
                            b.lambda(
                                [
                                    { name: "a", type: b.T.Int },
                                    { name: "x", type: b.T.Int },
                                ],
                                [b.binop("+", b.ident("a"), b.ident("x"))],
                            ),
                        ]),
                    ],
                ),
                b.fn(
                    "handle_request",
                    [
                        { name: "method", type: b.T.String },
                        { name: "path", type: b.T.String },
                        { name: "body", type: b.T.String },
                    ],
                    Resp,
                    ["pure"],
                    [
                        b.ifExpr(
                            b.call("regexTest", [b.lit("^/sum/[0-9]+$"), b.ident("path")]),
                            [
                                b.letExpr(
                                    "factorStr",
                                    b.call("substring", [
                                        b.ident("path"),
                                        b.lit(5),
                                        b.call("string_length", [b.ident("path")]),
                                    ]),
                                    b.T.String,
                                ),
                                b.letExpr(
                                    "factor",
                                    b.call("unwrapOr", [b.call("stringToInt", [b.ident("factorStr")]), b.lit(1)]),
                                    b.T.Int,
                                ),
                                b.letExpr(
                                    "total",
                                    b.call("transform_all", [
                                        b.arrayExpr([b.lit(1), b.lit(2), b.lit(3), b.lit(4)]),
                                        b.ident("factor"),
                                    ]),
                                    b.T.Int,
                                ),
                                b.letExpr("j0", b.call("json_obj_new", []), b.T.Int),
                                b.letExpr("j1", b.call("json_obj_set", [b.ident("j0"), b.lit("total"), b.call("json_from_int", [b.ident("total")])]), b.T.Int),
                                b.letExpr("j2", b.call("json_obj_set", [b.ident("j1"), b.lit("method"), b.call("json_from_str", [b.ident("method")])]), b.T.Int),
                                makeResp(200, "application/json", b.call("json_to_string", [b.ident("j2")])),
                            ],
                            [
                                makeResp(
                                    200,
                                    "text/plain; charset=utf-8",
                                    b.call("string_repeat", [b.ident("body"), b.lit(2)]),
                                ),
                            ],
                        ),
                    ],
                ),
            ]);

            await assertChecked(module);
            const built = compileToWasiHttpServer(module, { emitWat: true });
            expect(built.ok).toBe(true);
            if (!built.ok) return;

            expect(built.wat).toContain("wasi:http/incoming-handler@0.2.0#handle");
            expect(built.wat).toContain("cabi_realloc");

            const srv = await startWasiHttpServer(built.component);
            try {
                // Closure + array_map + array_reduce + regexTest + JSON DOM
                const r1 = await fetch(`${srv.url}/sum/5`);
                expect(r1.status).toBe(200);
                expect(r1.headers.get("content-type")).toBe("application/json");
                expect(await r1.text()).toBe('{"total":50,"method":"GET"}');

                // string_repeat + POST body
                const r2 = await fetch(`${srv.url}/repeat`, { method: "POST", body: "hi!" });
                expect(r2.status).toBe(200);
                expect(await r2.text()).toBe("hi!hi!");
            } finally {
                await srv.stop();
            }
        },
        25_000,
    );

    it.skipIf(!canRunWasmtime)(
        "runs WASI P2 HTTP client combining httpGet, closures/HOFs, JSON parsing, env_get, and cli_args",
        async () => {
            const upstream = await new Promise<{ url: string; close: () => Promise<void> }>((resSrv, rejSrv) => {
                const srv = createServer((_req: IncomingMessage, res: ServerResponse) => {
                    res.writeHead(200, { "content-type": "application/json" });
                    res.end('{"score":21}');
                });
                srv.once("error", rejSrv);
                srv.listen(0, "127.0.0.1", () => {
                    const addr = srv.address();
                    if (!addr || typeof addr === "string") {
                        rejSrv(new Error("bind failed"));
                        return;
                    }
                    resSrv({
                        url: `http://127.0.0.1:${addr.port}`,
                        close: () => new Promise<void>(r => srv.close(() => r())),
                    });
                });
            });

            try {
                const b = makeBuilder();
                const module = b.mod("stage2_complex_http_client", [
                    b.fn("main", [], b.T.String, ["io", "reads", "fails"], [
                        b.letExpr("resp", b.call("unwrapOk", [b.call("httpGet", [b.lit(`${upstream.url}/data`)])]), b.T.String),
                        b.letExpr("doc", b.call("unwrapOk", [b.call("json_parse", [b.ident("resp")])]), b.T.Int),
                        b.letExpr("score", b.call("json_int", [b.call("json_field", [b.ident("doc"), b.lit("score")])]), b.T.Int),
                        b.letExpr("mult", b.lit(2), b.T.Int),
                        b.letExpr(
                            "doubled",
                            b.call(
                                b.lambda([{ name: "x", type: b.T.Int }], [b.binop("*", b.ident("x"), b.ident("mult"))]),
                                [b.ident("score")],
                            ),
                            b.T.Int,
                        ),
                        b.letExpr("tag", b.call("unwrapOr", [b.call("env_get", [b.lit("CLIENT_TAG")]), b.lit("none")]), b.T.String),
                        b.letExpr("argv", b.call("cli_args", []), b.T.Array(b.T.String)),
                        b.letExpr("arg0", b.call("array_get", [b.ident("argv"), b.lit(0)]), b.T.String),
                        b.call("println", [
                            b.binop(
                                "+",
                                b.call("intToString", [b.ident("doubled")]),
                                b.binop("+", b.lit("|"), b.binop("+", b.ident("tag"), b.binop("+", b.lit("|"), b.ident("arg0")))),
                            ),
                        ]),
                    ]),
                ]);

                await assertChecked(module);
                const built = compileToWasiHttpClient(module);
                expect(built.ok).toBe(true);
                if (!built.ok) return;

                const run = await runWasiHttpClient(built.component, {
                    env: { CLIENT_TAG: "p2-ok" },
                    args: ["arg-alpha"],
                });
                expect(run.error).toBeUndefined();
                expect(run.stderr).toBe("");
                expect(run.exitCode).toBe(0);
                expect(run.stdout).toBe("42|p2-ok|arg-alpha\n");
            } finally {
                await upstream.close();
            }
        },
        25_000,
    );
});

// =============================================================================
// 4. Direct Unit Tests for `wasi-wasm-linker.ts` Error & Inspection Guards
// =============================================================================

describe("wasi-wasm-linker unit guarantees", () => {
    it("inspects Stage 2 user WASM imports, exports, and heap globals accurately", async () => {
        const b = makeBuilder();
        const module = b.mod("inspect_target", [
            b.fn("main", [], b.T.String, ["io"], [b.call("println", [b.lit("hello inspect")])]),
        ]);
        await assertChecked(module);

        const s2 = compileWithSelfHosted(module);
        expect(s2?.ok).toBe(true);
        if (!s2 || !s2.ok) return;

        const info = inspectUserWasm(s2.wasm);
        expect(info.hostImports).toEqual(["println"]);
        expect(info.otherImports).toEqual([]);
        expect(info.exportFuncs.has("__alloc")).toBe(true);
        expect(info.exportFuncs.has("__get_heap_ptr")).toBe(true);
        expect(info.exportFuncs.has("__set_heap_ptr")).toBe(true);
        expect(info.exportFuncs.has("main")).toBe(true);
        expect(info.adapterStaticBase).toBeGreaterThanOrEqual(8);
        expect(info.adapterStaticBase % 8).toBe(0);
    });

    it("throws clear diagnostics on missing adapter implementation or signature mismatch", async () => {
        const b = makeBuilder();
        const module = b.mod("link_err_target", [
            b.fn("main", [], b.T.String, ["io"], [b.call("println", [b.lit("x")])]),
        ]);
        await assertChecked(module);

        const s2 = compileWithSelfHosted(module);
        expect(s2?.ok).toBe(true);
        if (!s2 || !s2.ok) return;

        const info = inspectUserWasm(s2.wasm);

        // Missing `println` export in adapter
        const emptyAdapter = new binaryen.Module();
        emptyAdapter.setMemory(1, 1, "", []);
        emptyAdapter.addFunction("_start", binaryen.none, binaryen.none, [], emptyAdapter.nop());
        emptyAdapter.addFunctionExport("_start", "_start");
        expect(() =>
            linkWasiAdapter(s2.wasm, emptyAdapter.emitBinary(), {
                newHeapStart: info.adapterStaticBase + 64,
                adapterExportsToPublish: ["_start"],
            }),
        ).toThrow(/host\.println/);

        // Signature mismatch on `println` (exports () -> () instead of (i32) -> i32)
        const badSigAdapter = new binaryen.Module();
        badSigAdapter.setMemory(1, 1, "", []);
        badSigAdapter.addFunction("println", binaryen.none, binaryen.none, [], badSigAdapter.nop());
        badSigAdapter.addFunctionExport("println", "println");
        badSigAdapter.addFunction("_start", binaryen.none, binaryen.none, [], badSigAdapter.nop());
        badSigAdapter.addFunctionExport("_start", "_start");
        expect(() =>
            linkWasiAdapter(s2.wasm, badSigAdapter.emitBinary(), {
                newHeapStart: info.adapterStaticBase + 64,
                adapterExportsToPublish: ["_start"],
            }),
        ).toThrow(/signature mismatch.*host\.println/i);
    });
});

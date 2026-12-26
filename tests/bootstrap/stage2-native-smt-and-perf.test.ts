// =============================================================================
// Stage 2 Native Tier-1 Symbolic Contract Verification & Checker Perf Tests
// =============================================================================
// Proves that dist/edict-wasi.cwasm (zero Node, zero TS, zero Z3) natively:
//   1. Verifies & compiles linear/interval/difference-bound contracted modules
//      WITHOUT --checked (abs, clamp, safe_div, bounds-safe array_get,
//      string_byte_at, bytes_byte_at, UTF-8 length axioms, arithmetic, let SSA).
//   2. Catches invalid symbolic contracts & callsites (contract_failure /
//      precondition_not_met, exit 1) with verified counterexamples.
//   3. Fails closed with contract_verification_unsupported (exit 1) on
//      nonlinear, quantified, Float, unguarded, or multi-module contracts.
//   4. Eliminates exponential double-traversal in v3_tc_expr on nested
//      polymorphic array calls.

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type {
    BinaryOperator,
    Contract,
    EdictModule,
    Expression,
    FunctionDef,
    Param,
    UnaryOperator,
} from "../../src/ast/nodes.js";
import type { TypeExpr } from "../../src/ast/types.js";
import { runDirect } from "../../src/codegen/runner.js";
import {
    buildWasiCompilerArtifacts,
    type BuildWasiCompilerResult,
} from "../../scripts/build-wasi-compiler.js";

const TInt: TypeExpr = { kind: "basic", name: "Int" };
const TFloat: TypeExpr = { kind: "basic", name: "Float" };
const TBool: TypeExpr = { kind: "basic", name: "Bool" };
const TStr: TypeExpr = { kind: "basic", name: "String" };
const TBytes: TypeExpr = { kind: "basic", name: "Bytes" };
const TArrInt: TypeExpr = { kind: "array", element: TInt };

function mk(prefix: string) {
    let seq = 0;
    const uid = (tag = "n") => `${prefix}_${tag}_${++seq}`;
    const lit = (value: number | string | boolean, type?: TypeExpr): Expression =>
        type ? { kind: "literal", id: uid("lit"), value, type } : { kind: "literal", id: uid("lit"), value };
    const id = (name: string): Expression => ({ kind: "ident", id: uid("id"), name });
    const bin = (op: BinaryOperator, left: Expression, right: Expression): Expression => ({
        kind: "binop",
        id: uid("bin"),
        op,
        left,
        right,
    });
    const un = (op: UnaryOperator, operand: Expression): Expression => ({
        kind: "unop",
        id: uid("un"),
        op,
        operand,
    });
    const call = (fnName: string, ...args: Expression[]): Expression => ({
        kind: "call",
        id: uid("call"),
        fn: id(fnName),
        args,
    });
    const let_ = (name: string, type: TypeExpr, value: Expression): Expression => ({
        kind: "let",
        id: uid("let"),
        name,
        type,
        value,
    });
    const if_ = (condition: Expression, thenBody: Expression[], elseBody: Expression[]): Expression => ({
        kind: "if",
        id: uid("if"),
        condition,
        then: thenBody,
        else: elseBody,
    });
    const arr = (...elements: Expression[]): Expression => ({
        kind: "array",
        id: uid("arr"),
        elements,
    });
    const pre = (condition: Expression): Contract => ({ kind: "pre", id: uid("pre"), condition });
    const post = (condition: Expression): Contract => ({ kind: "post", id: uid("post"), condition });
    const fn = (
        name: string,
        params: [string, TypeExpr][],
        returnType: TypeExpr,
        body: Expression[],
        contracts: Contract[] = [],
        exportFn = false,
    ): FunctionDef => ({
        kind: "fn",
        id: uid(`fn_${name}`),
        name,
        params: params.map(([p, type]): Param => ({ kind: "param", id: uid("p"), name: p, type })),
        effects: ["pure"],
        returnType,
        contracts,
        body,
        ...(exportFn ? { export: true } : {}),
    });
    const mod = (name: string, definitions: FunctionDef[]): EdictModule => ({
        kind: "module",
        id: uid("mod"),
        name,
        imports: [],
        definitions,
    });
    return { lit, id, bin, un, call, let_, if_, arr, pre, post, fn, mod };
}

function hasCommand(cmd: string): boolean {
    const r = spawnSync(cmd, ["--version"], { stdio: "ignore" });
    return r.status === 0;
}

describe("Stage 2 Native Tier-1 Symbolic Contract Verifier & Checker Perf (Zero-TS WASI AOT)", () => {
    const canRunWasmtime = hasCommand("wasmtime") && hasCommand("wasm-tools");
    let tempDir = "";
    let cwasmPath = "";
    let artifacts: BuildWasiCompilerResult | null = null;

    beforeAll(() => {
        if (!canRunWasmtime) return;
        const prebuilt = resolve("dist/edict-wasi.cwasm");
        if (existsSync(prebuilt)) {
            cwasmPath = prebuilt;
        } else {
            tempDir = mkdtempSync(join(tmpdir(), "edict-m2b-smt-"));
            artifacts = buildWasiCompilerArtifacts({
                compilerWasmPath: resolve("dist/compiler.wasm"),
                wasmOutPath: join(tempDir, "edict-wasi.wasm"),
                cwasmOutPath: join(tempDir, "edict-wasi.cwasm"),
            });
            cwasmPath = artifacts.cwasmPath;
        }
    });

    afterAll(() => {
        if (tempDir) {
            rmSync(tempDir, { recursive: true, force: true });
        }
    });

    function compileUncheckedWasiAot(ast: EdictModule | EdictModule[]) {
        return spawnSync(
            "wasmtime",
            ["run", "--allow-precompiled", cwasmPath, "--raw-wasm"],
            {
                input: JSON.stringify(ast),
                maxBuffer: 16 * 1024 * 1024,
            },
        );
    }

    it.skipIf(!canRunWasmtime)("verifies & compiles abs, clamp (with nested let-if), safe_div, and let-shadowing natively WITHOUT --checked", async () => {
        const h = mk("valid_arith");
        const m = h.mod("valid_arith_mod", [
            h.fn(
                "abs_val",
                [["x", TInt]],
                TInt,
                [h.if_(h.bin("<", h.id("x"), h.lit(0)), [h.un("-", h.id("x"))], [h.id("x")])],
                [h.post(h.bin(">=", h.id("result"), h.lit(0)))],
                true,
            ),
            h.fn(
                "clamp_val",
                [["x", TInt], ["lo", TInt], ["hi", TInt]],
                TInt,
                [
                    h.let_(
                        "clamped",
                        TInt,
                        h.if_(
                            h.bin("<", h.id("x"), h.id("lo")),
                            [h.id("lo")],
                            [h.if_(h.bin(">", h.id("x"), h.id("hi")), [h.id("hi")], [h.id("x")])],
                        ),
                    ),
                    h.id("clamped"),
                ],
                [
                    h.pre(h.bin("<=", h.id("lo"), h.id("hi"))),
                    h.post(h.bin("and", h.bin(">=", h.id("result"), h.id("lo")), h.bin("<=", h.id("result"), h.id("hi")))),
                ],
                true,
            ),
            h.fn(
                "safe_div",
                [["a", TInt], ["b", TInt]],
                TInt,
                [h.bin("/", h.id("a"), h.id("b"))],
                [
                    h.pre(h.bin("!=", h.id("b"), h.lit(0))),
                    h.post(
                        h.bin(
                            "implies",
                            h.bin("and", h.bin(">=", h.id("a"), h.lit(0)), h.bin(">", h.id("b"), h.lit(0))),
                            h.bin(">=", h.id("result"), h.lit(0)),
                        ),
                    ),
                ],
                true,
            ),
            h.fn(
                "guarded_div",
                [["a", TInt], ["b", TInt]],
                TInt,
                [
                    h.if_(
                        h.bin("==", h.id("b"), h.lit(0)),
                        [h.lit(0)],
                        [h.call("safe_div", h.id("a"), h.id("b"))],
                    ),
                ],
                [],
                true,
            ),
            h.fn(
                "inc_shadow",
                [["x", TInt]],
                TInt,
                [
                    h.let_("x", TInt, h.bin("+", h.id("x"), h.lit(1))),
                    h.id("x"),
                ],
                [
                    h.pre(h.bin(">=", h.id("x"), h.lit(0))),
                    h.post(h.bin(">", h.id("result"), h.id("x"))),
                ],
                true,
            ),
            h.fn(
                "mod_bucket",
                [["x", TInt]],
                TInt,
                [h.bin("%", h.id("x"), h.lit(4))],
                [
                    h.pre(h.bin(">=", h.id("x"), h.lit(0))),
                    h.post(h.bin("and", h.bin(">=", h.id("result"), h.lit(0)), h.bin("<", h.id("result"), h.lit(4)))),
                ],
                true,
            ),
            h.fn("main", [], TInt, [
                h.bin(
                    "+",
                    h.bin("+", h.call("abs_val", h.lit(-42)), h.call("clamp_val", h.lit(25), h.lit(0), h.lit(10))),
                    h.bin("+", h.call("guarded_div", h.lit(40), h.lit(5)), h.bin("+", h.call("inc_shadow", h.lit(3)), h.call("mod_bucket", h.lit(11)))),
                ),
            ]),
        ]);

        const r = compileUncheckedWasiAot(m);
        expect(r.status, r.stderr.toString("utf-8")).toBe(0);
        const wasm = new Uint8Array(r.stdout);
        const exec = await runDirect(wasm, "main");
        expect(exec.exitCode).toBe(0);
        // 42 + 10 + 8 + 4 + 3 = 67
        expect(exec.returnValue).toBe(67);
    });

    it.skipIf(!canRunWasmtime)("verifies & compiles bounds-safe array_get, string_byte_at, bytes_byte_at, and UTF-8 length axioms WITHOUT --checked", async () => {
        const h = mk("valid_bounds");
        const m = h.mod("valid_bounds_mod", [
            h.fn(
                "safe_arr_get",
                [["a", TArrInt], ["i", TInt]],
                TInt,
                [h.call("array_get", h.id("a"), h.id("i"))],
                [
                    h.pre(h.bin("and", h.bin(">=", h.id("i"), h.lit(0)), h.bin("<", h.id("i"), h.call("array_length", h.id("a"))))),
                ],
            ),
            h.fn(
                "guarded_arr_get",
                [["a", TArrInt], ["i", TInt]],
                TInt,
                [
                    h.let_("n", TInt, h.call("array_length", h.id("a"))),
                    h.if_(
                        h.bin("and", h.bin(">=", h.id("i"), h.lit(0)), h.bin("<", h.id("i"), h.id("n"))),
                        [h.call("safe_arr_get", h.id("a"), h.id("i"))],
                        [h.lit(-1)],
                    ),
                ],
            ),
            h.fn(
                "safe_str_byte",
                [["s", TStr], ["i", TInt]],
                TInt,
                [h.call("string_byte_at", h.id("s"), h.id("i"))],
                [
                    h.pre(h.bin("and", h.bin(">=", h.id("i"), h.lit(0)), h.bin("<", h.id("i"), h.call("string_byte_length", h.id("s"))))),
                    h.post(h.bin("and", h.bin(">=", h.id("result"), h.lit(0)), h.bin("<=", h.id("result"), h.lit(255)))),
                ],
            ),
            h.fn(
                "guarded_str_char_idx",
                [["s", TStr], ["i", TInt]],
                TInt,
                [
                    // Proves i < string_length(s) ==> i < string_byte_length(s) via implicit UTF-8 axiom!
                    h.if_(
                        h.bin("and", h.bin(">=", h.id("i"), h.lit(0)), h.bin("<", h.id("i"), h.call("string_length", h.id("s")))),
                        [h.call("safe_str_byte", h.id("s"), h.id("i"))],
                        [h.lit(0)],
                    ),
                ],
                [
                    h.post(h.bin("<=", h.call("string_byte_length", h.id("s")), h.bin("*", h.lit(4), h.call("string_length", h.id("s"))))),
                ],
            ),
            h.fn(
                "safe_bytes_at",
                [["b", TBytes], ["i", TInt]],
                TInt,
                [h.call("bytes_byte_at", h.id("b"), h.id("i"))],
                [
                    h.pre(h.bin("and", h.bin(">=", h.id("i"), h.lit(0)), h.bin("<", h.id("i"), h.call("bytes_length", h.id("b"))))),
                    h.post(h.bin("and", h.bin(">=", h.id("result"), h.lit(0)), h.bin("<=", h.id("result"), h.lit(255)))),
                ],
            ),
            h.fn("main", [], TInt, [
                h.let_("xs", TArrInt, h.arr(h.lit(10), h.lit(20), h.lit(30))),
                h.let_("v1", TInt, h.call("safe_arr_get", h.id("xs"), h.lit(2))),
                h.let_("v2", TInt, h.call("guarded_arr_get", h.id("xs"), h.lit(1))),
                h.let_("v3", TInt, h.call("safe_str_byte", h.lit("ABC"), h.lit(0))),
                h.let_("v4", TInt, h.call("guarded_str_char_idx", h.lit("AB"), h.lit(1))),
                h.bin("+", h.bin("+", h.id("v1"), h.id("v2")), h.bin("+", h.id("v3"), h.id("v4"))),
            ]),
        ]);

        const r = compileUncheckedWasiAot(m);
        expect(r.status, r.stderr.toString("utf-8")).toBe(0);
        const wasm = new Uint8Array(r.stdout);
        const exec = await runDirect(wasm, "main");
        expect(exec.exitCode).toBe(0);
        // 30 + 20 + 65 ('A') + 66 ('B') = 181
        expect(exec.returnValue).toBe(181);
    });

    it.skipIf(!canRunWasmtime)("catches invalid symbolic postconditions & callsites natively with contract_failure / precondition_not_met (exit 1)", () => {
        // 1. Buggy clamp (missing upper bound check) -> contract_failure with verified counterexample
        const h1 = mk("bad_clamp");
        const badClamp = h1.mod("bad_clamp_mod", [
            h1.fn(
                "bad_clamp",
                [["x", TInt], ["lo", TInt], ["hi", TInt]],
                TInt,
                [h1.if_(h1.bin("<", h1.id("x"), h1.id("lo")), [h1.id("lo")], [h1.id("x")])],
                [
                    h1.pre(h1.bin("<=", h1.id("lo"), h1.id("hi"))),
                    h1.post(h1.bin("and", h1.bin(">=", h1.id("result"), h1.id("lo")), h1.bin("<=", h1.id("result"), h1.id("hi")))),
                ],
            ),
            h1.fn("main", [], TInt, [h1.call("bad_clamp", h1.lit(5), h1.lit(0), h1.lit(10))]),
        ]);
        const r1 = compileUncheckedWasiAot(badClamp);
        expect(r1.status).toBe(1);
        const e1 = JSON.parse(r1.stderr.toString("utf-8"));
        expect(e1.error).toBe("contract_failure");
        expect(e1.functionName).toBe("bad_clamp");

        // 2. Sneaky bug outside concrete grid (x == 4242) -> contract_failure with exact x=4242
        const h2 = mk("bad_sneaky");
        const sneaky = h2.mod("sneaky_mod", [
            h2.fn(
                "sneaky",
                [["x", TInt]],
                TInt,
                [h2.if_(h2.bin("==", h2.id("x"), h2.lit(4242)), [h2.lit(-1)], [h2.lit(1)])],
                [h2.post(h2.bin(">=", h2.id("result"), h2.lit(0)))],
            ),
            h2.fn("main", [], TInt, [h2.call("sneaky", h2.lit(1))]),
        ]);
        const r2 = compileUncheckedWasiAot(sneaky);
        expect(r2.status).toBe(1);
        const e2 = JSON.parse(r2.stderr.toString("utf-8"));
        expect(e2.error).toBe("contract_failure");
        expect(e2.counterexample.x).toBe(4242);
        expect(e2.counterexample.result).toBe(-1);

        // 3. Invalid safe_div callsite with 0 -> precondition_not_met
        const h3 = mk("bad_div");
        const badDiv = h3.mod("bad_div_mod", [
            h3.fn(
                "safe_div",
                [["a", TInt], ["b", TInt]],
                TInt,
                [h3.bin("/", h3.id("a"), h3.id("b"))],
                [h3.pre(h3.bin("!=", h3.id("b"), h3.lit(0)))],
            ),
            h3.fn("main", [], TInt, [h3.call("safe_div", h3.lit(10), h3.lit(0))]),
        ]);
        const r3 = compileUncheckedWasiAot(badDiv);
        expect(r3.status).toBe(1);
        const e3 = JSON.parse(r3.stderr.toString("utf-8"));
        expect(e3.error).toBe("precondition_not_met");
        expect(e3.calleeName).toBe("safe_div");

        // 4. Out-of-bounds literal array callsite -> precondition_not_met
        const h4 = mk("bad_oob");
        const badOob = h4.mod("bad_oob_mod", [
            h4.fn(
                "safe_get",
                [["a", TArrInt], ["i", TInt]],
                TInt,
                [h4.call("array_get", h4.id("a"), h4.id("i"))],
                [h4.pre(h4.bin("and", h4.bin(">=", h4.id("i"), h4.lit(0)), h4.bin("<", h4.id("i"), h4.call("array_length", h4.id("a")))))],
            ),
            h4.fn("main", [], TInt, [
                h4.let_("xs", TArrInt, h4.arr(h4.lit(10), h4.lit(20))),
                h4.call("safe_get", h4.id("xs"), h4.lit(5)),
            ]),
        ]);
        const r4 = compileUncheckedWasiAot(badOob);
        expect(r4.status).toBe(1);
        const e4 = JSON.parse(r4.stderr.toString("utf-8"));
        expect(e4.error).toBe("precondition_not_met");
        expect(e4.calleeName).toBe("safe_get");

        // 5. Contradictory postcondition on string_byte_at (returns [0, 255], post asks < 0) -> contract_failure
        const h5 = mk("bad_byte");
        const badByte = h5.mod("bad_byte_mod", [
            h5.fn(
                "bad_byte_at",
                [["s", TStr], ["i", TInt]],
                TInt,
                [h5.call("string_byte_at", h5.id("s"), h5.id("i"))],
                [
                    h5.pre(h5.bin("and", h5.bin(">=", h5.id("i"), h5.lit(0)), h5.bin("<", h5.id("i"), h5.call("string_byte_length", h5.id("s"))))),
                    h5.post(h5.bin("<", h5.id("result"), h5.lit(0))),
                ],
            ),
            h5.fn("main", [], TInt, [h5.call("bad_byte_at", h5.lit("hi"), h5.lit(0))]),
        ]);
        const r5 = compileUncheckedWasiAot(badByte);
        expect(r5.status).toBe(1);
        const e5 = JSON.parse(r5.stderr.toString("utf-8"));
        expect(e5.error).toBe("contract_failure");
        expect(e5.functionName).toBe("bad_byte_at");
    });

    it.skipIf(!canRunWasmtime)("fails closed with contract_verification_unsupported on nonlinear, quantified, Float, and unguarded contracts", () => {
        // 1. Nonlinear quadratic x*x - 2*x*y + y*y >= 0
        const h1 = mk("nl");
        const nonlinear = h1.mod("nl_mod", [
            h1.fn(
                "diff_sq",
                [["x", TInt], ["y", TInt]],
                TInt,
                [
                    h1.bin(
                        "+",
                        h1.bin("-", h1.bin("*", h1.id("x"), h1.id("x")), h1.bin("*", h1.lit(2), h1.bin("*", h1.id("x"), h1.id("y")))),
                        h1.bin("*", h1.id("y"), h1.id("y")),
                    ),
                ],
                [h1.post(h1.bin(">=", h1.id("result"), h1.lit(0)))],
            ),
            h1.fn("main", [], TInt, [h1.call("diff_sq", h1.lit(3), h1.lit(2))]),
        ]);
        const r1 = compileUncheckedWasiAot(nonlinear);
        expect(r1.status).toBe(1);
        expect(JSON.parse(r1.stderr.toString("utf-8")).error).toBe("contract_verification_unsupported");

        // 2. Float contract (called in main -> Float precondition must fail closed!)
        const h2 = mk("flt");
        const floatMod = h2.mod("flt_mod", [
            h2.fn(
                "safe_fdiv",
                [["a", TFloat], ["b", TFloat]],
                TFloat,
                [h2.bin("/", h2.id("a"), h2.id("b"))],
                [
                    h2.pre(h2.bin(">", h2.id("b"), h2.lit(0, TFloat))),
                    h2.post(h2.bin(">", h2.id("result"), h2.lit(0, TFloat))),
                ],
            ),
            h2.fn("main", [], TInt, [
                h2.let_("q", TFloat, h2.call("safe_fdiv", h2.lit(10.5, TFloat), h2.lit(2.5, TFloat))),
                h2.call("floor", h2.id("q")),
            ]),
        ]);
        const r2 = compileUncheckedWasiAot(floatMod);
        expect(r2.status).toBe(1);
        expect(JSON.parse(r2.stderr.toString("utf-8")).error).toBe("contract_verification_unsupported");

        // 2b. Quantified forall contract -> must fail closed!
        const h2b = mk("quant");
        const quantMod = h2b.mod("quant_mod", [
            h2b.fn(
                "always_ok",
                [["x", TInt]],
                TInt,
                [h2b.id("x")],
                [
                    {
                        kind: "post",
                        id: "post_forall_m2b",
                        condition: {
                            kind: "forall",
                            id: "forall_m2b_1",
                            variable: "i",
                            range: { from: h2b.lit(0), to: h2b.lit(4) },
                            body: h2b.bin(">=", h2b.id("i"), h2b.lit(0)),
                        },
                    },
                ],
            ),
            h2b.fn("main", [], TInt, [h2b.call("always_ok", h2b.lit(1))]),
        ]);
        const r2b = compileUncheckedWasiAot(quantMod);
        expect(r2b.status).toBe(1);
        expect(JSON.parse(r2b.stderr.toString("utf-8")).error).toBe("contract_verification_unsupported");

        // 3. Unguarded array_get wrapper callsite (missing i < array_length(a))
        const h3 = mk("unguarded");
        const unguarded = h3.mod("unguarded_mod", [
            h3.fn(
                "safe_get",
                [["a", TArrInt], ["i", TInt]],
                TInt,
                [h3.call("array_get", h3.id("a"), h3.id("i"))],
                [h3.pre(h3.bin("and", h3.bin(">=", h3.id("i"), h3.lit(0)), h3.bin("<", h3.id("i"), h3.call("array_length", h3.id("a")))))],
            ),
            h3.fn(
                "caller",
                [["a", TArrInt], ["i", TInt]],
                TInt,
                [h3.call("safe_get", h3.id("a"), h3.id("i"))],
                [h3.pre(h3.bin(">=", h3.id("i"), h3.lit(0)))],
            ),
            h3.fn("main", [], TInt, [h3.lit(0)]),
        ]);
        const r3 = compileUncheckedWasiAot(unguarded);
        expect(r3.status).toBe(1);
        expect(JSON.parse(r3.stderr.toString("utf-8")).error).toBe("contract_verification_unsupported");
    });

    it.skipIf(!canRunWasmtime)("typechecks deeply nested polymorphic array_push chains in O(N) without exponential blowup", async () => {
        const h = mk("perf_nested");
        // Depth-24 nested array_push: O(2^24) = 16.7M steps before fix, O(24) after fix!
        let expr: Expression = h.arr(h.lit(0));
        for (let i = 1; i <= 24; i++) {
            expr = h.call("array_push", expr, h.lit(i));
        }
        const m = h.mod("perf_nested_arr", [
            h.fn("main", [], TInt, [h.call("array_get", expr, h.lit(24))]),
        ]);

        const t0 = performance.now();
        const r = compileUncheckedWasiAot(m);
        const dtMs = performance.now() - t0;
        expect(r.status, r.stderr.toString("utf-8")).toBe(0);
        expect(dtMs).toBeLessThan(2000);
        const exec = await runDirect(new Uint8Array(r.stdout), "main");
        expect(exec.returnValue).toBe(24);
    });
});

// =============================================================================
// Stage 2 + Tier 1 Sound SMT Symbolic Contract Verification Tests (p2-5)
// =============================================================================

import { describe, it, expect } from "vitest";
import { checkAndCompileWithSelfHosted } from "../../src/codegen/self-hosted-compiler.js";
import { runDirect } from "../../src/codegen/runner.js";
import type { EdictModule, Expression, FunctionDef, Contract } from "../../src/ast/nodes.js";
import type { TypeExpr } from "../../src/ast/types.js";

const INT: TypeExpr = { kind: "basic", name: "Int" };

function mkHelpers(prefix = "t1") {
    let seq = 0;
    const uid = () => `${prefix}-${++seq}`;
    const lit = (value: number | string | boolean): Expression => ({ kind: "literal", id: uid(), value });
    const id = (name: string): Expression => ({ kind: "ident", id: uid(), name });
    const bin = (op: any, left: Expression, right: Expression): Expression => ({
        kind: "binop",
        id: uid(),
        op,
        left,
        right,
    });
    const call = (fnName: string, ...args: Expression[]): Expression => ({
        kind: "call",
        id: uid(),
        fn: id(fnName),
        args,
    });
    const if_ = (condition: Expression, thenBody: Expression[], elseBody: Expression[]): Expression => ({
        kind: "if",
        id: uid(),
        condition,
        then: thenBody,
        else: elseBody,
    });
    const pre = (condition: Expression): Contract => ({ kind: "pre", id: uid(), condition });
    const post = (condition: Expression): Contract => ({ kind: "post", id: uid(), condition });
    const fn = (
        name: string,
        params: [string, TypeExpr][],
        returnType: TypeExpr,
        body: Expression[],
        opts: Partial<FunctionDef> = {},
    ): FunctionDef => ({
        kind: "fn",
        id: opts.id ?? `fn-${name}-${++seq}`,
        name,
        params: params.map(([p, type]) => ({ kind: "param", id: uid(), name: p, type })),
        effects: opts.effects ?? ["pure"],
        returnType,
        contracts: opts.contracts ?? [],
        body,
        ...(opts.export !== undefined ? { export: opts.export } : {}),
        ...(opts.total !== undefined ? { total: opts.total } : {}),
    });
    const mod = (...definitions: EdictModule["definitions"]): EdictModule => ({
        kind: "module",
        id: `mod-${++seq}`,
        name: "tier1_contract_test",
        imports: [],
        definitions,
    });
    return { lit, id, bin, call, if_, pre, post, fn, mod };
}

describe("checkAndCompileWithSelfHosted() - Synchronous Tier 1 Sound SMT Verification", () => {
    it("proves and compiles valid linear pre/post contracts synchronously via Stage 2 + Tier 1 SMT", async () => {
        const h = mkHelpers("valid");
        const mod = h.mod(
            h.fn(
                "safe_add",
                [["a", INT], ["b", INT]],
                INT,
                [h.bin("+", h.id("a"), h.id("b"))],
                {
                    export: true,
                    contracts: [
                        h.pre(h.bin(">=", h.id("a"), h.lit(0))),
                        h.pre(h.bin(">=", h.id("b"), h.lit(0))),
                        h.post(h.bin(">=", h.id("result"), h.lit(0))),
                    ],
                },
            ),
            h.fn("main", [], INT, [h.call("safe_add", h.lit(19), h.lit(23))]),
        );

        const res = checkAndCompileWithSelfHosted(mod);
        expect(res).not.toBeNull();
        expect(res!.ok, !res?.ok ? JSON.stringify(res?.errors) : "").toBe(true);
        if (!res!.ok) return;

        const wasmMod = new WebAssembly.Module(res!.wasm as BufferSource);
        expect(WebAssembly.Module.imports(wasmMod)).toEqual([]);

        const run = await runDirect(res!.wasm, "main");
        expect(run.exitCode).toBe(0);
        expect(run.returnValue).toBe(42);
    });

    it("proves guarded branch callsites and multi-branch clamped postconditions", async () => {
        const h = mkHelpers("guarded");
        const mod = h.mod(
            h.fn(
                "only_pos",
                [["x", INT]],
                INT,
                [h.bin("*", h.id("x"), h.lit(2))],
                {
                    contracts: [
                        h.pre(h.bin(">", h.id("x"), h.lit(0))),
                        h.post(h.bin(">=", h.id("result"), h.lit(2))),
                    ],
                },
            ),
            h.fn(
                "guarded_caller",
                [["x", INT]],
                INT,
                [
                    h.if_(
                        h.bin(">", h.id("x"), h.lit(0)),
                        [h.call("only_pos", h.id("x"))],
                        [h.lit(0)],
                    ),
                ],
                {
                    export: true,
                    contracts: [h.post(h.bin(">=", h.id("result"), h.lit(0)))],
                },
            ),
            h.fn("main", [], INT, [h.call("guarded_caller", h.lit(7))]),
        );

        const res = checkAndCompileWithSelfHosted(mod);
        expect(res).not.toBeNull();
        expect(res!.ok, !res?.ok ? JSON.stringify(res?.errors) : "").toBe(true);
        if (!res!.ok) return;

        const run = await runDirect(res!.wasm, "main");
        expect(run.returnValue).toBe(14);
    });

    it("catches symbolic counterexamples beyond Stage 2 concrete sampling (contract_failure)", () => {
        const h = mkHelpers("sneaky");
        // Bug only triggers at x == 4242, outside Stage 2's concrete sample grid
        const mod = h.mod(
            h.fn(
                "sneaky",
                [["x", INT]],
                INT,
                [h.if_(h.bin("==", h.id("x"), h.lit(4242)), [h.lit(-1)], [h.lit(1)])],
                {
                    id: "fn-sneaky",
                    contracts: [h.post(h.bin(">=", h.id("result"), h.lit(0)))],
                },
            ),
            h.fn("main", [], INT, [h.call("sneaky", h.lit(1))]),
        );

        const res = checkAndCompileWithSelfHosted(mod);
        expect(res).not.toBeNull();
        expect(res!.ok).toBe(false);
        if (!res!.ok) {
            expect(res!.errors[0]!.error).toBe("contract_failure");
            const err = res!.errors[0] as unknown as Record<string, unknown>;
            expect(err.functionName).toBe("sneaky");
            const ce = err.counterexample as Record<string, unknown>;
            expect(Number(ce.x)).toBe(4242);
        }
    });

    it("catches symbolic callsite precondition violations outside concrete samples (precondition_not_met)", () => {
        const h = mkHelpers("pre");
        const mod = h.mod(
            h.fn(
                "require_not_sentinel",
                [["x", INT]],
                INT,
                [h.id("x")],
                {
                    contracts: [h.pre(h.bin("!=", h.id("x"), h.lit(7777)))],
                },
            ),
            h.fn(
                "caller",
                [["n", INT]],
                INT,
                [h.call("require_not_sentinel", h.id("n"))],
                {
                    contracts: [h.pre(h.bin(">=", h.id("n"), h.lit(0)))],
                },
            ),
            h.fn("main", [], INT, [h.call("caller", h.lit(1))]),
        );

        const res = checkAndCompileWithSelfHosted(mod);
        expect(res).not.toBeNull();
        expect(res!.ok).toBe(false);
        if (!res!.ok) {
            expect(res!.errors[0]!.error).toBe("precondition_not_met");
            const err = res!.errors[0] as unknown as Record<string, unknown>;
            expect(err.callerName).toBe("caller");
            expect(err.calleeName).toBe("require_not_sentinel");
            const ce = err.counterexample as Record<string, unknown>;
            expect(Number(ce.n)).toBe(7777);
        }
    });

    it("verifies total: true termination obligations alongside contracts (passes valid recursion, rejects non-terminating)", async () => {
        const hOk = mkHelpers("term_ok");
        const totalCountdown = hOk.mod(
            hOk.fn(
                "countdown",
                [["n", INT]],
                INT,
                [
                    hOk.if_(
                        hOk.bin("<=", hOk.id("n"), hOk.lit(0)),
                        [hOk.lit(0)],
                        [hOk.call("countdown", hOk.bin("-", hOk.id("n"), hOk.lit(1)))],
                    ),
                ],
                {
                    total: true,
                    contracts: [hOk.pre(hOk.bin(">=", hOk.id("n"), hOk.lit(0)))],
                },
            ),
            hOk.fn("main", [], INT, [hOk.call("countdown", hOk.lit(5))]),
        );
        const okRes = checkAndCompileWithSelfHosted(totalCountdown);
        expect(okRes).not.toBeNull();
        expect(okRes!.ok, !okRes?.ok ? JSON.stringify(okRes?.errors) : "").toBe(true);
        if (okRes!.ok) {
            const run = await runDirect(okRes!.wasm, "main");
            expect(run.returnValue).toBe(0);
        }

        const hBad = mkHelpers("term_bad");
        const nonTerminating = hBad.mod(
            hBad.fn(
                "spin_forever",
                [["n", INT]],
                INT,
                [
                    hBad.if_(
                        hBad.bin("<=", hBad.id("n"), hBad.lit(0)),
                        [hBad.lit(0)],
                        [hBad.call("spin_forever", hBad.bin("+", hBad.id("n"), hBad.lit(1)))],
                    ),
                ],
                {
                    total: true,
                    contracts: [hBad.pre(hBad.bin(">=", hBad.id("n"), hBad.lit(0)))],
                },
            ),
            hBad.fn("main", [], INT, [hBad.call("spin_forever", hBad.lit(0))]),
        );
        const badRes = checkAndCompileWithSelfHosted(nonTerminating);
        expect(badRes).not.toBeNull();
        expect(badRes!.ok).toBe(false);
        if (!badRes!.ok) {
            expect(badRes!.errors[0]!.error).toBe("termination_not_proven");
            const err = badRes!.errors[0] as unknown as Record<string, unknown>;
            expect(err.functionName).toBe("spin_forever");
        }
    });

    it("fails closed with contract_verification_unsupported when Tier 1 SMT returns unknown (nonlinear contract needing Z3)", () => {
        const h = mkHelpers("nl");
        // x*x - 2*x*y + y*y >= 0 requires algebraic factoring in Z3; Tier 1 returns unknown -> must fail closed!
        const nonlinear = h.mod(
            h.fn(
                "diff_sq_nonneg",
                [["x", INT], ["y", INT]],
                INT,
                [
                    h.bin(
                        "+",
                        h.bin(
                            "-",
                            h.bin("*", h.id("x"), h.id("x")),
                            h.bin("*", h.bin("*", h.lit(2), h.id("x")), h.id("y")),
                        ),
                        h.bin("*", h.id("y"), h.id("y")),
                    ),
                ],
                {
                    id: "fn-diff-sq-nonneg",
                    contracts: [h.post(h.bin(">=", h.id("result"), h.lit(0)))],
                },
            ),
            h.fn("main", [], INT, [h.call("diff_sq_nonneg", h.lit(5), h.lit(2))]),
        );

        const res = checkAndCompileWithSelfHosted(nonlinear);
        expect(res).not.toBeNull();
        expect(res!.ok).toBe(false);
        if (!res!.ok) {
            expect(res!.errors[0]!.error).toBe("contract_verification_unsupported");
            const err = res!.errors[0] as unknown as Record<string, unknown>;
            expect(err.functionName).toBe("diff_sq_nonneg");
            expect(String(err.message)).toContain("Tier 1 SMT could not prove symbolic contracts");
            expect(String(err.message)).toContain("check() + compileWithSelfHosted()");
        }
    });

    it("fails closed with contract_verification_unsupported on quantified contracts needing Z3", () => {
        const h = mkHelpers("quant");
        const quantified = h.mod(
            h.fn(
                "always_nonneg",
                [["x", INT]],
                INT,
                [h.id("x")],
                {
                    id: "fn-always-nonneg",
                    contracts: [
                        {
                            kind: "post",
                            id: "post-forall",
                            condition: {
                                kind: "forall",
                                id: "fa-1",
                                variable: "i",
                                range: { from: h.lit(0), to: h.lit(4) },
                                body: h.bin(">=", h.id("i"), h.lit(0)),
                            },
                        },
                    ],
                },
            ),
            h.fn("main", [], INT, [h.call("always_nonneg", h.lit(1))]),
        );

        const res = checkAndCompileWithSelfHosted(quantified);
        expect(res).not.toBeNull();
        expect(res!.ok).toBe(false);
        if (!res!.ok) {
            expect(res!.errors[0]!.error).toBe("contract_verification_unsupported");
            const err = res!.errors[0] as unknown as Record<string, unknown>;
            expect(err.functionName).toBe("always_nonneg");
            expect(String(err.message)).toContain("Tier 1 SMT could not prove symbolic contracts");
        }
    });

    it("still fails closed on contracted multi-module arrays (single-module Tier 1 guard)", () => {
        const h1 = mkHelpers("mm1");
        const h2 = mkHelpers("mm2");
        const m1 = h1.mod(
            h1.fn(
                "inc_nonneg",
                [["x", INT]],
                INT,
                [h1.bin("+", h1.id("x"), h1.lit(1))],
                {
                    contracts: [
                        h1.pre(h1.bin(">=", h1.id("x"), h1.lit(0))),
                        h1.post(h1.bin(">=", h1.id("result"), h1.lit(1))),
                    ],
                },
            ),
        );
        const m2 = h2.mod(
            h2.fn("main", [], INT, [h2.call("inc_nonneg", h2.lit(2))]),
        );

        const res = checkAndCompileWithSelfHosted([m1, m2]);
        expect(res).not.toBeNull();
        expect(res!.ok).toBe(false);
        if (!res!.ok) {
            expect(res!.errors[0]!.error).toBe("contract_verification_unsupported");
        }
    });
});

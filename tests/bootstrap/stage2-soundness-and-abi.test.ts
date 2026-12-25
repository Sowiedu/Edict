// =============================================================================
// Stage 2 Self-Hosted Compiler — Soundness, Clean ABI, Multi-Export, & WASM Strings
// =============================================================================

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
    checkAndCompileWithSelfHosted,
    compileWithSelfHosted,
} from "../../src/codegen/self-hosted-compiler.js";
import { check } from "../../src/check.js";
import { createHostImports } from "../../src/builtins/registry.js";
import type { RuntimeState } from "../../src/builtins/host-helpers.js";
import type { EdictModule, Expression, FunctionDef, Contract } from "../../src/ast/nodes.js";
import type { TypeExpr } from "../../src/ast/types.js";

const INT: TypeExpr = { kind: "basic", name: "Int" };
const BOOL: TypeExpr = { kind: "basic", name: "Bool" };
const STR: TypeExpr = { kind: "basic", name: "String" };
const FLT: TypeExpr = { kind: "basic", name: "Float" };
const I64: TypeExpr = { kind: "basic", name: "Int64" };

function mkHelpers() {
    let seq = 0;
    const uid = () => `s2-${++seq}`;
    const lit = (value: number | string | boolean, type?: TypeExpr): Expression =>
        type ? { kind: "literal", id: uid(), value, type } : { kind: "literal", id: uid(), value };
    const id = (name: string): Expression => ({ kind: "ident", id: uid(), name });
    const bin = (op: any, left: Expression, right: Expression): Expression => ({
        kind: "binop",
        id: uid(),
        op,
        left,
        right,
    });
    const un = (op: any, operand: Expression): Expression => ({
        kind: "unop",
        id: uid(),
        op,
        operand,
    });
    const call = (fnName: string, ...args: Expression[]): Expression => ({
        kind: "call",
        id: uid(),
        fn: id(fnName),
        args,
    });
    const let_ = (name: string, type: TypeExpr, value: Expression): Expression => ({
        kind: "let",
        id: uid(),
        name,
        type,
        value,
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
    });
    const mod = (...definitions: EdictModule["definitions"]): EdictModule => ({
        kind: "module",
        id: `mod-${++seq}`,
        name: "stage2_test",
        imports: [],
        definitions,
    });
    return { uid, lit, id, bin, un, call, let_, if_, pre, post, fn, mod };
}

function writeEdictString(instance: WebAssembly.Instance, text: string): number {
    const alloc = instance.exports.__alloc as (size: number) => number;
    const memory = instance.exports.memory as WebAssembly.Memory;
    const bytes = new TextEncoder().encode(text);
    const ptr = alloc(4 + bytes.length);
    new DataView(memory.buffer).setInt32(ptr, bytes.length, true);
    new Uint8Array(memory.buffer, ptr + 4, bytes.length).set(bytes);
    return ptr;
}

function readEdictString(instance: WebAssembly.Instance, ptr: number): string {
    const memory = instance.exports.memory as WebAssembly.Memory;
    const len = new DataView(memory.buffer).getInt32(ptr, true);
    const bytes = new Uint8Array(memory.buffer, ptr + 4, len);
    return new TextDecoder().decode(bytes);
}

// =============================================================================
// 1. P0 Soundness Fix — Multi-Param Contracts, Branches, Preconditions, Fail-Closed
// =============================================================================

describe("Stage 2 Pass 4 Contract Soundness (P0 fail-closed)", () => {
    it("rejects Pilot 1 repro #1: multi-param violated postcondition (total_flagged_panels <= 6)", () => {
        const h = mkHelpers();
        // 3-param Int version: sum of 3 panels each in [0..5] can reach 15 > 6
        const mod3 = h.mod(
            h.fn(
                "total_flagged_panels",
                [["p1", INT], ["p2", INT], ["p3", INT]],
                INT,
                [h.bin("+", h.bin("+", h.id("p1"), h.id("p2")), h.id("p3"))],
                {
                    contracts: [
                        h.pre(h.bin("and", h.bin(">=", h.id("p1"), h.lit(0)), h.bin("<=", h.id("p1"), h.lit(5)))),
                        h.pre(h.bin("and", h.bin(">=", h.id("p2"), h.lit(0)), h.bin("<=", h.id("p2"), h.lit(5)))),
                        h.pre(h.bin("and", h.bin(">=", h.id("p3"), h.lit(0)), h.bin("<=", h.id("p3"), h.lit(5)))),
                        h.post(h.bin("<=", h.id("result"), h.lit(6))),
                    ],
                },
            ),
            h.fn("main", [], INT, [h.call("total_flagged_panels", h.lit(1), h.lit(1), h.lit(1))]),
        );

        const res3 = checkAndCompileWithSelfHosted(mod3);
        expect(res3).not.toBeNull();
        expect(res3!.ok).toBe(false);
        if (!res3!.ok) {
            expect(res3!.errors[0]!.error).toBe("contract_failure");
            const err = res3!.errors[0] as unknown as Record<string, unknown>;
            expect(err.functionName).toBe("total_flagged_panels");
            const ce = err.counterexample as Record<string, number>;
            expect(ce.result).toBeGreaterThan(6);
            expect(ce.p1 + ce.p2 + ce.p3).toBe(ce.result);
        }

        // 7-param Bool version: 7 boolean panel flags summed with if/else can reach 7 > 6
        const h7 = mkHelpers();
        const flagVal = (name: string) => h7.if_(h7.id(name), [h7.lit(1)], [h7.lit(0)]);
        const sum7 = ["a", "b", "c", "d", "e", "f", "g"]
            .map(flagVal)
            .reduce((acc, cur) => h7.bin("+", acc, cur));
        const mod7 = h7.mod(
            h7.fn(
                "total_flagged_panels",
                [["a", BOOL], ["b", BOOL], ["c", BOOL], ["d", BOOL], ["e", BOOL], ["f", BOOL], ["g", BOOL]],
                INT,
                [sum7],
                {
                    contracts: [h7.post(h7.bin("<=", h7.id("result"), h7.lit(6)))],
                },
            ),
            h7.fn("main", [], INT, [h7.lit(0)]),
        );

        const res7 = checkAndCompileWithSelfHosted(mod7);
        expect(res7).not.toBeNull();
        expect(res7!.ok).toBe(false);
        if (!res7!.ok) {
            expect(res7!.errors[0]!.error).toBe("contract_failure");
            const err = res7!.errors[0] as unknown as Record<string, unknown>;
            expect(err.functionName).toBe("total_flagged_panels");
            expect((err.counterexample as Record<string, unknown>).result).toBe(7);
        }
    });

    it("rejects Pilot 1 repro #2: multi-branch violated postcondition (compute_opcon returning 2)", () => {
        const h = mkHelpers();
        const mod = h.mod(
            h.fn(
                "compute_opcon",
                [["threat", INT], ["override", BOOL]],
                INT,
                [
                    h.let_("escalated", BOOL, h.bin("or", h.id("override"), h.bin(">=", h.id("threat"), h.lit(5)))),
                    h.if_(
                        h.id("escalated"),
                        [h.lit(4)],
                        [
                            h.if_(
                                h.bin(">=", h.id("threat"), h.lit(1)),
                                [h.lit(2)], // Buggy branch returning 2 (violates post: result >= 3)
                                [h.lit(3)],
                            ),
                        ],
                    ),
                ],
                {
                    contracts: [
                        h.pre(h.bin(">=", h.id("threat"), h.lit(0))),
                        h.post(h.bin("and", h.bin(">=", h.id("result"), h.lit(3)), h.bin("<=", h.id("result"), h.lit(5)))),
                    ],
                },
            ),
            h.fn("main", [], INT, [h.call("compute_opcon", h.lit(0), h.lit(false))]),
        );

        const res = checkAndCompileWithSelfHosted(mod);
        expect(res).not.toBeNull();
        expect(res!.ok).toBe(false);
        if (!res!.ok) {
            expect(res!.errors[0]!.error).toBe("contract_failure");
            const err = res!.errors[0] as unknown as Record<string, unknown>;
            expect(err.functionName).toBe("compute_opcon");
            expect((err.counterexample as Record<string, unknown>).result).toBe(2);
        }
    });

    it("rejects Pilot 1 repro #3: multi-param violated callsite precondition", () => {
        const h = mkHelpers();
        const mod = h.mod(
            h.fn(
                "require_ordered",
                [["lo", INT], ["hi", INT]],
                INT,
                [h.bin("-", h.id("hi"), h.id("lo"))],
                {
                    contracts: [h.pre(h.bin("<=", h.id("lo"), h.id("hi")))],
                },
            ),
            h.fn(
                "bad_caller",
                [["x", INT], ["y", INT]],
                INT,
                [
                    h.let_("a", INT, h.bin("+", h.id("x"), h.lit(1))),
                    h.call("require_ordered", h.id("a"), h.id("y")),
                ],
                {
                    contracts: [
                        h.pre(h.bin(">=", h.id("x"), h.lit(0))),
                        h.pre(h.bin(">=", h.id("y"), h.lit(0))),
                    ],
                },
            ),
            h.fn("main", [], INT, [h.call("bad_caller", h.lit(0), h.lit(5))]),
        );

        const res = checkAndCompileWithSelfHosted(mod);
        expect(res).not.toBeNull();
        expect(res!.ok).toBe(false);
        if (!res!.ok) {
            expect(res!.errors[0]!.error).toBe("precondition_not_met");
            const err = res!.errors[0] as unknown as Record<string, unknown>;
            expect(err.callerName).toBe("bad_caller");
            expect(err.calleeName).toBe("require_ordered");
        }
    });

    it("proves linear symbolic contracts via Tier 1 SMT, catches symbolic bugs, and fails closed on unprovable contracts", async () => {
        const h = mkHelpers();
        // Valid multi-param linear contract: Stage 2 + Tier 1 SMT soundly proves & compiles it
        const validContracted = h.mod(
            h.fn(
                "safe_add",
                [["a", INT], ["b", INT]],
                INT,
                [h.bin("+", h.id("a"), h.id("b"))],
                {
                    id: "fn-safe-add",
                    contracts: [
                        h.pre(h.bin(">=", h.id("a"), h.lit(0))),
                        h.pre(h.bin(">=", h.id("b"), h.lit(0))),
                        h.post(h.bin(">=", h.id("result"), h.lit(0))),
                    ],
                },
            ),
            h.fn("main", [], INT, [h.call("safe_add", h.lit(3), h.lit(4))]),
        );

        const res = checkAndCompileWithSelfHosted(validContracted);
        expect(res).not.toBeNull();
        expect(res!.ok).toBe(true);
        if (res!.ok) {
            const inst = await WebAssembly.instantiate(new WebAssembly.Module(res!.wasm as BufferSource), {});
            expect((inst.exports.main as () => number)()).toBe(7);
        }

        // Hidden bug only triggered at x == 4242 (outside concrete samples) -> caught symbolically with contract_failure!
        const h2 = mkHelpers();
        const hiddenBug = h2.mod(
            h2.fn(
                "sneaky",
                [["x", INT]],
                INT,
                [h2.if_(h2.bin("==", h2.id("x"), h2.lit(4242)), [h2.lit(-1)], [h2.lit(1)])],
                {
                    id: "fn-sneaky",
                    contracts: [h2.post(h2.bin(">=", h2.id("result"), h2.lit(0)))],
                },
            ),
            h2.fn("main", [], INT, [h2.call("sneaky", h2.lit(1))]),
        );
        const res2 = checkAndCompileWithSelfHosted(hiddenBug);
        expect(res2).not.toBeNull();
        expect(res2!.ok).toBe(false);
        if (!res2!.ok) {
            expect(res2!.errors[0]!.error).toBe("contract_failure");
        }

        // Hard nonlinear contract (x*x - 2*x*y + y*y >= 0): Tier 1 SMT returns unknown -> MUST fail closed!
        const h3 = mkHelpers();
        const unprovableInTier1 = h3.mod(
            h3.fn(
                "diff_sq",
                [["x", INT], ["y", INT]],
                INT,
                [
                    h3.bin(
                        "+",
                        h3.bin(
                            "-",
                            h3.bin("*", h3.id("x"), h3.id("x")),
                            h3.bin("*", h3.bin("*", h3.lit(2), h3.id("x")), h3.id("y")),
                        ),
                        h3.bin("*", h3.id("y"), h3.id("y")),
                    ),
                ],
                {
                    id: "fn-diff-sq",
                    contracts: [h3.post(h3.bin(">=", h3.id("result"), h3.lit(0)))],
                },
            ),
            h3.fn("main", [], INT, [h3.call("diff_sq", h3.lit(3), h3.lit(2))]),
        );
        const res3 = checkAndCompileWithSelfHosted(unprovableInTier1);
        expect(res3).not.toBeNull();
        expect(res3!.ok).toBe(false);
        if (!res3!.ok) {
            expect(res3!.errors[0]!.error).toBe("contract_verification_unsupported");
            const err3 = res3!.errors[0] as unknown as Record<string, unknown>;
            expect(err3.functionName).toBe("diff_sq");
            expect(String(err3.message)).toContain("Tier 1 SMT could not prove symbolic contracts");
        }
    });

    it("does not report false-positive precondition_not_met on guarded if-branch callsite", () => {
        const h = mkHelpers();
        const guarded = h.mod(
            h.fn(
                "only_pos",
                [["x", INT]],
                INT,
                [h.id("x")],
                {
                    id: "fn-only-pos",
                    contracts: [h.pre(h.bin(">", h.id("x"), h.lit(0)))],
                },
            ),
            h.fn(
                "guarded_caller",
                [["x", INT]],
                INT,
                [h.if_(h.bin(">", h.id("x"), h.lit(0)), [h.call("only_pos", h.id("x"))], [h.lit(0)])],
            ),
            h.fn("main", [], INT, [h.call("guarded_caller", h.lit(0))]),
        );

        const res = checkAndCompileWithSelfHosted(guarded);
        expect(res).not.toBeNull();
        // Guarded callsite is soundly proven by Tier 1 SMT (NOT false-positive precondition_not_met)
        expect(res!.ok).toBe(true);
    });

    it("validates optional boolean export field on fn definitions in Pass 0", () => {
        const h = mkHelpers();
        const valid = h.mod(h.fn("f", [], INT, [h.lit(1)], { export: true }));
        const okRes = checkAndCompileWithSelfHosted(valid);
        expect(okRes?.ok).toBe(true);

        const bad = {
            kind: "module",
            id: "mod-bad-exp",
            name: "bad_exp",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    id: "fn-bad-exp",
                    name: "f",
                    params: [],
                    effects: ["pure"],
                    returnType: INT,
                    contracts: [],
                    export: "yes",
                    body: [{ kind: "literal", id: "l-1", value: 1 }],
                },
            ],
        } as unknown as EdictModule;
        const badRes = checkAndCompileWithSelfHosted(bad);
        expect(badRes).not.toBeNull();
        expect(badRes!.ok).toBe(false);
        if (!badRes!.ok) {
            expect(badRes!.errors[0]).toMatchObject({
                error: "invalid_field_type",
                nodeId: "fn-bad-exp",
                field: "export",
                expectedFormat: "boolean",
                actualFormat: "string",
            });
        }
    });
});

// =============================================================================
// 2. Clean WASM ABI (__env-free trampolines), Multi-Export, and __alloc Export
// =============================================================================

describe("Stage 2 Clean WASM ABI, Multi-Export, and __alloc Export", () => {
    it("exports parameterized main(a: Int, b: Int) -> a - b without __env arg shifting", async () => {
        const h = mkHelpers();
        const mod = h.mod(
            h.fn("main", [["a", INT], ["b", INT]], INT, [h.bin("-", h.id("a"), h.id("b"))]),
        );

        const compiled = checkAndCompileWithSelfHosted(mod);
        expect(compiled?.ok).toBe(true);
        if (!compiled?.ok) return;

        const wasmMod = new WebAssembly.Module(compiled.wasm as BufferSource);
        expect(WebAssembly.Module.imports(wasmMod)).toEqual([]);
        const inst = await WebAssembly.instantiate(wasmMod, {});
        const mainFn = inst.exports.main as (a: number, b: number) => number;
        expect(mainFn(10, 3)).toBe(7);
        expect(mainFn(3, 10)).toBe(-7);
        expect(mainFn(100, 42)).toBe(58);
    });

    it("exports multi-function library module (derive_opcon + format_banner) with no main and clean signatures", async () => {
        const h = mkHelpers();
        const mod = h.mod(
            // Private helper called by derive_opcon
            h.fn(
                "clamp_level",
                [["level", INT]],
                INT,
                [h.if_(h.bin(">", h.id("level"), h.lit(5)), [h.lit(5)], [h.id("level")])],
            ),
            // Exported numeric function
            h.fn(
                "derive_opcon",
                [["threat", INT], ["readiness", INT]],
                INT,
                [h.call("clamp_level", h.bin("-", h.id("threat"), h.id("readiness")))],
                { export: true },
            ),
            // Exported string function
            h.fn(
                "format_banner",
                [["prefix", STR], ["unit", STR]],
                STR,
                [h.bin("+", h.bin("+", h.id("prefix"), h.lit(": ")), h.id("unit"))],
                { export: true },
            ),
            // Unexported dead function (should be tree-shaken & not exported)
            h.fn("internal_secret", [], INT, [h.lit(999)], { export: false }),
        );

        const compiled = checkAndCompileWithSelfHosted(mod);
        expect(compiled?.ok).toBe(true);
        if (!compiled?.ok) return;

        const wasmMod = new WebAssembly.Module(compiled.wasm as BufferSource);
        expect(WebAssembly.Module.imports(wasmMod)).toEqual([]);

        const exportNames = WebAssembly.Module.exports(wasmMod).map(e => e.name);
        expect(exportNames).toContain("derive_opcon");
        expect(exportNames).toContain("format_banner");
        expect(exportNames).toContain("__alloc");
        expect(exportNames).not.toContain("main");
        expect(exportNames).not.toContain("clamp_level");
        expect(exportNames).not.toContain("internal_secret");

        const inst = await WebAssembly.instantiate(wasmMod, {});
        const deriveOpcon = inst.exports.derive_opcon as (threat: number, readiness: number) => number;
        expect(deriveOpcon(7, 4)).toBe(3);
        expect(deriveOpcon(10, 2)).toBe(5);

        const formatBanner = inst.exports.format_banner as (prefixPtr: number, unitPtr: number) => number;
        const prefixPtr = writeEdictString(inst, "OPCON");
        const unitPtr = writeEdictString(inst, "15th MEU");
        expect(readEdictString(inst, formatBanner(prefixPtr, unitPtr))).toBe("OPCON: 15th MEU");
    });

    it("does not duplicate export when main also has export: true, and supports mixed (Float, Int64, Int) args", async () => {
        const h = mkHelpers();
        const mod = h.mod(
            h.fn("main", [], INT, [h.lit(7)], { export: true }),
            h.fn(
                "mix",
                [["x", FLT], ["y", I64], ["z", INT]],
                FLT,
                [
                    h.bin(
                        "+",
                        h.id("x"),
                        h.call("intToFloat", h.bin("+", h.call("int64ToInt", h.id("y")), h.id("z"))),
                    ),
                ],
                { export: true },
            ),
        );

        const ck = await check(mod);
        expect(ck.ok, JSON.stringify(ck.errors)).toBe(true);
        const compiled = compileWithSelfHosted(ck.module!);
        expect(compiled?.ok).toBe(true);
        if (!compiled?.ok) return;

        const wasmMod = new WebAssembly.Module(compiled.wasm as BufferSource);
        const mainExports = WebAssembly.Module.exports(wasmMod).filter(e => e.name === "main");
        expect(mainExports).toHaveLength(1);

        const state: RuntimeState = { outputParts: [], instance: null };
        const inst = await WebAssembly.instantiate(wasmMod, createHostImports(state) as WebAssembly.Imports);
        state.instance = inst as unknown as RuntimeState["instance"];
        expect((inst.exports.main as () => number)()).toBe(7);
        expect((inst.exports.mix as (x: number, y: bigint, z: number) => number)(1.5, 20n, 3)).toBeCloseTo(24.5);
    });

    it("exports working __alloc bump allocator (8-byte aligned + memory.grow) in Stage 2 output", async () => {
        const h = mkHelpers();
        const mod = h.mod(h.fn("main", [], INT, [h.lit(0)]));
        const compiled = checkAndCompileWithSelfHosted(mod);
        expect(compiled?.ok).toBe(true);
        if (!compiled?.ok) return;

        const inst = await WebAssembly.instantiate(new WebAssembly.Module(compiled.wasm as BufferSource), {});
        const alloc = inst.exports.__alloc as (size: number) => number;
        const getHeapPtr = inst.exports.__get_heap_ptr as () => number;
        const memory = inst.exports.memory as WebAssembly.Memory;

        const startPtr = getHeapPtr();
        expect(startPtr % 8).toBe(0);

        const p1 = alloc(3);
        expect(p1).toBe(startPtr);
        expect(getHeapPtr()).toBe(startPtr + 8);

        const p2 = alloc(13);
        expect(p2).toBe(startPtr + 8);
        expect(getHeapPtr()).toBe(startPtr + 24);

        const initialBytes = memory.buffer.byteLength;
        const pBig = alloc(initialBytes + 4096);
        expect(pBig % 8).toBe(0);
        expect(memory.buffer.byteLength).toBeGreaterThanOrEqual(pBig + initialBytes + 4096);
        new Uint8Array(memory.buffer, pBig, 4).set([0xde, 0xad, 0xbe, 0xef]);
        expect(Array.from(new Uint8Array(memory.buffer, pBig, 4))).toEqual([0xde, 0xad, 0xbe, 0xef]);
    });
});

// =============================================================================
// 3. WASM-Native String Builtins (Zero Host Imports + Exact Runtime Parity)
// =============================================================================

describe("Stage 2 WASM-Native String Builtins (substring, intToString, string_charCodeAt)", () => {
    it("compiles a pure Edict string module with 0 host imports and exact runtime parity", async () => {
        const h = mkHelpers();
        const mod = h.mod(
            h.fn(
                "run_sub",
                [["s", STR], ["a", INT], ["b", INT]],
                STR,
                [h.call("substring", h.id("s"), h.id("a"), h.id("b"))],
                { export: true },
            ),
            h.fn(
                "run_i2s",
                [["n", INT]],
                STR,
                [h.call("intToString", h.id("n"))],
                { export: true },
            ),
            h.fn(
                "run_cca",
                [["s", STR], ["idx", INT]],
                INT,
                [h.call("string_charCodeAt", h.id("s"), h.id("idx"))],
                { export: true },
            ),
            h.fn(
                "pipeline",
                [["s", STR], ["a", INT], ["b", INT], ["n", INT]],
                STR,
                [
                    h.let_("sub", STR, h.call("substring", h.id("s"), h.id("a"), h.id("b"))),
                    h.let_("code", INT, h.call("string_charCodeAt", h.id("sub"), h.lit(0))),
                    h.let_("len", INT, h.call("string_length", h.id("sub"))),
                    h.call(
                        "string_concat",
                        h.call("string_concat", h.id("sub"), h.lit(":")),
                        h.call(
                            "string_concat",
                            h.call("intToString", h.id("n")),
                            h.call(
                                "string_concat",
                                h.lit("|"),
                                h.call(
                                    "string_concat",
                                    h.call("intToString", h.id("code")),
                                    h.call("string_concat", h.lit("|"), h.call("intToString", h.id("len"))),
                                ),
                            ),
                        ),
                    ),
                ],
                { export: true },
            ),
        );

        const compiled = checkAndCompileWithSelfHosted(mod);
        expect(compiled?.ok).toBe(true);
        if (!compiled?.ok) return;

        const wasmMod = new WebAssembly.Module(compiled.wasm as BufferSource);
        // Zero host imports!
        expect(WebAssembly.Module.imports(wasmMod)).toEqual([]);

        const inst = await WebAssembly.instantiate(wasmMod, {});
        const runSub = inst.exports.run_sub as (p: number, a: number, b: number) => number;
        const runI2s = inst.exports.run_i2s as (n: number) => number;
        const runCca = inst.exports.run_cca as (p: number, i: number) => number;
        const pipeline = inst.exports.pipeline as (p: number, a: number, b: number, n: number) => number;

        // intToString edge cases including INT32_MIN and INT32_MAX
        for (const n of [0, 1, -1, 42, -42, 2147483647, -2147483647, -2147483648]) {
            expect(readEdictString(inst, runI2s(n))).toBe(String(n));
        }

        // substring edge cases (ASCII, negative, swapped, out-of-bounds, UTF-8 + emoji)
        const sAscii = writeEdictString(inst, "hello world");
        expect(readEdictString(inst, runSub(sAscii, 6, 11))).toBe("world");
        expect(readEdictString(inst, runSub(sAscii, 11, 6))).toBe("world");
        expect(readEdictString(inst, runSub(sAscii, -5, 5))).toBe("hello");
        expect(readEdictString(inst, runSub(sAscii, 5, 5))).toBe("");

        const sUtf8 = writeEdictString(inst, "café🚀!");
        expect(readEdictString(inst, runSub(sUtf8, 3, 6))).toBe("é🚀");
        expect(readEdictString(inst, runSub(sUtf8, 4, 7))).toBe("🚀!");

        // string_charCodeAt edge cases (ASCII, BMP UTF-8, surrogate pairs, OOB -> -1)
        const target = "café🚀!";
        for (let i = -1; i <= target.length + 1; i++) {
            const expected = i < 0 || i >= target.length ? -1 : target.charCodeAt(i);
            expect(runCca(sUtf8, i)).toBe(expected);
        }

        // Full composed pipeline
        expect(readEdictString(inst, pipeline(sAscii, 6, 11, -2147483648))).toBe("world:-2147483648|119|5");
        expect(readEdictString(inst, pipeline(sUtf8, 3, 6, 2147483647))).toBe("é🚀:2147483647|233|3");
    });

    it("Stage 2 self-hosted compiler binary itself imports zero of substring/intToString/string_charCodeAt", () => {
        const compilerWasm = readFileSync(resolve(process.cwd(), "dist/compiler.wasm"));
        const wasmMod = new WebAssembly.Module(compilerWasm as BufferSource);
        const importNames = WebAssembly.Module.imports(wasmMod).map(i => i.name);
        expect(importNames).not.toContain("substring");
        expect(importNames).not.toContain("intToString");
        expect(importNames).not.toContain("string_charCodeAt");
        expect(importNames).not.toContain("string_length");
        expect(importNames).not.toContain("string_concat");
    });
});

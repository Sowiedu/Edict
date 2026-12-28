// =============================================================================
// Persistent Map Float (f64) & Int64 (i64) Round-Trip Regression Suite
// =============================================================================
// Verifies that the self-hosted Stage 2 compiler supports legitimate Float and
// Int64 map_set / map_get / map_values round trips without truncation while
// preserving the 32-bit map ABI, 0-import WASM validation, native/interpreter
// parity, and existing untyped 32-bit handle semantics.

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import { checkAndCompileWithSelfHosted } from "../../src/codegen/self-hosted-compiler.js";
import { wasmInstantiate } from "../../src/codegen/wasm-interpreter.js";
import { createHostImports } from "../../src/builtins/registry.js";
import type { EdictHostAdapter } from "../../src/codegen/host-adapter.js";
import type { RuntimeState } from "../../src/builtins/host-helpers.js";

const T_INT = { k: "b", n: "Int" } as const;
const T_FLOAT = { k: "b", n: "Float" } as const;
const T_INT64 = { k: "b", n: "Int64" } as const;
const T_BOOL = { k: "b", n: "Bool" } as const;
const T_STR = { k: "b", n: "String" } as const;
const T_NAMED = (n: string) => ({ k: "n", n });
const T_ARR = (et: unknown) => ({ k: "arr", et });
const T_OPT = (inner: unknown) => ({ k: "opt", in: inner });

const lit = (v: unknown, t?: unknown) => (t ? { k: "lit", v, t } : { k: "lit", v });
const id = (n: string) => ({ k: "id", n });
const call = (name: string, args: unknown[] = []) => ({ k: "c", fn: id(name), as: args });
const let_ = (n: string, t: unknown, v: unknown) => (t ? { k: "let", n, t, v } : { k: "let", n, v });
const bin = (op: string, l: unknown, r: unknown) => ({ k: "bin", op, l, r });
const un = (op: string, od: unknown) => ({ k: "un", op, od });

async function compileAndExecBoth(
    mod: Record<string, unknown>,
): Promise<{ native: unknown; interp: unknown; wasm: Uint8Array }> {
    const chk = await check(mod);
    expect(chk.ok, `check() failed: ${!chk.ok ? JSON.stringify(chk.errors) : ""}`).toBe(true);
    if (!chk.ok) throw new Error("check failed");

    const comp = compile(chk.module!, { typeInfo: chk.typeInfo });
    expect(comp.ok, `compile() failed: ${!comp.ok ? JSON.stringify(comp.errors) : ""}`).toBe(true);
    if (!comp.ok) throw new Error("compile failed");

    const sh = checkAndCompileWithSelfHosted(mod as never);
    expect(sh && sh.ok, `checkAndCompileWithSelfHosted() failed: ${sh && !sh.ok ? JSON.stringify(sh.errors) : "null"}`).toBe(true);
    if (!sh || !sh.ok) throw new Error("self-hosted compile failed");

    let nativeRes: unknown;
    let interpRes: unknown;
    for (const wasm of [comp.wasm, sh.wasm]) {
        const wasmMod = new WebAssembly.Module(wasm as BufferSource);
        expect(WebAssembly.Module.imports(wasmMod)).toEqual([]);
        const natInst = new WebAssembly.Instance(wasmMod, {});
        const natVal = (natInst.exports.main as () => unknown)();
        const itpInst = wasmInstantiate(wasm, {}, { maxSteps: 10_000_000 });
        const itpVal = (itpInst.instance.exports.main as () => unknown)();
        expect(Object.is(natVal, itpVal), `native (${String(natVal)}) !== interpreter (${String(itpVal)})`).toBe(true);
        if (wasm !== comp.wasm) expect(natVal).toBe(nativeRes);
        nativeRes = natVal;
        interpRes = itpVal;
    }

    return { native: nativeRes, interp: interpRes, wasm: comp.wasm };
}

describe("Persistent Map - Float (f64) & Int64 (i64) Round Trips", () => {
    it("compiles, validates, and executes the confirmed map_size(map_set(map_new(), \"x\", 0.5)) repro", async () => {
        const { native } = await compileAndExecBoth({
            k: "mod",
            n: "map_float_size_repro",
            ds: [{
                k: "fn",
                n: "main",
                fx: ["pure"],
                rt: T_INT,
                b: [call("map_size", [call("map_set", [call("map_new"), lit("x"), lit(0.5)])])],
            }],
        });
        expect(native).toBe(1);
    });

    it("compiles, validates, and executes map_size(map_set(map_new(), \"x\", intToInt64(42)))", async () => {
        const { native } = await compileAndExecBoth({
            k: "mod",
            n: "map_i64_size_repro",
            ds: [{
                k: "fn",
                n: "main",
                fx: ["pure"],
                rt: T_INT,
                b: [call("map_size", [call("map_set", [call("map_new"), lit("x"), call("intToInt64", [lit(42)])])])],
            }],
        });
        expect(native).toBe(1);
    });

    it("preserves exact Float precision, defaults, overwrites, deletes, and persistence across forks and collisions", async () => {
        const { native } = await compileAndExecBoth({
            k: "mod",
            n: "map_float_full",
            ds: [
                { k: "rec", n: "Metric", fs: [{ k: "f", n: "score", t: T_FLOAT }] },
                {
                    k: "fn",
                    n: "main",
                    fx: ["pure"],
                    rt: T_FLOAT,
                    b: [
                        let_("m0", T_INT, call("map_new")),
                        let_("m1", T_INT, call("map_set", [id("m0"), lit("a"), lit(0.5)])),
                        let_("m2", T_INT, call("map_set", [id("m1"), lit("pi"), lit(3.141592653589793)])),
                        // Overwrite "a" on m2; m1 and m2 must retain 0.5
                        let_("m3", T_INT, call("map_set", [id("m2"), lit("a"), lit(9.75)])),
                        // Delete "pi" on m3; m2 and m3 must retain pi
                        let_("m4", T_INT, call("map_delete", [id("m3"), lit("pi")])),
                        // Exact 32-bit FNV-1a hash collision pair ("costarring" / "liquid")
                        let_("mc1", T_INT, call("map_set", [id("m4"), lit("costarring"), un("-", lit(0.25))])),
                        let_("mc2", T_INT, call("map_set", [id("mc1"), lit("liquid"), lit(2.125)])),
                        let_("mc3", T_INT, call("map_set", [id("mc2"), lit("liquid"), lit(4.625)])),
                        // Complex value sources: record field, array_get, nested map_get, unannotated let
                        let_("rec", T_NAMED("Metric"), { k: "rexp", n: "Metric", fs: [{ k: "fi", n: "score", v: lit(1.375) }] }),
                        let_("farr", T_ARR(T_FLOAT), { kind: "array", id: "arr_f", elements: [lit(6.25)] }),
                        let_("mf1", null, call("map_set", [id("mc3"), lit("rec"), { k: "acc", tg: id("rec"), fd: "score" }])),
                        let_("mf2", null, call("map_set", [id("mf1"), lit("arr"), call("array_get", [id("farr"), lit(0)])])),
                        let_("mf3", null, call("map_set", [id("mf2"), lit("copy"), call("map_get", [id("m1"), lit("a"), lit(0, T_FLOAT)])])),
                        // Read old snapshots, overwritten values, deleted defaults, and invalid handles (0, -1)
                        let_("vOldA", null, call("map_get", [id("m1"), lit("a"), lit(-100.5)])),
                        let_("vNewA", null, call("map_get", [id("m3"), lit("a"), lit(-100.5)])),
                        let_("vOldPi", T_FLOAT, call("map_get", [id("m3"), lit("pi"), lit(-100.5)])),
                        let_("vDelPi", T_FLOAT, call("map_get", [id("m4"), lit("pi"), lit(0.125)])),
                        let_("vColOld", T_FLOAT, call("map_get", [id("mc2"), lit("liquid"), lit(0, T_FLOAT)])),
                        let_("vColNew", T_FLOAT, call("map_get", [id("mc3"), lit("liquid"), lit(0, T_FLOAT)])),
                        let_("vColCost", T_FLOAT, call("map_get", [id("mc3"), lit("costarring"), lit(0, T_FLOAT)])),
                        let_("vInvalid0", T_FLOAT, call("map_get", [lit(0), lit("a"), lit(0.0625)])),
                        let_("vInvalidNeg", T_FLOAT, call("map_get", [lit(-1), lit("a"), lit(0.03125)])),
                        let_("vRec", T_FLOAT, call("map_get", [id("mf3"), lit("rec"), lit(0, T_FLOAT)])),
                        let_("vArr", T_FLOAT, call("map_get", [id("mf3"), lit("arr"), lit(0, T_FLOAT)])),
                        let_("vCopy", T_FLOAT, call("map_get", [id("mf3"), lit("copy"), lit(0, T_FLOAT)])),
                        bin("+",
                            bin("+", bin("+", id("vOldA"), id("vNewA")), bin("+", id("vOldPi"), id("vDelPi"))),
                            bin("+",
                                bin("+", bin("+", id("vColOld"), id("vColNew")), bin("+", id("vColCost"), id("vInvalid0"))),
                                bin("+", bin("+", id("vInvalidNeg"), id("vRec")), bin("+", id("vArr"), id("vCopy"))),
                            ),
                        ),
                    ],
                },
            ],
        });
        const expected =
            (0.5 + 9.75 + 3.141592653589793 + 0.125)
            + (2.125 + 4.625 + -0.25 + 0.0625)
            + (0.03125 + 1.375 + 6.25 + 0.5);
        expect(native).toBe(expected);
    });

    it("preserves IEEE-754 special Float values (-0.0, NaN, +Infinity, -Infinity)", async () => {
        const negZero = await compileAndExecBoth({
            k: "mod",
            n: "map_float_neg_zero",
            ds: [{
                k: "fn",
                n: "main",
                fx: ["pure"],
                rt: T_FLOAT,
                b: [
                    let_("nz", T_FLOAT, un("-", lit(0, T_FLOAT))),
                    let_("m", T_INT, call("map_set", [call("map_new"), lit("z"), id("nz")])),
                    call("map_get", [id("m"), lit("z"), lit(1, T_FLOAT)]),
                ],
            }],
        });
        expect(Object.is(negZero.native, -0.0)).toBe(true);

        const nanRes = await compileAndExecBoth({
            k: "mod",
            n: "map_float_nan",
            ds: [{
                k: "fn",
                n: "main",
                fx: ["pure"],
                rt: T_FLOAT,
                b: [
                    let_("nan", T_FLOAT, bin("/", lit(0, T_FLOAT), lit(0, T_FLOAT))),
                    let_("m", T_INT, call("map_set", [call("map_new"), lit("n"), id("nan")])),
                    call("map_get", [id("m"), lit("n"), lit(1, T_FLOAT)]),
                ],
            }],
        });
        expect(Number.isNaN(nanRes.native as number)).toBe(true);

        const infRes = await compileAndExecBoth({
            k: "mod",
            n: "map_float_inf",
            ds: [{
                k: "fn",
                n: "main",
                fx: ["pure"],
                rt: T_BOOL,
                b: [
                    let_("pinf", T_FLOAT, bin("/", lit(1, T_FLOAT), lit(0, T_FLOAT))),
                    let_("ninf", T_FLOAT, bin("/", lit(-1, T_FLOAT), lit(0, T_FLOAT))),
                    let_("m1", T_INT, call("map_set", [call("map_new"), lit("p"), id("pinf")])),
                    let_("m2", T_INT, call("map_set", [id("m1"), lit("n"), id("ninf")])),
                    bin("and",
                        bin("==", call("map_get", [id("m2"), lit("p"), lit(0, T_FLOAT)]), id("pinf")),
                        bin("==", call("map_get", [id("m2"), lit("n"), lit(0, T_FLOAT)]), id("ninf")),
                    ),
                ],
            }],
        });
        expect(infRes.native).toBe(1);
    });

    it("preserves full 64-bit Int64 values without truncation across defaults, overwrites, deletes, and persistence", async () => {
        const { native } = await compileAndExecBoth({
            k: "mod",
            n: "map_i64_full",
            ds: [{
                k: "fn",
                n: "main",
                fx: ["pure"],
                rt: T_INT64,
                b: [
                    let_("pMax", T_OPT(T_INT64), call("stringToInt64", [lit("9223372036854775807")])),
                    let_("pMin", T_OPT(T_INT64), call("stringToInt64", [lit("-9223372036854775808")])),
                    let_("vMax", T_INT64, {
                        k: "m",
                        tg: id("pMax"),
                        am: [
                            { k: "a", pt: { k: "ct", n: "Some", fs: [{ k: "bd", n: "x" }] }, b: [id("x")] },
                            { k: "a", pt: { k: "ct", n: "None", fs: [] }, b: [call("intToInt64", [lit(0)])] },
                        ],
                    }),
                    let_("vMin", T_INT64, {
                        k: "m",
                        tg: id("pMin"),
                        am: [
                            { k: "a", pt: { k: "ct", n: "Some", fs: [{ k: "bd", n: "x" }] }, b: [id("x")] },
                            { k: "a", pt: { k: "ct", n: "None", fs: [] }, b: [call("intToInt64", [lit(0)])] },
                        ],
                    }),
                    let_("ts1", T_INT64, bin("+", bin("*", call("intToInt64", [lit(1700000)]), call("intToInt64", [lit(1000000)])), call("intToInt64", [lit(123)]))),
                    let_("ts2", T_INT64, bin("-", call("intToInt64", [lit(0)]), bin("*", call("intToInt64", [lit(900000)]), call("intToInt64", [lit(1000000)])))),
                    let_("def64", T_INT64, bin("*", call("intToInt64", [lit(500000)]), call("intToInt64", [lit(1000000)]))),
                    // Unannotated lets + persistence + overwrite + delete
                    let_("m0", null, call("map_new")),
                    let_("m1", null, call("map_set", [id("m0"), lit("max"), id("vMax")])),
                    let_("m2", null, call("map_set", [id("m1"), lit("min"), id("vMin")])),
                    let_("m3", null, call("map_set", [id("m2"), lit("ts"), id("ts1")])),
                    let_("m4", null, call("map_set", [id("m3"), lit("ts"), id("ts2")])),
                    let_("m5", null, call("map_delete", [id("m4"), lit("ts")])),
                    let_("rMax", null, call("map_get", [id("m5"), lit("max"), call("intToInt64", [lit(0)])])),
                    let_("rMin", null, call("map_get", [id("m5"), lit("min"), call("intToInt64", [lit(0)])])),
                    let_("rOldTs", null, call("map_get", [id("m3"), lit("ts"), call("intToInt64", [lit(0)])])),
                    let_("rNewTs", null, call("map_get", [id("m4"), lit("ts"), call("intToInt64", [lit(0)])])),
                    let_("rDelTs", null, call("map_get", [id("m5"), lit("ts"), id("def64")])),
                    let_("rInvalid", T_INT64, call("map_get", [lit(-1), lit("x"), call("intToInt64", [lit(7)])])),
                    // (INT64_MAX + INT64_MIN) == -1n; plus ts1 + ts2 + def64 + 7
                    bin("+",
                        bin("+", bin("+", id("rMax"), id("rMin")), bin("+", id("rOldTs"), id("rNewTs"))),
                        bin("+", id("rDelTs"), id("rInvalid")),
                    ),
                ],
            }],
        });
        expect(native).toBe(-1n + 1700000000123n - 900000000000n + 500000000000n + 7n);
    });

    it("supports trie branching (>16 entries) with persistent Float and Int64 snapshots", async () => {
        const { native } = await compileAndExecBoth({
            k: "mod",
            n: "map_f64_trie_branching",
            ds: [
                {
                    k: "fn",
                    n: "fill",
                    ps: [
                        { k: "p", n: "i", t: T_INT },
                        { k: "p", n: "n", t: T_INT },
                        { k: "p", n: "m", t: T_INT },
                    ],
                    fx: ["pure"],
                    rt: T_INT,
                    b: [{
                        k: "if",
                        cd: bin(">=", id("i"), id("n")),
                        th: [id("m")],
                        el: [call("fill", [
                            bin("+", id("i"), lit(1)),
                            id("n"),
                            call("map_set", [id("m"), call("string_concat", [lit("k_"), call("intToString", [id("i")])]), bin("+", call("intToFloat", [id("i")]), lit(0.25))]),
                        ])],
                    }],
                },
                {
                    k: "fn",
                    n: "main",
                    fx: ["pure"],
                    rt: T_FLOAT,
                    b: [
                        let_("m24", T_INT, call("fill", [lit(0), lit(24), call("map_new")])),
                        let_("mUpd", T_INT, call("map_set", [id("m24"), lit("k_17"), lit(99.5)])),
                        let_("vs", T_ARR(T_FLOAT), call("map_values", [id("m24")])),
                        bin("+",
                            bin("+", call("map_get", [id("m24"), lit("k_17"), lit(0, T_FLOAT)]), call("map_get", [id("mUpd"), lit("k_17"), lit(0, T_FLOAT)])),
                            call("array_sum_float", [id("vs")]),
                        ),
                    ],
                },
            ],
        });
        // sum_{i=0..23} (i + 0.25) = 276 + 6 = 282; plus old k_17 (17.25) + new k_17 (99.5)
        expect(native).toBe(17.25 + 99.5 + 282.0);
    });

    it("supports map_values for Array<Float> (let, return, SIMD consumer, empty/invalid) preserving insertion order", async () => {
        const { native } = await compileAndExecBoth({
            k: "mod",
            n: "map_values_float",
            ds: [
                {
                    k: "fn",
                    n: "extractVals",
                    ps: [{ k: "p", n: "m", t: T_INT }],
                    fx: ["pure"],
                    rt: T_ARR(T_FLOAT),
                    b: [call("map_values", [id("m")])],
                },
                {
                    k: "fn",
                    n: "main",
                    fx: ["pure"],
                    rt: T_FLOAT,
                    b: [
                        let_("m0", T_INT, call("map_new")),
                        let_("m1", T_INT, call("map_set", [id("m0"), lit("first"), lit(0.5)])),
                        let_("m2", T_INT, call("map_set", [id("m1"), lit("second"), lit(2.25)])),
                        let_("m3", T_INT, call("map_set", [id("m2"), lit("third"), lit(4.75)])),
                        // Overwrite "first" (order stays [first, second, third]) and delete "second" -> [first=1.5, third=4.75]
                        let_("m4", T_INT, call("map_set", [id("m3"), lit("first"), lit(1.5)])),
                        let_("m5", T_INT, call("map_delete", [id("m4"), lit("second")])),
                        let_("vsLet", T_ARR(T_FLOAT), call("map_values", [id("m5")])),
                        let_("vsRet", T_ARR(T_FLOAT), call("extractVals", [id("m5")])),
                        let_("vsEmpty", T_ARR(T_FLOAT), call("map_values", [id("m0")])),
                        let_("vsInvalid", T_ARR(T_FLOAT), call("map_values", [lit(-1)])),
                        // Direct SIMD float consumer without intermediate let annotation + unannotated array_length
                        let_("directSum", T_FLOAT, call("array_sum_float", [call("map_values", [id("m5")])])),
                        let_("unannLen", T_INT, call("array_length", [call("map_values", [id("m5")])])),
                        bin("+",
                            bin("+",
                                bin("*", call("array_get", [id("vsLet"), lit(0)]), lit(10.0)),
                                call("array_get", [id("vsRet"), lit(1)]),
                            ),
                            bin("+",
                                id("directSum"),
                                call("intToFloat", [bin("+", bin("+", call("array_length", [id("vsEmpty")]), call("array_length", [id("vsInvalid")])), id("unannLen"))]),
                            ),
                        ),
                    ],
                },
            ],
        });
        expect(native).toBe(1.5 * 10.0 + 4.75 + (1.5 + 4.75) + (0 + 0 + 2));
    });

    it("supports map_values for Array<Int64> (let, return, empty/invalid) preserving 64-bit values and order", async () => {
        const { native } = await compileAndExecBoth({
            k: "mod",
            n: "map_values_i64",
            ds: [
                {
                    k: "fn",
                    n: "extractI64",
                    ps: [{ k: "p", n: "m", t: T_INT }],
                    fx: ["pure"],
                    rt: T_ARR(T_INT64),
                    b: [call("map_values", [id("m")])],
                },
                {
                    k: "fn",
                    n: "main",
                    fx: ["pure"],
                    rt: T_INT64,
                    b: [
                        let_("a", T_INT64, bin("*", call("intToInt64", [lit(1000000)]), call("intToInt64", [lit(3000)]))),
                        let_("b", T_INT64, bin("*", call("intToInt64", [lit(1000000)]), call("intToInt64", [lit(7000)]))),
                        let_("a2", T_INT64, bin("*", call("intToInt64", [lit(1000000)]), call("intToInt64", [lit(5000)]))),
                        let_("m0", T_INT, call("map_new")),
                        let_("m1", T_INT, call("map_set", [id("m0"), lit("a"), id("a")])),
                        let_("m2", T_INT, call("map_set", [id("m1"), lit("b"), id("b")])),
                        let_("m3", T_INT, call("map_set", [id("m2"), lit("a"), id("a2")])),
                        let_("vs", T_ARR(T_INT64), call("map_values", [id("m3")])),
                        let_("vsRet", T_ARR(T_INT64), call("extractI64", [id("m3")])),
                        let_("vsEmpty", T_ARR(T_INT64), call("map_values", [id("m0")])),
                        let_("vsInvalid", T_ARR(T_INT64), call("map_values", [lit(0)])),
                        bin("+",
                            bin("+", bin("*", call("array_get", [id("vs"), lit(0)]), call("intToInt64", [lit(10)])), call("array_get", [id("vsRet"), lit(1)])),
                            call("intToInt64", [bin("+", call("array_length", [id("vsEmpty")]), call("array_length", [id("vsInvalid")]))]),
                        ),
                    ],
                },
            ],
        });
        expect(native).toBe(5000000000n * 10n + 7000000000n);
    });

    it("uses the value in the inner scope for map_set and map_get", async () => {
        const block = (t: unknown, v: unknown) => ({
            kind: "block", body: [let_("w", t, v), id("w")],
        });
        for (const [outer, inner, value, expected] of [
            [lit(1.5), T_INT, lit(7), 7],
            [lit(2), T_FLOAT, lit(0.5), 0.5],
            [lit(2), T_INT64, call("intToInt64", [lit(42)]), 42n],
        ] as const) {
            const { native } = await compileAndExecBoth({
                k: "mod", n: "map_scope",
                ds: [{
                    k: "fn", n: "main", fx: ["pure"], rt: inner,
                    b: [
                        let_("w", null, outer),
                        let_("m", T_INT, call("map_set", [call("map_new"), lit("x"), block(inner, value)])),
                        call("map_get", [id("m"), lit("x"), block(inner, lit(0, inner))]),
                    ],
                }],
            });
            expect(native).toBe(expected);
        }
    });

    it("uses the type of an Int64 default inside a Float function", async () => {
        const { native } = await compileAndExecBoth({
            k: "mod", n: "map_default",
            ds: [{
                k: "fn", n: "main", fx: ["pure"], rt: T_FLOAT,
                b: [call("int64ToFloat", [call("map_get", [call("map_new"), lit("x"), call("intToInt64", [lit(42)])])])],
            }],
        });
        expect(native).toBe(42);
    });

    for (const [type, value, expected] of [
        [T_FLOAT, lit(2.25), 2.25],
        [T_INT64, lit("5000000000", T_INT64), 5000000000n],
    ] as const) {
        it(`preserves ${type.n} elements through inferred and nested map_values calls`, async () => {
            const values = () => call("map_values", [id("m")]);
            const first = (xs: unknown) => call("array_get", [xs, lit(0)]);
            for (const body of [
                [first(values())],
                [let_("vs", null, values()), first(id("vs"))],
                [let_("vs", T_ARR(type), call("array_reverse", [values()])), first(id("vs"))],
                [first(call("array_slice", [values(), lit(0), lit(1)]))],
                [first(call("array_push", [values(), value]))],
                [first(call("array_set", [values(), lit(0), value]))],
                [first(call("array_concat", [values(), values()]))],
            ]) {
                const { native } = await compileAndExecBoth({
                    k: "mod", n: "map_nested",
                    ds: [{
                        k: "fn", n: "main", fx: ["pure"], rt: type,
                        b: [let_("m", T_INT, call("map_set", [call("map_new"), lit("x"), value])), ...body],
                    }],
                });
                expect(native).toBe(expected);
            }
        });

        it(`unboxes ${type.n} map values across functions, lambdas, and enum fields`, async () => {
            const array = T_ARR(type);
            const first = (xs: unknown) => call("array_get", [xs, lit(0)]);
            const values = () => call("map_values", [id("handle")]);
            const params = [{ k: "p", n: "handle", t: T_INT }];
            const lambda = () => ({ k: "lam", ps: params, b: [values()] });
            const wrap = {
                k: "en", n: "Wrap",
                vs: [{ k: "var", n: "Items", fs: [{ k: "f", n: "xs", t: array }] }],
            };
            const unwrap = {
                kind: "match",
                target: { k: "ec", en: "Wrap", vr: "Items", fs: [{ k: "fi", n: "xs", v: values() }] },
                arms: [{
                    kind: "arm",
                    pattern: { kind: "constructor", name: "Items", fields: [{ kind: "binding", name: "vs" }] },
                    body: [first(id("vs"))],
                }],
            };
            for (const body of [
                [let_("vs", null, values()), first(id("vs"))],
                [let_("read", { k: "ft", ps: [T_INT], fx: ["pure"], rt: array }, lambda()), first(call("read", [id("handle")]))],
                [
                    let_("rows", T_ARR(array), call("array_map", [{ kind: "array", elements: [id("handle")] }, lambda()])),
                    first(first(id("rows"))),
                ],
                [unwrap],
            ]) {
                const { native } = await compileAndExecBoth({
                    k: "mod", n: "map_context",
                    ds: [
                        wrap,
                        { k: "fn", n: "readFirst", ps: params, fx: ["pure"], rt: type, b: body },
                        {
                            k: "fn", n: "main", fx: ["pure"], rt: type,
                            b: [call("readFirst", [call("map_set", [call("map_new"), lit("x"), value])])],
                        },
                    ],
                });
                expect(native).toBe(expected);
            }
        });

        it(`keeps user functions named like internal ${type.n} helpers independent`, async () => {
            const suffix = type === T_FLOAT ? "f64" : "i64";
            const { native } = await compileAndExecBoth({
                k: "mod", n: "map_names",
                ds: [
                    ...["map_set", "map_get", "map_values"].map(name => ({
                        k: "fn", n: name + "_" + suffix, fx: ["pure"], rt: T_INT, b: [lit(7)],
                    })),
                    {
                        k: "fn", n: "main", fx: ["pure"], rt: type,
                        b: [
                            let_("m", T_INT, call("map_set", [call("map_new"), lit("x"), value])),
                            let_("vs", T_ARR(type), call("map_values", [id("m")])),
                            call("map_get", [id("m"), lit("x"), call("array_get", [id("vs"), lit(0)])]),
                        ],
                    },
                ],
            });
            expect(native).toBe(expected);
        });
    }

    it("respects user functions that shadow map builtins", async () => {
        const params = [
            { k: "p", n: "m", t: T_INT }, { k: "p", n: "key", t: T_STR }, { k: "p", n: "v", t: T_FLOAT },
        ];
        const { native } = await compileAndExecBoth({
            k: "mod", n: "map_shadow",
            ds: [
                { k: "fn", n: "map_set", ps: params, fx: ["pure"], rt: T_INT, b: [lit(12)] },
                { k: "fn", n: "map_get", ps: params, fx: ["pure"], rt: T_FLOAT, b: [id("v")] },
                {
                    k: "fn", n: "map_values", ps: params.slice(0, 1), fx: ["pure"], rt: T_ARR(T_FLOAT),
                    b: [{ kind: "array", elements: [lit(3.5)] }],
                },
                {
                    k: "fn", n: "main", fx: ["pure"], rt: T_FLOAT,
                    b: [
                        let_("m", T_INT, call("map_set", [lit(0), lit("x"), lit(0.5)])),
                        let_("vs", T_ARR(T_FLOAT), call("map_values", [id("m")])),
                        bin("+", call("intToFloat", [id("m")]),
                            bin("+", call("map_get", [id("m"), lit("x"), lit(2.5)]), call("array_get", [id("vs"), lit(0)]))),
                    ],
                },
            ],
        });
        expect(native).toBe(18);
    });

    it("preserves string-encoded Int64 constants stored in a map", async () => {
        const { native } = await compileAndExecBoth({
            k: "mod", n: "map_constant",
            ds: [
                { k: "const", n: "large", t: T_INT64, v: lit("9007199254740993", T_INT64) },
                {
                    k: "fn", n: "main", fx: ["pure"], rt: T_INT64,
                    b: [
                        let_("m", T_INT, call("map_set", [call("map_new"), lit("x"), id("large")])),
                        call("map_get", [id("m"), lit("x"), lit(0, T_INT64)]),
                    ],
                },
            ],
        });
        expect(native).toBe(9007199254740993n);
    });

    it("rejects a map_get default that conflicts with the declared result", async () => {
        const result = await check({
            k: "mod", n: "map_wrong_default",
            ds: [{
                k: "fn", n: "main", fx: ["pure"], rt: T_FLOAT,
                b: [call("map_get", [call("map_new"), lit("x"), lit(0, T_INT64)])],
            }],
        });
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.errors).toContainEqual(expect.objectContaining({ error: "type_mismatch" }));
    });

    it("preserves existing 32-bit map ABI and untyped mixed-type handle semantics", async () => {
        const { native } = await compileAndExecBoth({
            k: "mod",
            n: "map_32bit_mixed_preserved",
            ds: [{
                k: "fn",
                n: "main",
                fx: ["pure"],
                rt: T_BOOL,
                b: [
                    let_("m", T_INT, call("map_set", [call("map_new"), lit("k"), lit("hello")])),
                    // Untyped 32-bit handle: storing String and reading as Int returns raw positive pointer
                    bin(">", call("map_get", [id("m"), lit("k"), lit(-1)]), lit(0)),
                ],
            }],
        });
        expect(native).toBe(1);
    });

    // A whole-number default with a Float type (0.0 serializes as 0) compiles through raw
    // Stage 2 main(). Without the type it is an Int, and both checkers reject the Float let.
    const gapModule = (dflt: unknown) => ({
            k: "mod",
            n: "gap_float_raw_stage2",
            ds: [{
                k: "fn",
                n: "main",
                fx: ["pure"],
                rt: T_INT,
                b: [
                    let_("m", T_INT, call("map_set", [call("map_new"), lit("pi"), lit(3.14)])),
                    let_("v", T_FLOAT, call("map_get", [id("m"), lit("pi"), dflt])),
                    call("floatToInt", [id("v")]),
                ],
            }],
        });
    const runRawMain = (mod: unknown) => {
        const compilerBytes = readFileSync(resolve(process.cwd(), "dist/compiler.wasm"));
        const state: RuntimeState = { outputParts: [], instance: null, rawBytesOut: true };
        const adapter = {
            readFile: () => ({ ok: true as const, data: JSON.stringify(mod) }),
        } as unknown as EdictHostAdapter;
        const compilerInst = new WebAssembly.Instance(
            new WebAssembly.Module(compilerBytes as BufferSource),
            createHostImports(state, adapter),
        );
        state.instance = compilerInst;
        const rc = (compilerInst.exports.main as () => number)();
        return { rc, state };
    };

    // check() rejects an Int default for a Float let. The check of Stage 2 accepts it, as on
    // 2.3.0 (ADR 0004: it accepts what 2.3.0 accepted), and the let decides the width.
    it("accepts a whole-number map_get default for a Float let in raw Stage 2 main(), as 2.3.0 did", async () => {
        const mod = gapModule(lit(0));
        const { rc, state } = runRawMain(mod);
        expect(rc).toBe(0);
        const emitted = new WebAssembly.Instance(new WebAssembly.Module(state.outputBytes! as BufferSource), {});
        expect((emitted.exports.main as () => number)()).toBe(3);
        expect((await check(mod)).ok).toBe(false);
    });

    it("handles raw Stage 2 main() Float map_get with a whole-number Float default (GAP 1 probe shape)", () => {
        const { rc, state } = runRawMain(gapModule(lit(0, T_FLOAT)));
        expect(rc).toBe(0);
        expect(state.outputBytes).toBeDefined();

        const emittedMod = new WebAssembly.Module(state.outputBytes! as BufferSource);
        const emittedInst = new WebAssembly.Instance(emittedMod, {});
        expect((emittedInst.exports.main as () => number)()).toBe(3);
    });
});

// ── Map value types through blocks, branches, arms and other functions ──────
// Full-AST builders: block, match and lambda nodes have no compact shorthand here.
let fseq = 0;
const fid = (): string => `mvt_${++fseq}`;
type N = Record<string, unknown>;
const F = {
    lit: (value: unknown): N => ({ kind: "literal", id: fid(), value }),
    flt: (value: number): N => ({ kind: "literal", id: fid(), value, type: { kind: "basic", name: "Float" } }),
    id: (name: string): N => ({ kind: "ident", id: fid(), name }),
    call: (fn: string, ...args: N[]): N => ({ kind: "call", id: fid(), fn: { kind: "ident", id: fid(), name: fn }, args }),
    let: (name: string, value: N): N => ({ kind: "let", id: fid(), name, value }),
    eq: (left: N, right: N): N => ({ kind: "binop", id: fid(), op: "==", left, right }),
    add: (left: N, right: N): N => ({ kind: "binop", id: fid(), op: "+", left, right }),
    block: (...body: N[]): N => ({ kind: "block", id: fid(), body }),
    if: (t: N[], e: N[]): N => ({ kind: "if", id: fid(), condition: { kind: "binop", id: fid(), op: "==", left: F.lit(1), right: F.lit(1) }, then: t, else: e }),
    match: (pattern: N, body: N[]): N => ({ kind: "match", id: fid(), target: F.lit(0), arms: [{ kind: "arm", id: fid(), pattern, body }] }),
    interp: (...parts: N[]): N => ({ kind: "string_interp", id: fid(), parts }),
    lam: (params: string[], body: N[]): N => ({ kind: "lambda", id: fid(), params: params.map(name => ({ kind: "param", id: fid(), name })), body }),
    fn: (name: string, params: [string, string][], ret: string, body: N[]): N => ({
        kind: "fn", id: fid(), name, effects: ["pure"], contracts: [], body, export: name === "main",
        params: params.map(([n, t]) => ({ kind: "param", id: fid(), name: n, type: { kind: "basic", name: t } })),
        returnType: { kind: "basic", name: ret },
    }),
    mod: (...definitions: N[]): N => ({ kind: "module", id: fid(), name: "mvt", imports: [], definitions }),
};
const W = {
    Float: { v: () => F.flt(1.5), other: () => F.flt(3.5), zero: () => F.flt(0), out: 1.5 },
    Int64: { v: () => F.call("intToInt64", F.lit(1)), other: () => F.call("intToInt64", F.lit(3)), zero: () => F.call("intToInt64", F.lit(0)), out: 1n },
} as const;
type Wide = keyof typeof W;
/** Places that bind `x` before their result: a block, a match arm, a binding arm, an if branch. */
const PLACES: Record<string, (body: () => N[]) => N> = {
    block: b => F.block(...b()),
    arm: b => F.match({ kind: "wildcard" }, b()),
    "binding arm": b => F.match({ kind: "binding", name: "z" }, b()),
    "if branch": b => F.if(b(), b()),
};
const mapValuesOf = (v: N): N => F.call("map_values", F.call("map_set", F.call("map_new"), F.lit("k"), v));

/** check + compile on both entry points, 0 imports, V8 and interpreter agree; returns main() */
async function runMain(m: N, ret: "Bool" | "Float" | "Int64" | "Int" | "String"): Promise<unknown> {
    const ck = await check(m);
    expect(ck.ok, ck.ok ? "" : JSON.stringify(ck.errors)).toBe(true);
    if (!ck.ok) throw new Error("check failed");
    const a = compile(ck.module!, { typeInfo: ck.typeInfo });
    const b = checkAndCompileWithSelfHosted(m as never);
    expect(a.ok, a.ok ? "" : JSON.stringify(a.errors)).toBe(true);
    expect(b?.ok, b?.ok ? "" : JSON.stringify(b?.errors)).toBe(true);
    if (!a.ok || !b?.ok) throw new Error("compile failed");
    expect(Buffer.from(b.wasm).equals(Buffer.from(a.wasm))).toBe(true);
    expect(WebAssembly.validate(a.wasm as BufferSource)).toBe(true);
    const wm = new WebAssembly.Module(a.wasm as BufferSource);
    expect(WebAssembly.Module.imports(wm)).toEqual([]);
    const read = (inst: WebAssembly.Instance, v: unknown): unknown => {
        if (ret === "Bool") return Number(v);
        if (ret !== "String") return v;
        const mem = inst.exports.memory as WebAssembly.Memory;
        const p = v as number;
        const n = new DataView(mem.buffer).getInt32(p, true);
        return new TextDecoder().decode(new Uint8Array(mem.buffer, p + 4, n));
    };
    const nat = new WebAssembly.Instance(wm, {});
    const itp = wasmInstantiate(a.wasm, {}, { maxSteps: 10_000_000 }).instance;
    const r1 = read(nat, (nat.exports.main as () => unknown)());
    const r2 = read(itp, (itp.exports.main as () => unknown)());
    expect(r2).toEqual(r1);
    return r1;
}

describe("Persistent Map - value types through blocks, branches and functions", () => {
    for (const w of ["Float", "Int64"] as Wide[]) {
        it(`${w}: map_values inside a block, arm or if branch keeps the value width`, async () => {
            for (const [place, wrap] of Object.entries(PLACES)) {
                for (const shadow of [false, true]) {
                    const body = () => [F.let("x", W[w].v()), mapValuesOf(F.id("x"))];
                    const m = F.mod(F.fn("main", [], "Bool", [
                        ...(shadow ? [F.let("x", W[w].other())] : []),
                        F.call("array_contains", wrap(body), W[w].v()),
                    ]));
                    expect(await runMain(m, "Bool"), `${place}${shadow ? " shadowing" : ""}`).toBe(1);
                }
            }
        });

        it(`${w}: a map value computed in a block, arm or if branch keeps its width`, async () => {
            for (const [place, wrap] of Object.entries(PLACES)) {
                const val = () => wrap(() => [F.let("x", W[w].v()), F.id("x")]);
                for (const [shape, body] of [
                    ["inline", [F.call("array_contains", mapValuesOf(val()), W[w].v())]],
                    ["value let", [F.let("v", val()), F.call("array_contains", mapValuesOf(F.id("v")), W[w].v())]],
                    ["map let", [F.let("m", F.call("map_set", F.call("map_new"), F.lit("k"), val())),
                        F.call("array_contains", F.call("map_values", F.id("m")), W[w].v())]],
                ] as [string, N[]][]) {
                    expect(await runMain(F.mod(F.fn("main", [], "Bool", body)), "Bool"), `${place} ${shape}`).toBe(1);
                }
                const get = F.call("map_get", F.call("map_set", F.call("map_new"), F.lit("k"), val()), F.lit("k"), W[w].zero());
                expect(await runMain(F.mod(F.fn("main", [], w, [get])), w), `${place} map_get`).toBe(W[w].out);
            }
        });

        it(`${w}: array_contains on map_values of an untyped map parameter takes the needle's width`, async () => {
            const m = F.mod(
                F.fn("mk", [], "Int", [F.call("map_set", F.call("map_new"), F.lit("k"), W[w].v())]),
                F.fn("has", [["m", "Int"], ["x", w]], "Bool", [F.call("array_contains", F.call("map_values", F.id("m")), F.id("x"))]),
                F.fn("main", [], "Bool", [F.call("has", F.call("mk"), W[w].v())]),
            );
            expect(await runMain(m, "Bool")).toBe(1);
        });
    }

    it("Float: array_get on map_values of a block value keeps the width", async () => {
        const val = F.block(F.let("x", W.Float.v()), F.id("x"));
        const m = F.mod(F.fn("main", [], "Bool", [F.eq(F.call("array_get", mapValuesOf(val), F.lit(0)), W.Float.v())]));
        expect(await runMain(m, "Bool")).toBe(1);
    });

    // A map is an untyped handle: one write's type says nothing about the other values.
    // These keep main's result (and c1e4d01's, where main emits invalid wasm).
    describe("maps whose values have different types", () => {
        const two = (a: N, b: N) => F.call("map_values", F.call("map_set", F.call("map_set", F.call("map_new"), F.lit("a"), a), F.lit("b"), b));
        it("an Int needle does not match a String value", async () => {
            expect(await runMain(F.mod(F.fn("main", [], "Bool", [F.call("array_contains", two(F.lit(0), F.lit("ab")), F.lit(1))])), "Bool")).toBe(0);
            expect(await runMain(F.mod(F.fn("main", [], "Bool", [F.call("array_contains", two(F.lit(10000000), F.lit("ab")), F.lit(10000001))])), "Bool")).toBe(0);
        });
        it("an Int value next to a Bool interpolates as a number", async () => {
            const e = F.interp(F.call("array_get", two(F.lit(7), F.lit(true)), F.lit(0)));
            expect(await runMain(F.mod(F.fn("main", [], "String", [e])), "String")).toBe("7");
        });
        it("a Float or Int64 value next to a Bool keeps its width", async () => {
            const get0 = (v: N) => F.call("array_get", two(v, F.lit(false)), F.lit(0));
            expect(await runMain(F.mod(F.fn("main", [], "Float", [get0(W.Float.v())])), "Float")).toBe(1.5);
            expect(await runMain(F.mod(F.fn("main", [], "Int64", [get0(F.call("intToInt64", F.lit(8)))])), "Int64")).toBe(8n);
        });
    });

    it("a user function named like the unboxing helper keeps its own name", async () => {
        const m = F.mod(
            F.fn("#map_unbox", [["a", "Int"]], "Int", [F.lit(7)]),
            F.fn("main", [], "Int", [F.add(F.call("#map_unbox", F.lit(0)),
                F.call("array_length", mapValuesOf(F.flt(1.5))))]),
        );
        expect(await runMain(m, "Int")).toBe(8);
        const m2 = F.mod(
            F.fn("#map_unbox", [["a", "Int"]], "Int", [F.lit(7)]),
            F.fn("main", [], "Bool", [F.call("array_contains", mapValuesOf(F.flt(1.5)), F.flt(1.5))]),
        );
        expect(await runMain(m2, "Bool")).toBe(1);
    });
});

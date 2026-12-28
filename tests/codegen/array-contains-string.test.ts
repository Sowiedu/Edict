// =============================================================================
// array_contains on String arrays compares text, not pointers
// =============================================================================
// Before this fix Stage 2 compared String elements by pointer, so a string
// built at runtime (toLowerCase, string_trim, substring, string_concat) never
// matched an equal literal. Other element types keep their own helpers.

import { describe, it, expect } from "vitest";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import { checkAndCompileWithSelfHosted } from "../../src/codegen/self-hosted-compiler.js";
import { runDirect } from "../../src/codegen/runner.js";
import { wasmInstantiate } from "../../src/codegen/wasm-interpreter.js";
import type { EdictModule, Expression, FunctionDef } from "../../src/ast/nodes.js";
import type { TypeExpr } from "../../src/ast/types.js";

const TInt: TypeExpr = { kind: "basic", name: "Int" };
const TBool: TypeExpr = { kind: "basic", name: "Bool" };
const TStr: TypeExpr = { kind: "basic", name: "String" };
const TArrStr = { kind: "array", element: TStr } as TypeExpr;

let seq = 0;
const uid = (): string => `acs_${++seq}`;
const lit = (value: number | boolean | string): Expression => ({ kind: "literal", id: uid(), value });
const id = (name: string): Expression => ({ kind: "ident", id: uid(), name });
const call = (fn: string, ...args: Expression[]): Expression => ({ kind: "call", id: uid(), fn: id(fn), args });
const arr = (xs: (string | number | boolean)[]): Expression => ({ kind: "array", id: uid(), elements: xs.map(lit) });
const fn = (name: string, params: [string, TypeExpr][], ret: TypeExpr, body: Expression[], exp = true): FunctionDef => ({
    kind: "fn", id: uid(), name,
    params: params.map(([n, t]) => ({ kind: "param", id: uid(), name: n, type: t })),
    effects: ["pure"], returnType: ret, contracts: [], body,
    ...(exp ? { export: true } : {}),
} as FunctionDef);
const mod = (defs: FunctionDef[]): EdictModule => ({ kind: "module", id: uid(), name: "acs", imports: [], definitions: defs });

async function build(m: EdictModule): Promise<Uint8Array> {
    const ck = await check(m);
    expect(ck.ok, ck.ok ? "" : JSON.stringify(ck.errors)).toBe(true);
    if (!ck.ok) throw new Error("check failed");
    const a = compile(ck.module, { typeInfo: ck.typeInfo });
    const b = checkAndCompileWithSelfHosted(m);
    expect(a.ok, a.ok ? "" : JSON.stringify(a.errors)).toBe(true);
    expect(b?.ok, b?.ok ? "" : JSON.stringify(b?.errors)).toBe(true);
    if (!a.ok || !b?.ok) throw new Error("compile failed");
    expect(Buffer.from(b.wasm).equals(Buffer.from(a.wasm))).toBe(true);
    return a.wasm;
}

type Inst = { exports: Record<string, unknown> };
function writeStr(inst: Inst, s: string): number {
    const mem = inst.exports.memory as WebAssembly.Memory;
    const enc = new TextEncoder().encode(s);
    const p = (inst.exports.__alloc as (n: number) => number)(4 + enc.length);
    new DataView(mem.buffer).setInt32(p, enc.length, true);
    new Uint8Array(mem.buffer, p + 4, enc.length).set(enc);
    return p;
}
/** Runs `name(a, b)` over string pairs on V8 and on the interpreter; both must agree. */
function runBoth(wasm: Uint8Array, name: string, pairs: [string, string][]): number[] {
    const outs = [
        new WebAssembly.Instance(new WebAssembly.Module(wasm)) as Inst,
        wasmInstantiate(wasm, {}, { maxSteps: 10_000_000 }).instance as Inst,
    ].map(inst => pairs.map(([a, b]) =>
        Number((inst.exports[name] as (x: number, y: number) => number)(writeStr(inst, a), writeStr(inst, b)))));
    expect(outs[1]).toEqual(outs[0]);
    return outs[0]!;
}

const LITS = ["alpha", "", "café", "四🚀", "x".repeat(40)];
const has = (s: string) => (LITS.includes(s) ? 1 : 0);
const ss: [string, TypeExpr][] = [["a", TStr], ["b", TStr]];

describe("array_contains on String arrays compares text", () => {
    it("matches strings built at runtime, misses stay misses", async () => {
        const contains = (e: Expression) => [call("array_contains", arr(LITS), e)];
        const wasm = await build(mod([
            fn("viaConcat", ss, TBool, contains(call("string_concat", id("a"), id("b")))),
            fn("viaLower", ss, TBool, contains(call("toLowerCase", id("a")))),
            fn("viaTrim", ss, TBool, contains(call("string_trim", id("a")))),
            fn("viaSub", ss, TBool, contains(call("substring", id("a"), lit(1), lit(6)))),
        ]));
        const concat: [string, string][] = [["al", "pha"], ["", ""], ["caf", "é"], ["四", "🚀"], ["x".repeat(20), "x".repeat(20)],
            ["alp", "ha!"], ["alph", ""], ["", "alphaa"], ["四", ""], ["cafe", ""]];
        expect(runBoth(wasm, "viaConcat", concat)).toEqual(concat.map(([a, b]) => has(a + b)));
        const lower: [string, string][] = [["ALPHA", ""], ["AlPhA", ""], ["CAFé", ""], ["", ""], ["BETA", ""]];
        expect(runBoth(wasm, "viaLower", lower)).toEqual([1, 1, 1, 1, 0]);
        const trim: [string, string][] = [[" alpha ", ""], ["\talpha\n", ""], ["   ", ""], [" café", ""], [" alp ha ", ""]];
        expect(runBoth(wasm, "viaTrim", trim)).toEqual([1, 1, 1, 1, 0]);
        const sub: [string, string][] = [["xalphax", ""], ["yalphay", ""], ["xalphbx", ""]];
        expect(runBoth(wasm, "viaSub", sub)).toEqual([1, 1, 0]);
    });

    it("String arrays from params, array_push, array_slice and string_split", async () => {
        const wasm = await build(mod([
            fn("inParam", [["xs", TArrStr], ["s", TStr]], TBool, [call("array_contains", id("xs"), id("s"))], false),
            fn("viaParam", ss, TBool, [call("inParam", arr(["a", "key"]), call("string_concat", id("a"), id("b")))]),
            fn("viaPush", ss, TBool, [call("array_contains",
                call("array_push", arr(["a"]), call("string_concat", id("a"), id("b"))), lit("key"))]),
            fn("viaSlice", ss, TBool, [call("array_contains",
                call("array_slice", arr(["a", "key", "b"]), lit(1), lit(3)), call("string_concat", id("a"), id("b")))]),
            fn("viaSplit", ss, TBool, [call("array_contains", call("string_split", id("a"), lit(",")), id("b"))]),
        ]));
        const kv: [string, string][] = [["k", "ey"], ["ke", "y"], ["k", "e"], ["", ""]];
        expect(runBoth(wasm, "viaParam", kv)).toEqual([1, 1, 0, 0]);
        expect(runBoth(wasm, "viaPush", kv)).toEqual([1, 1, 0, 0]);
        expect(runBoth(wasm, "viaSlice", kv)).toEqual([1, 1, 0, 0]);
        const split: [string, string][] = [["a,key,b", "key"], ["a,key,b", "ke"], [",x", ""], ["四,🚀", "🚀"], ["a", "b"]];
        expect(runBoth(wasm, "viaSplit", split)).toEqual([1, 0, 1, 1, 0]);
    });

    it("Int, Bool and Float arrays keep working", async () => {
        const T = (name: "Int" | "Bool" | "Float"): TypeExpr => ({ kind: "basic", name });
        const wasm = await build(mod([
            fn("i", [["x", TInt]], TBool, [call("array_contains", arr([1, 2, 3]), id("x"))]),
            fn("b", [["x", TBool]], TBool, [call("array_contains", arr([true]), id("x"))]),
            fn("f", [["x", T("Float")]], TBool, [call("array_contains",
                { kind: "array", id: uid(), elements: [1.5, 2.5].map(v => ({ kind: "literal", id: uid(), value: v, type: T("Float") })) } as Expression,
                id("x"))]),
        ]));
        for (const inst of [new WebAssembly.Instance(new WebAssembly.Module(wasm)) as Inst, wasmInstantiate(wasm).instance as Inst]) {
            const e = inst.exports as Record<string, (x: number) => number>;
            expect([e.i!(2), e.i!(4)].map(Number)).toEqual([1, 0]);
            expect([e.b!(1), e.b!(0)].map(Number)).toEqual([1, 0]);
            expect([e.f!(2.5), e.f!(2.0)].map(Number)).toEqual([1, 0]);
        }
    });

    it("a user-defined array_contains still wins", async () => {
        const wasm = await build(mod([
            fn("array_contains", [["xs", TArrStr], ["s", TStr]], TBool, [lit(false)], false),
            fn("g", ss, TBool, [call("array_contains", arr(["alpha"]), id("a"))]),
        ]));
        expect(runBoth(wasm, "g", [["alpha", ""], ["x", ""]])).toEqual([0, 0]);
    });

    it("main-entry programs print the text-compare result", async () => {
        const m = mod([{
            ...fn("main", [], TInt, [
                call("print", call("boolToString", call("array_contains", arr(["alpha"]), call("toLowerCase", lit("ALPHA"))))),
                call("print", call("boolToString", call("array_contains", arr(["alpha"]), call("substring", lit("xalphax"), lit(1), lit(6))))),
                lit(0),
            ], false),
            effects: ["io"],
        } as FunctionDef]);
        expect((await runDirect(await build(m), "main")).output).toBe("truetrue");
    });
});

// -----------------------------------------------------------------------------
// Matrix: where the String array comes from x where the needle comes from.
// Every array holds a runtime-built "alpha" (toLowerCase of a parameter), so a
// pointer compare can never pass by accident.
// -----------------------------------------------------------------------------
const TOptArrStr: TypeExpr = { kind: "option", inner: TArrStr };
const TRec: TypeExpr = { kind: "named", name: "AcsRec" };
type Wrap = (k: (ref: Expression) => Expression) => Expression[];
const lam = (params: [string, TypeExpr | undefined][], body: Expression[]): Expression => ({
    kind: "lambda", id: uid(),
    params: params.map(([n, t]) => ({ kind: "param", id: uid(), name: n, ...(t ? { type: t } : {}) })),
    body,
} as Expression);
const letE = (name: string, value: Expression, type?: TypeExpr): Expression =>
    ({ kind: "let", id: uid(), name, value, ...(type ? { type } : {}) } as Expression);
const acc = (target: Expression, field: string): Expression => ({ kind: "access", id: uid(), target, field } as Expression);
const tup = (...elements: Expression[]): Expression => ({ kind: "tuple_expr", id: uid(), elements } as Expression);
const rec = (xs: Expression, n: Expression): Expression => ({
    kind: "record_expr", id: uid(), name: "AcsRec",
    fields: [{ kind: "field_init", name: "xs", value: xs }, { kind: "field_init", name: "n", value: n }],
} as Expression);
const matchSome = (target: Expression, v: string, body: Expression): Expression => ({
    kind: "match", id: uid(), target,
    arms: [
        { kind: "arm", id: uid(), pattern: { kind: "constructor", name: "Some", fields: [{ kind: "binding", name: v }] }, body: [body] },
        { kind: "arm", id: uid(), pattern: { kind: "wildcard" }, body: [lit(false)] },
    ],
} as Expression);
const simple = (e: () => Expression): Wrap => k => [k(e())];

// Array value: ["alpha" built at runtime from u, "zz"].
const arrVal = (): Expression => ({ kind: "array", id: uid(), elements: [call("acsLow", id("u")), lit("zz")] } as Expression);
const ARR: Record<string, Wrap> = {
    literal: simple(arrVal),
    param: simple(() => id("xs")),
    let: k => [letE("aL", arrVal()), k(id("aL"))],
    letTyped: k => [letE("aT", arrVal(), TArrStr), k(id("aT"))],
    call: simple(() => call("acsMkArr", id("u"))),
    builtin: simple(() => call("string_split", call("string_concat", call("acsLow", id("u")), lit(",zz")), lit(","))),
    mapNamed: simple(() => call("array_map", { kind: "array", id: uid(), elements: [id("u"), lit("ZZ")] } as Expression, id("acsLow"))),
    mapLambda: simple(() => call("array_map", { kind: "array", id: uid(), elements: [id("u"), lit("ZZ")] } as Expression,
        lam([["s", TStr]], [call("toLowerCase", id("s"))]))),
    filterMap: simple(() => call("array_filter", call("array_map", { kind: "array", id: uid(), elements: [id("u"), lit("ZZ")] } as Expression, id("acsLow")),
        lam([["s", TStr]], [lit(true)]))),
    reverseMap: simple(() => call("array_reverse", call("array_map", { kind: "array", id: uid(), elements: [id("u"), lit("ZZ")] } as Expression, id("acsLow")))),
    sortMap: simple(() => call("array_sort", call("array_map", { kind: "array", id: uid(), elements: [id("u"), lit("ZZ")] } as Expression, id("acsLow")), lam([["p", TStr], ["q", TStr]], [call("string_compare_locale", id("p"), id("q"))]))),
    sliceMap: simple(() => call("array_slice", call("array_map", { kind: "array", id: uid(), elements: [id("u"), lit("ZZ")] } as Expression, id("acsLow")), lit(0), lit(2))),
    concatMap: simple(() => call("array_concat", call("array_map", { kind: "array", id: uid(), elements: [id("u"), lit("ZZ")] } as Expression, id("acsLow")), call("array_map", { kind: "array", id: uid(), elements: [lit("YY")] } as Expression, id("acsLow")))),
    pushMap: simple(() => call("array_push", call("array_map", { kind: "array", id: uid(), elements: [id("u"), lit("ZZ")] } as Expression, id("acsLow")), lit("yy"))),
    mapLambdaUntyped: simple(() => call("array_map", { kind: "array", id: uid(), elements: [id("u"), lit("ZZ")] } as Expression,
        lam([["s", undefined]], [call("toLowerCase", id("s"))]))),
    mapLambdaLet: simple(() => call("array_map", { kind: "array", id: uid(), elements: [id("u"), lit("ZZ")] } as Expression,
        lam([["s", TStr]], [letE("t", call("toLowerCase", id("s"))), id("t")]))),
    block: simple(() => ({ kind: "block", id: uid(), body: [letE("bA", call("array_map", { kind: "array", id: uid(), elements: [id("u"), lit("ZZ")] } as Expression, id("acsLow"))), id("bA")] } as Expression)),
    lambdaBoundUntyped: k => [call("array_get", call("array_map",
        { kind: "array", id: uid(), elements: [arrVal()] } as Expression, lam([["lU", undefined]], [k(id("lU"))])), lit(0))],
    record: simple(() => acc(rec(arrVal(), lit("")), "xs")),
    recordCall: simple(() => acc(call("acsMkRec", id("u")), "xs")),
    tuple: simple(() => acc(tup(arrVal(), lit(1)), "0")),
    matchBound: k => [matchSome(call("acsMkOpt", id("u")), "mA", k(id("mA")))],
    lambdaBound: k => [call("array_get", call("array_map",
        { kind: "array", id: uid(), elements: [arrVal()] } as Expression, lam([["lA", TArrStr]], [k(id("lA"))])), lit(0))],
};
// Needle value: lowercase of w, or the literal "alpha".
const ndl = (): Expression => call("acsLow", id("w"));
const NDL: Record<string, Wrap> = {
    literal: simple(() => lit("alpha")),
    param: simple(() => id("n")),
    let: k => [letE("nL", ndl()), k(id("nL"))],
    call: simple(ndl),
    builtin: simple(() => call("toLowerCase", id("w"))),
    hofGet: simple(() => call("array_get", call("array_map", { kind: "array", id: uid(), elements: [id("w")] } as Expression, id("acsLow")), lit(0))),
    hofReduce: simple(() => call("array_reduce", { kind: "array", id: uid(), elements: [id("w")] } as Expression, lit(""),
        lam([["accS", TStr], ["s", TStr]], [call("toLowerCase", id("s"))]))),
    hofFind: k => [matchSome(call("array_find", call("array_map", { kind: "array", id: uid(), elements: [id("w")] } as Expression, id("acsLow")),
        lam([["s", TStr]], [lit(true)])), "fN", k(id("fN")))],
    hofGetLambda: simple(() => call("array_get", call("array_map", { kind: "array", id: uid(), elements: [id("w")] } as Expression,
        lam([["s", undefined]], [call("toLowerCase", id("s"))])), lit(0))),
    tupleNested: simple(() => acc(tup(arrVal(), ndl(), lit(2.5)), "1")),
    lambdaBoundUntyped: k => [call("array_get", call("array_map",
        { kind: "array", id: uid(), elements: [ndl()] } as Expression, lam([["lV", undefined]], [k(id("lV"))])), lit(0))],
    record: simple(() => acc(rec(arrVal(), ndl()), "n")),
    recordCall: simple(() => acc(call("acsMkRec", id("w")), "n")),
    tuple: simple(() => acc(tup(lit(1), ndl()), "1")),
    matchBound: k => [matchSome(call("acsMkOptS", id("w")), "mN", k(id("mN")))],
    lambdaBound: k => [call("array_get", call("array_map",
        { kind: "array", id: uid(), elements: [ndl()] } as Expression, lam([["lN", TStr]], [k(id("lN"))])), lit(0))],
};

describe("array_contains on Strings: array source x needle source", () => {
    it("compares text for every combination", async () => {
        const defs: FunctionDef[] = [
            { kind: "record", id: uid(), name: "AcsRec", fields: [
                { kind: "field", id: uid(), name: "xs", type: TArrStr },
                { kind: "field", id: uid(), name: "n", type: TStr },
            ] } as unknown as FunctionDef,
            fn("acsLow", [["s", TStr]], TStr, [call("toLowerCase", id("s"))], false),
            fn("acsMkArr", [["u", TStr]], TArrStr, [arrVal()], false),
            fn("acsMkRec", [["u", TStr]], TRec, [rec(arrVal(), call("acsLow", id("u")))], false),
            fn("acsMkOpt", [["u", TStr]], TOptArrStr, [{ kind: "enum_constructor", id: uid(), enumName: "Option", variant: "Some",
                fields: [{ kind: "field_init", name: "value", value: arrVal() }] } as Expression], false),
            fn("acsMkOptS", [["w", TStr]], { kind: "option", inner: TStr }, [{ kind: "enum_constructor", id: uid(), enumName: "Option", variant: "Some",
                fields: [{ kind: "field_init", name: "value", value: ndl() }] } as Expression], false),
        ];
        const names: [string, string, string][] = [];
        for (const [an, aw] of Object.entries(ARR)) for (const [nn, nw] of Object.entries(NDL)) {
            // Known Stage 2 limit: untyped lambda parameters (and captures of them) are typed Int.
            // When both the array and the needle come only from such parameters, no String type
            // is visible to the compiler. Annotate one of the lambda parameters to get text compare.
            if (an === "lambdaBoundUntyped" && nn === "lambdaBoundUntyped") continue;
            const i = names.length;
            const body = aw(a => { const inner = nw(n => call("array_contains", a, n)); return inner.length === 1 ? inner[0]! : ({ kind: "block", id: uid(), body: inner } as Expression); });
            defs.push(fn(`in${i}`, [["xs", TArrStr], ["n", TStr], ["u", TStr], ["w", TStr]], TBool, body, false));
            defs.push(fn(`c${i}`, ss.map(([, t], j) => [j ? "w" : "u", t] as [string, TypeExpr]), TBool,
                [call(`in${i}`, arrVal(), ndl(), id("u"), id("w"))]));
            names.push([`c${i}`, an, nn]);
        }
        const wasm = await build(mod(defs));
        const pairs: [string, string][] = [["ALPHA", "ALPHA"], ["ALPHA", "BETA"], ["BETA", "ALPHA"], ["", ""], ["四🚀", "四🚀"], ["ZZ", "x"], ["ALPH", "ALPHA"]];
        const bad: string[] = [];
        for (const [fname, an, nn] of names) {
            const want = pairs.map(([u, w]) => {
                const n = nn === "literal" ? "alpha" : w.toLowerCase();
                return n === u.toLowerCase() || n === "zz" ? 1 : 0;
            });
            const got = runBoth(wasm, fname, pairs);
            if (JSON.stringify(got) !== JSON.stringify(want)) bad.push(`${an} x ${nn}: got ${got} want ${want}`);
        }
        expect(bad).toEqual([]);
        expect(names.length).toBe(Object.keys(ARR).length * Object.keys(NDL).length - 1);
    });
});

describe("nested element types in tuples", () => {
    it("reads a Float tuple element that follows an array element", async () => {
        const TF: TypeExpr = { kind: "basic", name: "Float" };
        const fl = (v: number): Expression => ({ kind: "literal", id: uid(), value: v, type: TF } as Expression);
        const wasm = await build(mod([
            fn("g", [["u", TStr]], TF, [letE("t", tup(arrVal(), fl(2.5))), acc(id("t"), "1")], false),
            fn("acsLow", [["s", TStr]], TStr, [call("toLowerCase", id("s"))], false),
            fn("h", [["x", TInt]], TBool, [{ kind: "binop", id: uid(), op: "==", left: call("g", lit("A")), right: fl(2.5) } as Expression]),
        ]));
        for (const inst of [new WebAssembly.Instance(new WebAssembly.Module(wasm)) as Inst, wasmInstantiate(wasm).instance as Inst]) {
            expect(Number((inst.exports.h as (x: number) => number)(0))).toBe(1);
        }
    });
});

describe("internal helpers never share a name with user code", () => {
    const TArrInt = { kind: "array", element: TInt } as TypeExpr;
    const iff = (c: Expression, t: Expression, e: Expression): Expression => ({ kind: "if", id: uid(), condition: c, then: [t], else: [e] });
    const bin = (op: string, left: Expression, right: Expression): Expression => ({ kind: "binop", id: uid(), op, left, right } as Expression);
    const flit = (v: number): Expression => lit(v);
    const low = (s: string) => call("toLowerCase", lit(s));
    const b01 = (c: Expression) => iff(c, lit(1), lit(0));
    const buildFn = fn("build", [["xs", TArrInt], ["i", TInt]], TArrInt,
        [iff(bin(">=", id("i"), lit(5)), id("xs"), call("build", call("array_push", id("xs"), id("i")), bin("+", id("i"), lit(1))))], false);
    const catFn = fn("cat", [["s", TStr], ["i", TInt]], TStr,
        [iff(bin(">=", id("i"), lit(3)), id("s"), call("cat", call("string_concat", id("s"), low("AB")), bin("+", id("i"), lit(1))))], false);
    // Each case: the helper's name, the code that makes the compiler emit it, and the expected value.
    const CASES: [string, Expression, number][] = [
        ["array_contains_str", b01(call("array_contains", arr(["alpha", "beta"]), low("BETA"))), 1],
        ["array_get_f64", b01(bin("==", call("array_get", { kind: "array", id: uid(), elements: [flit(1.5), flit(2.5)] } as Expression, lit(1)), flit(2.5))), 1],
        ["__array_push_cow", call("array_length", call("build", { kind: "array", id: uid(), elements: [] } as Expression, lit(0))), 5],
        ["__string_concat_cow", call("string_length", call("cat", low("X"), lit(0))), 7],
        ["__string_cmp", b01(bin("<", low("ALPHA"), low("BETA"))), 1],
    ];
    // Both entries, each on V8 and the interpreter. Float arrays already compile to
    // different bytes on the two entries on main, so this compares results, not bytes.
    async function both(m: EdictModule): Promise<Uint8Array[]> {
        const ck = await check(m);
        expect(ck.ok, ck.ok ? "" : JSON.stringify(ck.errors)).toBe(true);
        if (!ck.ok) throw new Error("check failed");
        const a = compile(ck.module, { typeInfo: ck.typeInfo });
        const b = checkAndCompileWithSelfHosted(m);
        if (!a.ok || !b?.ok) throw new Error("compile failed");
        return [a.wasm, b.wasm];
    }
    const runF = (ws: Uint8Array[]): number[] => ws.flatMap(wasm => [
        new WebAssembly.Instance(new WebAssembly.Module(wasm)) as Inst,
        wasmInstantiate(wasm, {}, { maxSteps: 10_000_000 }).instance as Inst,
    ].map(inst => Number((inst.exports.f as () => number)())));

    for (const [h, trigger, want] of CASES) {
        it(`a user function named ${h} keeps its own index`, async () => {
            const wasm = await both(mod([fn(h, [], TInt, [lit(7)], false), buildFn, catFn,
                fn("f", [], TInt, [bin("+", bin("*", trigger, lit(10)), call(h))])]));
            expect(runF(wasm)).toEqual(Array(4).fill(want * 10 + 7));
        });
        it(`a parameter and a let named ${h} change nothing`, async () => {
            const g = fn("g", [[h, TInt]], TInt, [{ kind: "let", id: uid(), name: `${h}2`, type: TInt, value: id(h) } as Expression,
                bin("+", bin("*", trigger, lit(10)), id(`${h}2`))], false);
            const wasm = await both(mod([g, buildFn, catFn, fn("f", [], TInt, [call("g", lit(7))])]));
            expect(runF(wasm)).toEqual(Array(4).fill(want * 10 + 7));
        });
    }
});

describe("names bound inside an argument shadow outer names", () => {
    const TF: TypeExpr = { kind: "basic", name: "Float" };
    const TI64: TypeExpr = { kind: "basic", name: "Int64" };
    const iff = (c: Expression, t: Expression[], e: Expression[]): Expression => ({ kind: "if", id: uid(), condition: c, then: t, else: e });
    const blk = (body: Expression[]): Expression => ({ kind: "block", id: uid(), body } as Expression);
    const eqE = (l: Expression, r: Expression): Expression => ({ kind: "binop", id: uid(), op: "==", left: l, right: r } as Expression);
    const ctor = (enumName: string, variant: string, value?: Expression): Expression => ({
        kind: "enum_constructor", id: uid(), enumName, variant,
        fields: value ? [{ kind: "field_init", name: variant === "Err" ? "error" : "value", value }] : [],
    } as Expression);
    const arm = (name: string, bind: string | null, body: Expression[]) => ({
        kind: "arm", id: uid(), pattern: name === "_" ? { kind: "wildcard" } : { kind: "constructor", name, fields: bind ? [{ kind: "binding", name: bind }] : [] }, body,
    });
    const matchE = (target: Expression, arms: unknown[]): Expression => ({ kind: "match", id: uid(), target, arms } as Expression);
    const typed = (v: number | boolean | string, t: TypeExpr): Expression => ({ kind: "literal", id: uid(), value: v, type: t } as Expression);
    const b01 = (c: Expression): Expression => iff(c, [lit(1)], [lit(0)]);
    async function runMain(defs: unknown[]): Promise<number[]> {
        const m = { kind: "module", id: uid(), name: "acs", imports: [], definitions: defs } as EdictModule;
        const ck = await check(m);
        expect(ck.ok, ck.ok ? "" : JSON.stringify(ck.errors)).toBe(true);
        if (!ck.ok) throw new Error("check failed");
        const a = compile(ck.module, { typeInfo: ck.typeInfo });
        const b = checkAndCompileWithSelfHosted(m);
        if (!a.ok || !b?.ok) throw new Error("compile failed");
        return [a.wasm, b.wasm].flatMap(w => [
            new WebAssembly.Instance(new WebAssembly.Module(w)) as Inst,
            wasmInstantiate(w, {}, { maxSteps: 10_000_000 }).instance as Inst,
        ].map(inst => Number((inst.exports.main as () => number)())));
    }

    // Inner types: the type, the array element, a needle that hits and one that misses.
    // A String hit is built at runtime, so a pointer compare would miss it.
    const INNER: [string, TypeExpr, () => Expression, () => Expression, () => Expression][] = [
        ["Int", TInt, () => lit(1), () => lit(1), () => lit(2_000_000_000)],
        ["Bool", TBool, () => lit(true), () => lit(true), () => lit(false)],
        ["Float", TF, () => typed(1.5, TF), () => typed(1.5, TF), () => typed(2.5, TF)],
        ["Int64", TI64, () => typed(1, TI64), () => typed(1, TI64), () => typed(2_000_000_000, TI64)],
        ["String", TStr, () => lit("alpha"), () => call("toLowerCase", lit("ALPHA")), () => lit("beta")],
    ];
    // Each binder rebinds `x` to the inner type inside the array_contains call.
    type Site = { pre: Expression[]; arr: Expression; needle: Expression };
    const BINDERS: Record<string, (t: TypeExpr, el: () => Expression, v: () => Expression) => Site> = {
        "a block let": (t, el, v) => ({ pre: [], arr: { kind: "array", id: uid(), elements: [el()] } as Expression, needle: blk([letE("x", v(), t), id("x")]) }),
        "a let in an if branch": (t, el, v) => ({ pre: [], arr: { kind: "array", id: uid(), elements: [el()] } as Expression, needle: iff(lit(true), [letE("x", v(), t), id("x")], [v()]) }),
        "a match binding": (t, el, v) => ({
            pre: [letE("o", ctor("Option", "Some", v()))], arr: { kind: "array", id: uid(), elements: [el()] } as Expression,
            needle: matchE(id("o"), [arm("Some", "x", [id("x")]), arm("_", null, [v()])]),
        }),
        "a lambda parameter": (t, el, v) => ({ pre: [], arr: call("array_map", { kind: "array", id: uid(), elements: [el()] } as Expression, lam([["x", t]], [id("x")])), needle: v() }),
        "a let in a lambda body": (t, el, v) => ({ pre: [], arr: call("array_map", { kind: "array", id: uid(), elements: [el()] } as Expression, lam([["p", t]], [letE("x", id("p")), id("x")])), needle: v() }),
    };
    // Option<Float>, Option<Int64> and array_map over Float or Int64 arrays already emit
    // invalid wasm on main; they belong to a separate fix.
    const SKIP = new Set(["a match binding Float", "a match binding Int64", "a lambda parameter Float", "a lambda parameter Int64",
        "a let in a lambda body Float", "a let in a lambda body Int64"]);
    for (const [bn, mk] of Object.entries(BINDERS)) {
        for (const [tn, t, el, hit, miss] of INNER) {
            if (SKIP.has(`${bn} ${tn}`)) continue;
            const outer = tn === "String" ? TInt : TStr;
            it(`${bn} of type ${tn} hides an outer ${tn === "String" ? "Int" : "String"} x`, async () => {
                const got: number[][] = [];
                for (const v of [hit, miss]) {
                    const s = mk(t, el, v);
                    got.push(await runMain([
                        fn("f", [["x", outer]], TBool, [...s.pre, call("array_contains", s.arr, s.needle)], false),
                        fn("main", [], TInt, [b01(call("f", tn === "String" ? lit(7) : lit("q")))]),
                    ]));
                }
                expect(got).toEqual([Array(4).fill(1), Array(4).fill(0)]);
            });
        }
    }
    it("a block let hides a module const x: String", async () => {
        for (const [tn, t, el, hit, miss] of INNER.slice(0, 4)) {
            for (const [v, want] of [[hit, 1], [miss, 0]] as const) {
                expect(await runMain([
                    { kind: "const", id: uid(), name: "x", type: TStr, value: lit("q") },
                    fn("f", [], TBool, [call("array_contains", { kind: "array", id: uid(), elements: [el()] } as Expression, blk([letE("x", v(), t), id("x")]))], false),
                    fn("main", [], TInt, [b01(call("f"))]),
                ]), tn).toEqual(Array(4).fill(want));
            }
        }
    });

    // Tuple type strings carry their arity, so the element after a nested tuple keeps its type.
    const fl = (v: number): Expression => typed(v, TF);
    it("reads the element after a nested tuple", async () => {
        const g = fn("g", [["a", TF]], TF, [letE("t", tup(tup(id("a"), id("a")), id("a"))), acc(id("t"), "1")], false);
        const g2 = fn("g2", [["a", TF]], TF, [letE("t", tup(tup(lit(1), id("a")), id("a"))), acc(id("t"), "1")], false);
        const h = fn("h", [["s", TStr]], TStr, [letE("t", tup(tup(id("s"), lit("b")), call("string_concat", id("s"), lit("!")))),
            { kind: "string_interp", id: uid(), parts: [lit("<"), acc(id("t"), "1"), lit(">"), acc(id("t"), "1")] } as Expression], false);
        expect(await runMain([g, g2, h, fn("main", [], TInt, [
            { kind: "binop", id: uid(), op: "+", left: b01(eqE(call("g", fl(1.5)), fl(1.5))), right: { kind: "binop", id: uid(), op: "+",
                left: b01(eqE(call("g2", fl(2.5)), fl(2.5))), right: b01(eqE(call("h", call("toLowerCase", lit("A"))), lit("<a!>a!"))) } } as Expression,
        ])])).toEqual(Array(4).fill(3));
    });
    it("binds both arms of a Result<(String, Int), String>", async () => {
        const RT = { kind: "result", ok: { kind: "tuple", elements: [TStr, TInt] }, err: TStr } as unknown as TypeExpr;
        const low = () => call("toLowerCase", lit("A"));
        const g = fn("g", [["s", TStr], ["ok", TBool]], RT, [iff(id("ok"),
            [ctor("Result", "Ok", tup(call("string_concat", id("s"), lit("?")), lit(3)))],
            [ctor("Result", "Err", call("string_concat", id("s"), lit("!")))])], false);
        const on = (ok: boolean, okBody: Expression[], errBody: Expression[]) => matchE(call("g", low(), lit(ok)), [arm("Ok", "p", okBody), arm("Err", "e", errBody)]);
        const cases: [TypeExpr, Expression, Expression][] = [
            [TStr, on(false, [lit("ok")], [{ kind: "string_interp", id: uid(), parts: [lit("<"), id("e"), lit(">")] } as Expression]), lit("<a!>")],
            [TBool, on(false, [lit(false)], [eqE(id("e"), call("string_concat", low(), lit("!")))]), lit(true)],
            [TStr, on(true, [acc(id("p"), "0")], [id("e")]), lit("a?")],
            [TInt, on(true, [acc(id("p"), "1")], [lit(0)]), lit(3)],
        ];
        for (const [i, [rt, body, want]] of cases.entries()) {
            expect(await runMain([g, fn("f", [], rt, [body], false), fn("main", [], TInt, [b01(eqE(call("f"), want))])]), `case ${i}`).toEqual(Array(4).fill(1));
        }
    });
});

// ── Float and Int64 bindings keep their width in every binding place ────────
describe("Float and Int64 bindings inside an argument keep their width", () => {
    const TF: TypeExpr = { kind: "basic", name: "Float" };
    const typed = (v: number, t: TypeExpr): Expression => ({ kind: "literal", id: uid(), value: v, type: t } as Expression);
    const blk = (body: Expression[]): Expression => ({ kind: "block", id: uid(), body } as Expression);
    const eqE = (l: Expression, r: Expression): Expression => ({ kind: "binop", id: uid(), op: "==", left: l, right: r } as Expression);
    const iff = (t: Expression[], e: Expression[]): Expression => ({ kind: "if", id: uid(), condition: eqE(lit(1), lit(1)), then: t, else: e } as Expression);
    const matchE = (pattern: unknown, body: Expression[]): Expression =>
        ({ kind: "match", id: uid(), target: lit(0), arms: [{ kind: "arm", id: uid(), pattern, body }] } as Expression);
    const array = (...elements: Expression[]): Expression => ({ kind: "array", id: uid(), elements } as Expression);
    const W = {
        Float: { v: () => typed(1.5, TF), outer: () => typed(3.5, TF) },
        Int64: { v: () => call("intToInt64", lit(1)), outer: () => call("intToInt64", lit(3)) },
    };
    // Each place binds `x` with a let, then yields the body's last expression.
    const PLACES: Record<string, (body: () => Expression[]) => Expression> = {
        "a block": b => blk(b()),
        "a match arm": b => matchE({ kind: "wildcard" }, b()),
        "a binding arm": b => matchE({ kind: "binding", name: "z" }, b()),
        "an if branch": b => iff(b(), b()),
    };
    const FEEDS: Record<string, (x: Expression) => Expression> = {
        "an array literal": x => array(x),
        "map_set then map_values": x => call("map_values", call("map_set", call("map_new"), lit("k"), x)),
    };
    async function runBool(body: Expression[]): Promise<number[]> {
        const m = mod([fn("main", [], TBool, body)]);
        const ck = await check(m);
        expect(ck.ok, ck.ok ? "" : JSON.stringify(ck.errors)).toBe(true);
        if (!ck.ok) throw new Error("check failed");
        const a = compile(ck.module, { typeInfo: ck.typeInfo });
        const b = checkAndCompileWithSelfHosted(m);
        expect(a.ok, a.ok ? "" : JSON.stringify(a.errors)).toBe(true);
        expect(b?.ok, b?.ok ? "" : JSON.stringify(b?.errors)).toBe(true);
        if (!a.ok || !b?.ok) throw new Error("compile failed");
        expect(Buffer.from(b.wasm).equals(Buffer.from(a.wasm))).toBe(true);
        expect(WebAssembly.Module.imports(new WebAssembly.Module(a.wasm))).toEqual([]);
        return [
            new WebAssembly.Instance(new WebAssembly.Module(a.wasm)) as Inst,
            wasmInstantiate(a.wasm, {}, { maxSteps: 10_000_000 }).instance as Inst,
        ].map(inst => Number((inst.exports.main as () => number)()));
    }

    for (const w of ["Float", "Int64"] as const) {
        for (const [feedName, feed] of Object.entries(FEEDS)) {
            it(`${w}: a let in a block, arm or if branch feeds ${feedName}`, async () => {
                for (const [place, wrap] of Object.entries(PLACES)) {
                    for (const shadow of [false, true]) {
                        const inner = wrap(() => [letE("x", W[w].v()), feed(id("x"))]);
                        const body = [...(shadow ? [letE("x", W[w].outer())] : []), call("array_contains", inner, W[w].v())];
                        expect(await runBool(body), `${place}${shadow ? " under an outer x" : ""}`).toEqual([1, 1]);
                    }
                }
            });

            it(`${w}: a block, arm or if branch value feeds ${feedName}`, async () => {
                for (const [place, wrap] of Object.entries(PLACES)) {
                    const value = wrap(() => [letE("x", W[w].v()), id("x")]);
                    expect(await runBool([call("array_contains", feed(value), W[w].v())]), place).toEqual([1, 1]);
                }
            });
        }

        it(`${w}: array_get on map_values of a block value`, async () => {
            const value = blk([letE("x", W[w].v()), id("x")]);
            const vs = call("map_values", call("map_set", call("map_new"), lit("k"), value));
            expect(await runBool([eqE(call("array_get", vs, lit(0)), W[w].v())])).toEqual([1, 1]);
        });
    }

    // A local lambda's result type is not tracked, so an inner lambda with the same
    // name can neither leak out of its block nor take the outer one's type.
    describe("local lambdas with the same name", () => {
        const lam0 = (v: string | number | boolean): Expression => lam([], [lit(v)]);
        const interpE = (...parts: Expression[]): Expression => ({ kind: "string_interp", id: uid(), parts } as Expression);
        async function runOne(ret: TypeExpr, body: Expression[]): Promise<unknown[]> {
            const m = mod([fn("main", [], ret, body)]);
            const ck = await check(m);
            expect(ck.ok, ck.ok ? "" : JSON.stringify(ck.errors)).toBe(true);
            if (!ck.ok) throw new Error("check failed");
            const a = compile(ck.module, { typeInfo: ck.typeInfo });
            const b = checkAndCompileWithSelfHosted(m);
            if (!a.ok || !b?.ok) throw new Error("compile failed");
            expect(Buffer.from(b.wasm).equals(Buffer.from(a.wasm))).toBe(true);
            return [
                new WebAssembly.Instance(new WebAssembly.Module(a.wasm)) as Inst,
                wasmInstantiate(a.wasm, {}, { maxSteps: 10_000_000 }).instance as Inst,
            ].map(inst => {
                const v = (inst.exports.main as () => number)();
                if (ret !== TStr) return v;
                const mem = inst.exports.memory as WebAssembly.Memory;
                return new TextDecoder().decode(new Uint8Array(mem.buffer, v + 4, new DataView(mem.buffer).getInt32(v, true)));
            });
        }
        it("an inner Int lambda shadows an outer String lambda in its block", async () => {
            expect(await runOne(TInt, [letE("f", lam0("ab")), blk([letE("f", lam0(7)), { kind: "binop", id: uid(), op: "+", left: call("f"), right: lit(7) } as Expression])])).toEqual([14, 14]);
        });
        it("an inner Bool lambda does not leak out of its block", async () => {
            expect(await runOne(TStr, [letE("f", lam0(7)), blk([blk([letE("f", lam0(true)), lit(1)]), interpE(call("f"))])])).toEqual(["7", "7"]);
        });
        it("an inner Int lambda does not take an outer Bool lambda's type", async () => {
            expect(await runOne(TStr, [letE("f", lam0(true)), blk([letE("f", lam0(7)), interpE(call("f"))])])).toEqual(["7", "7"]);
        });
    });
});

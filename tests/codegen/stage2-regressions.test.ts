// =============================================================================
// Stage 2 regressions found in review of the checker-types change (ADR 0004)
// =============================================================================
// Each program gave a result on 2.3.0 that the change broke. Every program must give
// that result from compile() and from checkAndCompileWithSelfHosted(), in V8 and in the
// interpreter. The cost tests compile under the interpreter with a step budget, so a
// checker that turns superlinear fails deterministically, not by wall-clock time.

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import { checkAndCompileWithSelfHosted, compileWithSelfHosted } from "../../src/codegen/self-hosted-compiler.js";
import { compileMultiModule } from "../../src/multi-module.js";
import { wasmInstantiate } from "../../src/codegen/wasm-interpreter.js";
import { createHostImports } from "../../src/builtins/registry.js";
import type { EdictHostAdapter } from "../../src/codegen/host-adapter.js";
import type { RuntimeState } from "../../src/builtins/host-helpers.js";
import { readBrotliJson, tryCompile, type CorpusModule } from "../helpers/stage2-results.js";

const FIX = resolve(process.cwd(), "tests/fixtures/stage2-regressions");
type Ret = "Int" | "Float" | "Int64" | "Bool" | "String";

function writeStr(ex: Record<string, unknown>, s: string): number {
    const e = new TextEncoder().encode(s);
    const p = (ex.__alloc as (n: number) => number)(4 + e.length);
    const mem = ex.memory as WebAssembly.Memory;
    new DataView(mem.buffer).setInt32(p, e.length, true);
    new Uint8Array(mem.buffer, p + 4, e.length).set(e);
    return p;
}

function call(ex: Record<string, unknown>, fn: string, args: unknown[], ret: Ret): string {
    const a = args.map((x) => (typeof x === "string" ? writeStr(ex, x) : x));
    const v = (ex[fn] as (...xs: unknown[]) => unknown)(...a);
    if (ret === "String") {
        const mem = ex.memory as WebAssembly.Memory;
        const p = v as number;
        return new TextDecoder().decode(new Uint8Array(mem.buffer, p + 4, new DataView(mem.buffer).getInt32(p, true)));
    }
    return typeof v === "bigint" ? `${v}n` : String(v);
}

/** Result of fn(args) from both entry points, in V8 and the interpreter: four values. */
async function results(file: string, fn: string, args: unknown[], ret: Ret): Promise<string[]> {
    return resultsOf(readFileSync(resolve(FIX, file), "utf8"), fn, args, ret);
}

async function resultsOf(src: string, fn: string, args: unknown[], ret: Ret): Promise<string[]> {
    const ck = await check(JSON.parse(src));
    expect(ck.ok, ck.ok ? "" : JSON.stringify(ck.errors)).toBe(true);
    const a = compile(ck.module!, { typeInfo: ck.typeInfo });
    const b = checkAndCompileWithSelfHosted(JSON.parse(src));
    const out: string[] = [];
    for (const [label, r] of [["compile", a], ["self", b]] as const) {
        if (!r?.ok) { out.push(`${label}: ${JSON.stringify(r?.errors).slice(0, 200)}`, `${label}: (no wasm)`); continue; }
        for (const engine of ["v8", "interp"] as const) {
            try {
                const ex = engine === "v8"
                    ? new WebAssembly.Instance(new WebAssembly.Module(r.wasm)).exports as Record<string, unknown>
                    : wasmInstantiate(r.wasm, {}, { maxSteps: 2_000_000_000 }).instance.exports as Record<string, unknown>;
                out.push(call(ex, fn, args, ret));
            } catch (e) {
                out.push(`${label}/${engine}: ${String((e as Error).message).slice(0, 160)}`);
            }
        }
    }
    return out;
}

// Copy out of the Buffer pool: the interpreter needs an 8-byte-aligned buffer.
const compilerBytes = new Uint8Array(readFileSync(resolve(process.cwd(), "dist/compiler.wasm")));

/** Compiles a module with dist/compiler.wasm inside the interpreter; throws past maxSteps. */
function compileUnderBudget(moduleJson: string, maxSteps: number): number {
    const state: RuntimeState = { outputParts: [], instance: null, rawBytesOut: true };
    const adapter = { readFile: () => ({ ok: true as const, data: moduleJson }) } as unknown as EdictHostAdapter;
    const inst = wasmInstantiate(compilerBytes, createHostImports(state, adapter), { maxSteps }).instance;
    state.instance = inst as unknown as WebAssembly.Instance;
    return (inst.exports.main as () => number)();
}

let seq = 0;
const uid = () => `rg${++seq}`;
const lit = (value: unknown) => ({ kind: "literal", id: uid(), value });
const ident = (name: string) => ({ kind: "ident", id: uid(), name });
const callE = (f: string, ...args: unknown[]) => ({ kind: "call", id: uid(), fn: ident(f), args });
const lam = (ps: string[], body: unknown) => ({ kind: "lambda", id: uid(), params: ps.map((name) => ({ kind: "param", id: uid(), name })), body: [body] });
const T = (name: string) => ({ kind: "basic", name });
const fnDef = (name: string, params: unknown[], ret: unknown, body: unknown[]) => ({ kind: "fn", id: uid(), name, params, effects: ["pure"], returnType: ret, contracts: [], body });
const modOf = (...definitions: unknown[]) => JSON.stringify({ kind: "module", id: uid(), name: "m", imports: [], definitions });

/** apply(() => apply(() => ... 1)), depth n: lambdas passed to a user function. */
function nestUser(n: number): string {
    let e: unknown = lit(1);
    for (let i = 0; i < n; i++) e = callE("apply", lam([], e));
    const ft = { kind: "fn_type", params: [], returnType: T("Int"), effects: ["pure"] };
    return modOf(fnDef("apply", [{ kind: "param", id: uid(), name: "f", type: ft }], T("Int"), [callE("f")]), fnDef("main", [], T("Int"), [e]));
}

/** array_get(array_map([1], (y1) => array_get(array_map([1], (y2) => ...), 0)), 0), depth n. */
function nestBuiltin(n: number): string {
    let e: unknown = ident(`y${n}`);
    for (let i = n; i >= 1; i--) e = callE("array_get", callE("array_map", { kind: "array", id: uid(), elements: [lit(1)] }, lam([`y${i}`], e)), lit(0));
    return modOf(fnDef("main", [], T("Int"), [e]));
}

describe("Stage 2 regressions: results equal 2.3.0 from both entry points", () => {
    it("nest19: lambdas nested 19 deep", async () => {
        expect(await results("nest19.json", "main", [], "Int")).toEqual(["7", "7", "7", "7"]);
    });
    // The fault was in the compiler: it checked every lambda twice per level, and from 17 levels
    // it trapped. So the depth stays at 18. Only the outermost array has two elements: with two
    // at every level the program itself calls 2^18 lambdas, which is 63M interpreter steps per
    // run and says nothing about the compiler. This one calls 36.
    it("nested-lambdas-18: lambdas over a String parameter, 18 deep", async () => {
        expect(await results("nested-lambdas-18.json", "f", ["a"], "Int")).toEqual(["2", "2", "2", "2"]);
    });
    it("boxComma: a record named Left,Right inside a tuple", async () => {
        expect(await results("boxComma.json", "main", [], "Float")).toEqual(["7.5", "7.5", "7.5", "7.5"]);
    });
    it("lenAnyBox: a record whose name contains Any, through a generic builtin", async () => {
        expect(await results("lenAnyBox.json", "main", [], "Int")).toEqual(["1", "1", "1", "1"]);
    });
    it("lenDAnyBox: the same, returning String", async () => {
        expect(await results("lenDAnyBox.json", "main", [], "String")).toEqual(["ab", "ab", "ab", "ab"]);
    });
    it("record-AnyEvt: array_find and array_reduce over records named AnyEvt", async () => {
        expect(await results("record-AnyEvt.json", "f", ["a"], "String")).toEqual(["ax1.5", "ax1.5", "ax1.5", "ax1.5"]);
    });
    it("nestedRes: a Result nested in the Ok side of a Result", async () => {
        expect(await results("nestedRes.json", "main", [], "String")).toEqual(["ab", "ab", "ab", "ab"]);
    });
    it("direct0: a tuple with None in the first slot, read directly", async () => {
        expect(await results("direct0.json", "main", [], "Float")).toEqual(["5.5", "5.5", "5.5", "5.5"]);
    });
    it("tup30: a tuple of None and Float through array_get", async () => {
        expect(await results("tup30.json", "main", [], "String")).toEqual(["5.5", "5.5", "5.5", "5.5"]);
    });
    it("lambdaArray: a tuple read through an array of lambdas", async () => {
        expect(await results("lambdaArray.json", "main", [], "String")).toEqual(["ab", "ab", "ab", "ab"]);
    });
    it("wide0: a wide tuple with an unknown slot", async () => {
        expect(await results("wide0.json", "main", [], "Float")).toEqual(["5.5", "5.5", "5.5", "5.5"]);
    });
    it("sum0: a sum over tuple slots next to None", async () => {
        expect(await results("sum0.json", "main", [], "Float")).toEqual(["6", "6", "6", "6"]);
    });
    it("tuple-none-float: (None, Float) through a generic builtin", async () => {
        expect(await results("tuple-none-float.json", "f", ["a"], "String")).toEqual(["1.5", "1.5", "1.5", "1.5"]);
    });
    it("tuple-ok-float: (Ok, Float) through a generic builtin", async () => {
        expect(await results("tuple-ok-float.json", "f", ["a"], "Float")).toEqual(["1.5", "1.5", "1.5", "1.5"]);
    });
    it("tuple-none-none: (None, None) keeps both slots", async () => {
        expect(await results("tuple-none-none.json", "f", ["a"], "String")).toEqual(["aaaa", "aaaa", "aaaa", "aaaa"]);
    });
    it("array-of-none: match on an element of an array of None", async () => {
        expect(await results("array-of-none.json", "f", ["a"], "String")).toEqual(["none", "none", "none", "none"]);
    });
    it("mv0: map_values of a Float map, read in a string", async () => {
        expect(await results("mv0.json", "main", [], "String")).toEqual(["3.5", "3.5", "3.5", "3.5"]);
    });
    it("mv3: map_values through an if branch", async () => {
        expect(await results("mv3.json", "main", [], "String")).toEqual(["3.5", "3.5", "3.5", "3.5"]);
    });
    it("mvlet: map_values bound by let", async () => {
        expect(await results("mvlet.json", "main", [], "String")).toEqual(["3.5", "3.5", "3.5", "3.5"]);
    });
    it("map64: map_values of an Int64 map", async () => {
        expect(await results("map64.json", "main", [], "String")).toEqual(["654", "654", "654", "654"]);
    });
    it("freeAr0: a map value inside an array literal", async () => {
        expect(await results("freeAr0.json", "main", [], "String")).toEqual(["3.5", "3.5", "3.5", "3.5"]);
    });
    it("map-values-float: a Float map read through let bindings", async () => {
        expect(await results("map-values-float.json", "f", ["a"], "String")).toEqual(["1.5", "1.5", "1.5", "1.5"]);
    });
    it("map-values-int64: an Int64 map read through let bindings", async () => {
        expect(await results("map-values-int64.json", "f", ["a"], "String")).toEqual(["5000000000", "5000000000", "5000000000", "5000000000"]);
    });
    it("map-values-array-set: array_set on the values of a Float map", async () => {
        expect(await results("map-values-array-set.json", "f", ["a"], "Int")).toEqual(["1", "1", "1", "1"]);
    });
    it("err0: an alias chain A to B to C defined before its targets, Float", async () => {
        expect(await results("err0.json", "main", [], "String")).toEqual(["3.5", "3.5", "3.5", "3.5"]);
    });
    it("err1: the same chain, String", async () => {
        expect(await results("err1.json", "main", [], "String")).toEqual(["ab", "ab", "ab", "ab"]);
    });
    it("err2: the same chain, Bool", async () => {
        expect(await results("err2.json", "main", [], "String")).toEqual(["true", "true", "true", "true"]);
    });
    it("err3: the same chain, Int64", async () => {
        expect(await results("err3.json", "main", [], "String")).toEqual(["987", "987", "987", "987"]);
    });
    it("aliasSpills: the chain next to a String comparison", async () => {
        expect(await results("aliasSpills.json", "main", [], "Bool")).toEqual(["1", "1", "1", "1"]);
    });
    it("aliasSpilll: the chain next to an Int64 comparison", async () => {
        expect(await results("aliasSpilll.json", "main", [], "Bool")).toEqual(["1", "1", "1", "1"]);
    });
    // A Void function may end in an `if` without `else`. The TypeScript checker rejects that. Stage 2
    // accepts it from both entry points, as 2.3.0 did, and runs the `if` as a statement.
    // f(c, d, k) calls the imported emit(); each row is the arguments and what they emit.
    const voidFns: Record<string, [number[], number[]][]> = {
        fnResult: [[[1, 0, 0], [1]], [[0, 0, 0], []]],
        block: [[[1, 0, 0], [1]], [[0, 0, 0], []]],
        nestedThen: [[[1, 1, 0], [1]], [[1, 0, 0], []], [[0, 1, 0], [2]]],
        nestedElse: [[[1, 1, 0], [2]], [[0, 1, 0], [1]], [[0, 0, 0], []]],
        matchArm: [[[1, 0, 0], [1]], [[0, 0, 0], []], [[1, 0, 5], [2]]],
        middle: [[[1, 0, 0], [1, 2]], [[0, 0, 0], [2]]],
    };
    for (const [shape, rows] of Object.entries(voidFns)) {
        it(`voidfn/${shape}: a Void function that ends in an if without else`, () => {
            const mod = JSON.parse(readFileSync(resolve(FIX, `voidfn/${shape}.json`), "utf8"));
            for (const r of [checkAndCompileWithSelfHosted(structuredClone(mod)), compileWithSelfHosted(structuredClone(mod))]) {
                expect(r?.ok, JSON.stringify(r?.errors)).toBe(true);
                for (const [args, emitted] of rows) {
                    const seen: number[] = [];
                    const inst = new WebAssembly.Instance(new WebAssembly.Module(r!.wasm! as BufferSource), { sink: { emit: (n: number): void => { seen.push(n); } } });
                    (inst.exports.f as (...a: number[]) => unknown)(...args);
                    expect(seen, `${shape}(${args})`).toEqual(emitted);
                }
            }
        });
    }
});

// A node id is free text. The type table has entries of its own under keys that start with
// U+0001: the function type of a lambda (f:<id>) and the signature of a function (s:<name>).
// No writer stores a type under an id that starts with U+0001 and no reader looks one up, so
// a node whose id spells a key keeps the type that 2.3.0 gave it. Both programs return these
// values on 2.3.0. On 6a349ea the first is rejected and the second returns a bad String.
describe("Stage 2: a node id is free text", () => {
    it("resTupleElem: a tuple element whose id spells the key of a lambda's type", async () => {
        expect(await results("resTupleElem.json", "main", [], "Int")).toEqual(["42", "42", "42", "42"]);
    });
    it("resArg: a function passed as an argument, under an id that spells the key of another lambda's type", async () => {
        expect(await results("resArg.json", "main", [], "String")).toEqual(["41", "41", "41", "41"]);
    });
});

// Pattern bindings have no entries in the type table: a binding takes the type that the 2.3.0
// inference gives it, by scope. Two bindings named x, in two arms of one match and in two
// matches, hold a String and an Int.
describe("Stage 2: pattern bindings with one name and different types", () => {
    it("x is a String in one arm or match and an Int in the next", async () => {
        const field = (name: string, value: unknown) => ({ kind: "field_init", name, value });
        const ctor = (enumName: string, variant: string, ...fields: unknown[]) => ({ kind: "enum_constructor", id: uid(), enumName, variant, fields });
        const arm = (name: string, binds: string[], ...body: unknown[]) => ({ kind: "arm", id: uid(), pattern: { kind: "constructor", name, fields: binds.map((b) => ({ kind: "binding", name: b })) }, body });
        const match = (target: unknown, ...arms: unknown[]) => ({ kind: "match", id: uid(), target, arms });
        const bin = (op: string, left: unknown, right: unknown) => ({ kind: "binop", id: uid(), op, left, right });
        const interp = (...parts: unknown[]) => ({ kind: "string_interp", id: uid(), parts });
        const let_ = (name: string, value: unknown) => ({ kind: "let", id: uid(), name, value });
        const variant = (name: string, type: string) => ({ kind: "variant", id: uid(), name, fields: [{ kind: "field", id: uid(), name: "x", type: T(type) }] });
        const src = modOf(
            { kind: "enum", id: uid(), name: "E", variants: [variant("A", "String"), variant("B", "Int")] },
            fnDef("show", [{ kind: "param", id: uid(), name: "e", type: { kind: "named", name: "E" } }], T("String"), [
                match(ident("e"), arm("A", ["x"], bin("+", ident("x"), lit("!"))), arm("B", ["x"], interp(bin("+", ident("x"), lit(1))))),
            ]),
            fnDef("main", [], T("String"), [
                let_("a", match(ctor("Option", "Some", field("value", lit("q"))), arm("Some", ["x"], bin("+", ident("x"), lit("?"))), arm("None", [], lit("")))),
                let_("b", match(ctor("Option", "Some", field("value", lit(41))), arm("Some", ["x"], bin("+", ident("x"), lit(1))), arm("None", [], lit(0)))),
                interp(callE("show", ctor("E", "A", field("x", lit("s")))), callE("show", ctor("E", "B", field("x", lit(1)))), ident("a"), ident("b")),
            ]),
        );
        expect(await resultsOf(src, "main", [], "String")).toEqual(["s!2q?42", "s!2q?42", "s!2q?42", "s!2q?42"]);
    });
});

// The type table is keyed by node id, so two nodes with one id would share a type. Both
// entry points reject such input. 2.3.0 rejected it from the full check only; compile()
// accepted it. The multi-module pipeline is not affected: its merge step gives every node
// a new id.
describe("Stage 2: duplicate node ids", () => {
    const load = (file: string): unknown[] => JSON.parse(readFileSync(resolve(FIX, file), "utf8")) as unknown[];
    const dup = (r: { ok: boolean; errors?: unknown[] } | null | undefined): unknown => r?.ok ? "compiled" : (r?.errors?.[0] as { error?: string })?.error;
    for (const file of ["multi-module-same-ids.json", "sameid0.json"]) {
        it(`${file}: two modules that share ids are rejected by both entry points`, () => {
            expect(dup(compileWithSelfHosted(load(file) as never))).toBe("duplicate_id");
            expect(dup(checkAndCompileWithSelfHosted(load(file) as never))).toBe("duplicate_id");
        });
    }
    it("one module with an Int and a String under one id is rejected by both entry points", () => {
        const mod = {
            kind: "module", id: "m", name: "m", imports: [], definitions: [{
                kind: "fn", id: "f", name: "main", params: [], effects: ["pure"], returnType: { kind: "basic", name: "Int" }, contracts: [], export: true,
                body: [
                    { kind: "let", id: "a", name: "a", value: { kind: "literal", id: "same", value: 1 } },
                    { kind: "let", id: "b", name: "b", value: { kind: "literal", id: "same", value: "x" } },
                    { kind: "ident", id: "r", name: "a" },
                ],
            }],
        };
        expect(dup(compileWithSelfHosted(structuredClone(mod) as never))).toBe("duplicate_id");
        expect(dup(checkAndCompileWithSelfHosted(structuredClone(mod) as never))).toBe("duplicate_id");
    });
    it("multi-module-same-ids: the multi-module pipeline still returns the 2.3.0 result", async () => {
        const r = await compileMultiModule(load("multi-module-same-ids.json"));
        expect(r.ok, JSON.stringify(r.errors).slice(0, 200)).toBe(true);
        const v8 = new WebAssembly.Instance(new WebAssembly.Module(r.wasm! as BufferSource)).exports as Record<string, unknown>;
        const interp = wasmInstantiate(new Uint8Array(r.wasm!), {}, { maxSteps: 2_000_000_000 }).instance.exports as Record<string, unknown>;
        expect([call(v8, "f", [1], "Int"), call(interp, "f", [1], "Int")]).toEqual(["4", "4"]);
    });
});

describe("Stage 2: a unit name is free text", () => {
    it("unitHostile: a unit named a,b> inside a tuple", async () => {
        expect(await results("unitHostile.json", "main", [], "Int")).toEqual(["5", "5", "5", "5"]);
    });
    it("unitUtf8: a unit named \u00b0C inside a tuple", async () => {
        expect(await results("unitUtf8.json", "main", [], "Int")).toEqual(["5", "5", "5", "5"]);
    });
    it("unitErr: an error names the unit as written, in valid JSON", () => {
        const mod = (): never => JSON.parse(readFileSync(resolve(FIX, "unitErr.json"), "utf8")) as never;
        const want = { error: "unit_mismatch", nodeId: "c1", expected: "String", actual: "Unit:Float:a,b>|)\"\\\u0001z" };
        expect(checkAndCompileWithSelfHosted(mod())?.errors?.[0]).toEqual(want);
    });
});

// Types spelled in more than 2,048 bytes are not read from the type table (ADR 0004).
describe("Stage 2: types too big for the type table", () => {
    it("wideTupleInt64: field 498 of a 500-field tuple of Int, Float, Int64 and String", async () => {
        expect(await results("wideTupleInt64.json", "main", [], "Int64")).toEqual(["5000000498n", "5000000498n", "5000000498n", "5000000498n"]);
    });
    it("wideTupleInArray: a Float field of a 500-field tuple read through array_get", async () => {
        expect(await results("wideTupleInArray.json", "main", [], "Float")).toEqual(["497.5", "497.5", "497.5", "497.5"]);
    });
});

/** let t0 = 1; let t1 = (t0, t0); ... let tn = (t(n-1), t(n-1)): the type doubles at every step. */
function nestPairs(n: number): string {
    const body: unknown[] = [{ kind: "let", id: uid(), name: "t0", value: lit(1) }];
    for (let i = 1; i <= n; i++) body.push({ kind: "let", id: uid(), name: `t${i}`, value: { kind: "tuple_expr", id: uid(), elements: [ident(`t${i - 1}`), ident(`t${i - 1}`)] } });
    return modOf(fnDef("main", [], T("Int"), [...body, lit(1)]));
}

/** let t = (0, 1, ..., n-1); let x0 = t.0; ... let x(n-1) = t.(n-1): every field of a wide tuple is read. */
function wideTuple(n: number): string {
    const body: unknown[] = [{ kind: "let", id: uid(), name: "t", value: { kind: "tuple_expr", id: uid(), elements: Array.from({ length: n }, (_, i) => lit(i)) } }];
    for (let i = 0; i < n; i++) body.push({ kind: "let", id: uid(), name: `x${i}`, value: { kind: "access", id: uid(), target: ident("t"), field: String(i) } });
    return modOf(fnDef("main", [], T("Int"), [...body, lit(1)]));
}

const aliasDef = (i: number, definition: unknown, prefix = "T") => ({ kind: "type", id: uid(), name: `${prefix}${i}`, definition });
const aliasRef = (i: number, prefix = "T") => ({ kind: "named", name: `${prefix}${i}` });

/** type T0 = T1; type T1 = T2; ...; type T(n-1) = <last>: every alias names one declared after it. */
function aliasChain(n: number, last: string): string {
    const defs = Array.from({ length: n }, (_, i) => aliasDef(i, i === n - 1 ? T(last) : aliasRef(i + 1)));
    return modOf(...defs, fnDef("main", [], aliasRef(0), [lit(last === "Float" ? 1.5 : 1)]));
}

/** type U0 = (U1, U1); ...; type U(n-1) = Int: U0 spells out to 2^(n-1) leaves. */
function aliasTree(n: number): string {
    const defs = Array.from({ length: n }, (_, i) => aliasDef(i, i === n - 1 ? T("Int") : { kind: "tuple", elements: [aliasRef(i + 1, "U"), aliasRef(i + 1, "U")] }, "U"));
    return modOf(...defs, fnDef("main", [], T("Int"), [lit(1)]));
}

/**
 * fn f(p0..p(n-1)); let a = [f, f, ...]: a function with n parameters named as a value n times.
 * An array element is the cheapest way to name a function. A let and a call per mention cost
 * five times the steps, and the checker does the same work for either.
 */
function wideSig(n: number): string {
    const ps = Array.from({ length: n }, (_, i) => ({ kind: "param", id: uid(), name: `p${i}`, type: T("Int") }));
    const mentions = { kind: "array", id: uid(), elements: Array.from({ length: n }, () => ident("f")) };
    return modOf(fnDef("f", ps, T("Int"), [lit(1)]), fnDef("main", [], T("Int"), [{ kind: "let", id: uid(), name: "a", value: mentions }, lit(1)]));
}

/** let <name> = wrap(wrap(... 1)), depth n. */
function nest(n: number, wrap: (e: unknown) => unknown, name = "a"): string {
    let e: unknown = lit(1);
    for (let i = 0; i < n; i++) e = wrap(e);
    return modOf(fnDef("main", [], T("Int"), [{ kind: "let", id: uid(), name, value: e }, lit(1)]));
}
const someOf = (e: unknown) => ({ kind: "enum_constructor", id: uid(), enumName: "Option", variant: "Some", fields: [{ kind: "field_init", name: "value", value: e }] });
const arrOf = (e: unknown) => ({ kind: "array", id: uid(), elements: [e] });

// The check infers more than the check of 2.3.0 did: the result type of a generic builtin, and
// the parameter types of a lambda from the call around it. Those types go to the type table.
// They never reject a module: each program here gets the verdict of 2.3.0 (7d022c3) from the
// full check, and compile() builds every one of them, as on 2.3.0. Before this rule the
// check rejected twelve of the fourteen that 2.3.0 accepted.
describe("Stage 2: the check accepts what 2.3.0 accepted", () => {
    const none = () => ({ kind: "enum_constructor", id: uid(), enumName: "Option", variant: "None", fields: [] });
    const some = (e: unknown) => ({ kind: "enum_constructor", id: uid(), enumName: "Option", variant: "Some", fields: [{ kind: "field_init", name: "value", value: e }] });
    const arr = (...elements: unknown[]) => ({ kind: "array", id: uid(), elements });
    const bin = (op: string, left: unknown, right: unknown) => ({ kind: "binop", id: uid(), op, left, right });
    const i64 = () => ({ kind: "literal", id: uid(), value: "5", type: T("Int64") });
    const mapOver = (elem: unknown, body: unknown) => callE("array_map", arr(elem), lam(["y"], body));
    const pair = { kind: "tuple", elements: [T("Bool"), T("Bool")] };
    const programs: [string, boolean, unknown, unknown[]][] = [
        ["unwrapOr(None, 1) returned as a tuple", true, pair, [callE("unwrapOr", none(), lit(1))]],
        ["unwrapOr(None, 1) returned as a String", true, T("String"), [callE("unwrapOr", none(), lit(1))]],
        ["unwrapOr(Some(2), 1) returned as a String", true, T("String"), [callE("unwrapOr", some(lit(2)), lit(1))]],
        ["a let bound to unwrapOr(None, 1), returned as a String", true, T("String"), [{ kind: "let", id: uid(), name: "x", value: callE("unwrapOr", none(), lit(1)) }, ident("x")]],
        ["unwrapOr(None, \"a\") + 1", true, T("Int"), [bin("+", callE("unwrapOr", none(), lit("a")), lit(1))]],
        ["map_get with an Int default returned as a String", true, T("String"), [callE("map_get", callE("map_new"), lit("k"), lit(1))]],
        ["a lambda over Int64 that builds [y, 1]", true, T("Int"), [callE("array_length", callE("array_get", mapOver(i64(), arr(ident("y"), lit(1))), lit(0)))]],
        ["a lambda over Int64 that builds [y, \"s\"]", true, T("Int"), [callE("array_length", callE("array_get", mapOver(i64(), arr(ident("y"), lit("s"))), lit(0)))]],
        ["a lambda over String that returns y - 1", true, T("Int"), [callE("array_length", mapOver(lit("a"), bin("-", ident("y"), lit(1))))]],
        ["a lambda over String with an if of y and 1", true, T("Int"), [callE("array_length", mapOver(lit("a"), { kind: "if", id: uid(), condition: lit(true), then: [ident("y")], else: [lit(1)] }))]],
        ["array_filter with a lambda that returns its String", true, T("Int"), [callE("array_length", callE("array_filter", arr(lit("a")), lam(["y"], ident("y"))))]],
        ["a lambda over Int64 that returns y + 1", true, T("Int"), [callE("array_length", mapOver(i64(), bin("+", ident("y"), lit(1))))]],
        ["a lambda over Float that builds [y, 1]", true, T("Int"), [callE("array_length", callE("array_get", mapOver(lit(1.5), arr(ident("y"), lit(1))), lit(0)))]],
        ["array_reduce that adds a String to an Int", true, T("Int"), [callE("array_reduce", arr(lit("a")), lit(0), lam(["acc", "y"], bin("+", ident("acc"), ident("y"))))]],
        ["array_get of an Int array returned as a String", false, T("String"), [callE("array_get", arr(lit(1), lit(2)), lit(0))]],
        ["string_length of y * 2 inside a lambda over String", false, T("Int"), [callE("array_length", mapOver(lit("a"), callE("string_length", bin("*", ident("y"), lit(2)))))]],
    ];
    for (const [what, accepts, ret, body] of programs) {
        it(`${what}: ${accepts ? "accepted" : "rejected"}, as on 2.3.0`, () => {
            const mod = modOf(fnDef("main", [], ret, body));
            expect(checkAndCompileWithSelfHosted(JSON.parse(mod))?.ok).toBe(accepts);
            expect(compileWithSelfHosted(JSON.parse(mod))?.ok).toBe(true);
        });
    }
});

// The checker of the compiler rejects both. 2.3.0 accepted them, and its type check is kept
// unchanged for that question (ADR 0004, "The verdict").
describe("Stage 2: after an error of the checker, the verdict of 2.3.0's type check stands", () => {
    const named = (name: string) => ({ kind: "named", name });
    const usd = { kind: "unit_type", base: "Int", unit: "usd" };
    const some = (e: unknown) => ({ kind: "enum_constructor", id: uid(), enumName: "Option", variant: "Some", fields: [{ kind: "field_init", name: "value", value: e }] });
    const none = () => ({ kind: "enum_constructor", id: uid(), enumName: "Option", variant: "None", fields: [] });
    const bin = (op: string, left: unknown, right: unknown) => ({ kind: "binop", id: uid(), op, left, right });
    const tup = (...elements: unknown[]) => ({ kind: "tuple_expr", id: uid(), elements });
    const at = (target: unknown, field: number) => ({ kind: "access", id: uid(), target, field: String(field) });
    const let_ = (name: string, value: unknown) => ({ kind: "let", id: uid(), name, value });
    const money = (n: number) => ({ kind: "literal", id: uid(), value: n, type: usd });
    const param = (name: string, type: unknown) => ({ kind: "param", id: uid(), name, type });
    const run = (mod: string): string => {
        const r = checkAndCompileWithSelfHosted(JSON.parse(mod));
        expect(r?.ok, JSON.stringify(r?.errors ?? null).slice(0, 200)).toBe(true);
        const ex = new WebAssembly.Instance(new WebAssembly.Module(r!.wasm! as BufferSource)).exports as Record<string, unknown>;
        return call(ex, "main", [], "Int");
    };

    it("a type alias that names itself: type List = Option<(Int, List)>", () => {
        const list = { kind: "type", id: uid(), name: "List", definition: { kind: "option", inner: { kind: "tuple", elements: [T("Int"), named("List")] } } };
        const sum = fnDef("sum", [param("l", named("List"))], T("Int"), [{
            kind: "match", id: uid(), target: ident("l"), arms: [
                { kind: "arm", id: uid(), pattern: { kind: "constructor", name: "Some", fields: [{ kind: "binding", name: "c" }] }, body: [bin("+", at(ident("c"), 0), callE("sum", at(ident("c"), 1)))] },
                { kind: "arm", id: uid(), pattern: { kind: "wildcard" }, body: [lit(0)] },
            ],
        }]);
        const cons = fnDef("cons", [param("h", T("Int")), param("t", named("List"))], named("List"), [some(tup(ident("h"), ident("t")))]);
        expect(run(modOf(list, sum, cons, fnDef("main", [], T("Int"), [callE("sum", callE("cons", lit(4), callE("cons", lit(5), none())))])))).toBe("9");
    });

    it("a unit value next to a value of no known type: line.0 + x in a lambda", () => {
        const main = fnDef("main", [], usd, [
            let_("line", tup(money(5), lit(2))),
            let_("addTo", lam(["x"], bin("+", at(ident("line"), 0), ident("x")))),
            callE("addTo", money(3)),
        ]);
        expect(run(modOf(main))).toBe("8");
    });
});

// Codegen loads a field of a value whose layout it does not know from offset 0, whatever the
// field: 2.3.0 did the same. The type table still names the type of that field, so with the
// table codegen followed those bytes as a String or a tuple. A module with such a read is built
// without the table (ADR 0004, "A read that codegen cannot place").
describe("Stage 2: a module with a read that codegen cannot place is built without the type table", () => {
    const reviews = readBrotliJson("tests/fixtures/stage2-review-programs.json.br") as { name: string; ast: CorpusModule; right?: string }[];
    const probe = (name: string): string => JSON.stringify(reviews.find((r) => r.name === `review8/gen/${name}`)!.ast);
    /** main() from `main` and from `compile_checked`, in V8 and in the interpreter, and whether the table changed the bytes. */
    const run = (src: string): { results: string[]; table: boolean } => {
        const bare = tryCompile(src, "compile_no_types");
        const results: string[] = [];
        let table = false;
        for (const entry of ["main", "compile_checked"] as const) {
            const wasm = tryCompile(src, entry);
            if (typeof wasm === "string" || typeof bare === "string") { results.push(`${entry}: ${String(wasm)}`); continue; }
            if (!Buffer.from(wasm).equals(Buffer.from(bare))) table = true;
            for (const engine of ["v8", "interp"] as const) {
                try {
                    const ex = engine === "v8"
                        ? new WebAssembly.Instance(new WebAssembly.Module(wasm as BufferSource)).exports as Record<string, unknown>
                        : wasmInstantiate(new Uint8Array(wasm), {}, { maxSteps: 2_000_000_000 }).instance.exports as Record<string, unknown>;
                    results.push(call(ex, "main", [], "Int"));
                } catch (e) {
                    results.push(`${entry}/${engine}: ${String((e as Error).message).slice(0, 80)}`);
                }
            }
        }
        return { results, table };
    };
    const four = (v: string) => [v, v, v, v];

    // Some((3, 1.5, "a")) and Some((4, 2.5, "b")), matched to t and u, then t.2 == u.2. The table
    // refuses the tuple because of the wide field, so codegen loads slot 0 for t.2.
    it.each([
        ["unplaced-read-1-tuple-float-string-eq.json", "1"],
        ["unplaced-read-2-tuple-int64-string-eq-trap.json", "1"],
        ["unplaced-read-3-reduce-tuple-float-string-ne.json", "2"],
        ["unplaced-read-4-reduce-tuple-int64-string-ne-trap.json", "2"],
        // 2.3.0's answer, and it is wrong: the two Strings are equal, so the right value is 0.
        // Codegen compares slot 0 of the two tuples, 3 and 4. Reading slot 2 belongs to the
        // change that lets codegen know the width of a tuple field (ADR 0004).
        ["unplaced-read-5-equal-strings.json", "1"],
    ])("%s returns what it returned on 2.3.0: %s", (file, want) => {
        const r = run(readFileSync(resolve(FIX, file), "utf8"));
        expect(r.results).toEqual(four(want));
        expect(r.table, "built with the type table").toBe(false);
    });

    // The read reaches its use through a let, an if, a match, a block, a lambda, an operator.
    const shapes = ["eq", "let", "ifpass", "matchpass", "blockpass", "concat", "interp", "lamarg", "lamcap", "lamread", "len", "matchread", "arrmap", "redcat"];
    // The second field of the tuple: a Float, an Int64, a lambda, a record.
    it.each(["float", "int64", "lam", "rec"])("a tuple with a %s field: no path from the read to its use keeps the table", (field) => {
        for (const shape of shapes) expect(run(probe(`${field}_${shape}`)).table, `${field}_${shape}`).toBe(false);
    });

    it("a record with the field name 0 is not a tuple", () => {
        const r = run(probe("zero_record_field_named_0_eq"));
        expect(r.results).toEqual(four("1"));
        expect(r.table).toBe(false);
    });

    // The table is right in these, and 2.3.0 returned 0 for each.
    it.each([
        ["a tuple of known fields: t.2 + u.2", "narrow_concat"],
        ["field 0 of a tuple with a Float is at offset 0", "zero_float_interp"],
        ["field 0 of a tuple with a record, then a field of it", "zero_rec_inner"],
    ])("the table stays in use: %s", (_what, name) => {
        const r = run(probe(name));
        expect(r.results).toEqual(four("1"));
        expect(r.table).toBe(true);
    });
});

type Def = { name: string; body: unknown[] };
/** One module with both programs: the statements of a's main run first in b's main. */
function both(a: string, b: string): string {
    const da = JSON.parse(a).definitions as Def[], db = JSON.parse(b).definitions as Def[];
    const ma = da.find((d) => d.name === "main")!;
    const head = [...ma.body.slice(0, -1), { kind: "let", id: uid(), name: "r0", value: ma.body[ma.body.length - 1] }];
    return modOf(...da.filter((d) => d !== ma), ...db.map((d) => (d.name === "main" ? { ...d, body: [...head, ...d.body] } : d)));
}

// The CI runner interprets about 1.8M steps a second while the other test files run, and an
// empty module already costs 3.24M steps. So the inputs are small, and two shapes that one
// change fixed share a module. Each shape alone still hits the step limit on the compiler
// before that change. A bound is the steps the compiler needs today plus 20% or 50%. ADR 0004
// has the numbers.
describe("Stage 2 checker cost stays near 2.3.0", () => {
    it("a function with 100 parameters named as a value 100 times (2.3.0: 6.35M steps)", () => {
        expect(compileUnderBudget(wideSig(100), 9_300_000)).toBe(0);
    });
    // The type of a nested Some grows with its depth, so the cost is not linear (ADR 0004).
    it("Some nested 50 deep and arrays nested 60 deep (2.3.0: 4.71M steps)", () => {
        expect(compileUnderBudget(both(nest(50, someOf, "s"), nest(60, arrOf)), 8_100_000)).toBe(0);
    });
    it("20 aliases, each a pair of the next, and 40 aliases, each naming the next (2.3.0 rejects the 40)", () => {
        expect(compileUnderBudget(both(aliasTree(20), aliasChain(40, "Int")), 11_000_000)).toBe(0);
    });
    it("a chain of 3,000 aliases to Float compiles and keeps the width", () => {
        const r = checkAndCompileWithSelfHosted(JSON.parse(aliasChain(3000, "Float")));
        expect(r?.ok, JSON.stringify(r?.errors ?? null).slice(0, 200)).toBe(true);
        const ex = new WebAssembly.Instance(new WebAssembly.Module(r!.wasm! as BufferSource)).exports as Record<string, unknown>;
        expect(call(ex, "main", [], "Float")).toBe("1.5");
    });
    it("lambdas nested 10 deep through a user function and 8 deep through array_map (2.3.0: 5.86M steps)", () => {
        expect(compileUnderBudget(both(nestUser(10), nestBuiltin(8)), 11_000_000)).toBe(0);
    });
    it("pairs nested 20 deep, a type of a million leaves, and a tuple of 30 fields with every field read (2.3.0: 6.14M steps)", () => {
        expect(compileUnderBudget(both(nestPairs(20), wideTuple(30)), 10_700_000)).toBe(0);
    });
});

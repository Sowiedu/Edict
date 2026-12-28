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
    const src = readFileSync(resolve(FIX, file), "utf8");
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
    it("nested-lambdas-18: lambdas over a String parameter, 18 deep", async () => {
        expect(await results("nested-lambdas-18.json", "f", ["a"], "Int")).toEqual(["2", "2", "2", "2"]);
    }, 60_000); // the program itself runs about 2.5 s in the interpreter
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
    // An `if` without `else` over a Void branch is Option<Void>. 2.3.0 compiled every one of
    // these to invalid WASM.
    it("ifvoidl: match on an if without else over Void", async () => {
        expect(await results("ifvoidl.json", "f", [], "Int")).toEqual(["1", "1", "1", "1"]);
    });
    it("void: an unused let bound to one", async () => {
        expect(await results("void.json", "main", [], "Int")).toEqual(["42", "42", "42", "42"]);
    });
    it("voidUse2: match on one, as the function result", async () => {
        expect(await results("voidUse2.json", "main", [], "Int")).toEqual(["1", "1", "1", "1"]);
    });
    it("voidspill: a let bound to one, next to a Float function", async () => {
        expect(await results("voidspill.json", "main", [], "Float")).toEqual(["3.5", "3.5", "3.5", "3.5"]);
    });
    it("voidRetSome and voidRetNone: one returned from a function, both ways", async () => {
        expect(await results("voidRetSome.json", "main", [], "Int")).toEqual(["7", "7", "7", "7"]);
        expect(await results("voidRetNone.json", "main", [], "Int")).toEqual(["8", "8", "8", "8"]);
    });
    // A Void function may end in such an `if`. The TypeScript checker rejects that. Stage 2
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
    // Some, Ok and Err store a Float or Int64 payload at its own width. 2.3.0 stored 32 bits
    // and compiled each of these to invalid WASM.
    it("wSome: Some(1.5) read back through a match", async () => {
        expect(await results("wSome.json", "main", [], "Float")).toEqual(["1.5", "1.5", "1.5", "1.5"]);
    });
    it("wOk: Ok(1.5) read back through a match", async () => {
        expect(await results("wOk.json", "main", [], "Float")).toEqual(["1.5", "1.5", "1.5", "1.5"]);
    });
    it("wErr: Err(5000000000) read back through a match", async () => {
        expect(await results("wErr.json", "main", [], "Int64")).toEqual(["5000000000n", "5000000000n", "5000000000n", "5000000000n"]);
    });
});

// A lambda captures a Float or an Int64 at its width, whatever bound the name, and a call
// through a function value passes and returns such values at their width. 2.3.0 compiled
// every program here to invalid WASM or rejected it, except the last one.
describe("Stage 2: Float and Int64 through lambdas", () => {
    const kinds: [string, string][] = [
        ["param", "a function parameter"],
        ["let", "a let"],
        ["letAnn", "a let with a type"],
        ["lamParam", "a parameter of the enclosing lambda"],
        ["patTop", "a match arm that binds the whole value"],
        ["patSome", "the payload of Some"],
        ["patOk", "the payload of Ok"],
        ["patErr", "the payload of Err"],
        ["patEnumFirst", "the first field of an enum variant"],
        ["patEnumSecond", "the second field of an enum variant"],
        ["patEnumViaLambda", "a field of an enum value that a lambda returned"],
    ];
    for (const [kind, what] of kinds) {
        it(`a lambda captures ${what}`, async () => {
            expect(await results(`captures/${kind}_Float.json`, "main", [], "Float")).toEqual(["1.5", "1.5", "1.5", "1.5"]);
            expect(await results(`captures/${kind}_Int64.json`, "main", [], "Int64")).toEqual(["5000000000n", "5000000000n", "5000000000n", "5000000000n"]);
        });
    }
    it("a lambda takes and returns a Float or an Int64", async () => {
        expect(await results("lamParamFloat.json", "main", [], "Float")).toEqual(["3.75", "3.75", "3.75", "3.75"]);
        expect(await results("lamParamInt64.json", "main", [], "Int64")).toEqual(["15000000000n", "15000000000n", "15000000000n", "15000000000n"]);
    });
    // The value is an A and the only arm is B, so no arm matches and the program traps.
    // 2.3.0 did not know the type of the match target, tested the B arm against tag 0, took
    // it for the A value and returned "a".
    it("int64-pattern-capture: no arm matches, so the program traps", async () => {
        const r = await results("int64-pattern-capture.json", "f", [0], "String");
        expect(r).toHaveLength(4);
        for (const x of r) expect(x).toMatch(/unreachable/);
    });
});

// Budgets are twice the interpreter steps 2.3.0 (7d022c3) needs for the same input.
// The type table is keyed by node id, so two nodes with one id would share a type. Both
// entry points reject such input. 2.3.0 rejected it from the full check only; compile()
// accepted it. The multi-module pipeline is not affected: its merge step gives every node
// a new id.
describe("Stage 2: a node id is free text", () => {
    it("idReserved: a literal whose id spells the type table's key for a lambda", async () => {
        expect(await results("idReserved.json", "main", [], "Float")).toEqual(["1.5", "1.5", "1.5", "1.5"]);
    });
    it("idReservedSig: a literal whose id spells the type table's key for a function's signature", async () => {
        expect(await results("idReservedSig.json", "main", [], "Float")).toEqual(["1.5", "1.5", "1.5", "1.5"]);
    });
});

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

const aliasDef = (i: number, definition: unknown) => ({ kind: "type", id: uid(), name: `T${i}`, definition });
const aliasRef = (i: number) => ({ kind: "named", name: `T${i}` });

/** type T0 = T1; type T1 = T2; ...; type T(n-1) = <last>: every alias names one declared after it. */
function aliasChain(n: number, last: string): string {
    const defs = Array.from({ length: n }, (_, i) => aliasDef(i, i === n - 1 ? T(last) : aliasRef(i + 1)));
    return modOf(...defs, fnDef("main", [], aliasRef(0), [lit(last === "Float" ? 1.5 : 1)]));
}

/** type T0 = (T1, T1); ...; type T(n-1) = Int: T0 spells out to 2^(n-1) leaves. */
function aliasTree(n: number): string {
    const defs = Array.from({ length: n }, (_, i) => aliasDef(i, i === n - 1 ? T("Int") : { kind: "tuple", elements: [aliasRef(i + 1), aliasRef(i + 1)] }));
    return modOf(...defs, fnDef("main", [], T("Int"), [lit(1)]));
}

/** fn f(p0..p(n-1)); fn ap(g: (Int, ...) => Int); let x0 = ap(f); ...: a function with n parameters named as a value n times. */
function wideSig(n: number): string {
    const ps = Array.from({ length: n }, (_, i) => ({ kind: "param", id: uid(), name: `p${i}`, type: T("Int") }));
    const ft = { kind: "fn_type", params: Array.from({ length: n }, () => T("Int")), returnType: T("Int"), effects: ["pure"] };
    const body = Array.from({ length: n }, (_, i) => ({ kind: "let", id: uid(), name: `x${i}`, value: callE("ap", ident("f")) }));
    return modOf(fnDef("f", ps, T("Int"), [lit(1)]), fnDef("ap", [{ kind: "param", id: uid(), name: "g", type: ft }], T("Int"), [lit(1)]), fnDef("main", [], T("Int"), [...body, lit(1)]));
}

/** let a = wrap(wrap(... 1)), depth n. */
function nest(n: number, wrap: (e: unknown) => unknown): string {
    let e: unknown = lit(1);
    for (let i = 0; i < n; i++) e = wrap(e);
    return modOf(fnDef("main", [], T("Int"), [{ kind: "let", id: uid(), name: "a", value: e }, lit(1)]));
}
const someOf = (e: unknown) => ({ kind: "enum_constructor", id: uid(), enumName: "Option", variant: "Some", fields: [{ kind: "field_init", name: "value", value: e }] });
const arrOf = (e: unknown) => ({ kind: "array", id: uid(), elements: [e] });

describe("Stage 2 checker cost stays near 2.3.0", { timeout: 60_000 }, () => {
    it("a function with 300 parameters named as a value 300 times (2.3.0: 34.65M steps)", () => {
        expect(compileUnderBudget(wideSig(300), 49_000_000)).toBe(0);
    });
    // The type of a nested Some grows with its depth, so the cost is not linear (ADR 0004).
    it("Some nested 200 deep (2.3.0: 7.21M steps)", () => {
        expect(compileUnderBudget(nest(200, someOf), 28_000_000)).toBe(0);
    });
    it("arrays nested 400 deep (2.3.0: 23.16M steps)", () => {
        expect(compileUnderBudget(nest(400, arrOf), 23_200_000)).toBe(0);
    });
    it("200 aliases, each naming the next (2.3.0: 9.25M steps, and it rejects the module)", () => {
        expect(compileUnderBudget(aliasChain(200, "Int"), 33_000_000)).toBe(0);
    });
    it("20 aliases, each a pair of the next (2.3.0: 3.06M steps)", () => {
        expect(compileUnderBudget(aliasTree(20), 9_200_000)).toBe(0);
    });
    it("a chain of 3,000 aliases to Float compiles and keeps the width", () => {
        const r = checkAndCompileWithSelfHosted(JSON.parse(aliasChain(3000, "Float")));
        expect(r?.ok, JSON.stringify(r?.errors ?? null).slice(0, 200)).toBe(true);
        const ex = new WebAssembly.Instance(new WebAssembly.Module(r!.wasm! as BufferSource)).exports as Record<string, unknown>;
        expect(call(ex, "main", [], "Float")).toBe("1.5");
    });
    it("lambdas nested 30 deep through a user function (2.3.0: 5.78M steps)", () => {
        expect(compileUnderBudget(nestUser(30), 11_600_000)).toBe(0);
    });
    it("lambdas nested 30 deep through array_map (2.3.0: 22.17M steps)", () => {
        expect(compileUnderBudget(nestBuiltin(30), 44_400_000)).toBe(0);
    });
    it("pairs nested 20 deep, a type of a million leaves (2.3.0: 3.03M steps)", () => {
        expect(compileUnderBudget(nestPairs(20), 9_100_000)).toBe(0);
    });
    it("a tuple of 300 fields with every field read (2.3.0: 745.33M steps)", () => {
        expect(compileUnderBudget(wideTuple(300), 190_000_000)).toBe(0);
    });
});

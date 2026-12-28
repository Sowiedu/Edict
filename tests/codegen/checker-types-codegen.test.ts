// =============================================================================
// Codegen takes a type from Stage 2's checker where its own inference has none
// =============================================================================
// Bugs that came from codegen guessing a type the checker already knew (ADR 0004). Each
// program compiles through both entry points to the same bytes, runs on V8 and the
// interpreter, and returns the result check() implies. All of them fail on 7d022c3.

import { describe, it, expect } from "vitest";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import { checkAndCompileWithSelfHosted } from "../../src/codegen/self-hosted-compiler.js";
import { wasmInstantiate } from "../../src/codegen/wasm-interpreter.js";

let seq = 0;
const uid = () => `ctc_${++seq}`;
type N = Record<string, unknown>;
const T = (name: string) => ({ kind: "basic", name });
const lit = (value: unknown, type?: N): N => ({ kind: "literal", id: uid(), value, ...(type ? { type } : {}) });
const id = (name: string): N => ({ kind: "ident", id: uid(), name });
const call = (fn: string, ...args: N[]): N => ({ kind: "call", id: uid(), fn: { kind: "ident", id: uid(), name: fn }, args });
const let_ = (name: string, value: N, type?: N): N => ({ kind: "let", id: uid(), name, value, ...(type ? { type } : {}) });
const lam = (params: [string, N?][], body: N[]): N => ({
    kind: "lambda", id: uid(), body,
    params: params.map(([name, type]) => ({ kind: "param", id: uid(), name, ...(type ? { type } : {}) })),
});
const bin = (op: string, left: N, right: N): N => ({ kind: "binop", id: uid(), op, left, right });
const arr = (...elements: N[]): N => ({ kind: "array", id: uid(), elements });
const interp = (...parts: N[]): N => ({ kind: "string_interp", id: uid(), parts });
const main = (ret: string, body: N[]): N => ({
    kind: "module", id: uid(), name: "ctc", imports: [],
    definitions: [{ kind: "fn", id: uid(), name: "main", export: true, params: [], effects: ["pure"], contracts: [], returnType: T(ret), body }],
});

async function run(m: N, ret: string): Promise<unknown> {
    const ck = await check(m);
    expect(ck.ok, ck.ok ? "" : JSON.stringify(ck.errors)).toBe(true);
    if (!ck.ok) throw new Error("check failed");
    const a = compile(ck.module!, { typeInfo: ck.typeInfo });
    const b = checkAndCompileWithSelfHosted(m as never);
    expect(a.ok, a.ok ? "" : JSON.stringify(a.errors)).toBe(true);
    expect(b?.ok, b?.ok ? "" : JSON.stringify(b?.errors)).toBe(true);
    if (!a.ok || !b?.ok) throw new Error("compile failed");
    expect(Buffer.from(b.wasm).equals(Buffer.from(a.wasm))).toBe(true);
    const read = (inst: WebAssembly.Instance, v: unknown) => {
        if (ret === "Bool") return Number(v);
        if (ret !== "String") return v;
        const mem = inst.exports.memory as WebAssembly.Memory;
        const p = v as number;
        return new TextDecoder().decode(new Uint8Array(mem.buffer, p + 4, new DataView(mem.buffer).getInt32(p, true)));
    };
    const nat = new WebAssembly.Instance(new WebAssembly.Module(a.wasm));
    const itp = wasmInstantiate(a.wasm, {}, { maxSteps: 10_000_000 }).instance;
    const r1 = read(nat, (nat.exports.main as () => unknown)());
    expect(read(itp, (itp.exports.main as () => unknown)())).toEqual(r1);
    return r1;
}

// m and n hold equal strings built at runtime, so a pointer compare tells them apart.
const maps = (): N[] => [
    let_("s", lit("q")),
    let_("m", call("map_set", call("map_new"), lit("a"), call("string_concat", id("s"), lit("!")))),
    let_("n", call("map_set", call("map_new"), lit("b"), call("string_concat", id("s"), lit("!")))),
];

describe("codegen takes types from Stage 2's checker", () => {
    it("map_get with a String default compares by text", async () => {
        const body = [...maps(), bin("==", call("map_get", id("m"), lit("a"), lit("")), call("map_get", id("n"), lit("b"), lit("")))];
        expect(await run(main("Bool", body), "Bool")).toBe(1);
    });

    it("map_get with a String default interpolates as text", async () => {
        expect(await run(main("String", [...maps(), interp(call("map_get", id("m"), lit("a"), lit("")))]), "String")).toBe("q!");
    });

    it("array_contains on an array returned by an unannotated local lambda", async () => {
        const g = let_("g", lam([["k", T("Int")]], [arr(lit(1.5), lit(2.5))]));
        expect(await run(main("Bool", [g, call("array_contains", call("g", lit(0)), lit(2.5))]), "Bool")).toBe(1);
        const h = let_("h", lam([["k", T("Int")]], [call("string_split", lit("ab cd"), lit(" "))]));
        expect(await run(main("Bool", [h, call("array_contains", call("h", lit(0)), call("string_concat", lit("c"), lit("d")))]), "Bool")).toBe(1);
    });

    it("a local lambda returns a Float", async () => {
        expect(await run(main("Float", [let_("g", lam([["k", T("Int")]], [lit(1.5)])), call("g", lit(0))]), "Float")).toBe(1.5);
    });

    it("array_contains with a needle bound by a Some pattern over Float and Int64", async () => {
        const wide: [string, () => N][] = [["Float", () => lit(2.5)], ["Int64", () => lit(5000000000, T("Int64"))]];
        for (const [name, v] of wide) {
            const o = let_("o", { kind: "enum_constructor", id: uid(), enumName: "Option", variant: "Some", fields: [{ kind: "field_init", name: "value", value: v() }] }, { kind: "option", inner: T(name) });
            const arms = [
                { kind: "arm", id: uid(), pattern: { kind: "constructor", name: "Some", fields: [{ kind: "binding", name: "x" }] }, body: [call("array_contains", arr(v()), id("x"))] },
                { kind: "arm", id: uid(), pattern: { kind: "constructor", name: "None", fields: [] }, body: [lit(false)] },
            ];
            expect(await run(main("Bool", [o, { kind: "match", id: uid(), target: id("o"), arms }]), "Bool"), name).toBe(1);
        }
    });

    it("array_contains when the array and the needle come from untyped parameters of nested lambdas", async () => {
        // Rows and words are split at runtime; the inner lambda's w and the outer lambda's xs are untyped.
        const body = [
            let_("rows", call("array_map", call("string_split", lit("a b,c d"), lit(",")), lam([["line"]], [call("string_split", id("line"), lit(" "))]))),
            let_("words", call("string_split", lit("b c x"), lit(" "))),
            call("array_length", call("array_filter",
                call("array_map", id("rows"), lam([["xs"]], [call("array_length", call("array_filter", id("words"), lam([["w"]], [call("array_contains", id("xs"), id("w"))])))])),
                lam([["k"]], [bin(">", id("k"), lit(0))]))),
        ];
        expect(await run(main("Int", body), "Int")).toBe(2);
    });
});

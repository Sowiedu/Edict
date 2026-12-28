// =============================================================================
// Stage 2 checker: types it used to leave as Any
// =============================================================================
// Each case names one node and the type both checkers must give it: results of generic
// builtins (T unified from the arguments), lambda parameters typed by the builtin they
// are passed to, calls to local lambdas and function-typed parameters, map_get with its
// default, Option/Result constructors and tuples. map_values on an untyped handle keeps
// a free T, so neither checker types it.

import { describe, it, expect } from "vitest";
import { check } from "../../src/check.js";
import { stage2Types, stage2Spelling } from "../helpers/stage2-types.js";

let seq = 0;
const uid = (p = "st") => `${p}_${++seq}`;
type N = Record<string, unknown>;
const T = (name: string) => ({ kind: "basic", name });
const lit = (value: unknown, type?: N): N => ({ kind: "literal", id: uid(), value, ...(type ? { type } : {}) });
const id = (name: string, nodeId = uid()): N => ({ kind: "ident", id: nodeId, name });
const call = (fn: string, args: N[], nodeId = uid()): N => ({ kind: "call", id: nodeId, fn: { kind: "ident", id: uid(), name: fn }, args });
const let_ = (name: string, value: N, type?: N): N => ({ kind: "let", id: uid(), name, value, ...(type ? { type } : {}) });
const lam = (params: [string, N?][], body: N[]): N => ({
    kind: "lambda", id: uid(), body,
    params: params.map(([name, type]) => ({ kind: "param", id: uid(), name, ...(type ? { type } : {}) })),
});
const fn = (name: string, params: [string, N][], ret: N, body: N[]): N => ({
    kind: "fn", id: uid(), name, effects: ["pure"], contracts: [], body, returnType: ret,
    params: params.map(([n, t]) => ({ kind: "param", id: uid(), name: n, type: t })),
});
const mod = (...definitions: N[]): N => ({ kind: "module", id: uid(), name: "st", imports: [], definitions });
const arrT = (e: N) => ({ kind: "array", element: e });
const fnT = (params: N[], ret: N) => ({ kind: "fn_type", params, effects: ["pure"], returnType: ret });
const block = (...body: N[]): N => ({ kind: "block", id: uid(), body });
const add = (l: N, r: N): N => ({ kind: "binop", id: uid(), op: "+", left: l, right: r });
const some = (v: N): N => ({ kind: "enum_constructor", id: uid(), enumName: "Option", variant: "Some", fields: [{ kind: "field_init", name: "value", value: v }] });
const tuple = (...elements: N[]): N => ({ kind: "tuple_expr", id: uid(), elements });
const access = (target: N, field: string, nodeId = uid()): N => ({ kind: "access", id: nodeId, target, field });

/** Both checkers' type for node `nodeId`, in Stage 2's spelling ("(unknown)" when untyped). */
async function typesOf(m: N, nodeId: string): Promise<{ ts: string; stage2: string }> {
    const ck = await check(m);
    expect(ck.ok, ck.ok ? "" : JSON.stringify(ck.errors)).toBe(true);
    const t = ck.typeInfo?.exprTypes?.get(nodeId);
    const ts = t ? stage2Spelling(t, {}) ?? "(fn)" : "(unknown)";
    const s2 = stage2Types(JSON.stringify(ck.module));
    expect(s2.err).toBe("");
    return { ts, stage2: s2.types.get(nodeId) ?? "(unknown)" };
}

// The TypeScript checker types the result of a generic call, but not the expressions inside
// an untyped lambda argument; Stage 2 types those from the builtin's signature. Stage 2
// resolving more is allowed, the other way round is not (see stage2-type-parity.test.ts).
const STAGE2_ONLY = new Set(["a lambda parameter typed by the builtin it is passed to", "a parameter of a nested untyped lambda"]);

const cases: [string, () => [N, string], string][] = [
    ["array_map with a Float lambda", () => {
        const m = mod(fn("f", [["xs", arrT(T("Int"))]], arrT(T("Float")), [
            call("array_map", [id("xs"), lam([["x"]], [call("intToFloat", [id("x")])])], "target")]));
        return [m, "target"];
    }, "Arr:Float"],
    ["array_reduce with a Float accumulator", () => {
        const m = mod(fn("f", [["xs", arrT(T("Float"))]], T("Float"), [
            call("array_reduce", [id("xs"), lit(0.5), lam([["acc", T("Float")], ["x", T("Float")]], [add(id("acc"), id("x"))])], "target")]));
        return [m, "target"];
    }, "Float"],
    ["a lambda parameter typed by the builtin it is passed to", () => {
        const m = mod(fn("f", [["xs", arrT(T("Float"))]], arrT(T("Float")), [
            call("array_map", [id("xs"), lam([["v"]], [id("v", "target")])])]));
        return [m, "target"];
    }, "Float"],
    ["a parameter of a nested untyped lambda", () => {
        const m = mod(fn("f", [["xs", arrT(arrT(T("Float")))]], arrT(arrT(T("Float"))), [
            call("array_map", [id("xs"), lam([["row"]], [call("array_map", [id("row"), lam([["v"]], [id("v", "target")])])])])]));
        return [m, "target"];
    }, "Float"],
    ["map_get with a String default", () => {
        const m = mod(fn("f", [["m", T("Int")]], T("String"), [call("map_get", [id("m"), lit("k"), lit("")], "target")]));
        return [m, "target"];
    }, "String"],
    ["a call to an unannotated local lambda", () => {
        const m = mod(fn("f", [], arrT(T("Float")), [
            let_("g", lam([["q", T("Int")]], [{ kind: "array", id: uid(), elements: [lit(1.5)] }])),
            call("g", [lit(0)], "target")]));
        return [m, "target"];
    }, "Arr:Float"],
    ["an inner local lambda shadows an outer one with the same name", () => {
        const m = mod(fn("f", [], T("Int"), [
            let_("g", lam([], [lit("ab")])),
            block(let_("g", lam([], [lit(7)])), add(call("g", [], "target"), lit(7)))]));
        return [m, "target"];
    }, "Int"],
    ["a call through a function-typed parameter", () => {
        const m = mod(fn("apply", [["h", fnT([T("Int")], T("Float"))], ["x", T("Int")]], T("Float"), [call("h", [id("x")], "target")]));
        return [m, "target"];
    }, "Float"],
    ["Some(1.5)", () => {
        const s = some(lit(1.5));
        const m = mod(fn("f", [], { kind: "option", inner: T("Float") }, [s]));
        return [m, s.id as string];
    }, "Opt:Float"],
    ["a tuple element", () => {
        const m = mod(fn("f", [], T("Float"), [let_("t", tuple(lit(1), lit(2.5))), access(id("t"), "1", "target")]));
        return [m, "target"];
    }, "Float"],
    ["a call to a lambda taken from a tuple", () => {
        const m = mod(fn("f", [], T("Float"), [
            let_("t", tuple(lam([], [lit(2.25)]), lam([], [lit(-0.5)]))),
            let_("g", access(id("t"), "1")),
            call("g", [], "target")]));
        return [m, "target"];
    }, "Float"],
    ["a call to a lambda bound from Some", () => {
        const m = mod(fn("f", [], T("Int"), [
            let_("o", some(lam([], [lit(3)]))),
            { kind: "match", id: uid(), target: id("o"), arms: [
                { kind: "arm", id: uid(), pattern: { kind: "constructor", name: "Some", fields: [{ kind: "binding", name: "h" }] }, body: [call("h", [], "target")] },
                { kind: "arm", id: uid(), pattern: { kind: "wildcard" }, body: [lit(0)] }] }]));
        return [m, "target"];
    }, "Int"],
];

describe("Stage 2 checker resolves the types the TypeScript checker resolves", () => {
    it("map_values on an untyped map handle keeps T free", async () => {
        // TypeScript leaves the whole call untyped; Stage 2 knows it is an array, element unknown.
        const m = mod(fn("f", [["m", T("Int")]], T("Int"), [call("array_length", [call("map_values", [id("m")], "target")])]));
        expect(await typesOf(m, "target")).toEqual({ ts: "(unknown)", stage2: "Arr:Any" });
    });

    for (const [name, build, want] of cases) {
        it(name, async () => {
            const [m, node] = build();
            expect(await typesOf(m, node)).toEqual({ ts: STAGE2_ONLY.has(name) ? "(unknown)" : want, stage2: want });
        });
    }
});

// A map is an Int handle to both checkers. Stage 2 also tracks the value type of a map it
// sees created, through let, map_set, map_delete and branches (ADR-0004, "What the checker knows").
describe("Stage 2 learns a map's value type", () => {
    const str = (v: string) => lit(v);
    it("from a map_get default, for a later map_values", async () => {
        const m = mod(fn("f", [], T("Int"), [
            let_("m", call("map_new", [])), let_("x", call("map_get", [id("m"), str("a"), lit(1.5)])),
            call("array_length", [call("map_values", [id("m")], "target")])]));
        expect((await typesOf(m, "target")).stage2).toBe("Arr:Float");
    });
    it("through map_delete and an if branch", async () => {
        const m = mod(fn("f", [], T("Int"), [
            let_("m", call("map_set", [call("map_new", []), str("a"), lit(2, T("Int64"))])),
            let_("d", { kind: "if", id: uid(), condition: lit(true), then: [call("map_delete", [id("m"), str("a")])], else: [id("m")] }),
            call("array_length", [call("map_values", [id("d")], "target")])]));
        expect((await typesOf(m, "target")).stage2).toBe("Arr:Int64");
    });
    it("not for a map that holds two value types", async () => {
        const m = mod(fn("f", [], T("Int"), [
            let_("m", call("map_set", [call("map_set", [call("map_new", []), str("a"), str("s")]), str("b"), lit(1)])),
            call("array_length", [call("map_values", [id("m")], "target")])]));
        expect((await typesOf(m, "target")).stage2).toBe("Arr:Any");
    });
});

describe("Stage 2 checker after an error and over aliases", () => {
    const alias = (name: string, definition: N): N => ({ kind: "type", id: uid(), name, definition });
    it("keeps the types of later definitions when one definition fails", () => {
        const m = mod(
            fn("bad", [], T("Int"), [lit("not an int")]),
            fn("good", [], T("Float"), [call("intToFloat", [lit(1)], "target")]));
        const s2 = stage2Types(JSON.stringify(m));
        expect(s2.err).toContain("type_mismatch");
        expect(s2.types.get("target")).toBe("Float");
    });
    it("resolves an alias chain of length 4 in any definition order", () => {
        const m = mod(
            alias("A", { kind: "named", name: "B" }), alias("B", { kind: "named", name: "C" }),
            alias("C", { kind: "named", name: "D" }), alias("D", arrT(T("Float"))),
            fn("f", [["x", { kind: "named", name: "A" }]], T("Int"), [call("array_length", [id("x", "target")])]));
        const s2 = stage2Types(JSON.stringify(m));
        expect(s2.err).toBe("");
        expect(s2.types.get("target")).toBe("Arr:Float");
    });
    it("stops on cyclic aliases", () => {
        const m = mod(
            alias("A", { kind: "named", name: "B" }), alias("B", { kind: "named", name: "A" }),
            alias("S", arrT({ kind: "named", name: "S" })),
            fn("f", [], T("Int"), [lit(1)]));
        expect(stage2Types(JSON.stringify(m)).types).toBeDefined();
    });
});

// =============================================================================
// Codegen takes a type from Stage 2's checker where its own inference has none
// =============================================================================
// Bugs that came from codegen guessing a type the checker already knew (ADR 0004). Each
// program compiles through both entry points to the same bytes, runs on V8 and the
// interpreter, and returns the result check() implies. Each test fails on 7d022c3, except
// the one that says it is a guard.

import { describe, it, expect } from "vitest";
import { check } from "../../src/check.js";
import { VALID_BINARY_OPS } from "../../src/ast/nodes.js";
import { compile } from "../../src/codegen/codegen.js";
import { checkAndCompileWithSelfHosted, compileWithSelfHosted } from "../../src/codegen/self-hosted-compiler.js";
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

    // A guard: this passes on 7d022c3 too. 2.3.0 failed here for Float and Int64 elements only,
    // and the table decides no width (ADR 0004).
    it("array_contains on an array of Strings returned by an unannotated local lambda", async () => {
        const h = let_("h", lam([["k", T("Int")]], [call("string_split", lit("ab cd"), lit(" "))]));
        expect(await run(main("Bool", [h, call("array_contains", call("h", lit(0)), call("string_concat", lit("c"), lit("d")))]), "Bool")).toBe(1);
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

// Every binary operator, with each operand typed by the 2.3.0 inference (I: a let-bound value),
// by the type table (G: map_get, typed by its default) or by neither (U: a value of an untyped
// map, read through map_values), in all nine pairings. The scan links the string comparison
// helper when either operand is a String, which is the test the compile step uses. On d3576eb
// the scan asked the 2.3.0 inference only, so an ordered comparison with a table-typed side
// called a helper that was not linked: invalid WASM.
//
// Two operands that nothing types (U with U) are compared and added as 32-bit numbers, as on
// 2.3.0. For Strings that compares addresses: a limit of 2.3.0 that this change keeps.
describe("binary operators over operands typed by the type table", () => {
    type V = string | number | boolean;
    const kinds = ["I", "G", "U"] as const;
    const operand = (kind: (typeof kinds)[number], side: string, zero: V): N =>
        kind === "I" ? id(side) : kind === "G" ? call("map_get", id(`m${side}`), lit("k"), lit(zero)) : call("array_get", call("map_values", id(`m${side}`)), lit(0));
    // Strings are built at runtime. In the first pair, equal texts have two addresses. In the
    // second, the left text is allocated first and sorts last, so text order and address order
    // disagree.
    const families: { ops: Record<string, (a: never, b: never) => V>; zero: V; pairs: [V, V][]; value: (v: V, side: string) => N }[] = [
        {
            zero: "", pairs: [["q!", "q!"], ["z!", "a!"]],
            value: (v, side) => call("string_concat", id(`p${side}`), lit(String(v).slice(1))),
            ops: {
                "+": (a: string, b: string) => a + b, "==": (a: string, b: string) => a === b, "!=": (a: string, b: string) => a !== b,
                "<": (a: string, b: string) => a < b, ">": (a: string, b: string) => a > b, "<=": (a: string, b: string) => a <= b, ">=": (a: string, b: string) => a >= b,
            },
        },
        {
            zero: 0, pairs: [[7, 3], [3, 7], [-7, 3], [5, 5]],
            value: (v) => lit(v),
            ops: {
                "+": (a: number, b: number) => a + b, "-": (a: number, b: number) => a - b, "*": (a: number, b: number) => a * b,
                "/": (a: number, b: number) => Math.trunc(a / b), "%": (a: number, b: number) => a % b,
                "==": (a: number, b: number) => a === b, "!=": (a: number, b: number) => a !== b,
                "<": (a: number, b: number) => a < b, ">": (a: number, b: number) => a > b, "<=": (a: number, b: number) => a <= b, ">=": (a: number, b: number) => a >= b,
            },
        },
        {
            zero: false, pairs: [[true, true], [true, false], [false, true], [false, false]],
            value: (v) => lit(v),
            ops: {
                "and": (a: boolean, b: boolean) => a && b, "or": (a: boolean, b: boolean) => a || b, "implies": (a: boolean, b: boolean) => !a || b,
                "==": (a: boolean, b: boolean) => a === b, "!=": (a: boolean, b: boolean) => a !== b,
            },
        },
    ];

    /** main() from both entry points, in V8 and in the interpreter: one value, or what failed. */
    function runBoth(m: N, ret: string): unknown {
        const built = [compileWithSelfHosted(structuredClone(m) as never), checkAndCompileWithSelfHosted(structuredClone(m) as never)];
        const out = new Set<unknown>();
        for (const r of built) {
            if (!r?.ok) return `rejected: ${JSON.stringify(r?.errors).slice(0, 120)}`;
            let mod: WebAssembly.Module;
            try { mod = new WebAssembly.Module(r.wasm as BufferSource); } catch (e) { return `invalid WASM: ${String((e as Error).message).slice(0, 120)}`; }
            for (const inst of [new WebAssembly.Instance(mod), wasmInstantiate(r.wasm, {}, { maxSteps: 10_000_000 }).instance]) {
                const v = (inst.exports.main as () => number)();
                const mem = inst.exports.memory as WebAssembly.Memory;
                out.add(ret === "String" ? new TextDecoder().decode(new Uint8Array(mem.buffer, v + 4, new DataView(mem.buffer).getInt32(v, true))) : v);
            }
        }
        return out.size === 1 ? [...out][0] : [...out];
    }

    it("covers every binary operator of the language", () => {
        expect([...new Set(families.flatMap((f) => Object.keys(f.ops)))].sort()).toEqual([...VALID_BINARY_OPS].sort());
    });

    for (const { ops, zero, pairs, value } of families) {
        for (const [op, expected] of Object.entries(ops)) {
            it(`${typeof zero} ${op}: nine pairings of inferred, table-typed and untyped operands`, () => {
                const got: Record<string, unknown> = {};
                const want: Record<string, unknown> = {};
                for (const [x, y] of pairs) {
                    const right = (expected as (a: V, b: V) => V)(x, y);
                    const ret = typeof right === "string" ? "String" : typeof right === "number" ? "Int" : "Bool";
                    for (const l of kinds) for (const r of kinds) {
                        const byAddress = typeof zero === "string" && l === "U" && r === "U";
                        // Adding two addresses gives no String, and their order is the allocator's business.
                        if (byAddress && op !== "==" && op !== "!=") continue;
                        // Allocation order: left value, left map value, right value, right map value.
                        const body = ["l", "r"].flatMap((side) => {
                            const v = side === "l" ? x : y;
                            return [
                                let_(`p${side}`, lit(String(v).slice(0, 1))),
                                let_(side, value(v, side)),
                                let_(`m${side}`, call("map_set", call("map_new"), lit("k"), value(v, side))),
                            ];
                        });
                        const key = `${JSON.stringify(x)} ${op} ${JSON.stringify(y)} as ${l} ${op} ${r}`;
                        got[key] = runBoth(main(ret, [...body, bin(op, operand(l, "l", zero), operand(r, "r", zero))]), ret);
                        want[key] = byAddress ? Number(op === "!=") : typeof right === "boolean" ? Number(right) : right;
                    }
                }
                expect(got).toEqual(want);
            });
        }
    }
});

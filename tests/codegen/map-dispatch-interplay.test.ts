// =============================================================================
// Stage 2: 64-bit map values meet packed string-literal dispatch
// =============================================================================
// Float and Int64 map values flow through lowered String sites, and
// array_contains reads map_keys / map_values by text. Each module must stay
// 0-import and give the same result on V8 and on the interpreter, through both
// compile entry points.

import { describe, it, expect } from "vitest";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import { checkAndCompileWithSelfHosted } from "../../src/codegen/self-hosted-compiler.js";
import { wasmInstantiate } from "../../src/codegen/wasm-interpreter.js";
import { disassembleWasmToWat } from "../../src/codegen/wasm-disassembler.js";

const T_INT = { k: "b", n: "Int" } as const;
const T_FLOAT = { k: "b", n: "Float" } as const;
const T_INT64 = { k: "b", n: "Int64" } as const;
const T_STR = { k: "b", n: "String" } as const;
const T_ARR = (et: unknown) => ({ k: "arr", et });

const lit = (v: unknown, t?: unknown) => (t ? { k: "lit", v, t } : { k: "lit", v });
const id = (n: string) => ({ k: "id", n });
const call = (name: string, args: unknown[] = []) => ({ k: "c", fn: id(name), as: args });
const let_ = (n: string, t: unknown, v: unknown) => (t ? { k: "let", n, t, v } : { k: "let", n, v });
const bin = (op: string, l: unknown, r: unknown) => ({ k: "bin", op, l, r });
const match = (target: unknown, arms: [unknown, unknown[]][]) => ({
    kind: "match", target,
    arms: arms.map(([p, body]) => ({ kind: "arm", pattern: p === null ? { kind: "wildcard" } : { kind: "literal_pattern", value: p }, body })),
});
const fn = (n: string, ps: [string, unknown][], rt: unknown, b: unknown[]) => ({
    k: "fn", n, fx: ["pure"], rt, b, ps: ps.map(([pn, t]) => ({ k: "p", n: pn, t })),
});

async function build(mod: Record<string, unknown>): Promise<Uint8Array> {
    const chk = await check(mod);
    expect(chk.ok, chk.ok ? "" : JSON.stringify(chk.errors)).toBe(true);
    if (!chk.ok) throw new Error("check failed");
    const a = compile(chk.module!, { typeInfo: chk.typeInfo });
    expect(a.ok, a.ok ? "" : JSON.stringify(a.errors)).toBe(true);
    const b = checkAndCompileWithSelfHosted(mod as never);
    expect(b?.ok, b?.ok ? "" : JSON.stringify(b?.errors)).toBe(true);
    if (!a.ok || !b?.ok) throw new Error("compile failed");
    expect(Buffer.from(b.wasm).equals(Buffer.from(a.wasm))).toBe(true);
    expect(WebAssembly.Module.imports(new WebAssembly.Module(a.wasm as BufferSource))).toEqual([]);
    return a.wasm;
}

/** Runs export `main` on V8 and on the interpreter; both must agree. */
function runMain(wasm: Uint8Array): unknown {
    const v8 = (new WebAssembly.Instance(new WebAssembly.Module(wasm as BufferSource)).exports.main as () => unknown)();
    const it = (wasmInstantiate(wasm, {}, { maxSteps: 50_000_000 }).instance.exports.main as () => unknown)();
    expect(Object.is(v8, it), `V8 ${String(v8)} !== interpreter ${String(it)}`).toBe(true);
    return v8;
}

const brTables = (wasm: Uint8Array): number => (disassembleWasmToWat(wasm).match(/\bbr_table\b/g) ?? []).length;

const KEYS = Array.from({ length: 40 }, (_, i) => `key${i}`);
// The map is keyed by intToString(i), not by the match literals: a literal
// that other code still uses is not freed, and the table would not pay off.
const mapKey = (i: number) => call("intToString", [lit(i)]);
/** A map holding every even index: intToString(i) -> value(i). */
const evenMap = (value: (i: number) => unknown) => KEYS.reduce<unknown>(
    (m, _k, i) => (i % 2 === 0 ? call("map_set", [m, mapKey(i), value(i)]) : m), call("map_new"));

describe("64-bit map values in lowered string dispatch", () => {
    for (const [label, ty, value, dflt, toNum] of [
        ["Float", T_FLOAT, (i: number) => lit(i + 0.5), lit(-0.25), (x: unknown) => x as number],
        ["Int64", T_INT64, (i: number) => lit(String(5_000_000_000 + i), T_INT64), lit("-7", T_INT64), (x: unknown) => Number(x as bigint)],
    ] as const) {
        it(`a String match returns ${label} map values, and a missing key falls back to the ${label} default`, async () => {
            // f(s) dispatches on 40 String keys; each arm reads the map with a 64-bit default.
            const f = fn("f", [["s", T_STR]], ty, [
                let_("m", T_INT, evenMap(value)),
                match(id("s"), [...KEYS.map((k, i) => [k, [call("map_get", [id("m"), mapKey(i), dflt])]] as [unknown, unknown[]]), [null, [dflt]]]),
            ]);
            const probe = (s: string) => call("f", [lit(s)]);
            const main = fn("main", [], ty, [bin("+", bin("+", probe("key6"), probe("key7")), probe("nope"))]);
            const wasm = await build({ k: "mod", n: "map_match", ds: [f, main] });
            expect(brTables(wasm)).toBe(1);
            const want = label === "Float" ? 6.5 - 0.25 - 0.25 : 5_000_000_006 - 7 - 7;
            expect(toNum(runMain(wasm))).toBe(want);
        });
    }

    it("a module with a 64-bit map, map_values and a lowered table stays 0-import and valid", async () => {
        // Float map_values feed an array_get; a 40-key match picks the branch.
        const pick = fn("pick", [["s", T_STR]], T_INT, [
            match(id("s"), [...KEYS.map((k, i) => [k, [lit(i + 1)]] as [unknown, unknown[]]), [null, [lit(0)]]])]);
        const main = fn("main", [], T_FLOAT, [
            let_("m", T_INT, call("map_set", [call("map_new"), lit("x"), lit(1.25)])),
            let_("vs", T_ARR(T_FLOAT), call("map_values", [id("m")])),
            { kind: "if", condition: bin("==", call("pick", [call("string_concat", [lit("key"), lit("12")])]), lit(13)),
              then: [bin("+", call("array_get", [id("vs"), lit(0)]), call("map_get", [id("m"), lit("y"), lit(0.5)]))], else: [lit(0.125)] },
        ]);
        const wasm = await build({ k: "mod", n: "map_table", ds: [pick, main] });
        expect(WebAssembly.validate(wasm as BufferSource)).toBe(true);
        expect(brTables(wasm)).toBe(1);
        expect(runMain(wasm)).toBe(1.75);
    });
});

describe("array_contains on map_keys and String map_values", () => {
    // Needles are built at run time, so only a text compare can find them.
    const needle = (a: string, b: string) => call("string_concat", [lit(a), lit(b)]);
    const strMap = call("map_set", [call("map_set", [call("map_new"), lit("alpha"), needle("re", "d")]), lit("beta"), needle("gre", "en")]);
    const asInt = (c: unknown) => ({ kind: "if", condition: c, then: [lit(1)], else: [lit(0)] });
    const cases: [string, unknown, number][] = [
        ["map_keys finds a built key", call("array_contains", [call("map_keys", [id("m")]), needle("al", "pha")]), 1],
        ["map_keys misses an absent key", call("array_contains", [call("map_keys", [id("m")]), needle("gam", "ma")]), 0],
        ["String map_values find a built value", call("array_contains", [id("vs"), needle("gr", "een")]), 1],
        ["String map_values miss an absent value", call("array_contains", [id("vs"), needle("blu", "e")]), 0],
    ];
    for (const [label, cond, want] of cases) {
        it(label, async () => {
            const main = fn("main", [], T_INT, [
                let_("m", T_INT, strMap),
                let_("vs", T_ARR(T_STR), call("map_values", [id("m")])),
                asInt(cond),
            ]);
            expect(runMain(await build({ k: "mod", n: "map_acs", ds: [main] }))).toBe(want);
        });
    }
});

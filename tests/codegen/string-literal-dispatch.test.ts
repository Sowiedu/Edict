// =============================================================================
// Stage 2: packed string-literal dispatch
// =============================================================================
// String `match`, `==`-or-chains, `if / else if` chains and `array_contains`
// over a literal array lower to one packed literal table in the data segment
// plus one shared lookup helper, once a module has enough literals to pay for
// the helper. Below the break-even the old lowering stays, byte for byte.

import { describe, it, expect } from "vitest";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import { checkAndCompileWithSelfHosted } from "../../src/codegen/self-hosted-compiler.js";
import { runDirect } from "../../src/codegen/runner.js";
import { wasmInstantiate } from "../../src/codegen/wasm-interpreter.js";
import { disassembleWasmToWat } from "../../src/codegen/wasm-disassembler.js";
import type { EdictModule, Expression, FunctionDef, MatchArm, Pattern } from "../../src/ast/nodes.js";
import type { TypeExpr } from "../../src/ast/types.js";

const TInt: TypeExpr = { kind: "basic", name: "Int" };
const TBool: TypeExpr = { kind: "basic", name: "Bool" };
const TStr: TypeExpr = { kind: "basic", name: "String" };

let seq = 0;
const uid = (): string => `sld_${++seq}`;
const lit = (value: number | boolean | string): Expression => ({ kind: "literal", id: uid(), value });
const id = (name: string): Expression => ({ kind: "ident", id: uid(), name });
const call = (fn: string, args: Expression[]): Expression => ({ kind: "call", id: uid(), fn: id(fn), args });
const eq = (l: Expression, r: Expression): Expression => ({ kind: "binop", id: uid(), op: "==", left: l, right: r });
const or = (l: Expression, r: Expression): Expression => ({ kind: "binop", id: uid(), op: "or", left: l, right: r });
const add = (l: Expression, r: Expression): Expression => ({ kind: "binop", id: uid(), op: "+", left: l, right: r });
const if_ = (c: Expression, t: Expression[], e: Expression[]): Expression => ({
    kind: "if", id: uid(), condition: c, then: t, else: e,
});
const arm = (pattern: Pattern, body: Expression[]): MatchArm => ({ kind: "arm", id: uid(), pattern, body });
const match = (target: Expression, arms: MatchArm[]): Expression => ({ kind: "match", id: uid(), target, arms });
const arr = (xs: string[]): Expression => ({ kind: "array", id: uid(), elements: xs.map(lit) });
const fn = (
    name: string, params: [string, TypeExpr][], ret: TypeExpr, body: Expression[], effects: string[] = ["pure"],
): FunctionDef => ({
    kind: "fn", id: uid(), name,
    params: params.map(([n, t]) => ({ kind: "param", id: uid(), name: n, type: t })),
    effects: effects as FunctionDef["effects"], returnType: ret, contracts: [], body,
    ...(effects[0] === "pure" && name !== "array_contains" && name !== "__str_lit_index" ? { export: true } : {}),
} as FunctionDef);
const mod = (defs: FunctionDef[]): EdictModule => ({ kind: "module", id: uid(), name: "sld", imports: [], definitions: defs });

// ── The four forms over a literal list `ls`, operand `s` ────────────────────
// Int forms return the 1-based index of the first literal that equals `s`, 0 on a miss.
type Form = "match" | "ifc" | "or" | "ac";
const FORMS: Form[] = ["match", "ifc", "or", "ac"];

function orChain(x: () => Expression, ls: string[], flip = false): Expression {
    const leaf = (l: string) => (flip ? eq(lit(l), x()) : eq(x(), lit(l)));
    return ls.slice(1).reduce((acc, l) => or(acc, leaf(l)), leaf(ls[0]!));
}
function formBody(form: Form, ls: string[], x: () => Expression = () => id("s")): Expression {
    switch (form) {
        case "match":
            return match(x(), [...ls.map((l, i) => arm({ kind: "literal_pattern", value: l }, [lit(i + 1)])),
                arm({ kind: "wildcard" }, [lit(0)])]);
        case "ifc": {
            let e: Expression = lit(0);
            for (let i = ls.length - 1; i >= 0; i--) e = if_(eq(x(), lit(ls[i]!)), [lit(i + 1)], [e]);
            return e;
        }
        case "or": return orChain(x, ls, true);
        case "ac": return call("array_contains", [arr(ls), x()]);
    }
}
const formRet = (form: Form): TypeExpr => (form === "or" || form === "ac" ? TBool : TInt);
const oracle = (form: Form, ls: string[], s: string): number =>
    form === "or" || form === "ac" ? (ls.includes(s) ? 1 : 0) : ls.indexOf(s) + 1;

// ── Compile with both entry points, run on V8 and on the interpreter ────────
async function build(m: EdictModule): Promise<Uint8Array> {
    const ck = await check(m);
    expect(ck.ok, ck.ok ? "" : JSON.stringify(ck.errors)).toBe(true);
    if (!ck.ok) throw new Error("check failed");
    const a = compile(ck.module, { typeInfo: ck.typeInfo });
    expect(a.ok, a.ok ? "" : JSON.stringify(a.errors)).toBe(true);
    const b = checkAndCompileWithSelfHosted(m);
    expect(b?.ok, b?.ok ? "" : JSON.stringify(b?.errors)).toBe(true);
    if (!a.ok || !b?.ok) throw new Error("compile failed");
    expect(Buffer.from(b.wasm).equals(Buffer.from(a.wasm))).toBe(true);
    return a.wasm;
}

function writeStr(inst: { exports: Record<string, unknown> }, s: string): number {
    const mem = inst.exports.memory as WebAssembly.Memory;
    const enc = new TextEncoder().encode(s);
    const p = (inst.exports.__alloc as (n: number) => number)(4 + enc.length);
    new DataView(mem.buffer).setInt32(p, enc.length, true);
    new Uint8Array(mem.buffer, p + 4, enc.length).set(enc);
    return p;
}

/** Calls export `name(s)` for every input on V8 and on the interpreter; both must agree. */
function runBoth(wasm: Uint8Array, name: string, inputs: string[]): number[] {
    const outs = [
        new WebAssembly.Instance(new WebAssembly.Module(wasm)),
        wasmInstantiate(wasm, {}, { maxSteps: 50_000_000 }).instance,
    ].map(inst => inputs.map(s => Number((inst.exports[name] as (p: number) => number | bigint)(writeStr(inst, s)))));
    expect(outs[1]).toEqual(outs[0]);
    return outs[0]!;
}

/** Number of defined functions, read from the binary. */
function fnCount(wasm: Uint8Array): number {
    let p = 8;
    const leb = (): number => { let r = 0, sh = 0, b; do { b = wasm[p++]!; r |= (b & 0x7f) << sh; sh += 7; } while (b & 0x80); return r >>> 0; };
    while (p < wasm.length) {
        const sec = wasm[p++]!, len = leb(), end = p + len;
        if (sec === 3) return leb();
        p = end;
    }
    return 0;
}

/** Number of `br_table` instructions, counted in the disassembled code. */
const brTables = (wasm: Uint8Array): number => (disassembleWasmToWat(wasm).match(/\bbr_table\b/g) ?? []).length;

/**
 * Decodes every packed literal table in the data section and returns its entry
 * texts. A table is an interned string: a mode byte "A" + group width, then
 * buckets `[len][count]` in ascending length, each followed by `count` entries
 * of `[group bytes][text]`.
 */
function tableLits(wasm: Uint8Array): Set<string> {
    const out = new Set<string>();
    let p = 8;
    const leb = (): number => { let r = 0, sh = 0, b; do { b = wasm[p++]!; r |= (b & 0x7f) << sh; sh += 7; } while (b & 0x80); return r >>> 0; };
    const segs: Uint8Array[] = [];
    while (p < wasm.length) {
        const sec = wasm[p++]!, len = leb(), end = p + len;
        if (sec === 11) {
            for (let n = leb(); n > 0; n--) {
                leb(); // flags 0: active, memory 0
                while (wasm[p++] !== 0x0b); // offset expression
                const sz = leb();
                segs.push(wasm.subarray(p, p + sz));
                p += sz;
            }
        }
        p = end;
    }
    const dec = new TextDecoder();
    for (const d of segs) {
        const dv = new DataView(d.buffer, d.byteOffset, d.byteLength);
        for (let s = 0; s + 5 <= d.length; s++) {
            const L = dv.getInt32(s, true), mode = d[s + 4]!;
            if (L < 3 || s + 4 + L > d.length || mode < 65 || mode > 67) continue;
            const gb = mode - 65, ents: string[] = [];
            let q = s + 5, last = -1, ok = true;
            while (q < s + 4 + L) {
                const ln = d[q]!, cnt = d[q + 1]!;
                if (ln > 127 || ln < last || cnt < 1 || cnt > 127) { ok = false; break; }
                last = ln; q += 2;
                for (let k = 0; k < cnt; k++) { ents.push(dec.decode(d.subarray(q + gb, q + gb + ln))); q += gb + ln; }
            }
            if (ok && q === s + 4 + L && ents.length > 0) ents.forEach(e => out.add(e));
        }
    }
    return out;
}
const packed = (w: Uint8Array, lit: string): boolean => tableLits(w).has(lit);

// ── Literal sets ────────────────────────────────────────────────────────────
const WORDS = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel", "india", "juliet",
    "kilo", "lima", "mike", "november", "oscar", "papa", "quebec", "romeo", "sierra", "tango"];
const word = (i: number): string => `${WORDS[i % WORDS.length]}${Math.floor(i / WORDS.length) || ""}`;
const LONG_300 = "x".repeat(300);
const LONG_70 = "é".repeat(35); // 70 UTF-8 bytes
/** 40 literals: empty, multibyte, prefix pairs, a duplicate, and two longer than the table allows. */
const MIX40 = (() => {
    const ls = ["", "café", "四", "🚀", "ab", "abc", "abcd", "abcdefgh", "abcdefghi", "alpha", LONG_300, LONG_70];
    for (let i = 1; ls.length < 40; i++) ls.push(word(i));
    ls[ls.length - 1] = "alpha"; // duplicate: the first arm must win
    return ls;
})();
const set = (n: number): string[] => Array.from({ length: n }, (_, i) => word(i));
const probes = (ls: string[]): string[] => {
    const out = new Set<string>(["", "zzz", "ALPHA", "x".repeat(299), "x".repeat(301), "cafe", "🚀🚀"]);
    for (const l of ls) {
        out.add(l);
        out.add(l + "x");
        if (l.length > 0) out.add(l.slice(0, -1));
        out.add("q" + l);
    }
    return [...out];
};

describe("string-literal dispatch: results match the old lowering", () => {
    for (const [label, ls] of [
        ["N=1", set(1)], ["N=2", set(2)], ["N=3", set(3)], ["N=40 mixed", MIX40],
        ["N=40", set(40)], ["N=300", set(300)],
    ] as [string, string[]][]) {
        for (const form of FORMS) {
            it(`${form} ${label}`, async () => {
                const wasm = await build(mod([fn("f", [["s", TStr]], formRet(form), [formBody(form, ls)])]));
                // A match with a literal over 127 bytes before a short arm keeps the old
                // lowering, so every string keeps its offset. The mixed if-chain lowers
                // only partly and saves less than the helper costs, so it keeps it too.
                expect(packed(wasm, "charlie")).toBe(ls.length >= 40 && !((form === "match" || form === "ifc") && ls === MIX40));
                const ins = probes(ls);
                expect(runBoth(wasm, "f", ins)).toEqual(ins.map(s => oracle(form, ls, s)));
            });
        }
    }

    it("lowers every form at N=40 and none at N=2", async () => {
        for (const form of FORMS) {
            const big = await build(mod([fn("f", [["s", TStr]], formRet(form), [formBody(form, set(40))])]));
            const small = await build(mod([fn("f", [["s", TStr]], formRet(form), [formBody(form, set(2))])]));
            expect(packed(big, "bravo"), form).toBe(true);
            expect(packed(small, "bravo"), form).toBe(false);
            if (form !== "ac") expect(fnCount(big), form).toBe(fnCount(small) + 1);
            expect(brTables(big), form).toBe(form === "match" || form === "ifc" ? 1 : 0);
            expect(brTables(small), form).toBe(0);
        }
    });

    it("literals shared by several sites in one module", async () => {
        const ls = set(60);
        const wasm = await build(mod([
            ...FORMS.map(f => fn(`f_${f}`, [["s", TStr]], formRet(f), [formBody(f, ls)])),
            fn("g", [["s", TStr]], TInt, [formBody("match", ls.slice(10, 50))]),
        ]));
        const ins = probes(ls);
        for (const f of FORMS) expect(runBoth(wasm, `f_${f}`, ins), f).toEqual(ins.map(s => oracle(f, ls, s)));
        expect(runBoth(wasm, "g", ins)).toEqual(ins.map(s => oracle("match", ls.slice(10, 50), s)));
    });

    it("or-chain with the literal on either side, mixed in one chain", async () => {
        const ls = set(40);
        const leaf = (l: string, i: number) => (i % 2 ? eq(lit(l), id("s")) : eq(id("s"), lit(l)));
        const body = ls.slice(1).reduce((a, l, i) => or(a, leaf(l, i + 1)), leaf(ls[0]!, 0));
        const wasm = await build(mod([fn("f", [["s", TStr]], TBool, [body])]));
        const ins = probes(ls);
        expect(runBoth(wasm, "f", ins)).toEqual(ins.map(s => oracle("or", ls, s)));
    });

    it("if-chain whose conditions are or-chains", async () => {
        const groups = Array.from({ length: 12 }, (_, g) => set(48).slice(g * 4, g * 4 + 4));
        let e: Expression = lit(0);
        for (let g = groups.length - 1; g >= 0; g--) e = if_(orChain(() => id("s"), groups[g]!), [lit(g + 1)], [e]);
        const wasm = await build(mod([fn("f", [["s", TStr]], TInt, [e])]));
        const ins = probes(groups.flat());
        expect(runBoth(wasm, "f", ins)).toEqual(ins.map(s => groups.findIndex(gr => gr.includes(s)) + 1));
    });

    it("binding default arm sees the operand", async () => {
        const ls = set(40);
        const m = match(id("s"), [...ls.map((l, i) => arm({ kind: "literal_pattern", value: l }, [lit(i + 1)])),
            arm({ kind: "binding", name: "other" }, [add(lit(1000), call("string_length", [id("other")]))])]);
        const wasm = await build(mod([fn("f", [["s", TStr]], TInt, [m])]));
        const ins = probes(ls);
        expect(runBoth(wasm, "f", ins)).toEqual(ins.map(s => ls.indexOf(s) + 1 || 1000 + s.length));
    });

    it("nested matches and a match inside a lambda", async () => {
        const outer = set(40), inner = set(80).slice(40);
        const nested = match(id("s"), [
            ...outer.map((l, i) => arm({ kind: "literal_pattern", value: l },
                [i === 3 ? add(lit(100), formBody("match", inner, () => id("t"))) : lit(i + 1)])),
            arm({ kind: "wildcard" }, [formBody("match", inner, () => id("t"))]),
        ]);
        const lam: Expression = {
            kind: "lambda", id: uid(),
            params: [{ kind: "param", id: uid(), name: "x", type: TStr }],
            body: [formBody("match", inner, () => id("x"))],
        };
        const viaLambda: Expression = {
            kind: "block", id: uid(),
            body: [{ kind: "let", id: uid(), name: "k", value: lam } as Expression, call("k", [id("s")])],
        } as Expression;
        const wasm = await build(mod([
            fn("f", [["s", TStr], ["t", TStr]], TInt, [nested]),
            fn("g", [["s", TStr]], TInt, [viaLambda]),
        ]));
        const ins = probes([...outer, ...inner]);
        const inst = new WebAssembly.Instance(new WebAssembly.Module(wasm));
        const it2 = wasmInstantiate(wasm, {}, { maxSteps: 50_000_000 }).instance;
        for (const s of ins.slice(0, 60)) {
            for (const t of [inner[0]!, inner[39]!, "nope"]) {
                const want = outer.indexOf(s) === 3 ? 100 + inner.indexOf(t) + 1
                    : outer.indexOf(s) + 1 || inner.indexOf(t) + 1;
                for (const x of [inst, it2]) {
                    expect(Number((x.exports.f as (a: number, b: number) => number)(writeStr(x, s), writeStr(x, t)))).toBe(want);
                }
            }
        }
        expect(runBoth(wasm, "g", ins)).toEqual(ins.map(s => inner.indexOf(s) + 1));
    });

    it("a shadowed array_contains keeps the user function", async () => {
        const ls = set(40);
        const wasm = await build(mod([
            fn("array_contains", [["a", { kind: "array", element: TStr } as TypeExpr], ["s", TStr]], TBool, [lit(true)]),
            fn("f", [["s", TStr]], TBool, [formBody("ac", ls)]),
            fn("g", [["s", TStr]], TInt, [formBody("match", ls)]),
        ]));
        const ins = probes(ls);
        expect(runBoth(wasm, "f", ins)).toEqual(ins.map(() => 1));
        expect(runBoth(wasm, "g", ins)).toEqual(ins.map(s => oracle("match", ls, s)));
    });

    it("a user function named like the helper", async () => {
        const ls = set(40);
        const wasm = await build(mod([
            fn("__str_lit_index", [["s", TStr]], TInt, [lit(7)]),
            fn("f", [["s", TStr]], TInt, [add(formBody("match", ls), call("__str_lit_index", [id("s")]))]),
            fn("g", [["s", TStr]], TBool, [formBody("or", ls)]),
        ]));
        const ins = probes(ls);
        expect(runBoth(wasm, "f", ins)).toEqual(ins.map(s => oracle("match", ls, s) + 7));
        expect(runBoth(wasm, "g", ins)).toEqual(ins.map(s => oracle("or", ls, s)));
    });

    it("dispatch inside a tail-recursive loop with a String accumulator", async () => {
        const ls = Array.from({ length: 45 }, (_, i) => String(i));
        const pick = match(call("intToString", [{ kind: "binop", id: uid(), op: "%", left: id("i"), right: lit(50) } as Expression]),
            [...ls.map((l, i) => arm({ kind: "literal_pattern", value: l }, [lit(i % 3 === 0 ? "a" : i % 3 === 1 ? "bb" : "")])),
                arm({ kind: "wildcard" }, [lit("-")])]);
        const loop = fn("loop", [["i", TInt], ["acc", TStr]], TStr, [if_(
            { kind: "binop", id: uid(), op: ">=", left: id("i"), right: lit(120) } as Expression,
            [id("acc")],
            [call("loop", [add(id("i"), lit(1)), call("string_concat", [id("acc"), pick])])],
        )]);
        const wasm = await build(mod([loop, fn("main", [], TInt, [call("print", [call("loop", [lit(0), lit("")])]), lit(0)], ["io"])]));
        expect(brTables(wasm)).toBe(1);
        const want = Array.from({ length: 120 }, (_, i) => (i % 50 < 45 ? ["a", "bb", ""][(i % 50) % 3] : "-")).join("");
        expect((await runDirect(wasm, "main")).output).toBe(want);
    });

    it("match arms with the same body share a group, and the first match still wins", async () => {
        const ls = set(40);
        // Results repeat every 10 arms, so each body appears 4 times, not side by side.
        const body = (r: number): Expression[] => [add(call("string_length", [id("s")]), lit(100 * r))];
        const arms = [
            ...ls.map((l, i) => arm({ kind: "literal_pattern", value: l }, body(i % 10))),
            // Duplicates: a later arm never wins, whether its body is new or equals another group's.
            arm({ kind: "literal_pattern", value: ls[5]! }, body(99)),
            arm({ kind: "literal_pattern", value: ls[7]! }, body(3)),
            arm({ kind: "wildcard" }, [lit(-1)]),
        ];
        const wasm = await build(mod([fn("f", [["s", TStr]], TInt, [match(id("s"), arms)])]));
        expect(brTables(wasm)).toBe(1);
        const ins = probes(ls);
        const want = ins.map(s => { const i = ls.indexOf(s); return i < 0 ? -1 : new TextEncoder().encode(s).length + 100 * (i % 10); });
        expect(runBoth(wasm, "f", ins)).toEqual(want);
    });

    it("evaluates a match operand with effects exactly once", async () => {
        const ls = set(40);
        const wasm = await build(mod([
            fn("tick", [["s", TStr]], TStr, [call("print", [lit("t")]), id("s")], ["io"]),
            fn("main", [], TInt, [
                call("print", [call("intToString", [match(call("tick", [lit(ls[39]!)]),
                    [...ls.map((l, i) => arm({ kind: "literal_pattern", value: l }, [lit(i + 1)])),
                        arm({ kind: "wildcard" }, [lit(0)])])])]),
                call("print", [call("intToString", [match(call("tick", [lit("miss")]),
                    [...ls.map((l, i) => arm({ kind: "literal_pattern", value: l }, [lit(i + 1)])),
                        arm({ kind: "wildcard" }, [lit(0)])])])]),
                lit(0),
            ], ["io"]),
        ]));
        expect((await runDirect(wasm, "main")).output).toBe("t40t0");
    });
});

// ── Size ────────────────────────────────────────────────────────────────────
// Byte sizes of the N=2 `fn f(s)` modules before this lowering. `match`, `ifc` and
// `or` are main's sizes. `ac` is 934 B after the array_contains text-compare fix,
// which adds a 127 B helper; main produces 807 B with the pointer-compare bug.
const BEFORE_N2: Record<Form, number> = { match: 685, ifc: 676, or: 671, ac: 934 };

describe("string-literal dispatch: size", () => {
    const size = async (form: Form, ls: string[]) =>
        (await build(mod([fn("f", [["s", TStr]], formRet(form), [formBody(form, ls)])]))).length;

    it("match: an extra key in an existing result group costs at most its length + 3 bytes", async () => {
        // 40 ten-byte keys, 4 keys per result; then 4 more keys into existing results.
        const key = (i: number) => `key${String(i).padStart(3, "0")}xxxx`;
        const sizeG = async (n: number) => (await build(mod([fn("f", [["s", TStr]], TInt, [match(id("s"), [
            ...Array.from({ length: n }, (_, i) => arm({ kind: "literal_pattern", value: key(i) }, [lit(i % 10)])),
            arm({ kind: "wildcard" }, [lit(-1)]),
        ])])]))).length;
        const delta = (await sizeG(44)) - (await sizeG(40));
        expect(delta).toBeLessThanOrEqual(4 * (10 + 3));
    });

    it("a literal repeated in one or-chain or array costs no table bytes", async () => {
        const ls = set(40);
        for (const form of ["or", "ac"] as Form[]) {
            expect(await size(form, [...ls, ...ls]), form).toBe(await size(form, ls));
        }
    });

    it("a repeated literal in an if-chain still resolves to its first branch", async () => {
        const ls = set(40);
        const all = [...ls, ...ls.slice(0, 10)];
        let e: Expression = lit(0);
        for (let i = all.length - 1; i >= 0; i--) e = if_(eq(id("s"), lit(all[i]!)), [lit(i + 1)], [e]);
        const wasm = await build(mod([fn("f", [["s", TStr]], TInt, [e])]));
        expect(brTables(wasm)).toBe(1);
        const ins = probes(ls);
        expect(runBoth(wasm, "f", ins)).toEqual(ins.map(s => ls.indexOf(s) + 1));
    });

    it("three sites over one key set are not bigger than main", async () => {
        // Main compiles this module to 3,682 B. Each site would add its own table
        // unless later sites reuse the first table and free the shared literals.
        const ls = set(62);
        const forms: Form[] = ["or", "ac", "match"];
        const wasm = await build(mod(forms.map(f => fn(`f_${f}`, [["s", TStr]], formRet(f), [formBody(f, ls)]))));
        expect(wasm.length).toBeLessThanOrEqual(3682);
        const ins = probes(ls);
        for (const f of forms) expect(runBoth(wasm, `f_${f}`, ins), f).toEqual(ins.map(s => oracle(f, ls, s)));
    });

    for (const form of FORMS) {
        it(`${form}: N=2 is not bigger than main`, async () => {
            expect(await size(form, set(2))).toBeLessThanOrEqual(BEFORE_N2[form]);
        });

        it(`${form}: each literal past N=40 costs at most its length + 3 bytes`, async () => {
            const ls = set(50);
            const extra = ls.slice(40).reduce((n, l) => n + new TextEncoder().encode(l).length, 0);
            const delta = (await size(form, ls)) - (await size(form, ls.slice(0, 40)));
            // A match or if-chain literal also brings its own arm: 6 B of dispatch glue
            // (block, br_table slot, end, br) plus the body, here a 2 B i32.const.
            const perArm = form === "match" || form === "ifc" ? 6 + 2 : 0;
            expect(delta).toBeLessThanOrEqual(extra + 10 * (3 + perArm));
        });
    }
});

// ── Lookup compares ─────────────────────────────────────────────────────────
// The helper rejects a same-length candidate on its last 8 and first 8 bytes
// (keys of 8 bytes or more), then compares the rest byte by byte. Each key set
// below makes one of those steps decide; probes change one byte at each position.
describe("string-literal dispatch: lookup compares", () => {
    const pad = (i: number) => String(i).padStart(3, "0");
    const SETS: Record<string, string[]> = {
        "shared suffix": Array.from({ length: 40 }, (_, i) => `${pad(i)}_handler_common`),
        "shared prefix and suffix": Array.from({ length: 40 }, (_, i) => `item_${pad(i)}_name`),
        "shared prefix": Array.from({ length: 40 }, (_, i) => `request.header.${pad(i)}`),
        "every length 0 to 20": Array.from({ length: 21 }, (_, n) => "abcdefghijklmnopqrstu".slice(0, n))
            .flatMap(s => [s, s.length ? `Z${s.slice(1)}` : "z", s.length > 1 ? `${s.slice(0, -1)}Z` : "y"]),
    };
    const variants = (k: string): string[] => {
        const out = [k, `${k}x`, k.slice(0, -1)];
        for (let p = 0; p < k.length; p++) out.push(k.slice(0, p) + (k[p] === "#" ? "$" : "#") + k.slice(p + 1));
        return out;
    };
    for (const [name, ls] of Object.entries(SETS)) {
        it(`${name}: every hit and every one-byte miss matches the old lowering`, async () => {
            const keys = [...new Set(ls)];
            const wasm = await build(mod([fn("f", [["s", TStr]], TInt, [match(id("s"), [
                ...keys.map((k, i) => arm({ kind: "literal_pattern", value: k }, [lit(i + 1)])),
                arm({ kind: "wildcard" }, [lit(0)]),
            ])])]));
            expect(brTables(wasm)).toBe(1);
            const ins = [...new Set(keys.flatMap(variants))];
            expect(runBoth(wasm, "f", ins)).toEqual(ins.map(s => keys.indexOf(s) + 1));
        });
    }
});

// ── Large sites ─────────────────────────────────────────────────────────────
describe("string-literal dispatch: large sites", () => {
    it("a 3,000-key match and a 3,000-literal array_contains compile in one module", async () => {
        // Entry lists are built in place, so the rewrite stays linear in the site size.
        const ls = Array.from({ length: 3000 }, (_, i) => `${["get", "set"][i % 2]}_${i}`);
        const wasm = await build(mod([
            fn("f", [["s", TStr]], TInt, [match(id("s"), [...ls.map((k, i) => arm({ kind: "literal_pattern", value: k }, [lit(i + 1)])), arm({ kind: "wildcard" }, [lit(0)])])]),
            fn("g", [["s", TStr]], TBool, [call("array_contains", [arr(ls), id("s")])]),
        ]));
        const ins = [ls[0]!, ls[1499]!, ls[2999]!, "get_3000", ""];
        expect(runBoth(wasm, "f", ins)).toEqual([1, 1500, 3000, 0, 0]);
        expect(runBoth(wasm, "g", ins)).toEqual([1, 1, 1, 0, 0]);
    });
});

// ── Nested sites: a lowered site inside another lowered site ────────────────
// An outer `match s` whose arms hold lowered matches or or-chains on `t`. The
// outer site must apply its freed literals to the counts its inner sites left,
// or literals the inner sites freed are written again.
describe("string-literal dispatch: nested sites", () => {
    type Inner = "mm" | "mo" | "oo" | "mmm";
    const keys = (n: number, len: number) => Array.from({ length: n }, (_, i) => (`k${String(i).padStart(2, "0")}________`).slice(0, len));
    // Every key of one inner match shares one result, so its arms form one group.
    const innerMatch = (ks: string[], o: number) => match(id("t"), [...ks.map(k => arm({ kind: "literal_pattern", value: k }, [lit(o)])), arm({ kind: "wildcard" }, [lit(60)])]);
    const innerOr = (ks: string[]) => if_(orChain(() => id("t"), ks), [lit(1)], [lit(0)]);
    const inners = (form: Inner, ks: string[]): Expression[] =>
        form === "mm" ? [innerMatch(ks, 0), innerMatch(ks, 3)]
            : form === "mo" ? [innerMatch(ks, 0), innerOr(ks)]
                : form === "oo" ? [innerOr(ks.slice(0, -1)), innerOr(ks)]
                    : [innerMatch(ks, 0), innerMatch(ks.slice(2), 3), innerMatch(ks.slice(4), 7)];
    // What each inner site returns for t, per form and arm, as plain TypeScript.
    const innerOracle = (form: Inner, ks: string[], arm: number, t: string): number => {
        const m = (xs: string[], o: number) => (xs.includes(t) ? o : 60);
        const o = (xs: string[]) => (xs.includes(t) ? 1 : 0);
        const sites = form === "mm" ? [() => m(ks, 0), () => m(ks, 3)]
            : form === "mo" ? [() => m(ks, 0), () => o(ks)]
                : form === "oo" ? [() => o(ks.slice(0, -1)), () => o(ks)]
                    : [() => m(ks, 0), () => m(ks.slice(2), 3), () => m(ks.slice(4), 7)];
        return sites[arm] ? sites[arm]!() : 70 + arm;
    };
    const nested = (form: Inner, ks: string[]) => mod([fn("f", [["s", TStr], ["t", TStr]], TInt, [match(id("s"), [
        ...[0, 1, 2, 3].map(i => arm({ kind: "literal_pattern", value: `x${i}` }, [inners(form, ks)[i] ?? lit(70 + i)])),
        arm({ kind: "wildcard" }, [lit(61)]),
    ])])]);
    function run2(wasm: Uint8Array, pairs: [string, string][]): number[] {
        const outs = [
            new WebAssembly.Instance(new WebAssembly.Module(wasm)),
            wasmInstantiate(wasm, {}, { maxSteps: 50_000_000 }).instance,
        ].map(inst => pairs.map(([s, t]) => Number((inst.exports.f as (a: number, b: number) => number)(writeStr(inst, s), writeStr(inst, t)))));
        expect(outs[1]).toEqual(outs[0]);
        return outs[0]!;
    }
    // Main's sizes for key lengths 3, 8, 9 x key counts 10, 14, 18. Before the fix, 11 of
    // these 36 modules grew by up to 132 B.
    const MAIN: Record<Inner, number[]> = {
        mm: [1071, 1209, 1345, 1117, 1269, 1421, 1159, 1327, 1495],
        mo: [1064, 1202, 1338, 1110, 1262, 1414, 1152, 1320, 1488],
        oo: [1044, 1182, 1318, 1090, 1242, 1394, 1132, 1300, 1468],
        mmm: [1126, 1316, 1504, 1174, 1378, 1582, 1216, 1436, 1656],
    };
    for (const form of Object.keys(MAIN) as Inner[]) {
        it(`${form}: no nested module is bigger than main, and results match`, async () => {
            let i = 0;
            for (const len of [3, 8, 9]) {
                for (const n of [10, 14, 18]) {
                    const ks = keys(n, len);
                    const wasm = await build(nested(form, ks));
                    expect(wasm.length, `len ${len} keys ${n}`).toBeLessThanOrEqual(MAIN[form][i++]!);
                    const pairs: [string, string][] = [];
                    for (const s of ["x0", "x1", "x2", "x3", "y"]) for (const t of [ks[0]!, ks[n - 1]!, ks[5]!, "nope"]) pairs.push([s, t]);
                    expect(run2(wasm, pairs)).toEqual(pairs.map(([s, t]) => (s.startsWith("x") ? innerOracle(form, ks, Number(s[1]), t) : 61)));
                }
            }
        });
    }

    it("two or-chains over 13 and 14 shared literals in an outer match are not bigger than main", async () => {
        // Main compiles this module to 1,219 B.
        const ls = Array.from({ length: 14 }, (_, i) => `lit_${String(i).padStart(4, "0")}`);
        const wasm = await build(mod([fn("f", [["s", TStr], ["t", TStr]], TInt, [match(id("s"), [
            arm({ kind: "literal_pattern", value: "aa" }, [if_(orChain(() => id("t"), ls.slice(0, 13)), [lit(1)], [lit(2)])]),
            arm({ kind: "literal_pattern", value: "bb" }, [if_(orChain(() => id("t"), ls), [lit(3)], [lit(4)])]),
            arm({ kind: "literal_pattern", value: "cc" }, [lit(5)]),
            arm({ kind: "wildcard" }, [lit(6)]),
        ])])]));
        expect(wasm.length).toBeLessThanOrEqual(1219);
        expect(run2(wasm, [["aa", "lit_0003"], ["bb", "lit_0013"], ["aa", "lit_0013"], ["cc", "x"], ["zz", "x"]])).toEqual([1, 3, 2, 5, 6]);
    });
});

// ── Inputs that must not change the lowering ────────────────────────────────
describe("string-literal dispatch: input cannot steer the rewrite", () => {
    const acc = (target: Expression, field: string): Expression => ({ kind: "access", id: uid(), target, field } as Expression);
    const letE = (name: string, value: Expression): Expression => ({ kind: "let", id: uid(), name, value } as Expression);

    it("a variable named like a field access is a different operand", async () => {
        const ls = set(40);
        const rec = { kind: "record", id: uid(), name: "R", fields: [{ kind: "field", id: uid(), name: "s", type: TStr }] } as unknown as FunctionDef;
        const leaf = (i: number) => eq(i % 2 ? id("r.s") : acc(id("r"), "s"), lit(ls[i]!));
        const chain = ls.slice(1).reduce((a, _, i) => or(a, leaf(i + 1)), leaf(0));
        const wasm = await build(mod([rec, fn("f", [["t", TStr]], TBool, [
            letE("r", { kind: "record_expr", id: uid(), name: "R", fields: [{ kind: "field_init", name: "s", value: id("t") }] } as Expression),
            letE("r.s", lit("nope")),
            chain,
        ])]));
        const ins = probes(ls);
        expect(runBoth(wasm, "f", ins)).toEqual(ins.map(s => (ls.some((l, i) => i % 2 === 0 && l === s) ? 1 : 0)));
    });

    // Field names the rewrite used, or could use, to mark its own nodes.
    const HOSTILE = { __sld: 1, __sldIf: 1, __sldPre: ["zz"], __sldPost: ["zz"], __sldTab: "A", sldM: 1, i: 0 };
    const taint = <T>(n: T): T => {
        if (Array.isArray(n)) return n.map(taint) as T;
        if (n && typeof n === "object") {
            const o = Object.fromEntries(Object.entries(n).map(([k, v]) => [k, taint(v)]));
            return ("kind" in o ? { ...o, ...HOSTILE } : o) as T;
        }
        return n;
    };
    for (const n of [2, 40]) {
        for (const form of FORMS) {
            it(`extra fields on every node of a ${form} site change nothing (N=${n})`, async () => {
                const ls = set(n);
                const body = formBody(form, ls);
                const clean = await build(mod([fn("f", [["s", TStr]], formRet(form), [body])]));
                const forged = await build(mod([fn("f", [["s", TStr]], formRet(form), [taint(body)])]));
                expect(Buffer.from(forged).equals(Buffer.from(clean))).toBe(true);
                const ins = probes(ls);
                expect(runBoth(forged, "f", ins)).toEqual(ins.map(s => oracle(form, ls, s)));
            });
        }
    }

    it("keeps a long literal shared with other code at its old offset", async () => {
        // Main compiles this module to 1,430 B. Moving the 128-byte literal behind
        // the table would widen all 81 references to it.
        const L = "z".repeat(128);
        const wasm = await build(mod([
            fn("f", [["s", TStr]], TBool, [orChain(() => id("s"), [L, ...set(16)], true)]),
            fn("g", [], TStr, Array.from({ length: 80 }, () => lit(L))),
        ]));
        expect(wasm.length).toBeLessThanOrEqual(1430);
        const ins = probes([L, ...set(16)]);
        expect(runBoth(wasm, "f", ins)).toEqual(ins.map(s => oracle("or", [L, ...set(16)], s)));
    });
});

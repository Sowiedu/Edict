// =============================================================================
// Stage 2 type strings round-trip for every type and every legal type name
// =============================================================================
// Random nested types (tuples, Option, Result, arrays, function types) over record names
// that contain the type-string delimiters, builtin spellings or "Any". A function takes a
// parameter of the type, and one probe expression reaches each component: tuple access,
// unwrap, unwrapOk, unwrapErr and array_get. Each probe needs Stage 2 to print the type and
// to parse it back at every step, so the probe's type must equal the component's spelling.
// Seeded, so a failure names a reproducible case.

import { describe, it, expect } from "vitest";
import { check } from "../../src/check.js";
import { stage2Types, stage2Spelling } from "../helpers/stage2-types.js";
import { checkAndCompileWithSelfHosted } from "../../src/codegen/self-hosted-compiler.js";

type N = Record<string, unknown>;
const NAMES = [
    "Left,Right", "a|b", "AnyEvt", "Any", "Int", "Arr:Int", "Tuple<x>", "Fn(a)>b", "x>y", "~1~", "#0",
    "Named:Q", "Res:A|B", "9lives", "a b", "Opt:", "ü", "q\"q", "Box",
];
const BASIC = ["Int", "Float", "String", "Bool", "Int64"];

function rng(seed: number): () => number {
    let s = seed >>> 0;
    return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; };
}

function genType(r: () => number, depth: number): N {
    const pick = <X>(xs: X[]) => xs[Math.floor(r() * xs.length)]!;
    const k = depth <= 0 ? pick([0, 1]) : Math.floor(r() * 7);
    switch (k) {
        case 0: return { kind: "basic", name: pick(BASIC) };
        case 1: return { kind: "named", name: pick(NAMES) };
        case 2: return { kind: "option", inner: genType(r, depth - 1) };
        case 3: return { kind: "result", ok: genType(r, depth - 1), err: genType(r, depth - 1) };
        case 4: return { kind: "array", element: genType(r, depth - 1) };
        case 5: return { kind: "fn_type", params: [genType(r, depth - 1)], effects: ["pure"], returnType: genType(r, depth - 1) };
        default: return { kind: "tuple", elements: Array.from({ length: 1 + Math.floor(r() * 3) }, () => genType(r, depth - 1)) };
    }
}

let seq = 0;
const uid = () => `te_${++seq}`;
const ident = (name: string): N => ({ kind: "ident", id: uid(), name });
const call = (f: string, args: N[]): N => ({ kind: "call", id: uid(), fn: ident(f), args });

/** Probe expressions for every component reachable from `e` of type `t`, with the expected type. */
function probes(e: N, t: N, out: [N, N][]): void {
    switch (t.kind) {
        case "tuple": (t.elements as N[]).forEach((el, i) => { const a = { kind: "access", id: uid(), target: e, field: String(i) }; out.push([a, el]); probes(a, el, out); }); break;
        case "option": { const a = call("unwrap", [e]); out.push([a, t.inner as N]); probes(a, t.inner as N, out); break; }
        case "result": {
            const a = call("unwrapOk", [e]); out.push([a, t.ok as N]); probes(a, t.ok as N, out);
            const b = call("unwrapErr", [structuredClone(e)]); out.push([b, t.err as N]); probes(b, t.err as N, out);
            break;
        }
        case "array": { const a = call("array_get", [e, { kind: "literal", id: uid(), value: 0 }]); out.push([a, t.element as N]); probes(a, t.element as N, out); break; }
    }
}

/** Fresh node ids for a cloned probe target, so every node id stays unique. */
function reid(n: unknown): void {
    if (Array.isArray(n)) n.forEach(reid);
    else if (n && typeof n === "object") { const o = n as N; if (typeof o.id === "string") o.id = uid(); Object.values(o).forEach(reid); }
}

describe("Stage 2 type strings", () => {
    it("print and parse back every component of 200 random types over hostile record names", async () => {
        const r = rng(20261228);
        const records = NAMES.map((name) => ({ kind: "record", id: uid(), name, fields: [{ kind: "field", id: uid(), name: "v", type: { kind: "basic", name: "Float" } }] }));
        const wrong: string[] = [];
        let checked = 0;
        for (let c = 0; c < 200; c++) {
            const t: N = { kind: "tuple", elements: [genType(r, 4), genType(r, 3)] };
            const list: [N, N][] = [];
            probes(ident("x"), t, list);
            const body = list.map(([e]) => { const cl = structuredClone(e); reid(cl); return { kind: "let", id: uid(), name: `p${uid()}`, value: cl }; });
            const m = {
                kind: "module", id: uid(), name: "te", imports: [], definitions: [...records, {
                    kind: "fn", id: uid(), name: "f", effects: ["fails"], contracts: [], returnType: { kind: "basic", name: "Int" },
                    params: [{ kind: "param", id: uid(), name: "x", type: t }], body: [...body, { kind: "literal", id: uid(), value: 0 }],
                }],
            };
            const ck = await check(m);
            expect(ck.ok, ck.ok ? "" : `case ${c}: ${JSON.stringify(ck.errors).slice(0, 300)}`).toBe(true);
            const s2 = stage2Types(JSON.stringify(ck.module));
            expect(s2.err, `case ${c}`).toBe("");
            body.forEach((b, i) => {
                const want = stage2Spelling(list[i]![1] as never, {});
                if (want === null) return; // function types are not recorded (v3_ty_known)
                const node = (b as { value: N }).value;
                const got = s2.types.get(node.id as string) ?? "(unknown)";
                checked++;
                if (got !== want) wrong.push(`case ${c} probe ${i}: want ${want} got ${got}`);
            });
        }
        expect(wrong.slice(0, 10)).toEqual([]);
        expect(checked).toBeGreaterThan(1000);
    }, 120_000);

    it("errors show the original type name, as valid JSON", () => {
        const name = 'q"q,Any|~1~';
        const m = {
            kind: "module", id: uid(), name: "te", imports: [], definitions: [
                { kind: "record", id: uid(), name, fields: [{ kind: "field", id: uid(), name: "v", type: { kind: "basic", name: "Float" } }] },
                { kind: "fn", id: uid(), name: "f", effects: ["pure"], contracts: [], returnType: { kind: "named", name },
                  params: [], body: [{ kind: "literal", id: "bad", value: 1 }] },
            ],
        };
        const r = checkAndCompileWithSelfHosted(m as never);
        expect(r?.ok).toBe(false);
        const text = JSON.stringify(r && !r.ok ? r.errors : null);
        expect(text).toContain(JSON.stringify(`Named:${name}`).slice(1, -1));
        expect(text).not.toContain("~~0~~"); // the internal token for the name
    });
});

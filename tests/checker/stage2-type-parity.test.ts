// =============================================================================
// Stage 2 checker types == TypeScript checker types
// =============================================================================
// Stage 2 codegen takes its types from Stage 2's own checker (ADR 0004). This guard
// keeps the two checkers from drifting: for every module of the examples and of the
// recorded test corpus that check() accepts, each expression the TypeScript checker
// types must get the same type from Stage 2's checker (exported as typecheck_dump).
//
// A module that check() accepts and Stage 2 rejects is a failure, not a skip. One class is
// exempt and its size is pinned: a value taken from an `if` without `else` over Void. 2.3.0's
// check rejected it, and Stage 2 accepts exactly what 2.3.0 accepted (ADR 0004).
//
// Not compared: function types (Stage 2 keeps them out of its table) and expressions inside
// contracts and record invariants (codegen never compiles them). Types only Stage 2 resolves
// (it joins Option and Result branches and takes T from annotated lambda parameters) are
// allowed. An `if` without `else` over Void is Option<Void> in TypeScript and Void in Stage 2.

import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { brotliDecompressSync } from "node:zlib";
import { check } from "../../src/check.js";
import { typeCheck } from "../../src/checker/check.js";
import { BUILTIN_FUNCTIONS } from "../../src/builtins/registry.js";
import { containsTypeVars } from "../../src/checker/unify.js";
import type { TypeExpr } from "../../src/ast/types.js";
import { stage2Types, stage2Spelling, stage2Compile } from "../helpers/stage2-types.js";
import { readBrotliJson, type RecordedModule } from "../helpers/stage2-results.js";

const ROOT = process.cwd();

/** Generated modules that the check of 2.3.0 rejected, by module name. */
const rejectedBy230 = new Set((readBrotliJson("tests/fixtures/stage2-results-2.3.0.json.br") as RecordedModule[]).filter((r) => r.failure === "compile_error").map((r) => r.name));

type Mismatch = { module: string; node: string; kind: string; ts: string; stage2: string };

function compareModule(name: string, mod: Record<string, unknown>, exprTypes: Map<string, TypeExpr>): Mismatch[] {
    const aliases: Record<string, TypeExpr> = {};
    for (const d of mod.definitions as { kind: string; name: string; definition?: TypeExpr }[]) {
        if (d.kind === "type" && d.definition) aliases[d.name] = d.definition;
    }
    const kinds = new Map<string, string>();
    const inContract = new Set<string>();
    (function walk(n: unknown, contract: boolean): void {
        if (Array.isArray(n)) { for (const x of n) walk(x, contract); return; }
        if (!n || typeof n !== "object") return;
        const o = n as Record<string, unknown>;
        if (typeof o.id === "string" && typeof o.kind === "string") {
            kinds.set(o.id, o.kind);
            if (contract) inContract.add(o.id);
        }
        for (const k of Object.keys(o)) walk(o[k], contract || k === "contracts" || k === "invariants");
    })(mod, false);
    const { types, err } = stage2Types(JSON.stringify(mod));
    const out: Mismatch[] = [];
    // check() accepted the module, so Stage 2 must accept it too.
    if (err !== "") out.push({ module: name, node: "(module)", kind: "stage2 rejects", ts: "accepted", stage2: err.slice(0, 160) });
    for (const [id, t] of exprTypes) {
        const want = stage2Spelling(t, aliases);
        // An `if` without `else` over Void is Void in Stage 2, as on 2.3.0, and Option<Void> in
        // TypeScript. Codegen never takes such a type from the table: it refuses Void (ADR 0004).
        if (want === null || inContract.has(id) || want.includes("Opt:Void")) continue;
        const got = types.get(id) ?? "(unknown)";
        if (got === want) continue;
        out.push({ module: name, node: id, kind: kinds.get(id) ?? "?", ts: want, stage2: got });
    }
    return out;
}

function corpus(): { name: string; ast: unknown }[] {
    const out: { name: string; ast: unknown }[] = [];
    const exDir = resolve(ROOT, "examples");
    for (const f of readdirSync(exDir).filter((x) => x.endsWith(".edict.json"))) {
        out.push({ name: `examples/${f}`, ast: JSON.parse(readFileSync(resolve(exDir, f), "utf8")) });
    }
    const packed = JSON.parse(brotliDecompressSync(readFileSync(resolve(ROOT, "tests/fixtures/stage2-type-corpus.json.br"))).toString("utf8")) as unknown[];
    packed.forEach((ast, i) => out.push({ name: `corpus#${i}`, ast }));
    return out;
}

describe("Stage 2 checker types match the TypeScript checker", () => {
    it("on every example and every recorded test-corpus module that check() accepts", async () => {
        const mismatches: Mismatch[] = [];
        let modules = 0;
        let nodes = 0;
        let voidIf = 0;
        for (const { name, ast } of corpus()) {
            const ck = await check(ast);
            if (!ck.ok) continue;
            const exprTypes = typeCheck(ck.module!, { recordExprTypes: true }).typeInfo.exprTypes!;
            modules++;
            nodes += exprTypes.size;
            const found = compareModule(name, ck.module as unknown as Record<string, unknown>, exprTypes);
            if (found[0]?.kind === "stage2 rejects" && found[0].stage2.includes("Void") && rejectedBy230.has((ast as { name: string }).name)) voidIf++;
            else mismatches.push(...found);
        }
        expect(voidIf).toBe(20);
        expect(modules).toBeGreaterThan(1900);
        expect(nodes).toBeGreaterThan(50_000);
        expect(mismatches.slice(0, 20)).toEqual([]);
    }, 300_000);

    // compile_checked (behind compile()) runs the checker in record-only mode: it records
    // types and reports nothing. main (behind checkAndCompileWithSelfHosted()) runs the
    // full check. Codegen reads only the type table, so a module that check() accepts
    // must compile to the same bytes in both.
    it("record-only mode resolves the same types as the full check", async () => {
        const differ: string[] = [];
        let modules = 0;
        for (const { name, ast } of corpus()) {
            if (!(await check(ast)).ok) continue;
            const json = JSON.stringify(ast);
            const full = stage2Compile(json, "main");
            const rec = stage2Compile(json, "compile_checked");
            if (!full) continue;
            modules++;
            if (!rec || !Buffer.from(full).equals(Buffer.from(rec))) differ.push(name);
        }
        expect(modules).toBeGreaterThan(1500);
        expect(differ.slice(0, 20)).toEqual([]);
    }, 600_000);

    it("Stage 2's generic builtin signatures equal the TypeScript registry", () => {
        const enc = (t: TypeExpr): string => {
            switch (t.kind) {
                case "basic": return t.name;
                case "type_var": return `$${t.name}`;
                case "array": return `Arr:${enc(t.element)}`;
                case "option": return `Opt:${enc(t.inner)}`;
                case "result": return `Res:${enc(t.ok)}|${enc(t.err)}`;
                case "tuple": return `Tuple<${t.elements.map(enc).join(",")}>`;
                case "fn_type": return `Fn(${t.params.map(enc).join(",")})>${enc(t.returnType)}`;
                case "named": return `Named:${t.name}`;
                default: return "Any";
            }
        };
        const want: Record<string, string> = {};
        for (const [name, b] of BUILTIN_FUNCTIONS) {
            const t = b.type;
            if (t.kind !== "fn_type") continue;
            if (!(containsTypeVars(t) || t.params.some((p) => p.kind === "fn_type"))) continue;
            want[name] = `${t.params.map(enc).join(",")}>${enc(t.returnType)}`;
        }
        const src = readFileSync(resolve(ROOT, "bootstrap/compiler.edict.json"), "utf8");
        const start = src.indexOf('"[[\\"print\\"');
        expect(start).toBeGreaterThan(0);
        let end = start + 1;
        while (src[end] !== '"' || src[end - 1] === "\\") end++;
        const table = JSON.parse(JSON.parse(src.slice(start, end + 1))) as unknown[][];
        const got: Record<string, string> = {};
        for (const e of table) if (typeof e[5] === "string") got[e[0] as string] = e[5];
        expect(got).toEqual(want);
    });
});
